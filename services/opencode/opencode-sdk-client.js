/**
 * opencode-sdk-client.js
 *
 * Thin wrapper around the @opencode-ai/sdk v2 client for the persistent bridge.
 * Ported from the reference implementation
 * (opencode-x/src/webviewHost/services/OpenCodeClient.ts).
 *
 * The v2 SDK uses FLAT parameter format:
 *   { sessionID, directory, model, agent, parts, ... }
 * NOT the v1 nested format:
 *   { path: { id }, query: { directory }, body: { ... } }
 *
 * Routing: every exported function branches on `engineRegistry.isV2()`. That is
 * a *synchronous, side-effect-free* read, which is only safe because each
 * request path passes through `engineRegistry.ensure()` first — at the request
 * boundary in the two entry points (daemon.js dispatch, channel-manager's
 * handleOpenCodeCommand) and again in `_ensureReady` / `ensureServerReady`.
 * `ensure()` either locks a verified mode or throws EngineUnresolvedError, so a
 * request can never be sent down a guessed route (ADR-3).
 */

import { createOpencodeClient } from '@opencode-ai/sdk/v2';
import * as serveManager from './opencode-serve-manager.js';
import * as engineRegistry from './engine-registry.js';
import { registerPendingCompaction, armPendingCompactionTimeout, resolvePendingCompaction, markManualCompaction, clearManualCompaction } from './compaction-tracker.js';

let _client = null;
let _baseUrl = null;

export function getEffectiveBaseUrl() {
  return _baseUrl || serveManager.getServerUrl() || serveManager.tryReadServiceInfo()?.url || 'http://localhost:4096';
}

export function getBaseUrl() {
  return getEffectiveBaseUrl();
}

/**
 * Neutral notice for a user-initiated stop.
 *
 * The server records "the user pressed stop" as `finish: 'error'` with
 * `error.type: 'aborted'` / `error.message: 'Step interrupted'`. Rendering that
 * verbatim — as `[Error: Step interrupted]` — reads like a crash in the middle
 * of the transcript. `aborted: true` rides along so the host can style it as a
 * state notice instead of an error bubble.
 */
const ABORTED_NOTICE = '已停止生成';

/**
 * Flatten a v2 tool result `content` array (`[{type:'text', text}]`) into text.
 *
 * v2 moved tool output out of `state.output` and into this array; reading only
 * `output` silently dropped every tool result on restore (the tool_use block
 * showed up with an empty result). v1 keeps the plain-string form, so a string
 * passes straight through.
 */
export function flattenToolContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (typeof c === 'string') {
      parts.push(c);
    } else if (c && typeof c === 'object' && typeof c.text === 'string') {
      parts.push(c.text);
    }
  }
  return parts.join('\n');
}

/** The shell row stores output in an object; tolerate plain text as well. */
function shellOutputText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.output === 'string') return value.output;
    if (typeof value.text === 'string') return value.text;
    if (typeof value.stdout === 'string') return value.stdout;
    if (typeof value.stderr === 'string') return value.stderr;
  }
  return flattenToolContent(value);
}

function getAuthHeader() {
  const pwd = serveManager.getServerPassword();
  if (!pwd) return {};
  const encoded = Buffer.from(`opencode:${pwd}`).toString('base64');
  return { Authorization: `Basic ${encoded}` };
}

async function* subscribeEventsV2(baseUrl, password, directory, signal) {
  const headers = {};
  if (password) {
    headers.Authorization = 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
  }
  if (directory) {
    headers['x-opencode-directory'] = encodeURIComponent(directory);
  }

  const res = await fetch(`${baseUrl}/api/event`, { headers, signal });
  if (!res.ok) {
    throw new Error(`Failed to subscribe events: HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep trailing incomplete chunk
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue;
        if (trimmed.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(trimmed.slice(6));
            yield parsed;
          } catch {
            // ignore non-json
          }
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Get (creating on first use) the shared SDK client bound to the running
 * `opencode serve` instance.
 *
 * @param {string} [baseUrl] - server URL (http://localhost:4096)
 * @returns {ReturnType<typeof createOpencodeClient>}
 */
export function getClient(baseUrl) {
  const effective = baseUrl || getEffectiveBaseUrl();
  if (!_client || _baseUrl !== effective) {
    _baseUrl = effective;
    _client = createOpencodeClient({
      baseUrl: effective,
      fetch: async (req) => {
        const pwd = serveManager.getServerPassword();
        if (pwd && !req.headers.has('authorization')) {
          req.headers.set('authorization', 'Basic ' + Buffer.from(`opencode:${pwd}`).toString('base64'));
        }
        return fetch(req);
      },
    });
  }
  return _client;
}

/**
 * Reset the cached client (e.g. when the serve process is restarted on a
 * different port or the server URL changes).
 */
export function resetClient() {
  _client = null;
  _baseUrl = null;
}

/**
 * Rebind the client to a (possibly different) server URL. The actual client is
 * created lazily on the next call that needs it, so this is cheap even when the
 * URL hasn't changed.
 *
 * @param {string} baseUrl - server URL (http://localhost:4096)
 */
export function setBaseUrl(baseUrl) {
  if (_baseUrl !== baseUrl) {
    _client = null;
    _baseUrl = baseUrl;
  }
}

// ── Health ────────────────────────────────────────────────────────────────

/**
 * Ping the server by checking server status / session list.
 * @returns {Promise<boolean>}
 */
export async function health() {
  try {
    if (engineRegistry.isV2()) {
      const url = `${getEffectiveBaseUrl()}/api/info`;
      const res = await fetch(url, { headers: getAuthHeader() });
      return res.status === 200;
    }
    const client = getClient();
    const result = await client.session.list();
    return result.error === undefined || result.error === null;
  } catch {
    return false;
  }
}

// ── Sessions ──────────────────────────────────────────────────────────────

/**
 * Prefix the engine uses for an untitled session ("New session - <ISO>").
 * `Child session - ` is the subagent variant; both are placeholders.
 */
const DEFAULT_SESSION_TITLE_PREFIX = 'New session - ';
const CHILD_SESSION_TITLE_PREFIX = 'Child session - ';
/**
 * The engine validates `limit <= 200` on `/api/session/{id}/message`; anything
 * larger is rejected with a 400. Page size is a protocol constant, not a
 * tuning knob.
 */
export const MAX_MESSAGE_PAGE_SIZE = 200;

/** A page with no entries and no cursors (error / empty session). */
function emptyMessagePage() {
  return { entries: [], cursor: { previous: null, next: null }, rawCount: 0 };
}

/** Normalize whatever the endpoint sent as `cursor` into the page shape. */
function normalizeMessageCursor(raw) {
  if (!raw || typeof raw !== 'object') {
    return { previous: null, next: null };
  }
  return {
    previous: typeof raw.previous === 'string' && raw.previous ? raw.previous : null,
    next: typeof raw.next === 'string' && raw.next ? raw.next : null,
  };
}

const DEFAULT_TITLE_PATTERN = new RegExp(
  `^(${DEFAULT_SESSION_TITLE_PREFIX}|${CHILD_SESSION_TITLE_PREFIX})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
);

/**
 * Whether `title` is one of the engine's placeholders.
 *
 * <p>These are not conversation titles: they are the state in which the engine
 * has not named the session yet. Forwarding one paints a raw ISO string on the
 * tab, so every title path filters them out and the host keeps its localized
 * placeholder until the engine names the session.</p>
 *
 * @param {unknown} title
 * @returns {boolean}
 */
export function isDefaultSessionTitle(title) {
  return typeof title === 'string' && DEFAULT_TITLE_PATTERN.test(title);
}

/**
 * @param {string} [title]
 * @param {string} [directory]
 * @returns {Promise<object>} the created session (with `id`)
 */
export async function createSession(title, directory, selection) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session`;
    const body = {};
    if (title) body.title = title;
    if (directory) body.location = { directory };
    // v2 makes agent/model session-scoped, so creation is the natural place to
    // seed them: `POST /prompt` cannot carry either, and doing it here means a
    // brand-new session's first turn already runs on the right agent/model
    // instead of the catalog default.
    if (selection && selection.agent) body.agent = selection.agent;
    const modelRef = toV2ModelRef(selection && selection.model, selection && selection.variant);
    if (modelRef) body.model = modelRef;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Failed to create session: HTTP ${res.status} ${await res.text()}`);
    }
    const json = await res.json();
    return json.data || json;
  }
  const params = {};
  // v1 seeds its own `New session - <ISO>` title when none is given, and its
  // prompt loop names the session from that placeholder. Passing a plugin-made
  // title here would make the session look already named.
  if (title) params.title = title;
  if (directory) params.directory = directory;
  const result = await getClient().session.create(params);
  if (result.error) {
    throw new Error(`Failed to create session: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Normalize path for directory comparison (cross-platform, case-insensitive on Windows).
 *
 * Case folding is driven by the *shape of the path*, not only by the host OS: a
 * `C:/...` drive path or a `//server/share` UNC path can only come from a Windows
 * filesystem, which is case-insensitive there. Records written by a Windows host
 * (and tests that replay them) must not start matching case-sensitively just
 * because the check happens to run on Linux — e.g. in CI.
 */
export function normalizeDirForMatch(p) {
  if (!p || typeof p !== 'string') return '';
  let normalized = p.replace(/\\/g, '/');
  const isWindowsPath = /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('//');
  if (process.platform === 'win32' || isWindowsPath) {
    normalized = normalized.toLowerCase();
  }
  return normalized.replace(/\/+$/, '');
}

/**
 * Normalize a session summary so v1 and v2 consumers see the same fields.
 *
 * v2 exposes a nested `location.directory` and a `{providerID,id}` model
 * object; v1 exposes `directory` and (when present) a primitive model. The
 * host history layer should not have to unpack either shape.
 *
 * @param {object} session
 * @returns {object}
 */
function normalizeSessionSummary(session) {
  if (!session || typeof session !== 'object') return session;
  const directory = session.location?.directory || session.directory || '';
  let model = session.model;
  if (model && typeof model === 'object') {
    const providerID = typeof model.providerID === 'string' ? model.providerID : '';
    const id = typeof model.id === 'string' ? model.id : (typeof model.modelID === 'string' ? model.modelID : '');
    model = providerID && id ? `${providerID}/${id}` : (id || providerID || undefined);
  }
  const normalized = { ...session, directory };
  if (typeof model === 'string' && model) {
    normalized.model = model;
  } else {
    delete normalized.model;
  }
  return normalized;
}

/**
 * Keep only the sessions the caller asked for.
 *
 * OpenCode persists subagent sidechains as real session rows whose `parentID`
 * is non-empty. They belong to the parent transcript (the task/subagent tool
 * part), not to the user-visible history list. The opencode app applies the
 * same rule (`!session.parentID`) when it derives its root session list.
 *
 * `parentID` with a value means "the children of this parent" — the subagent
 * path uses it to discover a running child session. Without it, only roots.
 *
 * @param {object[]} sessions
 * @param {string} [parentID]
 * @returns {object[]}
 */
function selectSessionSummaries(sessions, parentID) {
  if (parentID) {
    return sessions.filter((session) => session && session.parentID === parentID);
  }
  return sessions.filter((session) => session && !session.parentID);
}

/**
 * One `/api/session` page.
 *
 * `directory` is sent as a server-side scope so the page is filled with this
 * project's sessions instead of the global newest N. The normalized filter in
 * `listSessions` remains authoritative for path spelling: some v2 builds ignore
 * the scope, and a strict build can return an empty page when the caller's
 * path differs from the stored one (Windows drive-letter case / slash).
 *
 * @param {{ directory?: string, limit?: number|string, parentID?: string }} options
 * @returns {Promise<object[]>}
 */
async function fetchV2Sessions({ directory, limit, parentID } = {}) {
  const query = new URLSearchParams();
  if (limit && Number(limit) > 0) query.set('limit', String(limit));
  if (directory) query.set('directory', directory);
  if (parentID) query.set('parentID', parentID);
  const qs = query.toString();
  const url = `${getEffectiveBaseUrl()}/api/session${qs ? `?${qs}` : ''}`;
  const res = await fetch(url, {
    headers: getAuthHeader(),
  });
  if (!res.ok) {
    throw new Error(`Failed to list sessions: HTTP ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  return Array.isArray(json.items)
    ? json.items
    : (Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []));
}

/**
 * @param {string} [directory]
 * @param {number|string} [limit]
 * @param {string} [parentID] only sessions spawned by this session
 * @returns {Promise<object[]>}
 */
export async function listSessions(directory, limit, parentID) {
  if (engineRegistry.isV2()) {
    let rawList = await fetchV2Sessions({ directory, limit, parentID });
    // A scoped query can legitimately return nothing (a brand-new project), but
    // it can also miss because the server's path spelling differs from ours.
    // Re-query unscoped only when a scope was requested and came back empty;
    // the normalized filter below still decides what belongs to the project.
    if (directory && rawList.length === 0) {
      rawList = await fetchV2Sessions({ limit, parentID });
    }

    // Align v1/v2 session objects with the unified host shape.
    const unifiedList = rawList.map(normalizeSessionSummary);

    // Robust directory filtering for Windows (case-insensitive & slash-normalized)
    const scoped = directory && typeof directory === 'string' && directory.trim()
      ? unifiedList.filter((session) => {
          const sessionDir = session && session.directory;
          return sessionDir && normalizeDirForMatch(sessionDir) === normalizeDirForMatch(directory.trim());
        })
      : unifiedList;

    return selectSessionSummaries(scoped, parentID);
  }

  const params = {};
  if (limit && Number(limit) > 0) params.limit = Number(limit);
  if (directory) params.directory = directory;
  const result = await getClient().session.list(params);
  if (result.error) {
    throw new Error(`Failed to list sessions: ${JSON.stringify(result.error)}`);
  }
  const sessions = (result.data ?? []).map(normalizeSessionSummary);
  // v1 has no parentID query parameter; select on the result instead. Same
  // contract for callers, and the host stays free of engine branches.
  return selectSessionSummaries(sessions, parentID);
}

/**
 * @param {string} id
 * @param {string} [directory]
 * @returns {Promise<object | null>}
 */
export async function getSession(id, directory) {
  if (engineRegistry.isV2()) {
    try {
      const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(id)}`;
      const res = await fetch(url, { headers: getAuthHeader() });
      if (!res.ok) return null;
      const json = await res.json();
      return json.data || json;
    } catch {
      return null;
    }
  }
  const params = { sessionID: id };
  if (directory) params.directory = directory;
  const result = await getClient().session.get(params);
  if (result.error) return null;
  return result.data;
}

/**
 * @param {string} id
 * @param {string} [directory]
 * @returns {Promise<void>}
 */
export async function deleteSession(id, directory) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: 'DELETE',
      headers: getAuthHeader(),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Failed to delete session: HTTP ${res.status} ${await res.text()}`);
    }
    return;
  }
  const params = { sessionID: id };
  if (directory) params.directory = directory;
  const result = await getClient().session.delete(params);
  if (result.error) {
    throw new Error(`Failed to delete session: ${JSON.stringify(result.error)}`);
  }
}

/**
 * @param {string} id
 * @param {string} title
 * @param {string} [directory]
 * @returns {Promise<object>}
 */
export async function updateSessionTitle(id, title, directory) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    if (!res.ok) {
      throw new Error(`Failed to update session title: HTTP ${res.status} ${await res.text()}`);
    }
    return { id, title };
  }
  const params = { sessionID: id, title };
  if (directory) params.directory = directory;
  const result = await getClient().session.update(params);
  if (result.error) {
    throw new Error(`Failed to update session title: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Ask the engine to generate a title for a session from its own history.
 *
 * <p>This is the engine's title generator, not a plugin-side rename: on v2 the
 * same `PATCH /api/session/:id { title: "" }` call is what the engine's own TUI
 * issues when the title is cleared, and the resulting name is published as
 * `session.renamed`. v2's create route does not title a session by itself, so
 * without this call a session created by the plugin stays unnamed forever and
 * the tab keeps its placeholder.</p>
 *
 * <p>v1 generates the title itself after the first turn, so this is a no-op
 * there — calling it would blank the existing title.</p>
 *
 * @param {string} id
 * @param {string} [directory]
 * @returns {Promise<boolean>} whether the engine was asked
 */
export async function generateSessionTitle(id, directory) {
  if (!engineRegistry.isV2()) return false;
  const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(id)}`;
  const headers = { ...getAuthHeader(), 'Content-Type': 'application/json' };
  if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
  const res = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ title: '' }),
  });
  if (!res.ok) {
    throw new Error(`Failed to generate session title: HTTP ${res.status} ${await res.text()}`);
  }
  return true;
}

/**
 * Prompt sent to the engine when the plugin has to fall back to engine-side
 * text generation for a title. Deliberately the same contract the engine's own
 * title generator uses: reply with the title only.
 */
const TITLE_GENERATION_PROMPT = [
  'You will receive the first message of a conversation, or for an ongoing conversation its original request and recent messages.',
  'Reply with a title for it and nothing else.',
  'Use the language of the conversation. Use sentence case, not title case.',
  'Keep it under 50 characters, do not use quotes, and do not end with punctuation.',
].join(' ');

/**
 * Ask the engine to generate a title string from the session's own context.
 *
 * @param {string} id
 * @param {string} [directory]
 * @returns {Promise<string | null>} the raw generated text
 */
export async function generateSessionTitleText(id, directory) {
  if (!engineRegistry.isV2()) return null;
  const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(id)}/generate`;
  const headers = { ...getAuthHeader(), 'Content-Type': 'application/json' };
  if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: TITLE_GENERATION_PROMPT }),
  });
  if (!res.ok) {
    throw new Error(`Failed to generate title text: HTTP ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  const text = json?.data?.text ?? json?.text ?? '';
  return typeof text === 'string' ? text : '';
}

/**
 * Turn generated text into a single title line.
 *
 * <p>Models answer with a line, but a stray quote, a markdown bullet or a
 * trailing period is common; all of it would end up on the tab and in
 * opencode's session list, so it is normalised here. Returns {@code null} when
 * nothing usable is left.</p>
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeGeneratedTitle(raw) {
  if (typeof raw !== 'string') return null;
  const firstLine = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  let cleaned = firstLine
    .replace(/^```[a-z]*/i, '')
    .replace(/```$/, '')
    .replace(/^(?:title|标题)\s*[:：]\s*/i, '')
    .replace(/^[-*•\d.\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Quotes and sentence punctuation nest ("…"。), so peel both until stable.
  const EDGE = /^["'“”‘’`]+|["'“”‘’`]+$/;
  const TRAILING = /[\s.;,，。；：:!?！？]+$/;
  for (let i = 0; i < 4; i += 1) {
    const next = cleaned.replace(EDGE, '').replace(TRAILING, '').trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  if (!cleaned) return null;
  if (isDefaultSessionTitle(cleaned)) return null;
  return cleaned.length <= 50 ? cleaned : `${cleaned.slice(0, 47)}...`;
}

/**
 * @param {string} id
 * @param {object} metadata
 * @param {string} [directory]
 * @returns {Promise<object>}
 */
export async function updateSessionMetadata(id, metadata, directory) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ metadata }),
    });
    if (!res.ok) {
      throw new Error(`Failed to update session metadata: HTTP ${res.status} ${await res.text()}`);
    }
    return { id, metadata };
  }
  const params = { sessionID: id, metadata };
  if (directory) params.directory = directory;
  const result = await getClient().session.update(params);
  if (result.error) {
    throw new Error(`Failed to update session metadata: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Toggle favorite status of a session in session.metadata.
 * @param {string} id
 * @param {boolean} [targetState]
 * @param {string} [directory]
 * @returns {Promise<{ isFavorited: boolean, favoritedAt?: number }>}
 */
export async function toggleSessionFavorite(id, targetState, directory) {
  const session = await getSession(id, directory);
  const currentMeta = (session && typeof session.metadata === 'object' && session.metadata) || {};
  const isFavorited = targetState !== undefined ? Boolean(targetState) : !Boolean(currentMeta.isFavorited);
  const favoritedAt = isFavorited
    ? (typeof currentMeta.favoritedAt === 'number' ? currentMeta.favoritedAt : Date.now())
    : undefined;

  const updatedMeta = {
    ...currentMeta,
    isFavorited,
    ...(isFavorited ? { favoritedAt } : {}),
  };
  if (!isFavorited) {
    delete updatedMeta.favoritedAt;
  }

  await updateSessionMetadata(id, updatedMeta, directory);
  return { isFavorited, favoritedAt };
}

// ── Messaging ─────────────────────────────────────────────────────────────

/**
 * Send a prompt asynchronously to a session (returns once queued; streaming
 * arrives over the SSE event stream).
 *
 * @param {string} sessionId
 * @param {string} text
 * @param {object} [options]
 * @param {{ providerID: string, modelID: string }} [options.model]
 * @param {string} [options.system]
 * @param {string} [options.agent]
 * @param {Record<string, boolean>} [options.tools]
 * @param {string} [options.directory]
 * @param {string} [options.messageID]
 * @param {Array<object>} [options.parts] - extra parts (e.g. file parts for images)
 * @returns {Promise<void>}
 */
/**
 * File parts carry whole files as `data:` URLs. Logging them raw floods stderr,
 * which the host forwards to the UI as node_log, so replace payloads with a
 * size hint before serialising.
 *
 * @param {object} params
 * @returns {object}
 */
function redactParamsForLog(params) {
  if (!params || typeof params !== 'object' || !Array.isArray(params.parts)) {
    return params;
  }
  return {
    ...params,
    parts: params.parts.map((part) => {
      if (!part || typeof part !== 'object') return part;
      if (typeof part.url === 'string') {
        return { ...part, url: `<${part.url.split(':')[0]}: ${part.url.length} chars>` };
      }
      if (typeof part.text === 'string' && part.text.length > 200) {
        return { ...part, text: `<${part.text.length} chars>` };
      }
      return part;
    }),
  };
}

/**
 * Convert the host-side model ref to the shape opencode v2 expects.
 *
 * v1 and the host speak `{ providerID, modelID }`; v2's `Model.Ref` is
 * `{ id, providerID, variant }` with `required: [id, providerID]` and
 * `additionalProperties: false`. Sending `modelID` there is rejected, so the
 * rename has to happen exactly once, here.
 *
 * Returns null when the provider is unknown — `Model.Ref` requires a provider,
 * and a bare model id cannot be resolved without one.
 */
export function toV2ModelRef(model, variant) {
  if (!model || typeof model !== 'object') return null;
  const id = model.modelID || model.id;
  const providerID = model.providerID;
  if (!id || typeof id !== 'string' || !providerID || typeof providerID !== 'string') {
    return null;
  }
  const ref = { id, providerID };
  // 'default' is the UI's "use the model default" — it must NOT be forwarded as
  // a variant, or opencode would look up a level that no model declares. Omitting
  // the field is what actually produces `variant: "default"` server-side.
  const normalized = typeof variant === 'string' ? variant.trim() : '';
  if (normalized && normalized !== 'default') ref.variant = normalized;
  return ref;
}

/**
 * Set the agent for one session (v2 only).
 *
 * v2 moved agent/model from message scope to session scope: `POST /prompt` has
 * no `agent` field, so passing one there is silently ignored. The session keeps
 * whatever it was created with until this endpoint changes it.
 *
 * Returns false on v1 (callers fall back to the prompt body) so the same call
 * site can serve both engines.
 */
export async function setSessionAgent(sessionId, agent) {
  if (!engineRegistry.isV2()) return false;
  if (!sessionId || !agent || typeof agent !== 'string' || !agent.trim()) return false;
  const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/agent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: agent.trim() }),
  });
  if (!res.ok) {
    throw new Error(`Set session agent failed: HTTP ${res.status} ${await res.text()}`);
  }
  return true;
}

/**
 * Set the model (and its reasoning variant) for one session (v2 only).
 *
 * `variant` rides on `Model.Ref` — v2 has no separate reasoning-effort channel,
 * so this is the only place `high` / `medium` can be expressed.
 */
export async function setSessionModel(sessionId, modelRef) {
  if (!engineRegistry.isV2()) return false;
  if (!sessionId || !modelRef || typeof modelRef !== 'object') return false;
  if (!modelRef.id || !modelRef.providerID) return false;
  const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/model`;

  const post = (payload) => fetch(url, {
    method: 'POST',
    headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: payload }),
  });

  const res = await post(modelRef);
  if (res.ok) return true;

  const errText = await res.text();
  // A model may not offer the requested reasoning variant (`low`/`high`/`max`
  // come from each model's own catalog entry; several models have none at all).
  // Dropping the variant still honours the user's *model* choice, whereas
  // failing the whole request blocks the turn. Only retry for that specific
  // rejection — any other error must surface unchanged.
  if (modelRef.variant && /variant/i.test(errText)) {
    const retry = await post({ id: modelRef.id, providerID: modelRef.providerID });
    if (retry.ok) return true;
    throw new Error(`Set session model failed: HTTP ${retry.status} ${await retry.text()}`);
  }
  throw new Error(`Set session model failed: HTTP ${res.status} ${errText}`);
}

export async function promptAsync(sessionId, text, options = {}) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/prompt`;
    // v2's prompt body accepts only {id, text, files, agents, skills, metadata,
    // delivery, resume}. `agent`, `model`, `system` and `tools` are NOT part of
    // it — v1 accepted them there, which is why this file used to forward them
    // and why v2 silently ran every turn on the session's old agent/model.
    // Session selection is applied separately via setSessionAgent/setSessionModel.
    const body = {
      text,
    };
    // Supplying the user message id makes the prompt's identity known before
    // the first SSE event arrives. Without it every assistant delta would have
    // to wait for the prompt response to learn which user turn it belongs to.
    if (typeof options.messageID === 'string' && options.messageID) {
      body.id = options.messageID;
    }

    const files = [];
    const sourceParts = Array.isArray(options.parts) ? options.parts : [];
    for (const part of sourceParts) {
      if (!part || typeof part !== 'object') continue;
      const uri = part.url || part.uri || part.data;
      if (uri) {
        files.push({
          uri,
          name: part.filename || part.name || 'attachment',
        });
      }
    }
    if (Array.isArray(options.files)) {
      for (const f of options.files) {
        if (!f || typeof f !== 'object') continue;
        const uri = f.uri || f.url;
        if (uri) {
          files.push({
            uri,
            name: f.name || f.filename || 'attachment',
          });
        }
      }
    }
    if (files.length > 0) {
      body.files = files;
    }

    console.error('[opencode-sdk-client:v2] promptAsync:', JSON.stringify(redactParamsForLog(body)));
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Prompt failed: HTTP ${res.status} ${errText}`);
    }
    const json = await res.json().catch(() => ({}));
    return json?.data || json || {};
  }

  const params = {
    sessionID: sessionId,
    parts: [{ type: 'text', text }],
  };
  if (options.messageID) params.messageID = options.messageID;
  if (options.model) params.model = options.model;
  if (options.variant) params.variant = options.variant;
  if (options.system) params.system = options.system;
  if (options.agent) params.agent = options.agent;
  if (options.tools) params.tools = options.tools;
  if (options.directory) params.directory = options.directory;
  if (Array.isArray(options.parts) && options.parts.length > 0) {
    params.parts = [...params.parts, ...options.parts];
  }

  console.error('[opencode-sdk-client] promptAsync:', JSON.stringify(redactParamsForLog(params)));
  const result = await getClient().session.promptAsync(params);
  if (result.error) {
    throw new Error(`Prompt failed: ${JSON.stringify(result.error)}`);
  }
}

/**
 * Run a shell command in the session context (opencode `!` semantics).
 * The server executes the command, records it as a bash tool part, and
 * streams an AI reply over SSE (same as promptAsync).
 *
 * @param {string} sessionId
 * @param {string} command - shell command WITHOUT the leading `!`
 * @param {object} [options]
 * @param {{ providerID: string, modelID: string }} [options.model]
 * @param {string} [options.agent]
 * @param {string} [options.directory]
 * @returns {Promise<void>}
 */
export async function shellAsync(sessionId, command, options = {}) {
  const agent = (typeof options.agent === 'string' && options.agent.trim())
    ? options.agent.trim()
    : 'build';

  const baseUrl = getEffectiveBaseUrl();

  // OpenCode REST API routing (verified against the server's /openapi.json):
  // every route is served under the /api prefix — /api/session/{id}/shell.
  // The bare /session/{id}/shell form is NOT a route; it hits the web UI's SPA
  // fallback (200 + text/html).
  //
  // Order is deliberately independent of the engine mode: v1 already used the
  // /api form first (and kept the bare form as a fallback), so keeping that
  // order for both engines changes nothing for v1 and fixes the v2 primary,
  // which used to spend its first request on a route that only ever returned
  // the SPA HTML.
  const prefixlessUrl = `${baseUrl}/session/${encodeURIComponent(sessionId)}/shell`;
  const primaryUrl = `${baseUrl}/api/session/${encodeURIComponent(sessionId)}/shell`;
  const fallbackUrl = prefixlessUrl;

  // v2's shell body accepts exactly {id?, command}; the session already owns
  // the agent/model/directory, so forwarding those fields is rejected by
  // strict servers. v1 keeps its older shape.
  const body = engineRegistry.isV2()
    ? { command }
    : { command, agent };
  if (engineRegistry.isV2()) {
    if (typeof options.id === 'string' && options.id) body.id = options.id;
  } else {
    if (options.model) body.model = options.model;
    if (options.directory) body.directory = options.directory;
  }

  const tryRequest = async (url) => {
    return await fetch(url, {
      method: 'POST',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  };

  let res = await tryRequest(primaryUrl);
  const contentType = res.headers.get('content-type') || '';

  // If 404 Not Found, 405 Method Not Allowed, or received HTML fallback (SPA route fallback), retry fallback URL
  if (!res.ok || contentType.includes('text/html')) {
    console.warn(`[opencode-sdk-client] shellAsync primary url (${primaryUrl}) status=${res.status}, retrying fallback url (${fallbackUrl})`);
    try {
      const fallbackRes = await tryRequest(fallbackUrl);
      const fbContentType = fallbackRes.headers.get('content-type') || '';
      if (fallbackRes.ok && !fbContentType.includes('text/html')) {
        return;
      }
      if (fallbackRes.ok && fbContentType.includes('text/html')) {
        throw new Error(`Shell endpoint returned HTML (SPA fallback) on both primary and fallback routes`);
      }
      throw new Error(`Shell failed: HTTP ${fallbackRes.status} ${await fallbackRes.text()}`);
    } catch (fbErr) {
      if (res.ok && contentType.includes('text/html')) {
        throw new Error(`Shell endpoint not found on OpenCode server: ${fbErr.message}`);
      }
      throw new Error(`Shell failed: HTTP ${res.status} ${await res.text()}`);
    }
  }
}

/**
 * @param {string} sessionId
 * @param {string} command
 * @param {object} [options]
 * @param {string} [options.model]
 * @param {string} [options.agent]
 * @param {string} [options.directory]
 * @param {string} [options.messageID]
 * @param {string} [options.arguments]
 * @returns {Promise<object>}
 */
export async function sendCommand(sessionId, command, options = {}) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/command`;
    const body = {
      name: command,
      text: options.arguments ?? '',
    };
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Command failed: HTTP ${res.status} ${await res.text()}`);
    }
    const json = await res.json().catch(() => ({}));
    return json?.data || json;
  }

  const params = {
    sessionID: sessionId,
    command,
    arguments: options.arguments ?? '',
  };
  if (options.messageID) params.messageID = options.messageID;
  if (options.model) params.model = options.model;
  if (options.agent) params.agent = options.agent;
  if (options.variant) params.variant = options.variant;
  if (options.directory) params.directory = options.directory;
  if (Array.isArray(options.parts) && options.parts.length > 0) params.parts = options.parts;

  console.error('[opencode-sdk-client] sendCommand:', JSON.stringify(redactParamsForLog(params)));
  const result = await getClient().session.command(params);
  if (result.error) {
    throw new Error(`Command failed: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Abort an active session turn.
 * @param {string} sessionId
 * @param {string} [directory]
 * @returns {Promise<void>}
 */
export async function abort(sessionId, directory) {
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/interrupt`;
    await fetch(url, {
      method: 'POST',
      headers: getAuthHeader(),
    }).catch(() => {});
    return;
  }

  const params = { sessionID: sessionId };
  if (directory) params.directory = directory;
  const result = await getClient().session.abort(params);
  if (result.error) {
    throw new Error(`Abort failed: ${JSON.stringify(result.error)}`);
  }
}

// ── Session share / revert / fork ─────────────────────────────────────────

/**
 * Summarize a session to reduce context size (opencode `/compact` semantics).
 *
 * 服务端 summarize 端点要求请求体 `{ providerID, modelID }`（缺省时返回
 * BadRequest "Expected object, got undefined"），因此这里必须先解析出会话
 * 实际使用的模型（见 resolveSummarizeModel）。
 *
 * @param {string} sessionId
 * @param {string} [directory]
 * @param {string} [model] host UI 选择的模型（"provider/model"，缺省表示用 opencode 默认）
 * @returns {Promise<void>}
 */
export async function summarizeSession(sessionId, directory, model) {
  // Mark first: the engine starts the compaction before this call returns, and
  // its SSE payloads cannot say whether the trigger was the user or the context
  // window. Everything below runs under that mark until ended/failed clears it.
  markManualCompaction(sessionId);
  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/compact`;
    const waitPromise = registerPendingCompaction(sessionId, 60000);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
    } catch (err) {
      resolvePendingCompaction(sessionId, false, err?.message || String(err));
      clearManualCompaction(sessionId);
      throw err;
    }
    if (!res.ok) {
      const errText = await res.text();
      resolvePendingCompaction(sessionId, false, `HTTP ${res.status}: ${errText}`);
      clearManualCompaction(sessionId);
      throw new Error(`Summarize failed: HTTP ${res.status} ${errText}`);
    }
    try {
      await waitPromise;
    } catch (err) {
      // A timeout or a failure the SSE stream never reported: the mark must not
      // outlive the request.
      clearManualCompaction(sessionId);
      throw err;
    }
    clearManualCompaction(sessionId);
    return;
  }

  const resolved = await resolveSummarizeModel(model, sessionId, directory);
  console.error(`[summarize] model resolved: ${resolved ? `${resolved.providerID}/${resolved.modelID}` : 'FAILED (null)'}`);
  if (!resolved) {
    clearManualCompaction(sessionId);
    throw new Error('Summarize failed: cannot resolve model for session');
  }
  const params = { sessionID: sessionId };
  if (directory) params.directory = directory;
  // v2 flat 参数格式：providerID/modelID 由 SDK 归入请求体 body。
  params.providerID = resolved.providerID;
  params.modelID = resolved.modelID;
  console.error(`[summarize] POST /session/${sessionId}/summarize — waiting for LLM completion...`);
  const startedAt = Date.now();
  // Register before the request: the terminal event can race the HTTP response.
  // No timeout yet — the v1 request itself may legitimately run for a long time.
  const waitPromise = registerPendingCompaction(sessionId, 0);
  waitPromise.catch(() => {});
  try {
    let result;
    try {
      result = await getClient().session.summarize(params);
    } catch (err) {
      resolvePendingCompaction(sessionId, false, err?.message || String(err));
      throw err;
    }
    console.error(`[summarize] HTTP returned after ${Date.now() - startedAt}ms, error=${result.error ? JSON.stringify(result.error) : 'none'}`);
    if (result.error) {
      const error = JSON.stringify(result.error);
      resolvePendingCompaction(sessionId, false, error);
      throw new Error(`Summarize failed: ${error}`);
    }
    // The HTTP call is done; from here the only thing left is the terminal
    // marker. Now the v2 terminal budget applies.
    armPendingCompactionTimeout(sessionId, 60000);
    await waitPromise;
  } finally {
    // The daemon reads and clears this mark at the terminal event. Clearing it
    // here only removes it after that event (or after a local failure).
    clearManualCompaction(sessionId);
  }
}

/**
 * Resolve the model to summarize with, in priority order:
 *   1. host UI 选择（"provider/model" 字符串）；
 *   2. 会话运行时记录的模型（opencode 权威来源，session.model = { providerID, id }）；
 *   3. 最后一条 assistant 消息实际使用的模型。
 * 全部缺失（理论上仅空会话）时返回 null，由调用方报错。
 *
 * @param {string|undefined} model
 * @param {string} sessionId
 * @param {string} [directory]
 * @returns {Promise<{ providerID: string, modelID: string } | null>}
 */
async function resolveSummarizeModel(model, sessionId, directory) {
  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (trimmed) {
      const slash = trimmed.indexOf('/');
      if (slash > 0 && slash < trimmed.length - 1) {
        return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) };
      }
    }
  }

  const session = await getSession(sessionId, directory);
  const sessionProviderID = typeof session?.model?.providerID === 'string' ? session.model.providerID.trim() : '';
  const sessionModelID = typeof session?.model?.id === 'string' ? session.model.id.trim() : '';
  if (sessionProviderID && sessionModelID) {
    return { providerID: sessionProviderID, modelID: sessionModelID };
  }

  // 兜底来源：拿不到就是「没有可参考的模型」，由调用方报错，不该因此中断 summarize。
  const messages = await listMessages(sessionId, directory, { tolerateError: true });
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info;
    if (
      info?.role === 'assistant'
      && typeof info.providerID === 'string' && info.providerID
      && typeof info.modelID === 'string' && info.modelID
    ) {
      return { providerID: info.providerID, modelID: info.modelID };
    }
  }
  return null;
}

/**
 * Create a shareable link for a session.
 * @param {string} sessionId
 * @param {string} [directory]
 * @returns {Promise<object | null>} `{ url, ... }` on success
 */
export async function shareSession(sessionId, directory) {
  if (engineRegistry.isV2()) {
    // The v2 SDK in some installs still points at the legacy `/session/{id}/share`
    // route, which the v2 server answers with 405. The v2 REST route is
    // `/api/session/{id}/share`; use it directly like revert/fork do.
    const headers = { ...getAuthHeader(), 'Content-Type': 'application/json' };
    if (directory) {
      headers['x-opencode-directory'] = encodeURIComponent(directory);
    }
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    let res = await fetch(
      `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/share${query}`,
      { method: 'POST', headers },
    );
    if (!res.ok && res.status === 404) {
      // Alternate v2 build that mounts the share route without the `/api` prefix.
      res = await fetch(
        `${getEffectiveBaseUrl()}/session/${encodeURIComponent(sessionId)}/share${query}`,
        { method: 'POST', headers },
      );
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Share failed: HTTP ${res.status}${errText ? ` - ${errText}` : ''}`);
    }
    const text = await res.text().catch(() => '');
    try {
      const json = JSON.parse(text);
      // The route returns the updated session (`{ share: { url } }`); some
      // builds wrap it in `{ data }`.
      return json?.data || json;
    } catch {
      return { url: text };
    }
  }

  const params = { sessionID: sessionId };
  if (directory) params.directory = directory;
  console.error(`[DEBUG][ShareSession] request sessionID=${sessionId} directory=${directory ?? '-'}`);
  const result = await getClient().session.share(params);
  console.error(`[DEBUG][ShareSession] result.error=${JSON.stringify(result.error ?? null)} data=${JSON.stringify(result.data ?? null)}`);
  if (result.error) {
    throw new Error(`Share failed: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Remove the shareable link for a session.
 * @param {string} sessionId
 * @param {string} [directory]
 * @returns {Promise<void>}
 */
export async function unshareSession(sessionId, directory) {
  if (engineRegistry.isV2()) {
    const headers = { ...getAuthHeader() };
    if (directory) {
      headers['x-opencode-directory'] = encodeURIComponent(directory);
    }
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    let res = await fetch(
      `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/share${query}`,
      { method: 'DELETE', headers },
    );
    if (!res.ok && res.status === 404) {
      res = await fetch(
        `${getEffectiveBaseUrl()}/session/${encodeURIComponent(sessionId)}/share${query}`,
        { method: 'DELETE', headers },
      );
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Unshare failed: HTTP ${res.status}${errText ? ` - ${errText}` : ''}`);
    }
    return;
  }

  const params = { sessionID: sessionId };
  if (directory) params.directory = directory;
  const result = await getClient().session.unshare(params);
  if (result.error) {
    throw new Error(`Unshare failed: ${JSON.stringify(result.error)}`);
  }
}

/**
 * Revert the session to the state before a given message.
 * @param {string} sessionId
 * @param {string} messageID
 * @param {string} [directory]
 * @returns {Promise<object | null>} updated session
 */
export async function revertSession(sessionId, messageID, directory) {
  if (engineRegistry.isV2()) {
    const headers = { ...getAuthHeader(), 'Content-Type': 'application/json' };
    if (directory) {
      headers['x-opencode-directory'] = encodeURIComponent(directory);
    }
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    const stageUrl = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/revert/stage${query}`;
    let res = await fetch(stageUrl, {
      method: 'POST',
      headers,
      // v2 keeps the message pointer and the file snapshot separate: without
      // `files: true` the revert only marks "void from here on" and the edited
      // files stay on disk until something else applies the snapshot.
      body: JSON.stringify(messageID ? { messageID, files: true } : {}),
    });
    if (!res.ok && res.status === 404) {
      const fallbackUrl = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/revert${query}`;
      res = await fetch(fallbackUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(messageID ? { messageID } : {}),
      });
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Revert failed: HTTP ${res.status}${errText ? ` - ${errText}` : ''}`);
    }
    const json = await res.json().catch(() => ({}));
    return json?.data || json;
  }

  const params = { sessionID: sessionId, messageID };
  if (directory) params.directory = directory;
  console.error(`[DEBUG][RevertSession] request sessionID=${sessionId} messageID=${messageID}`);
  const result = await getClient().session.revert(params);
  console.error(`[DEBUG][RevertSession] result.error=${JSON.stringify(result.error ?? null)}`);
  if (result.error) {
    throw new Error(`Revert failed: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Commit a staged v2 revert. The commit is what actually deletes the messages
 * from the revert boundary onward; v1 does the same cleanup implicitly when the
 * next prompt starts, so this is a v2-only concern.
 *
 * @param {string} sessionId
 * @param {string} [directory]
 * @returns {Promise<boolean>} true when a staged revert was committed
 */
export async function commitRevertSession(sessionId, directory) {
  if (!engineRegistry.isV2()) {
    return false;
  }
  const headers = { ...getAuthHeader() };
  if (directory) {
    headers['x-opencode-directory'] = encodeURIComponent(directory);
  }
  const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
  const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/revert/commit${query}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
  });
  if (res.status === 204) {
    return true;
  }
  // No staged revert is a no-op, not an error: every prompt goes through this
  // path, and most of them have nothing to commit.
  if (res.status === 400 || res.status === 404) {
    return false;
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Commit revert failed: HTTP ${res.status}${errText ? ` - ${errText}` : ''}`);
  }
  return true;
}

/**
 * Restore all previously reverted messages in a session.
 * @param {string} sessionId
 * @param {string} [directory]
 * @returns {Promise<object | null>} updated session
 */
export async function unrevertSession(sessionId, directory) {
  if (engineRegistry.isV2()) {
    const headers = { ...getAuthHeader(), 'Content-Type': 'application/json' };
    if (directory) {
      headers['x-opencode-directory'] = encodeURIComponent(directory);
    }
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    // Primary: OpenCode v2 REST endpoint is DELETE /api/session/{id}/revert
    const deleteUrl = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/revert${query}`;
    let res = await fetch(deleteUrl, {
      method: 'DELETE',
      headers,
    });
    // Fallback: in case an older or alternate v2 build uses POST /revert/clear or /unrevert
    if (!res.ok && res.status === 404) {
      const clearUrl = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/revert/clear${query}`;
      res = await fetch(clearUrl, {
        method: 'POST',
        headers,
      });
    }
    if (!res.ok && res.status === 404) {
      const fallbackUrl = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/unrevert${query}`;
      res = await fetch(fallbackUrl, {
        method: 'POST',
        headers,
      });
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Unrevert failed: HTTP ${res.status}${errText ? ` - ${errText}` : ''}`);
    }
    const text = await res.text().catch(() => '');
    try {
      const json = JSON.parse(text);
      return json?.data || json;
    } catch {
      return { success: true };
    }
  }

  const params = { sessionID: sessionId };
  if (directory) params.directory = directory;
  console.error(`[DEBUG][UnrevertSession] request sessionID=${sessionId}`);
  const result = await getClient().session.unrevert(params);
  console.error(`[DEBUG][UnrevertSession] result.error=${JSON.stringify(result.error ?? null)}`);
  if (result.error) {
    throw new Error(`Unrevert failed: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

/**
 * Fork a session at an optional message point. Returns the new session.
 * @param {string} sessionId
 * @param {string} [messageID]
 * @param {string} [directory]
 * @returns {Promise<object | null>} the forked session (with `id`)
 */
export async function forkSession(sessionId, messageID, directory) {
  if (engineRegistry.isV2()) {
    const headers = { ...getAuthHeader(), 'Content-Type': 'application/json' };
    if (directory) {
      headers['x-opencode-directory'] = encodeURIComponent(directory);
    }
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/fork${query}`;
    const body = {};
    if (messageID) {
      body.before = messageID;
    }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Fork failed: HTTP ${res.status}${errText ? ` - ${errText}` : ''}`);
    }
    const json = await res.json();
    return json.data || json;
  }

  const params = { sessionID: sessionId };
  if (messageID) params.messageID = messageID;
  if (directory) params.directory = directory;
  console.error(`[DEBUG][ForkSession] request sessionID=${sessionId} messageID=${messageID ?? '-'}`);
  const result = await getClient().session.fork(params);
  console.error(`[DEBUG][ForkSession] result.error=${JSON.stringify(result.error ?? null)} data.id=${result.data?.id ?? '-'}`);
  if (result.error) {
    throw new Error(`Fork failed: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

// ── SSE Events (real-time streaming) ──────────────────────────────────────

/**
 * Subscribe to the opencode SSE event stream.
 * Returns an async iterable of parsed events. Pass `signal` to close it.
 *
 * @param {string} [directory]
 * @param {AbortSignal} [signal]
 * @returns {Promise<AsyncIterable<object>>}
 */
export async function subscribeEvents(directory, signal) {
  if (engineRegistry.isV2()) {
    const baseUrl = getEffectiveBaseUrl();
    const pwd = serveManager.getServerPassword();
    return subscribeEventsV2(baseUrl, pwd, directory, signal);
  }

  const params = {};
  if (directory) params.directory = directory;
  const options = {};
  if (signal) options.signal = signal;
  const { stream } = await getClient().event.subscribe(params, options);
  return stream;
}

// ── Config ────────────────────────────────────────────────────────────────

/**
 * @param {string} [directory]
 * @returns {Promise<object[]>} provider list, each with `.models` keyed by model id
 */
export async function getProviders(directory) {
  if (engineRegistry.isV2()) {
    try {
      const baseUrl = getEffectiveBaseUrl();
      const [provRes, modRes] = await Promise.all([
        fetch(`${baseUrl}/api/provider`, { headers: getAuthHeader() }),
        fetch(`${baseUrl}/api/model`, { headers: getAuthHeader() }),
      ]);
      const provJson = provRes.ok ? await provRes.json() : {};
      const modJson = modRes.ok ? await modRes.json() : {};
      const provList = Array.isArray(provJson.data) ? provJson.data : (Array.isArray(provJson) ? provJson : []);
      const modList = Array.isArray(modJson.data) ? modJson.data : (Array.isArray(modJson) ? modJson : []);

      const providersMap = new Map();
      for (const p of provList) {
        if (p?.id) {
          providersMap.set(p.id, {
            id: p.id,
            name: p.name || p.id,
            models: {},
            options: p.options || {},
            _isPublicKey: p.options?.apiKey === 'public',
          });
        }
      }

      for (const m of modList) {
        const provId = m.providerID || 'opencode';
        if (!providersMap.has(provId)) {
          providersMap.set(provId, {
            id: provId,
            name: provId,
            models: {},
            _isPublicKey: m.settings?.apiKey === 'public',
          });
        }
        const providerObj = providersMap.get(provId);
        const mId = m.modelID || m.id;
        const variantsMap = {};
        if (Array.isArray(m.variants)) {
          for (const v of m.variants) {
            if (v && v.id) variantsMap[v.id] = v.settings || {};
          }
        }
        providerObj.models[mId] = {
          id: mId,
          name: m.name || mId,
          variants: variantsMap,
          ...(m.limit ? { limit: m.limit } : {}),
        };
      }

      return Array.from(providersMap.values());
    } catch (e) {
      console.error('[getProviders:v2] failed:', e);
      return [];
    }
  }

  const params = {};
  if (directory) params.directory = directory;
  const result = await getClient().config.providers(params);
  if (result.error) return [];
  const data = result.data;
  const providers = data?.providers ?? [];
  // Attach default-model map (per provider) for convenience.
  const defaults = data?.defaults ?? data?.default;
  for (const p of providers) {
    if (defaults) p._defaults = defaults;
    const opts = p?.options;
    p._isPublicKey = opts?.apiKey === 'public';
  }
  return providers;
}

/**
 * @param {string} [directory]
 * @returns {Promise<object[]>} agent list
 */
export async function getAgents(directory) {
  if (engineRegistry.isV2()) {
    try {
      const url = `${getEffectiveBaseUrl()}/api/agent`;
      // v2 resolves project-level agents from the directory header; without it
      // the engine answers for its own cwd and project `.opencode/agent/*.md`
      // never shows up in the list.
      const headers = getAuthHeader();
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const res = await fetch(url, { headers });
      if (!res.ok) return [];
      const json = await res.json();
      return Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);
    } catch {
      return [];
    }
  }

  const params = {};
  if (directory) params.directory = directory;
  const result = await getClient().app.agents(params);
  if (result.error) return [];
  return result.data ?? [];
}

/**
 * @param {string} [directory]
 * @returns {Promise<object[]>} command list
 */
export async function getCommands(directory) {
  if (engineRegistry.isV2()) {
    try {
      const url = `${getEffectiveBaseUrl()}/api/command`;
      const headers = getAuthHeader();
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const res = await fetch(url, { headers });
      if (!res.ok) return [];
      const json = await res.json();
      return Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);
    } catch {
      return [];
    }
  }

  try {
    const params = {};
    if (directory) params.directory = directory;
    const result = await getClient().command.list(params);
    if (result.error) return [];
    return result.data ?? [];
  } catch {
    return [];
  }
}

// ── Permissions & Questions ───────────────────────────────────────────────

/**
 * Reply to a pending v2 permission request. The generated v2 client maps flat
 * params via path/body spec keys: `requestID` lives in the path, `reply` in the
 * body (PermissionV2Reply = "once" | "always" | "reject").
 *
 * @param {string} sessionId
 * @param {string} permissionID - the request id from `permission.*.asked` `data.id`
 * @param {'once' | 'always' | 'reject'} reply
 * @param {string} [message]
 * @returns {Promise<void>}
 */
export async function replyPermission(sessionId, permissionID, reply, message, directory) {
  if (engineRegistry.isV2() && sessionId) {
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionID)}/reply`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: reply, message: message || null }),
    });
    if (!res.ok) {
      throw new Error(`replyPermission failed (${permissionID}): HTTP ${res.status}`);
    }
    console.error('[DEBUG][OpenCodeDaemon:v2] permission replied ok:', permissionID, '→', reply);
    return;
  }

  const client = getClient();
  const params = { requestID: permissionID, reply };
  if (message) params.message = message;
  if (directory) params.directory = directory;
  const result = await client.permission.reply(params);
  if (result.error) {
    throw new Error(`replyPermission failed (${permissionID}): ${summarizeError(result.error)}`);
  }
  console.error('[DEBUG][OpenCodeDaemon] permission replied ok:', permissionID, '→', reply);
}

/**
 * Reply to a pending question request. `answers` is an ordered array (one
 * element per `data.questions` entry) of selected label arrays
 * (QuestionAnswer = string[]), or a key-value object for v2 forms.
 *
 * @param {string} sessionId
 * @param {string} questionID - the request id from `question.*.asked` / `form.*.asked`
 * @param {string[][] | object} answers
 * @param {string} [directory] - project directory for server-side scoping
 * @returns {Promise<void>}
 */
export async function replyQuestion(sessionId, questionID, answers, directory) {
  const effectiveBaseUrl = getEffectiveBaseUrl();

  // 1. Direct Form API for v2 (OpenCode 2.0.27+ OpenAPI: session.form.reply)
  if (engineRegistry.isV2() && sessionId) {
    let targetForm = null;
    let formID = questionID;
    if (!questionID.startsWith('frm_')) {
      try {
        const formListUrl = `${effectiveBaseUrl}/api/session/${encodeURIComponent(sessionId)}/form`;
        const listRes = await fetch(formListUrl, { headers: getAuthHeader() });
        if (listRes.ok) {
          const formsJson = await listRes.json();
          const forms = Array.isArray(formsJson.items)
            ? formsJson.items
            : (Array.isArray(formsJson.data) ? formsJson.data : (Array.isArray(formsJson) ? formsJson : []));
          targetForm = forms.find(f =>
            f.id === questionID ||
            f.metadata?.tool?.id === questionID ||
            f.metadata?.tool?.callID === questionID ||
            f.metadata?.callID === questionID
          );
          if (targetForm?.id) {
            formID = targetForm.id;
          }
        }
      } catch (err) {
        console.warn(`[sdk:v2] list forms failed:`, err?.message || err);
      }
    }

    let answerObj = {};
    if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
      if (targetForm && Array.isArray(targetForm.fields)) {
        targetForm.fields.forEach((field, idx) => {
          const val = answers[field.key] ?? answers[field.label] ?? answers[field.title] ?? answers[field.name] ?? answers[String(idx)];
          if (val !== undefined) {
            answerObj[field.key] = Array.isArray(val) && !field.multiple && !field.multiSelect && val.length === 1 ? val[0] : val;
          }
        });
      }
      for (const [k, v] of Object.entries(answers)) {
        if (answerObj[k] === undefined) {
          answerObj[k] = v;
        }
      }
    } else if (Array.isArray(answers)) {
      answers.forEach((val, idx) => {
        let fieldKey = `q${idx}`;
        let isMulti = false;
        if (targetForm && Array.isArray(targetForm.fields) && targetForm.fields[idx]) {
          const f = targetForm.fields[idx];
          fieldKey = f.key || `q${idx}`;
          isMulti = f.type === 'multiselect' || Boolean(f.multiple || f.multiSelect);
        }
        const unwrapped = Array.isArray(val) && !isMulti && val.length === 1 ? val[0] : val;
        answerObj[fieldKey] = unwrapped;
      });
    }

    try {
      const formReplyUrl = `${effectiveBaseUrl}/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formID)}/reply`;
      console.log(`[sdk:v2] session.form.reply url=${formReplyUrl} body=`, JSON.stringify({ answer: answerObj }));
      const formRes = await fetch(formReplyUrl, {
        method: 'POST',
        headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: answerObj }),
      });
      if (formRes.ok) {
        console.error('[DEBUG][OpenCodeDaemon:v2] question form replied ok:', formID);
        return;
      }
      const errText = await formRes.text();
      console.warn(`[sdk:v2] form reply endpoint returned HTTP ${formRes.status}: ${errText}`);
    } catch (err) {
      console.warn(`[sdk:v2] form reply fetch failed:`, err?.message || err);
    }
  }

  const client = getClient();
  const formattedAnswers = Array.isArray(answers) ? answers : [];

  // 2. Try standard SDK session-scoped method (compatible with both v1 and v2)
  if (sessionId && client.session?.question?.reply) {
    try {
      console.log(`[sdk] session.question.reply sessionID=${sessionId} requestID=${questionID}`);
      const result = await client.session.question.reply({
        sessionID: sessionId,
        requestID: questionID,
        questionV2Reply: { answers: formattedAnswers },
        directory,
      });
      console.log(`[sdk] session.question.reply result=${JSON.stringify(result).substring(0, 500)}`);
      if (!result.error) {
        console.log(`[sdk] replyQuestion OK (session scope) questionID=${questionID}`);
        return;
      }
      console.warn(`[sdk] session.question.reply returned error, trying legacy fallback: ${summarizeError(result.error)}`);
    } catch (err) {
      console.warn(`[sdk] session.question.reply exception, trying legacy fallback:`, err?.message || err);
    }
  }

  // 3. Legacy SDK fallback (v1)
  const params = {
    requestID: questionID,
    answers: formattedAnswers,
  };
  if (directory) params.directory = directory;
  console.log(`[sdk] legacy replyQuestion params=${JSON.stringify({ requestID: questionID, directory })}`);
  const result = await client.question.reply(params);
  console.log(`[sdk] legacy replyQuestion result=${JSON.stringify(result).substring(0, 500)}`);
  if (result.error) {
    throw new Error(`replyQuestion failed (${questionID}): ${summarizeError(result.error)}`);
  }
  console.log(`[sdk] replyQuestion OK (legacy scope) questionID=${questionID}`);
}

/**
 * @param {string} sessionId
 * @param {string} questionID
 * @param {string} [directory]
 * @returns {Promise<void>}
 */
export async function rejectQuestion(sessionId, questionID, directory) {
  const effectiveBaseUrl = getEffectiveBaseUrl();

  // 1. Direct Form API for v2 (OpenCode 2.0.27+ OpenAPI: session.form.cancel)
  if (engineRegistry.isV2() && sessionId) {
    let formID = questionID;
    if (!questionID.startsWith('frm_')) {
      try {
        const formListUrl = `${effectiveBaseUrl}/api/session/${encodeURIComponent(sessionId)}/form`;
        const listRes = await fetch(formListUrl, { headers: getAuthHeader() });
        if (listRes.ok) {
          const formsJson = await listRes.json();
          const forms = Array.isArray(formsJson.items)
            ? formsJson.items
            : (Array.isArray(formsJson.data) ? formsJson.data : (Array.isArray(formsJson) ? formsJson : []));
          const targetForm = forms.find(f =>
            f.id === questionID ||
            f.metadata?.tool?.id === questionID ||
            f.metadata?.tool?.callID === questionID ||
            f.metadata?.callID === questionID
          );
          if (targetForm?.id) {
            formID = targetForm.id;
          }
        }
      } catch (err) {
        console.warn(`[sdk:v2] list forms failed:`, err?.message || err);
      }
    }

    try {
      const rejectUrl = `${effectiveBaseUrl}/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formID)}`;
      const res = await fetch(rejectUrl, {
        method: 'DELETE',
        headers: getAuthHeader(),
      });
      if (res.ok || res.status === 404) {
        console.error('[DEBUG][OpenCodeDaemon:v2] question form rejected ok:', formID);
        return;
      }
      console.warn(`[sdk:v2] form cancel endpoint returned HTTP ${res.status}: ${await res.text()}`);
    } catch (err) {
      console.warn(`[sdk:v2] form cancel fetch failed:`, err?.message || err);
    }
  }

  const client = getClient();
  if (sessionId && client.session?.question?.reject) {
    try {
      console.log(`[sdk] session.question.reject sessionID=${sessionId} requestID=${questionID}`);
      const result = await client.session.question.reject({
        sessionID: sessionId,
        requestID: questionID,
        directory,
      });
      if (!result.error) {
        console.error('[DEBUG][OpenCodeDaemon] question rejected ok (session scope):', questionID);
        return;
      }
      console.warn(`[sdk] session.question.reject returned error, falling back to legacy: ${summarizeError(result.error)}`);
    } catch (err) {
      console.warn(`[sdk] session.question.reject exception:`, err?.message || err);
    }
  }

  const params = { requestID: questionID };
  if (directory) params.directory = directory;
  const result = await client.question.reject(params);
  if (result.error) {
    throw new Error(`rejectQuestion failed (${questionID}): ${summarizeError(result.error)}`);
  }
  console.error('[DEBUG][OpenCodeDaemon] question rejected ok (legacy scope):', questionID);
}

/**
 * Compact, log-safe summary of a HeyApi/HTTP error object for error messages.
 * @param {unknown} error
 * @returns {string}
 */
function summarizeError(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  const err = error;
  const status = err.status ?? err.response?.status;
  const body = err.detail ?? err.body ?? err.message ?? err.error;
  let bodyText = '';
  if (body != null) {
    try { bodyText = typeof body === 'string' ? body : JSON.stringify(body); } catch { bodyText = String(body); }
  }
  return `${status ? `HTTP ${status}` : 'error'}${bodyText ? `: ${String(bodyText).slice(0, 300)}` : ''}`;
}

// ── Messages ──────────────────────────────────────────────────────────────

/**
 * List a session's messages.
 *
 * 失败必须**可见**：过去这里 `if (result.error) return []`，把「查询失败」和
 * 「这个会话确实没有消息」压成同一个结果。宿主因此无法区分两者，只能把
 * 冷启动/服务端未就绪时的失败当成空会话展示（打开标签页得到一片空白，
 * 且没有任何错误提示）。现在默认抛出，由调用方决定是重试还是容忍。
 *
 * @param {string} sessionId
 * @param {string} [directory]
 * @param {{ tolerateError?: boolean }} [options] 容忍失败时返回 `[]`（供
 *   「拿不到就退回默认值」的调用方使用，例如 summarize 的模型兜底、
 *   回合结束时的最终消息抓取、上下文用量估算）。
 * @returns {Promise<object[]>} message entries `{ info, parts }`
 */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value) {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Normalize the provider error shapes emitted by v1 and v2 into one contract.
 *
 * v1: { name: 'APIError', data: { message, statusCode, isRetryable } }
 * v2: { type: 'provider.quota', message, status, ... }
 *
 * The host must never have to know which engine produced the message.
 *
 * @param {unknown} error
 * @param {string} [finish]
 * @returns {{ kind: string, message: string, status: number|null, retryable: boolean|null }|null}
 */
export function normalizeProviderError(error, finish) {
  if (error == null) {
    return finish === 'error'
      ? { kind: 'unknown', message: 'Request ended with error', status: null, retryable: null }
      : null;
  }
  if (typeof error === 'string') {
    return { kind: 'unknown', message: error, status: null, retryable: null };
  }
  if (typeof error !== 'object') {
    return { kind: 'unknown', message: String(error), status: null, retryable: null };
  }

  const type = typeof error.type === 'string' ? error.type : '';
  const name = typeof error.name === 'string' ? error.name : '';
  const kind = typeof error.kind === 'string' ? error.kind : '';
  const message = typeof error.message === 'string' ? error.message : '';
  if (message) {
    return {
      kind: type || name || kind || 'unknown',
      message,
      status: numberOrNull(error.status ?? error.statusCode),
      retryable: booleanOrNull(error.retryable ?? error.isRetryable),
    };
  }

  const data = error.data && typeof error.data === 'object' ? error.data : null;
  if (data) {
    const nestedMessage = typeof data.message === 'string' ? data.message
      : typeof data.type === 'string' ? data.type
      : '';
    if (nestedMessage) {
      return {
        kind: type || name || 'unknown',
        message: nestedMessage,
        status: numberOrNull(data.statusCode ?? data.status),
        retryable: booleanOrNull(data.isRetryable ?? data.retryable),
      };
    }
  }

  return {
    kind: type || name || 'unknown',
    message: name || type || 'Request ended with error',
    status: null,
    retryable: null,
  };
}

/**
 * Normalize one engine message entry into the host contract:
 * `{ info, parts }` with a flat, version-independent `info.error`.
 *
 * v1 returns `{ info, parts }` and may put the error under
 * `info.error.data.message`; v2 returns flattened messages and puts it under
 * `error.message`. Both are reduced here. A terminal error that produced no
 * text part also gets a synthetic error part so the host transcript always has
 * something to render.
 *
 * @param {{ info?: object, parts?: object[], error?: unknown, finish?: string }} entry
 * @param {string} sessionId
 * @returns {{ info: object, parts: object[] }}
 */
export function normalizeMessageEntry(entry, sessionId) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const info = source.info && typeof source.info === 'object' ? { ...source.info } : {};
  const parts = Array.isArray(source.parts) ? [...source.parts] : [];

  // The engine's shell row is the user's command, not an assistant reply.
  // Normalize it here once for every history/consumer path; hosts and the view
  // only ever see the standard user/assistant roles.
  const isShell = info.type === 'shell' || info.role === 'shell';
  if (isShell) {
    info.role = 'user';
    if (parts.length === 0) {
      const command = typeof info.command === 'string' ? info.command : '';
      if (command) {
        parts.push({ id: `${info.id || 'shell'}:prompt`, type: 'text', text: `!${command}` });
      }
      const output = shellOutputText(info.output);
      const toolID = (typeof info.shellID === 'string' && info.shellID)
        ? info.shellID
        : `${info.id || 'shell'}:shell`;
      const exited = typeof info.exit === 'number' ? info.exit : 0;
      parts.push({
        id: toolID,
        type: 'tool',
        callID: toolID,
        tool: 'bash',
        name: 'bash',
        state: {
          status: exited === 0 ? 'completed' : 'error',
          input: { command },
          output,
          ...(exited !== 0 ? { error: output || `Process exited with code ${exited}` } : {}),
        },
        time: { created: info.time?.created, end: info.time?.completed },
      });
    }
  }

  if (!info.sessionID) info.sessionID = sessionId;
  if (info.error == null && source.error != null) info.error = source.error;
  if (info.finish == null && source.finish != null) info.finish = source.finish;

  const error = normalizeProviderError(info.error, info.finish);
  if (error) {
    info.error = error;
    if (info.finish == null) info.finish = 'error';
    const aborted = error.kind === 'MessageAbortedError'
      || error.kind === 'aborted'
      || /interrupt|abort/i.test(error.message || '')
      || info.finish === 'interrupted';
    if (aborted) info.aborted = true;
    if (info.role === 'assistant' && !parts.some((part) => part && part.type === 'text')) {
      parts.push(aborted
        ? { type: 'text', text: ABORTED_NOTICE, aborted: true }
        : { type: 'text', text: `[Error: ${error.message}]`, isError: true });
    }
  }

  // OpenCode v1 compaction normalization: in v1, the compaction summary is an assistant
  // message with mode='compaction' / agent='compaction' / summary=true. Normalize it to
  // role='compaction' and isCompactSummary=true to match v2 and host expectations.
  const isCompaction = info.role === 'compaction'
    || info.isCompactSummary === true
    || info.mode === 'compaction'
    || info.agent === 'compaction'
    || (info.summary === true && (info.role === 'assistant' || !info.role));

  if (isCompaction) {
    info.role = 'compaction';
    info.isCompactSummary = true;
    // Keep the lifecycle facts for every caller (v1 entries, v2 list pages and
    // single-message reads). The host renders a failed compaction as a failure
    // card and uses `compactionReason` for its wording.
    // v1 has no `Session.Message.Compaction.status`; keep the field absent
    // instead of inventing one. v2 carries the status on every compaction row.
    if (info.compactionStatus == null && typeof info.status === 'string' && info.status) {
      info.compactionStatus = info.status;
    }
    if (info.compactionReason == null) {
      // v1 has no reason field and produced compaction through the manual
      // summarize path; keep the historical default there.
      info.compactionReason = info.reason || info.compactMetadata?.trigger || 'manual';
    }
    if (!info.compactMetadata) {
      info.compactMetadata = {
        trigger: info.compactionReason,
      };
    }
  }

  return { info, parts };
}

/**
 * One page of a session's transcript, plus the server's pagination cursors.
 *
 * <p>opencode 2.x pages `/api/session/{id}/message`: the page size defaults to
 * 50 when `limit` is omitted and the server rejects anything above 200. A
 * caller that silently treats the default page as "the whole transcript" shows
 * a long session truncated to its newest 50 records — which is exactly what the
 * hosts did before paging was wired through.</p>
 *
 * <p>`cursor.previous` / `cursor.next` are opaque strings. Keep the requested
 * order across pages: the default (no `order`) is newest-first, so `next` walks
 * towards older messages; `previous` walks back towards newer ones. A cursor
 * must not be combined with `order` (the server answers 400).</p>
 *
 * <p>A cursor is NOT proof that an older page exists: on some engine builds the
 * last page still carries `next`. `rawCount` is the number of records the server
 * returned for this page <em>before</em> non-transcript rows (`idle`,
 * `synthetic`, …) were dropped here; hosts compare it with the requested limit
 * to decide "there is an older page". It is `null` on the unpaginated v1 path,
 * where one call is the whole transcript.</p>
 *
 * @param {string} sessionId
 * @param {string} [directory]
 * @param {object} [options]
 * @param {number|string} [options.limit] page size, clamped to 1..200
 * @param {string} [options.cursor] opaque cursor from a previous page
 * @param {'asc'|'desc'} [options.order] only valid on the first page
 * @param {string} [options.type] message type filter, repeated on every page
 * @param {boolean} [options.tolerateError] resolve to an empty page instead of throwing
 * @returns {Promise<{ entries: Array<object>, cursor: { previous: string|null, next: string|null }, rawCount: number|null }>}
 */
export async function listMessagesPage(sessionId, directory, options = {}) {
  if (engineRegistry.isV2()) {
    // OpenCode REST API routing:
    // The message list lives at /api/session/{id}/message. The bare
    // /session/{id}/message form is NOT a server route: it falls through to the
    // web UI's SPA handler and answers 200 + text/html, which then blows up as
    // `Unexpected token '<'` — a JSON parse error that says nothing about the
    // real problem (a wrong route). Verified against the server's own
    // /openapi.json route table.
    const query = [];
    const requestedLimit = Number(options.limit);
    if (Number.isFinite(requestedLimit) && requestedLimit > 0) {
      // The server validates `limit <= 200`; clamping keeps a caller's "give me
      // everything" from turning into a 400 that reads like a broken route.
      query.push(`limit=${Math.min(MAX_MESSAGE_PAGE_SIZE, Math.floor(requestedLimit))}`);
    }
    if (options.cursor) {
      query.push(`cursor=${encodeURIComponent(String(options.cursor))}`);
    } else if (options.order === 'asc' || options.order === 'desc') {
      // A cursor already carries the order; sending both is a 400.
      query.push(`order=${options.order}`);
    }
    if (options.type) {
      query.push(`type=${encodeURIComponent(String(options.type))}`);
    }
    const url = `${getEffectiveBaseUrl()}/api/session/${encodeURIComponent(sessionId)}/message`
      + (query.length > 0 ? `?${query.join('&')}` : '');
    let res;
    try {
      res = await fetch(url, { headers: getAuthHeader() });
    } catch (err) {
      if (options.tolerateError) return emptyMessagePage();
      throw new Error(`Failed to list messages for session ${sessionId}: ${err?.message || err}`);
    }
    if (!res.ok) {
      if (options.tolerateError) return emptyMessagePage();
      throw new Error(`Failed to list messages for session ${sessionId}: HTTP ${res.status}`);
    }
    // Guard the route, not the payload: an HTML body here always means the SPA
    // fallback answered, i.e. the engine's route table does not have this path.
    // Reporting that explicitly is far more actionable than letting res.json()
    // fail with a syntax error.
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      if (options.tolerateError) return emptyMessagePage();
      throw new Error(
        `Failed to list messages for session ${sessionId}: ${url} returned `
        + `${contentType.split(';')[0] || 'no content-type'} instead of JSON `
        + `(the route does not exist on this engine build)`,
      );
    }
    // The body has to be read *here*: the route/`content-type` guard above only
    // proves the endpoint exists, not that we ever parsed what it returned.
    let json;
    try {
      json = await res.json();
    } catch (err) {
      if (options.tolerateError) return emptyMessagePage();
      throw new Error(
        `Failed to list messages for session ${sessionId}: ${url} returned `
        + `unparseable JSON (${err?.message || err})`,
      );
    }
    let list = Array.isArray(json.items)
      ? json.items
      : (Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []));
    const cursor = normalizeMessageCursor(json.cursor);

    // OpenCode v2 returns messages in reverse chronological order (newest first).
    // Sort ascending by numerical timestamp to guarantee chronological order (oldest first),
    // matching v1 behavior so that user prompts precede assistant responses.
    const extractTimeMs = (m) => {
      if (!m || typeof m !== 'object') return 0;
      const raw = m.time?.created ?? m.time?.start ?? m.time ?? m.timestamp ?? m.createdAt
        ?? m.info?.time?.created ?? m.info?.time?.start ?? m.info?.time ?? m.info?.timestamp ?? 0;
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      if (typeof raw === 'string') {
        const parsed = Date.parse(raw);
        return Number.isFinite(parsed) ? parsed : 0;
      }
      return 0;
    };

    // A v2 compaction record can arrive without a timestamp. Treating that as
    // time 0 sorted the summary card to the very top of the conversation; it is
    // the new context boundary and belongs after the messages it summarizes.
    const maxKnownTime = list.reduce((max, m) => Math.max(max, extractTimeMs(m)), 0);
    const sortTime = (m) => {
      const time = extractTimeMs(m);
      if (time > 0) return time;
      if (m && typeof m === 'object' && (m.type === 'compaction' || m.info?.role === 'compaction')) {
        return maxKnownTime + 1;
      }
      return 0;
    };
    const sortedList = [...list].sort((a, b) => {
      const diff = sortTime(a) - sortTime(b);
      return Number.isFinite(diff) ? diff : 0;
    });

    // Convert/normalize v2 messages to standard { info, parts } entries for host compatibility
    const entries = [];
    for (const m of sortedList) {
      if (!m || typeof m !== 'object') continue;

      // Case A: Server already returned standard { info, parts } format
      if (m.info && typeof m.info === 'object' && Array.isArray(m.parts)) {
        if (m.info.role === 'compaction') {
          m.info.isCompactSummary = true;
          // The persisted row carries the lifecycle facts the card needs. Keep
          // them: without `status` a failed compaction would render as a
          // successful summary, and without `reason` the card cannot say
          // whether the user or the context window triggered it.
          m.info.compactionStatus = m.info.status || m.info.compactionStatus;
          m.info.compactionReason = m.info.reason
            || m.info.compactionReason
            || m.info.compactMetadata?.trigger;
          if (!m.info.compactMetadata) {
            // The summary is the message body, not a user instruction: copying
            // it into `userContext` made the webview print the whole summary
            // again as "Context: ...". `userContext` stays reserved for a real
            // /compact focus supplied by the user.
            m.info.compactMetadata = {
              trigger: m.info.compactionReason,
            };
          }
        }
        entries.push(normalizeMessageEntry({
          info: {
            ...m.info,
            sessionID: m.info.sessionID || sessionId,
          },
          parts: m.parts,
        }, sessionId));
        continue;
      }

      // Case B: Flattened format { type, text, content, ... }
      if (m.type === 'idle') continue;

      if (m.type === 'shell') {
        const command = typeof m.command === 'string' ? m.command : '';
        const output = shellOutputText(m.output);
        const exited = typeof m.exit === 'number' ? m.exit : 0;
        const toolID = (typeof m.shellID === 'string' && m.shellID)
          ? m.shellID
          : `${m.id || 'shell'}:shell`;
        const info = {
          id: m.id,
          role: 'user',
          type: 'shell',
          time: m.time || {},
          sessionID: sessionId,
          command,
          exit: exited,
          output: m.output,
        };
        const parts = [];
        if (command) {
          parts.push({ id: `${m.id || 'shell'}:prompt`, type: 'text', text: `!${command}` });
        }
        parts.push({
          id: toolID,
          type: 'tool',
          callID: toolID,
          tool: 'bash',
          name: 'bash',
          state: {
            status: exited === 0 ? 'completed' : 'error',
            input: { command },
            output,
            ...(exited !== 0 ? { error: output || `Process exited with code ${exited}` } : {}),
          },
          time: { created: m.time?.created, end: m.time?.completed },
        });
        entries.push(normalizeMessageEntry({ info, parts }, sessionId));
        continue;
      }

      if (m.type === 'compaction') {
        const summary = m.summary || m.content || m.text || '';
        const summaryText = typeof summary === 'string' ? summary : (summary?.text || JSON.stringify(summary));
        const modelStr = m.model
          ? (m.model.providerID && m.model.id ? `${m.model.providerID}/${m.model.id}` : m.model.id)
          : undefined;
        const info = {
          id: m.id || `compact_${Date.now()}`,
          role: 'compaction',
          time: m.time || {},
          isCompactSummary: true,
          // Lifecycle facts from the persisted row: the host renders a failed
          // compaction as a failure card, not as an empty summary. Never fill a
          // missing status/reason with a made-up default; opencode owns them.
          status: m.status,
          reason: m.reason,
          compactionStatus: m.status,
          compactionReason: m.reason,
          error: m.error,
          tokens: m.tokens,
          cost: m.cost,
          model: modelStr,
          providerID: m.model?.providerID,
          modelID: m.model?.id,
          // The summary is the text part; `userContext` means a user-supplied
          // focus for /compact and must not be filled with the summary itself.
          compactMetadata: {
            ...(m.reason ? { trigger: m.reason } : {}),
            ...(m.metadata && typeof m.metadata === 'object' ? m.metadata : {}),
          },
          sessionID: sessionId,
        };
        const parts = [{ type: 'text', text: summaryText }];
        entries.push(normalizeMessageEntry({ info, parts }, sessionId));
        continue;
      }

      const role = m.type === 'user' ? 'user' : (m.type === 'assistant' ? 'assistant' : m.type);
      const modelStr = m.model ? (m.model.providerID && m.model.id ? `${m.model.providerID}/${m.model.id}` : m.model.id) : undefined;
      const info = {
        id: m.id,
        role,
        time: m.time || {},
        model: modelStr,
        tokens: m.tokens,
        cost: m.cost,
        providerID: m.model?.providerID,
        modelID: m.model?.id,
        sessionID: sessionId,
        // Kept so callers can distinguish a settled turn from a still-running
        // one without guessing from the message list (subagent history needs
        // this to stop polling).
        finish: m.finish,
        error: m.error,
      };

      const parts = [];
      if (role === 'user') {
        if (typeof m.text === 'string' && m.text) {
          parts.push({ type: 'text', text: m.text });
        } else if (m.payload && typeof m.payload.text === 'string') {
          parts.push({ type: 'text', text: m.payload.text });
        } else if (Array.isArray(m.content)) {
          for (const c of m.content) {
            if (c.type === 'text') parts.push({ type: 'text', text: c.text });
            else if (c.type === 'file') parts.push({ type: 'file', ...c });
          }
        }
      } else if (role === 'assistant') {
        if (Array.isArray(m.content)) {
          for (const c of m.content) {
            if (!c || typeof c !== 'object') continue;
            if (c.type === 'reasoning') {
              parts.push({ type: 'reasoning', text: c.text || '' });
            } else if (c.type === 'text') {
              parts.push({ type: 'text', text: c.text || '' });
            } else if (c.type === 'tool' || c.type === 'tool_use') {
              parts.push({
                type: 'tool',
                id: c.id,
                callID: c.id || c.callID,
                tool: c.tool || c.name,
                state: {
                  status: c.state?.status || 'completed',
                  input: c.input || c.state?.input || {},
                  output: (typeof c.output === 'string' && c.output)
                    || flattenToolContent(c.state?.output)
                    || flattenToolContent(c.state?.content)
                    || '',
                  error: c.error || c.state?.error,
                  metadata: c.metadata || c.state?.metadata,
                },
              });
            }
          }
        }
      }
      entries.push(normalizeMessageEntry({ info, parts }, sessionId));
    }
    return { entries, cursor, rawCount: list.length };
  }

  const params = { sessionID: sessionId };
  if (directory) params.directory = directory;
  if (options.limit && Number(options.limit) > 0) params.limit = Number(options.limit);
  const result = await getClient().session.messages(params);
  if (result.error) {
    if (options.tolerateError) return emptyMessagePage();
    throw new Error(`Failed to list messages for session ${sessionId}: ${summarizeError(result.error)}`);
  }
  const entries = Array.isArray(result.data) ? result.data : [];
  return {
    entries: entries
      .filter((entry) => {
        const info = entry?.info;
        const parts = entry?.parts;
        if (info?.role === 'user' && Array.isArray(parts) && parts.length > 0) {
          const onlyCompaction = parts.every((p) => p && p.type === 'compaction');
          if (onlyCompaction) return false;
        }
        return true;
      })
      .map((entry) => normalizeMessageEntry(entry, sessionId)),
    // The v1 SDK call is unpaginated: it always returns the whole transcript.
    cursor: { previous: null, next: null },
    // No page boundary to measure: `rawCount` stays null so callers do not
    // mistake a long v1 transcript for "one full page of many".
    rawCount: null,
  };
}

/**
 * The transcript entries of one page (default page size when `limit` is omitted).
 *
 * <p>Kept as the array-returning entry point so existing callers — subagent
 * history, context usage, export — do not change shape. Hosts that need to page
 * call {@link listMessagesPage} and keep `cursor`.</p>
 */
export async function listMessages(sessionId, directory, options = {}) {
  const page = await listMessagesPage(sessionId, directory, options);
  return page.entries;
}

/**
 * Every message of a session, newest page first, walking `cursor.next`
 * (older) until the server stops handing out cursors.
 *
 * <p>Only for callers that genuinely need the whole transcript (export).
 * Restoring a session must never do this: a long session is thousands of
 * records and the host would pay that cost on every tab open.</p>
 *
 * @param {string} sessionId
 * @param {string} [directory]
 * @param {object} [options] `{ limit, pageLimit }`
 * @returns {Promise<Array<object>>} entries in chronological order
 */
export async function listAllMessages(sessionId, directory, options = {}) {
  const pageSize = Number(options.limit) > 0 ? Number(options.limit) : MAX_MESSAGE_PAGE_SIZE;
  const pageLimit = Number(options.pageLimit) > 0 ? Number(options.pageLimit) : 200;
  const pages = [];
  let cursor = null;
  for (let index = 0; index < pageLimit; index += 1) {
    const page = await listMessagesPage(sessionId, directory, {
      ...options,
      limit: pageSize,
      cursor: cursor || undefined,
      // `order` must not accompany a cursor; only the first page could carry it.
      order: cursor ? undefined : options.order,
    });
    pages.push(page.entries);
    cursor = page.cursor.next;
    if (!cursor || page.entries.length === 0) {
      break;
    }
  }
  // Pages arrive newest-first, but each page is normalized to chronological
  // order; walking the pages backwards therefore yields one ascending list.
  const merged = [];
  for (let index = pages.length - 1; index >= 0; index -= 1) {
    merged.push(...pages[index]);
  }
  return merged;
}

// ── Filesystem ───────────────────────────────────────────────────────────

/**
 * Find ranked filesystem entries via the server `fs.find` endpoint —— 与
 * opencode TUI @-mention 列表同源（服务端 fff 引擎已完成 frecency + 模糊
 * 排序，调用方直接信任顺序）。
 *
 * The endpoint is a *fuzzy search*: an empty query matches nothing and returns
 * `[]` by design. Callers that want "list this directory" must use
 * {@link listFiles} (`/api/fs/list`) instead of relying on a default set here.
 *
 * @param {object} [options]
 * @param {string} [options.query] search text (empty → empty result, not a default set)
 * @param {string} [options.limit] e.g. "20"
 * @param {string} [options.directory] project directory the search is scoped to
 * @returns {Promise<Array<{ path: string, type: 'file' | 'directory' }>>}
 */
export async function findFiles({ query = '', limit = '20', directory } = {}) {
  if (engineRegistry.isV2()) {
    try {
      const numLimit = typeof limit === 'number' ? limit : (typeof limit === 'string' ? parseInt(limit, 10) || 20 : 20);
      const url = `${getEffectiveBaseUrl()}/api/fs/find?query=${encodeURIComponent(query || '')}&limit=${numLimit}`;
      // v2 scopes every request by the `x-opencode-directory` header. A
      // `directory` query parameter is ignored by the server — without the
      // header every tab/project searched the server's default directory and
      // the returned relative paths were then resolved against the wrong cwd.
      const headers = { ...getAuthHeader() };
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const res = await fetch(url, { headers });
      if (!res.ok) return [];
      const json = await res.json();
      const list = Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);
      return list.map((item) => {
        if (typeof item === 'string') return { path: item, type: 'file' };
        if (item && typeof item === 'object') return { path: item.path || item.name || '', type: item.type || 'file' };
        return { path: String(item), type: 'file' };
      }).filter((e) => Boolean(e.path));
    } catch (err) {
      console.error(`[findFiles:v2] error:`, err);
      return [];
    }
  }

  try {
    const numLimit = typeof limit === 'number' ? limit : (typeof limit === 'string' ? parseInt(limit, 10) || 20 : 20);
    const result = await getClient().find.files({
      query: typeof query === 'string' ? query : '',
      limit: numLimit,
      directory: directory || undefined,
    });
    if (result.error || !result.data) return [];
    const list = Array.isArray(result.data) ? result.data : (result.data?.data || []);
    return list.map((item) => {
      if (typeof item === 'string') {
        return { path: item, type: 'file' };
      }
      if (item && typeof item === 'object') {
        return { path: item.path || item.name || '', type: item.type || 'file' };
      }
      return { path: String(item), type: 'file' };
    }).filter((e) => Boolean(e.path));
  } catch (err) {
    console.error(`[findFiles] error:`, err);
    return [];
  }
}

/**
 * Normalize a caller-supplied relative path for `fs.list`.
 *
 * The path comes from a webview, so treat it as untrusted: `..` segments and
 * absolute paths are rejected rather than silently escaping the project root.
 *
 * @param {unknown} raw
 * @returns {string|null} normalized POSIX-style relative path, `''` for the root,
 *   or `null` when the input must be rejected
 */
function normalizeListPath(raw) {
  const value = typeof raw === 'string' ? raw.replace(/\\/g, '/') : '';
  const trimmed = value.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) return null;
  if (trimmed.split('/').includes('..')) return null;
  return trimmed;
}

/**
 * List one directory level via the server `fs.list` endpoint.
 *
 * This is the "navigation" half of @-mention: an empty query and `@dir/` have
 * no fuzzy search text, and `fs.find` answers `[]` for them. `fs.list` returns
 * the entries of exactly one directory, relative to `directory`.
 *
 * @param {object} [options]
 * @param {string} [options.path] directory relative to `directory`; `''` = root
 * @param {string} [options.directory] project directory (sent as `x-opencode-directory`)
 * @param {number|string} [options.limit] max entries returned (default 200)
 * @returns {Promise<Array<{ path: string, type: 'file' | 'directory' }>>}
 */
export async function listFiles({ path = '', directory, limit = 200 } = {}) {
  const normalized = normalizeListPath(path);
  if (normalized === null) {
    console.error(`[listFiles] rejected unsafe path: ${String(path)}`);
    return [];
  }
  const numLimit = typeof limit === 'number'
    ? limit
    : (typeof limit === 'string' ? parseInt(limit, 10) || 200 : 200);

  const mapEntry = (item) => {
    if (typeof item === 'string') return { path: item, type: 'file' };
    if (item && typeof item === 'object') {
      const entryPath = item.path || item.name || '';
      const type = item.type === 'directory' || item.isDirectory === true ? 'directory' : 'file';
      return { path: entryPath, type };
    }
    return { path: String(item), type: 'file' };
  };

  if (engineRegistry.isV2()) {
    const url = `${getEffectiveBaseUrl()}/api/fs/list?path=${encodeURIComponent(normalized)}`;
    const headers = { ...getAuthHeader() };
    if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
    const res = await fetch(url, { headers });
    // A directory that disappeared between two keystrokes is empty, not an error.
    if (res.status === 404) return [];
    if (!res.ok) {
      throw new Error(`fs.list ${res.status} ${res.statusText || ''}`.trim());
    }
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json) ? json : []);
    return list.map(mapEntry).filter((e) => Boolean(e.path)).slice(0, numLimit);
  }

  try {
    const result = await getClient().file.list({
      path: normalized,
      directory: directory || undefined,
    });
    if (result?.error || !result?.data) return [];
    const list = Array.isArray(result.data) ? result.data : (result.data?.data || []);
    return list.map(mapEntry).filter((e) => Boolean(e.path)).slice(0, numLimit);
  } catch (err) {
    console.error(`[listFiles] error:`, err);
    return [];
  }
}

// ── MCP ──────────────────────────────────────────────────────────────────

/**
 * Enumerate MCP server connection status via `mcp.status`.
 * @param {string} [directory]
 * @returns {Promise<Array<{ name: string, status?: string, error?: string }>>}
 */
export async function getMcpStatus(directory) {
  if (engineRegistry.isV2()) {
    try {
      const headers = { ...getAuthHeader() };
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const url = `${getEffectiveBaseUrl()}/api/mcp`;
      const res = await fetch(url, { headers });
      if (!res.ok) return [];
      const json = await res.json();
      const rawData = json && typeof json === 'object' && 'data' in json ? json.data : json;
      if (Array.isArray(rawData)) {
        return rawData.map((item) => {
          const statusObj = item?.status && typeof item.status === 'object' ? item.status : null;
          const statusStr = typeof item?.status === 'string'
            ? item.status
            : (typeof statusObj?.status === 'string' ? statusObj.status : 'unknown');
          const errorStr = typeof item?.error === 'string'
            ? item.error
            : (typeof statusObj?.error === 'string' ? statusObj.error : undefined);
          return {
            name: typeof item === 'string' ? item : (item?.name || item?.id || 'mcp'),
            status: statusStr,
            error: errorStr,
          };
        });
      }
      if (rawData && typeof rawData === 'object') {
        return Object.entries(rawData).map(([name, status]) => {
          const info = status && typeof status === 'object' ? status : {};
          return {
            name,
            status: typeof info.status === 'string' ? info.status : 'unknown',
            error: typeof info.error === 'string' ? info.error : undefined,
          };
        });
      }
      return [];
    } catch {
      return [];
    }
  }

  try {
    const params = {};
    if (directory) params.directory = directory;
    const result = await getClient().mcp.status(params);
    if (result.error) return [];
    const map = result.data ?? {};
    if (!map || typeof map !== 'object') return [];
    return Object.entries(map).map(([name, status]) => {
      const info = status && typeof status === 'object' ? status : {};
      return {
        name,
        status: typeof info.status === 'string' ? info.status : 'unknown',
        error: typeof info.error === 'string' ? info.error : undefined,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Connect (enable at runtime) an MCP server via OpenCode API.
 * Smooths over v1 SDK (`mcp.connect`) and v2 HTTP (`/api/mcp/:name/connect`).
 * @param {string} name
 * @param {string} [directory]
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
export async function connectMcpServer(name, directory) {
  if (!name) return { success: false, error: 'Missing MCP server name' };
  if (engineRegistry.isV2()) {
    try {
      const headers = { ...getAuthHeader() };
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const url = `${getEffectiveBaseUrl()}/api/mcp/${encodeURIComponent(name)}/connect`;
      const res = await fetch(url, { method: 'POST', headers });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { success: false, error: text || `HTTP ${res.status}` };
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  try {
    const params = { name };
    if (directory) params.directory = directory;
    const result = await getClient().mcp.connect(params);
    if (result?.error) {
      return {
        success: false,
        error: typeof result.error === 'string' ? result.error : JSON.stringify(result.error),
      };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Disconnect (disable at runtime) an MCP server via OpenCode API.
 * Smooths over v1 SDK (`mcp.disconnect`) and v2 HTTP (`/api/mcp/:name/disconnect`).
 * @param {string} name
 * @param {string} [directory]
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
export async function disconnectMcpServer(name, directory) {
  if (!name) return { success: false, error: 'Missing MCP server name' };
  if (engineRegistry.isV2()) {
    try {
      const headers = { ...getAuthHeader() };
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const url = `${getEffectiveBaseUrl()}/api/mcp/${encodeURIComponent(name)}/disconnect`;
      const res = await fetch(url, { method: 'POST', headers });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { success: false, error: text || `HTTP ${res.status}` };
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  try {
    const params = { name };
    if (directory) params.directory = directory;
    const result = await getClient().mcp.disconnect(params);
    if (result?.error) {
      return {
        success: false,
        error: typeof result.error === 'string' ? result.error : JSON.stringify(result.error),
      };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * List currently loaded skills from OpenCode runtime API.
 * Smooths over v1 SDK (`app.skills` → `GET /skill`) and v2 HTTP (`GET /api/skill`).
 * @param {string} [directory]
 * @returns {Promise<Array<{ id: string, name: string, description: string, path: string }>>}
 */
export async function listSkills(directory) {
  const normalize = (rawList) => {
    if (!Array.isArray(rawList)) return [];
    return rawList
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const id = typeof item.id === 'string' ? item.id : (typeof item.name === 'string' ? item.name : '');
        const name = typeof item.name === 'string' ? item.name : id;
        const description = typeof item.description === 'string' ? item.description : '';
        const path = typeof item.path === 'string'
          ? item.path
          : (typeof item.location === 'string' ? item.location : '');
        return { id, name, description, path };
      })
      .filter((item) => item.id !== '');
  };

  if (engineRegistry.isV2()) {
    try {
      const headers = { ...getAuthHeader() };
      if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
      const url = `${getEffectiveBaseUrl()}/api/skill`;
      const res = await fetch(url, { headers });
      if (!res.ok) return [];
      const json = await res.json();
      const rawList = Array.isArray(json?.data) ? json.data : (Array.isArray(json) ? json : []);
      return normalize(rawList);
    } catch {
      return [];
    }
  }

  try {
    const params = {};
    if (directory) params.directory = directory;
    const result = await getClient().app.skills(params);
    if (result?.error) return [];
    const rawList = Array.isArray(result?.data) ? result.data : [];
    return normalize(rawList);
  } catch {
    return [];
  }
}
