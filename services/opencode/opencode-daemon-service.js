/**
 * opencode-daemon-service.js
 *
 * Persistent query service for the opencode bridge (daemon mode).
 *
 * Unlike the old per-process `opencode run --format json` path, this keeps a
 * resident `opencode serve` + one @opencode-ai/sdk v2 client + a single global
 * SSE subscription alive across turns, and maps opencode SSE events straight to
 * the shared marker-protocol lines on stdout.
 *
 * Session state is keyed by `sessionID`: each send registers a "turn" for that
 * session; SSE events are routed by sessionID to the active turn and emitted as
 * markers. `session.idle` / `session.error` settle the turn.
 *
 * ── Stream protocol emitted to stdout (each line wrapped `{id, line}` by daemon) ──
 *   [MESSAGE_START] <sessionId>        canonical session id (create/reuse)
 *   [STREAM_START]
 *   [SESSION_ID] <sessionId>
 *   [CONTENT_DELTA] "<json text>"      text part deltas
 *   [THINKING_DELTA] "<json text>"     reasoning part deltas
 *   [MESSAGE] {...}                    tool_use / tool_result blocks
 *   [PERMISSION_REQUEST] {...}         permission.asked passthrough (Phase 4)
 *   [QUESTION_REQUEST] {...}           question.asked passthrough (Phase 4)
 *   [QUESTION_CLOSED] {...}            question replied/rejected server-side
 *   [PERMISSION_CLOSED] {...}          permission.replied server-side
 *   [SUBAGENT_STATUS] {...}            background child terminal (parent session envelope)
 *   [USAGE] {...}                      { input_tokens, output_tokens, ... }
 *   [MESSAGE_END] <full message json>
 *   [STREAM_END] <sessionId>
 *   {success, sessionId}               final request-result JSON
 */

import { selectWorkingDirectory } from '../../utils/path-utils.js';
import { randomBytes } from 'node:crypto';
import {
  beginStream,
  endStream,
  emitJsonStringMarker,
  emitRecord,
  emitPart,
  emitPartDelta,
  emitRecordRemoved,
  buildRecord,
  emitSessionId,
  emitToolResultMessage,
  emitToolUseMessage,
  emitSendError,
  emitTurnEnd,
  emitTurnStart,
  emitUsage,
} from '../../utils/marker-protocol.js';
import {
  ATTACHMENT_ONLY_FALLBACK_TEXT,
  GROK_IMAGE_ONLY_FALLBACK_TEXT,
  buildFileParts,
  formatInlinedAttachments,
} from '../../utils/cli-image-input.js';
import * as serveManager from './opencode-serve-manager.js';
import * as engineRegistry from './engine-registry.js';
import * as sdk from './opencode-sdk-client.js';
import { isDefaultSessionTitle } from './opencode-sdk-client.js';
import { logInfo, logWarn, logError, logDebug } from '../../utils/logger.js';
import {
  normalizePermissionRequest,
  normalizeQuestionRequest,
} from './event-normalize.js';
import { resolvePendingCompaction, compactionReasonFor, clearManualCompaction } from './compaction-tracker.js';
import { getSubagentHistory } from './subagent-service.js';
import {
  canonicalStatus,
  createSubagentMonitor,
  isBackgroundLaunch,
  isSubagentToolName,
  parseSubagentNotice,
  summarizeMessages,
} from './subagent-monitor.js';
import { requestContext, bindSession, runWithIdentity } from '../../request-context.js';

// =============================================================================
// Module state
// =============================================================================

const DEFAULT_PORT = Number(process.env.OPENCODE_PORT) || 4096;

/** @type {boolean} opencode serve has been started (or reused) */
let _serveStarted = false;
/** @type {boolean} SDK client ready + SSE subscribed */
let _sdkPrepared = false;
/**
 * Per-directory SSE subscriptions. opencode's `event.subscribe` is scoped to a
 * working directory — an unscoped subscription only yields global
 * `server.connected`/`server.heartbeat` events, not `session.*`/`message.*`
 * ones. Turns are keyed by sessionID, but a session belongs to a directory, so
 * one stream per distinct directory keeps every turn fed.
 * @type {Map<string, { stream: AsyncIterable<object>, controller: AbortController }>}
 */
const _sseSubs = new Map();
/**
 * In-flight SSE subscription promises per directory, so concurrent first-callers
 * (e.g. preconnect + getModels) do not create duplicate subscriptions.
 * @type {Map<string, Promise<void>>}
 */
const _sseSubPromises = new Map();
/** @type {Map<string, object>} sessionID → turn record */
const _activeTurns = new Map();
/**
 * Compaction currently running per session.
 *
 * <p>The engine emits `compaction.started` but does not guarantee a terminal
 * event: an automatic compaction that fails inside `compactAfterOverflow`
 * returns without publishing `ended`/`failed`. Without this record the host
 * would keep a "compacting" card forever, so a stale entry is settled as a
 * failure once the session goes idle or the TTL expires.</p>
 *
 * @type {Map<string, {
 *   messageID: string,
 *   outputMessageID: string,
 *   reason: string,
 *   startedAt: number,
 *   summary: string,
 *   tokens: object | null,
 *   recent: unknown,
 *   startedSent: boolean,
 *   timer: NodeJS.Timeout | null
 * }>}
 */
const _activeCompactions = new Map();
/**
 * messageID → sessionID. v1 part/delta events normally carry a top-level
 * `sessionID`, but older builds only put it inside `part`/`info`; this index
 * lets an event that omits both still find its turn instead of being dropped.
 * Bounded so a long-lived daemon cannot grow it without limit.
 * @type {Map<string, string>}
 */
const _messageSessions = new Map();
const MAX_TRACKED_MESSAGES = 4000;
/**
 * `${sessionID}:${compactionMessageID}` for compactions that already reached a
 * terminal state. A late duplicate `message.updated` for the summary message
 * must not re-arm the compaction and swallow the answer that follows.
 * @type {Set<string>}
 */
const _completedCompactions = new Set();
const MAX_COMPLETED_COMPACTIONS = 2000;
/** A compaction that never reports a terminal event is failed after this long. */
const COMPACTION_TTL_MS = 180_000;
/** Grace after `session.idle` before a still-running compaction is failed. */
const COMPACTION_IDLE_GRACE_MS = 3_000;
/** @type {Map<string, { directory?: string }>} sessionID → session state */
const _sessions = new Map();
/**
 * Last title logged per session. `session.updated` repeats the same title on
 * every message update; the diagnostic line should only appear when it
 * changes, so a failing tab can be told apart from a noisy one.
 *
 * @type {Map<string, string>}
 */
const _lastTitleLogged = new Map();
const TITLE_LOG_LIMIT = 512;
/**
 * Last title *sent* to the host per session. The SSE event and the post-turn
 * reconcile both deliver the same value; the host must see it once.
 *
 * @type {Map<string, string>}
 */
const _lastEmittedTitle = new Map();
/** Sessions already asked to generate a title (one request per session). */
const _titleRequested = new Set();
/** Delays for the post-turn title reconcile, which stops on the first hit. */
const TITLE_RECONCILE_DELAYS_MS = [1200, 4000];
/** How long to wait for the engine's own generator before falling back. */
const TITLE_WAIT_DELAYS_MS = [1500, 2500];
/**
 * Canonical todo state per session.
 *
 * v1 publishes `todo.updated`; v2 has no todo event and only the
 * `todowrite` tool call. Both are normalized here so the host and webview
 * never have to branch on the engine or guess when a turn ends.
 *
 * @type {Map<string, { revision: number, signature: string, todos: object[] }>}
 */
const _sessionTodos = new Map();
let _todoRevision = 0;

/**
 * Background subagent watches (v1 `task`, v2 `subagent`).
 *
 * The parent tool part is a launch acknowledgement, so the terminal state is
 * resolved from the child session: the engine's own child-session terminal
 * event and its synthetic `<subagent … state=…>` notice both feed this watch
 * list, and only core's canonical transcript read is allowed to decide the
 * status that reaches the host.
 */
const _subagentMonitor = createSubagentMonitor();
/** Test seam: the canonical transcript reader (defaults to subagent-service). */
let _subagentHistoryReader = getSubagentHistory;

// ── Test seams ──────────────────────────────────────────────────────────────
// `_handleEvent`, `_activeTurns`, `_createTurn`, `_settleTurn` and
// `_emitTurnEndOnce` are exported (underscore-prefixed, like `_handleToolPart`)
// purely so the session-identity and turn-terminal contracts can be asserted
// without a live server: identity injection and turn settling are exactly where
// the multi-session defects lived. Not part of the public daemon API.
export { _handleEvent, _activeTurns, _createTurn, _settleTurn, _emitTurnEndOnce, trackSession as _trackSession, _resolveSession, _commitStagedRevert };

/** session 目录注册表上限：超限按插入序丢最旧（近似 LRU）。条目极小，但
 * 常驻 daemon 生命周期内无界增长没有任何收益。 */
const MAX_TRACKED_SESSIONS = 1000;

/** One delayed re-read of a child transcript that lagged its terminal event. */
const SUBAGENT_TERMINAL_RETRY_MS = 1_500;

function trackSession(sessionId, info) {
  if (!sessionId || typeof sessionId !== 'string') return;
  // 重新插入以刷新序（同一会话重复 touch 时视为最新）。
  _sessions.delete(sessionId);
  _sessions.set(sessionId, info);
  while (_sessions.size > MAX_TRACKED_SESSIONS) {
    const oldest = _sessions.keys().next().value;
    if (oldest === undefined) break;
    _sessions.delete(oldest);
  }
}

// ── Serve Process Exit & Watchdog Handling ──────────────────────────────────
// 当 opencode serve 意外退出或崩溃时，立即结算并熔断所有在途活跃 Turn，避免前端死锁
serveManager.onServeExit(({ code, signal, uptime, stderrTail }) => {
  const exitMsg = `OpenCode serve 进程异常退出 (退出码: ${code ?? signal ?? 'unknown'}, uptime: ${uptime}ms)`;
  console.error(`[OpenCodeDaemon:watchdog] Serve process died, settling ${_activeTurns.size} active turn(s)...`);
  // Drop the locked engine mode: the next request re-runs resolve → probe →
  // lock against the replacement process (INV-2: never flip v1 ↔ v2 directly).
  engineRegistry.invalidate('serve-exit');
  for (const [sessionId, turn] of _activeTurns) {
    if (turn.settled) continue;
    console.error(`[OpenCodeDaemon:watchdog] Aborting active turn for sessionId=${sessionId} due to serve process exit`);
    _settleTurn(turn, { success: false, error: { message: exitMsg }, reason: 'disconnected' });
  }
  // 终止所有 SSE 订阅
  for (const sub of _sseSubs.values()) {
    try {
      sub.controller.abort();
    } catch {
      // ignore
    }
  }
  _sseSubs.clear();
});



// =============================================================================
// Small helpers
// =============================================================================

/**
 * Look up the directory for a sessionID from the session registry.
 * Used by reply/reject calls that need the `directory` query parameter
 * so the opencode server can locate the question/permission in the
 * correct project scope.
 * @param {string} sessionId
 * @returns {string|undefined}
 */
export function getSessionDirectory(sessionId) {
  return sessionId ? _sessions.get(sessionId)?.directory : undefined;
}

/**
 * Parse a `provider/model` (or bare `model`) id into the SDK model object.
 * @param {string|undefined} model
 * @returns {{ providerID: string, modelID: string } | null}
 */
function resolveModelParam(model) {
  if (!model || typeof model !== 'string') return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower === '__config_default__' || lower === 'auto' || lower === 'default'
    || lower === '(default)' || lower === 'config-default'
    || lower === 'config_default' || lower === 'opencode default'
    || lower === 'opencode-default'
  ) {
    return null;
  }
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1) {
    return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) };
  }
  // Bare model id — let the server resolve the default provider.
  return { providerID: '', modelID: trimmed };
}

/**
 * Resolve the opencode agent/mode. The UI calls it "mode" (cc-gui semantics),
 * opencode calls it "agent". Both are accepted.
 * @param {object} params
 * @returns {string|undefined}
 */
function resolveAgentParam(params) {
  const agent = params?.agent;
  const mode = params?.mode;
  if (typeof agent === 'string' && agent.trim()) return agent.trim();
  if (typeof mode === 'string' && mode.trim()) return mode.trim();
  return undefined;
}

function tokensToUsage(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const input = Number(tokens.input) || 0;
  const output = Number(tokens.output) || 0;
  const reasoning = Number(tokens.reasoning) || 0;
  const cacheRead = Number(cache.read) || 0;
  const cacheWrite = Number(cache.write) || 0;
  const total = Number(tokens.total) || (input + output + reasoning + cacheRead + cacheWrite);
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: reasoning,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    total_tokens: total,
  };
}

function aggregateTurnUsage(turn, fallbackFinalMessage) {
  const msgs = Array.from(turn?.assistantMessagesMap?.values() || []);
  if (msgs.length > 0 && msgs.some((m) => m && m.tokens)) {
    let latestInput = 0;
    let latestCacheRead = 0;
    let latestCacheWrite = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let totalCost = 0;

    for (const m of msgs) {
      const tok = m.tokens;
      if (tok && typeof tok === 'object') {
        const cache = tok.cache && typeof tok.cache === 'object' ? tok.cache : {};
        totalOutput += Number(tok.output) || 0;
        totalReasoning += Number(tok.reasoning) || 0;
        latestInput = Number(tok.input) || latestInput;
        latestCacheRead = Number(cache.read) || latestCacheRead;
        latestCacheWrite = Number(cache.write) || latestCacheWrite;
      }
      if (typeof m.cost === 'number' && Number.isFinite(m.cost) && m.cost > 0) {
        totalCost += m.cost;
      }
    }

    return {
      input_tokens: latestInput,
      output_tokens: totalOutput,
      reasoning_tokens: totalReasoning,
      cache_read_input_tokens: latestCacheRead,
      cache_creation_input_tokens: latestCacheWrite,
      total_tokens: latestInput + latestCacheRead + latestCacheWrite + totalOutput + totalReasoning,
      ...(totalCost > 0 ? { cost: totalCost } : {}),
    };
  }

  // A usage event can arrive before the assistant message id. It is still a
  // turn fact, so use it as the fallback instead of dropping it with the
  // synthetic record.
  if (turn?.pendingUsage?.tokens) {
    const pending = tokensToUsage(turn.pendingUsage.tokens);
    if (pending) {
      if (typeof turn.pendingUsage.cost === 'number' && turn.pendingUsage.cost > 0) {
        pending.cost = turn.pendingUsage.cost;
      }
      return pending;
    }
  }

  const stepTokensList = Array.from(turn?.stepTokensMap?.values() || []);
  if (stepTokensList.length > 0) {
    let latestInput = 0;
    let latestCacheRead = 0;
    let latestCacheWrite = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    for (const tok of stepTokensList) {
      if (tok && typeof tok === 'object') {
        const cache = tok.cache && typeof tok.cache === 'object' ? tok.cache : {};
        totalOutput += Number(tok.output) || 0;
        totalReasoning += Number(tok.reasoning) || 0;
        latestInput = Number(tok.input) || latestInput;
        latestCacheRead = Number(cache.read) || latestCacheRead;
        latestCacheWrite = Number(cache.write) || latestCacheWrite;
      }
    }
    const cost = typeof fallbackFinalMessage?.cost === 'number' ? fallbackFinalMessage.cost : undefined;
    return {
      input_tokens: latestInput,
      output_tokens: totalOutput,
      reasoning_tokens: totalReasoning,
      cache_read_input_tokens: latestCacheRead,
      cache_creation_input_tokens: latestCacheWrite,
      total_tokens: latestInput + latestCacheRead + latestCacheWrite + totalOutput + totalReasoning,
      ...(cost !== undefined ? { cost } : {}),
    };
  }

  const base = tokensToUsage(fallbackFinalMessage?.tokens ?? turn?.stepTokens);
  if (base && typeof fallbackFinalMessage?.cost === 'number') base.cost = fallbackFinalMessage.cost;
  return base;
}

// =============================================================================
// Serve + SDK + SSE lifecycle
// =============================================================================

/**
 * Ensure `opencode serve` is running and the SDK/SSE plumbing is ready for the
 * given working directory. Idempotent — cheap after the first call, and one SSE
 * subscription is maintained per distinct directory.
 *
 * @param {string} directory - working directory to scope the SSE subscription to
 */
async function _ensureReady(directory) {
  // Reset auto-restart budget whenever user actively initiates a request
  serveManager.resetRestartAttempts();

  // Engine first: resolve CLI → make a server reachable → capability-probe →
  // lock the mode. "Process ready" and "engine ready" are two different things;
  // conflating them is what let requests go out on a guessed v1 route.
  await engineRegistry.ensure();

  // Path ①: re-launch serve on send if it crashed between requests.
  // `_serveStarted` stays true after a crash, so also check the live process.
  // (No-op when ensure() just started or reused a server.)
  if (!_serveStarted || !serveManager.isRunning()) {
    await serveManager.start(DEFAULT_PORT);
    _serveStarted = true;
  }
  const url = serveManager.getServerUrl() || `http://localhost:${DEFAULT_PORT}`;
  // (Re)bind the SDK client to the actual server URL.
  sdk.setBaseUrl(url);
    if (!_sseSubs.has(directory) && !_sseSubPromises.has(directory)) {
    const subPromise = (async () => {
      const controller = new AbortController();
      const stream = await sdk.subscribeEvents(directory, controller.signal);
      _sseSubs.set(directory, { stream, controller });
      // Kick off the per-directory event loop detached from the request context
      // that created it. The loop is long-lived; if it inherited a request id,
      // all subsequent SSE events would be mis-tagged to that stale id. It runs
      // with an empty identity record — `_handleEvent()` installs the correct
      // one per event, including for events that have no active turn.
      requestContext.run({ id: null, sessionId: null, turnId: null, seq: null }, () => {
        _runSseLoop(stream, directory).catch((err) => {
          logDebug('SSE loop exited:', err?.message || err);
        });
      });
    })();
    _sseSubPromises.set(directory, subPromise);
    try {
      await subPromise;
    } finally {
      _sseSubPromises.delete(directory);
    }
  } else if (_sseSubPromises.has(directory)) {
    await _sseSubPromises.get(directory);
  }
  _sdkPrepared = true;
}

async function _runSseLoop(stream, directory) {
  let unexpectedDeath = false;
  try {
    for await (const evt of stream) {
      try {
        _handleEvent(evt);
      } catch (err) {
        logDebug('event handler error:', err?.message || err);
      }
    }
    // The iterator ended without an exception — for a server-sent-events
    // subscription this only happens when the connection died silently.
    const sub = _sseSubs.get(directory);
    if (!(sub && sub.controller.signal.aborted)) {
      unexpectedDeath = true;
    }
  } catch (err) {
    // AbortController.abort() closes the stream with an AbortError — expected on shutdown.
    const sub = _sseSubs.get(directory);
    if (sub && sub.controller.signal.aborted) return;
    logDebug('SSE stream ended unexpectedly:', err?.message || err);
    unexpectedDeath = true;
  } finally {
    // A dead stream must be re-established on the next turn.
    const sub = _sseSubs.get(directory);
    if (sub && sub.stream === stream) {
      _sseSubs.delete(directory);
    }
  }

  if (unexpectedDeath) {
    // Without the event stream no `session.idle` can ever arrive, so any
    // in-flight turns would hang forever. Settle them with an error so the
    // host's send returns and the frontend loading state ends. The stream is
    // re-established on the next request via _ensureReady().
    logDebug('SSE stream died — failing all active turns for', directory);
    for (const [sessionID, turn] of _activeTurns) {
      if (turn.settled) continue;
      logDebug('failing active turn due to SSE death:', sessionID);
      _settleTurn(turn, { success: false, error: { message: 'Event stream disconnected' }, reason: 'disconnected' });
    }
  }
}

// =============================================================================
// SSE → marker mapping
// =============================================================================

/**
 * Route a single SSE event to its session's active turn (if any) and emit
 * markers. Uses `properties` (the runtime shape, verified against opencode
 * 1.18.x) with a `data` fallback for older/newer servers.
 */
/**
 * Server-provided monotonic sequence within a session (`durable.seq`).
 *
 * The aggregate of `durable` is the session (`aggregateID === sessionID`), so
 * this is a *session*-level counter, not a turn-level one. It is used for two
 * things: ordering events within a session, and defining `turnId` (see
 * `_handleEvent`). Servers that don't send it yield `null`, and consumers
 * degrade to arrival order.
 */
function _resolveSeq(evt, props) {
  const raw = props?.durable?.seq ?? evt?.durable?.seq ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function _rememberMessageSession(messageID, sessionID) {
  if (typeof messageID !== 'string' || !messageID || !sessionID) return;
  _messageSessions.set(messageID, sessionID);
  if (_messageSessions.size > MAX_TRACKED_MESSAGES) {
    const oldest = _messageSessions.keys().next().value;
    if (oldest !== undefined) _messageSessions.delete(oldest);
  }
}

function _handleEvent(evt) {
  const props = (evt && evt.properties && typeof evt.properties === 'object')
    ? evt.properties
    : ((evt && evt.data && typeof evt.data === 'object') ? evt.data : {});
  const type = typeof evt?.type === 'string' ? evt.type : '';
  const sessionScoped = type.startsWith('session.');
  const messageID = props?.info?.id
    || props?.part?.messageID
    || props?.messageID
    || evt?.info?.id
    || evt?.properties?.info?.id
    || evt?.messageID;
  // `props.info.id` is the *message* id on message events and the *session* id
  // on session events. Only the latter may be used as a session identity;
  // preferring it unconditionally used to make a v1 `message.updated` resolve
  // to its own message id, so the compaction message missed its turn and the
  // summary leaked into the transcript as ordinary text.
  const sessionID = props?.sessionID
    || props?.sessionId
    || props?.session_id
    || props?.info?.sessionID
    || props?.info?.sessionId
    || props?.part?.sessionID
    || props?.part?.sessionId
    || (sessionScoped ? (props?.info?.id || props?.id) : undefined)
    || evt?.sessionID
    || evt?.sessionId
    || evt?.properties?.sessionID
    || evt?.data?.sessionID
    || (sessionScoped ? (evt?.info?.id || evt?.properties?.info?.id) : undefined)
    || (typeof messageID === 'string' ? _messageSessions.get(messageID) : undefined)
    // Old v1 messages can omit `sessionID` entirely but still name the user
    // message they answer. That parent was indexed when its part/update
    // arrived, so it recovers the session without guessing.
    || (typeof props?.info?.parentID === 'string' ? _messageSessions.get(props.info.parentID) : undefined);
  if (sessionID && type.startsWith('message.') && typeof messageID === 'string' && messageID) {
    _rememberMessageSession(messageID, sessionID);
  }
  const seq = _resolveSeq(evt, props);
  const turn = sessionID ? _activeTurns.get(sessionID) : null;
  if (turn) {
    turn.lastActivityAt = Date.now();
    // turnId is the `durable.seq` of the turn's FIRST event. Because `seq` is
    // monotonic per session, this makes turnIds strictly increasing and unique
    // across turns without inventing a counter (which would break on restart).
    if (turn.turnId == null && seq != null) turn.turnId = seq;
  }

  // Attach identity unconditionally. Even an event with no active turn — a
  // tracked session's `session.created`, a `message.removed`, a late error —
  // still knows which session it belongs to, and emitting it with no identity
  // is exactly what let it leak into an unrelated session. `fn()` bare is never
  // correct here.
  requestContext.run(
    {
      id: turn?.requestId ?? null,
      sessionId: sessionID ?? null,
      turnId: turn?.turnId ?? null,
      seq,
    },
    () => _dispatchInnerEvent(type, props, sessionID, turn, evt),
  );
}

/**
 * Emit `[QUESTION_REQUEST]` for a question tool call, derived from the tool
 * event rather than from the `question.asked` SSE event.
 *
 * <p>Why derive it here: on opencode v2 the `question.asked` event's properties
 * carry neither `id` nor `sessionID` (verified against a live v2.0.27 server —
 * the daemon's own log prints an empty requestId and the line falls through to
 * raw stderr with no identity), so the marker it would emit has no envelope
 * identity and the host demotes it to a plain log line. The tool event, by
 * contrast, *does* resolve a session (that is how `emitToolUseMessage` reaches
 * the right tab) and carries the full `input.questions` payload.</p>
 *
 * <p>Engine scope: `session.tool.input` / `session.tool.called` are v2 event
 * names. v1 reports the same tool call through `message.part.updated` →
 * `_handleToolPart`, which is deliberately left alone — v1's `question.asked`
 * event does carry identity and already works. The two paths therefore never
 * both fire for one engine, and `turn.questionPrompted` makes that a guarantee
 * rather than an assumption.</p>
 *
 * @param {object} turn        active turn record (owns the de-dup set)
 * @param {string} sessionID   session the event belongs to
 * @param {string} callID      tool call id (also the webview's lookup key)
 * @param {string} name        resolved tool name
 * @param {object} input       tool input
 */
function maybeEmitQuestionPrompt(turn, sessionID, callID, name, input) {
  if (name !== 'question') return;
  if (!sessionID) return;
  if (turn.questionPrompted?.has(callID)) return;

  const questions = Array.isArray(input?.questions) ? input.questions : [];
  if (questions.length === 0) return;

  turn.questionPrompted.add(callID);

  // Reuse the canonical normalizer so the payload shape matches what the
  // `question.asked` path produces — the host parser and the webview card read
  // exactly one shape.
  const request = normalizeQuestionRequest({
    id: callID,
    sessionID,
    questions,
    tool: callID,
  });
  logDebug('question prompt derived from tool event:', callID, 'session:', sessionID,
    'questions:', request.questions.length);
  emitJsonStringMarker('[QUESTION_REQUEST]', request);
}

// ── canonical todos ─────────────────────────────────────────────────────────

function normalizeTodoStatus(value) {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (status === 'completed' || status === 'done') return 'completed';
  if (status === 'in_progress' || status === 'in-progress' || status === 'active' || status === 'running') {
    return 'in_progress';
  }
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  return 'pending';
}

function normalizeTodoItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const candidates = [item.content, item.step, item.title, item.text, item.subject, item.description];
  const content = candidates.find((value) => typeof value === 'string' && value.trim());
  if (!content) return null;
  const normalized = {
    content: content.trim(),
    status: normalizeTodoStatus(item.status),
  };
  if (item.id !== undefined && item.id !== null) {
    normalized.id = String(item.id);
  }
  if (Array.isArray(item.blockedBy)) {
    normalized.blockedBy = item.blockedBy
      .map((id) => (id === undefined || id === null ? null : String(id)))
      .filter((id) => id !== null);
  }
  return normalized;
}

/**
 * Normalize a v1 `todo.updated` payload or a v2 `todowrite` input list.
 * Status is always one of pending/in_progress/completed/cancelled; the host
 * must not reinterpret `in_progress` as completed at turn end.
 */
export function normalizeTodoList(rawTodos) {
  if (!Array.isArray(rawTodos)) return null;
  return rawTodos.map(normalizeTodoItem).filter((item) => item !== null);
}

/**
 * Publish the latest canonical todo list for one session.
 *
 * Emits only on a real change. The first event establishes the list; an empty
 * array is meaningful and clears it. `revision` lets a client discard an older
 * snapshot that arrives after a newer one.
 *
 * @param {string} sessionID
 * @param {unknown} rawTodos
 * @param {string} source - event/tool name for diagnostics
 */
export function _emitTodos(sessionID, rawTodos, source = 'unknown') {
  if (!sessionID || typeof sessionID !== 'string') return;
  const todos = normalizeTodoList(rawTodos);
  if (todos === null) return;

  const signature = JSON.stringify(todos);
  const previous = _sessionTodos.get(sessionID);
  if (previous && previous.signature === signature) return;

  const revision = ++_todoRevision;
  _sessionTodos.set(sessionID, { revision, signature, todos });
  while (_sessionTodos.size > MAX_TRACKED_SESSIONS) {
    const oldest = _sessionTodos.keys().next().value;
    if (oldest === undefined) break;
    _sessionTodos.delete(oldest);
  }
  logDebug('todo updated:', sessionID, 'source:', source, 'count:', todos.length,
    'revision:', revision);
  emitJsonStringMarker('[TODO_UPDATED]', JSON.stringify({
    sessionID,
    revision,
    source,
    todos,
  }));
}

/** Read the current canonical list (used by tests and future history APIs). */
export function getSessionTodos(sessionID) {
  return _sessionTodos.get(sessionID)?.todos ?? null;
}

/** Test seam: drop canonical todo state between isolated cases. */
export function _resetTodosForTest() {
  _sessionTodos.clear();
  _todoRevision = 0;
}

/**
 * One-shot diagnostic for events this build does not handle.
 *
 * A silent `default: break` is how a whole class of "the dialog never shows
 * up" bugs stays invisible: the server is emitting an event whose name or
 * shape this version does not know, and nothing anywhere says so. Logging each
 * unknown type once per process turns that into a one-line answer in
 * `~/.opencode-idea-gui/opencode-plugin.log`.
 */
const _unloggedEventTypes = new Set();

function noteUnhandledEventType(type) {
  if (!type || _unloggedEventTypes.has(type)) return;
  _unloggedEventTypes.add(type);
  logDebug('unhandled event type (no case in this build):', type);
}

/**
 * Send one session title to the host, exactly once per value.
 *
 * <p>The engine's placeholders (`New session - <ISO>`, `Child session - <ISO>`)
 * are not conversation titles: they are the state in which the engine's own
 * auto-title generator runs. Forwarding them would paint a raw ISO string on
 * the tab and then be replaced seconds later, so they are dropped here — the
 * host keeps its localized placeholder until the engine names the session.</p>
 *
 * @param {string} sessionId
 * @param {unknown} rawTitle
 */
function _emitSessionTitle(sessionId, rawTitle) {
  if (!sessionId || typeof rawTitle !== 'string') return;
  const title = rawTitle.trim();
  if (!title) return;
  if (isDefaultSessionTitle(title)) return;
  if (_lastEmittedTitle.get(sessionId) === title) return;
  _lastEmittedTitle.set(sessionId, title);
  if (_lastEmittedTitle.size > TITLE_LOG_LIMIT) {
    const oldest = _lastEmittedTitle.keys().next().value;
    if (oldest !== undefined) _lastEmittedTitle.delete(oldest);
  }
  if (_lastTitleLogged.get(sessionId) !== title) {
    _lastTitleLogged.set(sessionId, title);
    if (_lastTitleLogged.size > TITLE_LOG_LIMIT) {
      const oldest = _lastTitleLogged.keys().next().value;
      if (oldest !== undefined) _lastTitleLogged.delete(oldest);
    }
    logInfo('title-event', `session=${sessionId} title="${title}"`);
  }
  emitJsonStringMarker('[SESSION_TITLE]', { sessionId, title });
}

/**
 * Name a session that has none yet, using the engine only.
 *
 * <p>Two engine paths, in order:</p>
 * <ol>
 *   <li><b>Engine's own generator.</b> v2 exposes it as
 *   {@code PATCH /api/session/:id {title: ""}} — the call the engine's TUI
 *   makes when a title is cleared. When it works the name is stored and
 *   published by the engine itself.</li>
 *   <li><b>Engine text generation + store.</b> In opencode 2.1.4 the call
 *   above answers 204 but produces no title (verified against a bare engine:
 *   no {@code session.renamed}, no title in the DB, while
 *   {@code POST /api/session/:id/generate} answers normally on the same
 *   session). The fallback therefore asks the engine to generate the title
 *   text with the session's own model and stores the answer as the session
 *   title. The name is still the engine's, and it lands in the engine, so the
 *   tab and opencode's own UI show the same title — the plugin never invents
 *   one from message text.</li>
 * </ol>
 *
 * <p>Called once per session after a successful first turn; a session that is
 * already named is left alone, so a user rename is never overwritten.</p>
 *
 * @param {string} sessionId
 * @param {string} [directory]
 */
async function _ensureEngineTitle(sessionId, directory) {
  // v1 names a session itself once the first turn exists; asking would be a
  // wasted round-trip on every turn.
  if (!sessionId || !engineRegistry.isV2() || _titleRequested.has(sessionId)) return;
  _titleRequested.add(sessionId);
  try {
    if (await _sessionHasRealTitle(sessionId, directory)) return;

    let asked = false;
    try {
      asked = await sdk.generateSessionTitle(sessionId, directory);
    } catch (err) {
      logDebug('title-request failed:', err?.message || err);
    }
    if (asked) {
      logInfo('title-request', `session=${sessionId} asked the engine to generate a title`);
      if (await _waitForEngineTitle(sessionId, directory, TITLE_WAIT_DELAYS_MS)) return;
    }

    const text = await sdk.generateSessionTitleText(sessionId, directory);
    const title = sdk.sanitizeGeneratedTitle(text);
    if (!title) {
      // Let a later turn try again instead of leaving the session permanently
      // unnamed after one bad generation.
      _titleRequested.delete(sessionId);
      logDebug('title-request: engine returned no usable title for', sessionId);
      return;
    }
    await sdk.updateSessionTitle(sessionId, title, directory);
    logInfo('title-request', `session=${sessionId} named by the engine: "${title}"`);
    // The engine also publishes `session.renamed`; emitting here means the tab
    // does not depend on that event arriving.
    _emitSessionTitle(sessionId, title);
  } catch (err) {
    _titleRequested.delete(sessionId);
    logDebug('title-request failed:', err?.message || err);
  }
}

/** @returns {Promise<boolean>} whether the session already carries a real title */
async function _sessionHasRealTitle(sessionId, directory) {
  try {
    const info = await sdk.getSession(sessionId, directory);
    const title = typeof info?.title === 'string' ? info.title.trim() : '';
    return !!title && !isDefaultSessionTitle(title);
  } catch {
    return false;
  }
}

/** @returns {Promise<boolean>} true as soon as the engine stores a real title */
async function _waitForEngineTitle(sessionId, directory, delays) {
  for (const delay of delays) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, delay);
      if (typeof timer?.unref === 'function') timer.unref();
    });
    if (await _sessionHasRealTitle(sessionId, directory)) return true;
  }
  return false;
}

/**
 * Re-read the session once after its turn settles and forward a title the SSE
 * stream did not deliver.
 *
 * <p>The engine generates the title asynchronously (a separate small-model
 * call forked at the first step), so the value can land just after the turn's
 * terminal event or be lost when the event stream reconnects mid-turn. One
 * read per settled turn is cheap and, unlike a poll, cannot rename anything:
 * it only mirrors whatever title the engine already has.</p>
 *
 * @param {string} sessionId
 */
function _scheduleTitleReconcile(sessionId) {
  if (!sessionId) return;
  const directory = _sessions.get(sessionId)?.directory;
  let attempt = 0;
  const tick = async () => {
    let info = null;
    try {
      info = await sdk.getSession(sessionId, directory);
    } catch {
      info = null;
    }
    const title = typeof info?.title === 'string' ? info.title : null;
    if (title && !isDefaultSessionTitle(title)) {
      requestContext.run({ id: null, sessionId }, () => {
        _emitSessionTitle(sessionId, title);
      });
      return;
    }
    attempt += 1;
    if (attempt < TITLE_RECONCILE_DELAYS_MS.length) {
      schedule(TITLE_RECONCILE_DELAYS_MS[attempt]);
    }
  };
  const schedule = (delay) => {
    try {
      const timer = setTimeout(tick, delay);
      if (typeof timer?.unref === 'function') timer.unref();
    } catch {
      // Timers unavailable (test seam/shutdown): skip the reconcile.
    }
  };
  schedule(TITLE_RECONCILE_DELAYS_MS[0]);
}

// =============================================================================
// Subagent lifecycle (v1 `task` / v2 `subagent`)
// =============================================================================

function _flattenText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(_flattenText).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Resolve the child session id from a launch acknowledgement.
 *
 * v2 carries it as `metadata.sessionID` on the tool part and inside the ack
 * output object; v1 carries it on `state.metadata`/`state.output`. All shapes
 * are tolerated here so the watch registration never depends on the engine.
 */
function _childSessionIdFrom({ metadata, input, output } = {}) {
  const candidates = [
    metadata?.sessionID, metadata?.sessionId,
    output?.sessionID, output?.sessionId,
    output?.metadata?.sessionID, output?.metadata?.sessionId,
    input?.sessionID, input?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  const text = _flattenToolOutput(output);
  const match = /"sessionI[dD]"\s*:\s*"([^"]+)"/.exec(text);
  return match ? match[1] : null;
}

/**
 * A background launch acknowledgement looks like
 * `{ "sessionID": "ses_…", "status": "running", "output": [ … ] }`.
 *
 * The input flag is authoritative when present; this shape is the fallback for
 * engine builds that deliver the flag and the result in separate events.
 */
function _looksLikeLaunchAck(output) {
  const text = _flattenToolOutput(output);
  return text.length > 0
    && /"status"\s*:\s*"running"/.test(text)
    && /"sessionI[dD]"\s*:/.test(text);
}

/** The tool input observed at call time, or the snapshot the turn kept. */
function _toolInputFrom(turn, callID, props) {
  if (props?.input && typeof props.input === 'object' && !Array.isArray(props.input)) return props.input;
  const raw = turn?.toolUseInput?.get(callID);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function _subagentDescriptionFrom(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['description', 'summary', 'task']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** Flatten a tool result from either engine: v1 sends a string, v2 a content array. */
function _flattenToolOutput(output) {
  if (output == null) return '';
  if (typeof output === 'string') return output;
  return sdk.flattenToolContent(output) || _flattenText(output);
}

/**
 * A notice that says the child started, not finished (`state="running"`).
 *
 * The input flag is authoritative for background launches, but some engine
 * builds drop it and only leave this acknowledgement, so it is a fallback in
 * exactly the same way as the `{"status":"running"}` object ack.
 */
function _isPendingSubagentState(state) {
  const value = typeof state === 'string' ? state.trim().toLowerCase() : '';
  return value === 'running' || value === 'pending' || value === 'started' || value === 'in_progress';
}

/**
 * Publish the canonical terminal state of a subagent call.
 *
 * Background launches carry an acknowledgement in the parent tool result; their
 * terminal state lives in the child session and is resolved by the watch list.
 * Inline (sync) calls are the opposite: the parent tool result IS the child's
 * final report, so it is terminal evidence and must be published here. Doing it
 * in core keeps `subagent.status` the single run-state contract for both modes:
 * the webview never has to decide that "a result means completed" once the
 * event has arrived.
 */
function _registerSubagentCall({
  parentSessionId,
  toolUseId,
  name,
  input,
  metadata,
  output,
  directory,
  terminal = false,
  isError = false,
}) {
  if (!isSubagentToolName(name) || !parentSessionId || !toolUseId) return null;
  const evidence = _flattenToolOutput(output);
  const notice = parseSubagentNotice(evidence);
  const background = isBackgroundLaunch(input)
    || _looksLikeLaunchAck(output)
    || _isPendingSubagentState(notice?.state);
  const description = _subagentDescriptionFrom(input) || notice?.description || '';
  const childSessionId = _childSessionIdFrom({ metadata, input, output })
    || notice?.childSessionId
    || null;

  if (!background) {
    if (!terminal) return null;
    // An inline call's result is the child's final report. No result text at
    // all is not terminal evidence: some builds deliver the launch ack in a
    // later event, and completing here would flip a background run on its ack.
    if (!isError && !notice && !evidence.trim()) return null;
    const call = { parentSessionId, toolUseId, description, childSessionId, directory };
    const status = canonicalStatus(notice?.state) || (isError ? 'failed' : 'completed');
    _emitSubagentStatus(call, status, { summary: notice?.body });
    logDebug('subagent', `inline terminal tool=${toolUseId} status=${status} parent=${parentSessionId}`);
    return call;
  }

  // A background launch that already failed never produced a child; publish the
  // failure instead of registering a watch that waits for a signal that cannot
  // arrive.
  if (terminal && isError) {
    const call = { parentSessionId, toolUseId, description, childSessionId, directory };
    _emitSubagentStatus(call, 'failed');
    return call;
  }

  const call = _subagentMonitor.register({
    parentSessionId,
    toolUseId,
    description,
    background,
    childSessionId,
    directory,
  });
  if (call) {
    logDebug('subagent', `watch registered tool=${toolUseId} parent=${parentSessionId} `
      + `child=${call.childSessionId || '-'} description=${call.description || '-'}`);
  }
  return call;
}

/**
 * Emit one terminal status for a watched subagent, exactly once.
 *
 * The marker is tagged with the PARENT session: the parent tab may be idle and
 * may not be streaming at all when a background child finishes, and the host
 * routes out-of-turn markers by that envelope session.
 */
function _emitSubagentStatus(call, status, { result, summary } = {}) {
  if (!call || !status || _subagentMonitor.hasEmitted(call.toolUseId)) return;
  if (!call.childSessionId) {
    const child = result?.childSessionID;
    if (typeof child === 'string' && child) call.childSessionId = child;
  }
  _subagentMonitor.markEmitted(call.toolUseId);

  // The notice body can be the child's whole report; keep the event payload
  // bounded the same way summarizeMessages bounds a transcript summary.
  const noticeText = typeof summary === 'string' ? summary.trim() : '';
  const clipped = noticeText.length > 500 ? `${noticeText.slice(0, 500)}…` : noticeText;
  const text = clipped || summarizeMessages(result?.messages);
  const payload = {
    parentSessionId: call.parentSessionId,
    toolUseId: call.toolUseId,
    childSessionId: call.childSessionId || null,
    status,
    ...(call.description ? { description: call.description } : {}),
    ...(text ? { summary: text } : {}),
  };
  logInfo('subagent', `terminal tool=${call.toolUseId} status=${status} `
    + `parent=${call.parentSessionId} child=${call.childSessionId || '-'}`);
  runWithIdentity(
    { sessionId: call.parentSessionId },
    () => emitJsonStringMarker('[SUBAGENT_STATUS]', payload),
  );
}

/**
 * Resolve a watch from one terminal signal.
 *
 * The child transcript is canonical, so a still-`running` transcript vetoes the
 * emission and keeps the watch (the notice path or the next parent settle will
 * try again). Only when the transcript cannot be read at all does the terminal
 * event itself decide the status.
 */
async function _resolveSubagentTerminal(call, hint) {
  if (!call) return false;
  let result = null;
  try {
    result = await _subagentHistoryReader({
      parentSessionId: call.parentSessionId,
      toolUseId: call.toolUseId,
      description: call.description,
      directory: call.directory,
    });
  } catch (error) {
    logWarn('subagent', `transcript read failed tool=${call.toolUseId} `
      + `${error?.message || String(error)}`);
  }

  const fromTranscript = result && result.success !== false ? canonicalStatus(result.status) : null;
  const status = fromTranscript || (result && result.success !== false ? null : canonicalStatus(hint));
  if (!status) {
    logDebug('subagent', `still running tool=${call.toolUseId} hint=${hint || '-'}`);
    return false;
  }
  _emitSubagentStatus(call, status, { result });
  return true;
}

function _handleSubagentChildTerminal(childSessionId, hint, { allowRetry = true } = {}) {
  const call = _subagentMonitor.resolveByChild(childSessionId);
  if (!call || call.inFlight) return Promise.resolve(false);
  call.inFlight = true;
  return _resolveSubagentTerminal(call, hint)
    .then((emitted) => {
      if (emitted || !allowRetry || !_subagentMonitor.get(call.toolUseId)) return emitted;
      // The child transcript can lag its terminal event by a few hundred ms.
      // One bounded re-read (never an interval); the notice path and the next
      // parent settle are still there if this also lands too early.
      const timer = setTimeout(() => {
        if (!_subagentMonitor.get(call.toolUseId)) return;
        _handleSubagentChildTerminal(childSessionId, hint, { allowRetry: false })
          .catch((error) => logWarn('subagent', `terminal retry failed ${error?.message || error}`));
      }, SUBAGENT_TERMINAL_RETRY_MS);
      timer.unref?.();
      return emitted;
    })
    .finally(() => {
      call.inFlight = false;
    });
}

/**
 * The engine writes a synthetic parent message when a background child ends:
 * {@code <subagent sessionID="…" state="completed" description="…">…</subagent>}.
 * Because it arrives outside any parent turn it must be handled here, not in
 * `_handlePartUpdated`.
 */
function _maybeHandleSubagentNotice(props, parentSessionId) {
  const part = props?.part;
  if (!part || part.type !== 'text') return;
  _handleSubagentNoticeText(part.text, parentSessionId);
}

/** `message.updated` can carry the whole part list instead of a single part. */
function _maybeHandleSubagentNoticeFromMessage(props, parentSessionId) {
  const parts = Array.isArray(props?.parts) ? props.parts : [];
  for (const part of parts) {
    if (!part || part.type !== 'text') continue;
    _handleSubagentNoticeText(part.text, parentSessionId);
  }
}

function _handleSubagentNoticeText(text, parentSessionId) {
  const notice = parseSubagentNotice(text);
  if (!notice) return;

  let call = _subagentMonitor.resolveByChild(notice.childSessionId);
  if (!call && parentSessionId) {
    call = _subagentMonitor.findByDescription(parentSessionId, notice.description);
    if (call) _subagentMonitor.attachChild(call.toolUseId, notice.childSessionId);
  }
  if (!call) return;
  const status = canonicalStatus(notice.state);
  if (!status) return;
  _emitSubagentStatus(call, status, { summary: notice.body });
}

/**
 * One-shot reconciliation when a parent turn settles.
 *
 * Not a timer: it runs once per settle and exists for the race where the child
 * finished before its watch was registered (or before the terminal event was
 * delivered). A still-running child simply stays watched.
 */
function _reconcileSubagentsForParent(parentSessionId) {
  if (!parentSessionId) return Promise.resolve([]);
  const pending = [];
  for (const call of _subagentMonitor.pendingForParent(parentSessionId)) {
    if (call.inFlight || _subagentMonitor.hasEmitted(call.toolUseId)) continue;
    call.inFlight = true;
    pending.push(_resolveSubagentTerminal(call, null).finally(() => {
      call.inFlight = false;
    }));
  }
  return Promise.all(pending);
}

/** Test seams for the subagent watch list (not part of the daemon API). */
export function _setSubagentHistoryReaderForTest(reader) {
  _subagentHistoryReader = typeof reader === 'function' ? reader : getSubagentHistory;
}

export function _resetSubagentsForTest() {
  _subagentMonitor.reset();
  _subagentHistoryReader = getSubagentHistory;
}

export { _subagentMonitor };
export {
  _handleSubagentChildTerminal,
  _reconcileSubagentsForParent,
};

/**
 * Normalize the revert payload used by both engines.
 *
 * v1 exposes it as `session.info.revert`; v2's lifecycle events carry it under
 * `session.revert.staged`. The field spelling is `messageID` on the wire, but
 * accept `messageId`/`message_id` too so a future bridge shape cannot silently
 * blank the boundary.
 *
 * @param {unknown} revert
 * @returns {{ messageID: string } | null}
 */
function _normalizeRevertState(revert) {
  if (!revert || typeof revert !== 'object') return null;
  const messageID = typeof revert.messageID === 'string'
    ? revert.messageID
    : typeof revert.messageId === 'string'
      ? revert.messageId
      : typeof revert.message_id === 'string'
        ? revert.message_id
        : '';
  return { messageID };
}

/**
 * Emit the canonical revert-state marker consumed by both hosts.
 *
 * This is the only place that serializes revert state, so v1's session-info
 * path and v2's lifecycle-event path cannot drift in shape.
 */
function _emitRevertState(sessionID, revert) {
  if (!sessionID) return;
  const state = _normalizeRevertState(revert);
  emitJsonStringMarker('[REVERT_STATE]', {
    hasRevert: !!state,
    messageId: state?.messageID ?? '',
  });
}

/**
 * Apply a staged v2 revert before a prompt/shell turn starts.
 *
 * v1 deletes the reverted tail implicitly when the next prompt runs. v2 keeps
 * the pointer until `POST /revert/commit`, so without this the host keeps
 * replaying the old boundary and the placeholder bar survives the send. A
 * missing staged revert is a normal no-op; a tracked-but-stale pointer is still
 * cleared so the UI cannot keep showing a boundary the server no longer has.
 */
async function _commitStagedRevert(sessionId, directory) {
  if (!sessionId || !engineRegistry.isV2()) {
    return;
  }
  const tracked = _sessions.get(sessionId)?.revert;
  let committed = false;
  try {
    committed = await sdk.commitRevertSession(sessionId, directory);
  } catch (err) {
    // The prompt must still go out; a failed commit is logged and the normal
    // turn/cleanup path remains the final authority.
    logDebug('commit staged revert failed (ignored):', err?.message || err);
  }
  if (!committed && !tracked) {
    return;
  }
  const existing = _sessions.get(sessionId);
  if (existing) {
    trackSession(sessionId, { ...existing, revert: undefined });
  }
  _emitRevertState(sessionId, null);
}

/**
 * Resolve the next revert state for a v2 lifecycle event.
 *
 * - staged:   a revert pointer now exists
 * - committed: the next prompt applied the revert cleanup; pointer is gone
 * - cleared:   unrevert explicitly cleared the pointer
 *
 * v1 has no equivalent event family; it keeps reporting through
 * `session.updated.info.revert`.
 */
function _revertStateForLifecycle(type, props) {
  if (type === 'session.revert.staged') {
    return _normalizeRevertState(props?.revert ?? props?.info?.revert) ?? { messageID: '' };
  }
  if (type === 'session.revert.committed' || type === 'session.revert.cleared') {
    return null;
  }
  return undefined;
}

/**
 * Remember the compaction currently running for a session.
 *
 * <p>Repeated `started` signals for the same session belong to the same
 * compaction (the engine runs one at a time), so the first start time wins and
 * a later id only fills in what was missing.</p>
 */
function _isPersistedMessageID(value) {
  return typeof value === 'string' && value.startsWith('msg_');
}

function _rememberCompletedCompaction(sessionID, entry) {
  if (!sessionID || !entry) return;
  const id = entry.outputMessageID || entry.messageID;
  if (!id) return;
  const key = `${sessionID}:${id}`;
  _completedCompactions.add(key);
  if (_completedCompactions.size > MAX_COMPLETED_COMPACTIONS) {
    const oldest = _completedCompactions.values().next().value;
    if (oldest !== undefined) _completedCompactions.delete(oldest);
  }
}

function _isCompletedCompaction(sessionID, messageID) {
  return Boolean(sessionID && messageID && _completedCompactions.has(`${sessionID}:${messageID}`));
}

function _beginActiveCompaction(sessionID, { messageID, reason, startedAt } = {}) {
  if (!sessionID) return null;
  const existing = _activeCompactions.get(sessionID);
  const incomingID = _isPersistedMessageID(messageID) ? messageID : '';
  const entry = {
    messageID: existing?.messageID || incomingID,
    // The summary message's persisted id is the only identity that survives a
    // history reload. `inputID` / `evt_...` must never take its place.
    outputMessageID: existing?.outputMessageID || '',
    reason: reason || existing?.reason || 'auto',
    startedAt: existing?.startedAt
      ?? (typeof startedAt === 'number' && startedAt > 0 ? startedAt : Date.now()),
    summary: existing?.summary || '',
    tokens: existing?.tokens ?? null,
    recent: existing?.recent ?? null,
    startedSent: existing?.startedSent === true,
    timer: existing?.timer ?? null,
  };
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(
    () => _failStaleCompaction(sessionID, 'compaction timed out'),
    COMPACTION_TTL_MS,
  );
  entry.timer.unref?.();
  _activeCompactions.set(sessionID, entry);
  return entry;
}

/**
 * Start (or enrich) a compaction and emit `[COMPACTION_STARTED]` at most once.
 *
 * <p>v1 reports the same compaction through a `part.type=compaction` marker, a
 * `message.updated` and (for a user-issued `/compact`) an explicit `started`.
 * The host must see one STARTED per compaction, not one per signal.</p>
 */
function _emitCompactionStarted(sessionID, { messageID, reason, startedAt } = {}, turn = null) {
  const entry = _beginActiveCompaction(sessionID, { messageID, reason, startedAt });
  if (!entry) return null;
  if (turn) {
    turn.isCompaction = true;
    // A new compaction in the same turn re-arms the terminal guard.
    turn.compactionTerminated = false;
  }
  if (!entry.startedSent) {
    entry.startedSent = true;
    emitJsonStringMarker('[COMPACTION_STARTED]', {
      sessionID,
      messageID: entry.outputMessageID || entry.messageID || '',
      reason: entry.reason,
      startedAt: entry.startedAt,
    });
  }
  return entry;
}

/**
 * Clear the turn-level compaction routing flag.
 *
 * <p>`turn.isCompaction` is only a routing convenience. Leaving it set after
 * one compaction used to swallow the answer that follows: the engine continues
 * the same turn after `session.compacted`, so every subsequent delta stayed in
 * the compaction channel.</p>
 */
function _resetTurnCompaction(turn) {
  if (!turn) return;
  turn.isCompaction = false;
  turn.compactionTerminated = true;
  turn.compactionSummary = '';
  turn.compactionMessageID = '';
  turn.compactionStartedAt = undefined;
  turn.compactionReason = undefined;
}

/** Forget the running compaction and cancel its TTL timer. */
function _endActiveCompaction(sessionID) {
  if (!sessionID) return;
  const entry = _activeCompactions.get(sessionID);
  if (entry?.timer) clearTimeout(entry.timer);
  _activeCompactions.delete(sessionID);
}

/**
 * The engine never reported a terminal event: close the live card with a
 * host-observed timeout.
 *
 * <p>This is not an opencode compaction status. `observed` and `source` mark
 * it as a host-local fallback so callers can tell it apart from an engine
 * terminal event.</p>
 */
function _failStaleCompaction(sessionID, message) {
  const entry = _activeCompactions.get(sessionID);
  if (!entry) return;
  _rememberCompletedCompaction(sessionID, entry);
  _endActiveCompaction(sessionID);
  _resetTurnCompaction(_activeTurns.get(sessionID));
  clearManualCompaction(sessionID);
  logWarn('[compaction] terminal missing:', sessionID, message);
  emitJsonStringMarker('[COMPACTION_ENDED]', {
    sessionID,
    messageID: entry.outputMessageID || entry.messageID,
    reason: entry.reason,
    summary: entry.summary || '',
    failed: true,
    observed: true,
    source: 'host-timeout',
    error: message,
    startedAt: entry.startedAt,
  });
  // Resolve after the marker so the host closes the optimistic record first.
  resolvePendingCompaction(sessionID, false, message);
}

/**
 * v1 marks an automatic compaction by writing a `compaction` part onto the
 * user message that triggered it. It arrives before the summary starts, so it
 * is the earliest and most version-stable signal; `message.updated` alone is
 * not enough on builds whose streaming info omits `mode`.
 */
function _maybeHandleCompactionPart(props, sessionID, turn) {
  const part = props?.part;
  if (!part || part.type !== 'compaction') return;
  const sid = sessionID || part.sessionID;
  if (!sid) return;
  const reason = compactionReasonFor(sid, part.auto === false ? 'manual' : 'auto');
  const startedAt = typeof part.time?.created === 'number' ? part.time.created : undefined;
  logDebug('[compaction] part detected:', sid, 'auto:', part.auto, 'overflow:', part.overflow);
  _emitCompactionStarted(sid, { reason, startedAt }, turn);
}

/**
 * A session went idle while a compaction was still marked running.
 *
 * <p>Normally `ended`/`failed` lands first, but an automatic compaction that
 * fails inside the engine returns without publishing a terminal event. Wait a
 * short grace so a late terminal can still win, then close the card.</p>
 */
function _scheduleIdleCompactionSettle(sessionID) {
  const entry = sessionID ? _activeCompactions.get(sessionID) : null;
  if (!entry) return;
  const timer = setTimeout(() => {
    const current = _activeCompactions.get(sessionID);
    if (!current || current.startedAt !== entry.startedAt) return;
    _failStaleCompaction(sessionID, 'compaction ended without a result');
  }, COMPACTION_IDLE_GRACE_MS);
  timer.unref?.();
}

function _dispatchInnerEvent(type, props, sessionID, turn, evt) {
  switch (type) {
    case 'session.created':
    case 'session.updated':
    case 'session.renamed':
    case 'session.initialize': {
      // Track the session's directory. The [SESSION_ID] marker is emitted by the
      // send/preconnect path itself (authoritative), so we only record state here.
      const id = sessionID || props?.info?.id || props?.id || props?.sessionId;
      if (id) {
        const info = props?.info;
        const revert = info?.revert ?? props?.revert;
        // v1 reports the pointer as part of session info. A present field is
        // authoritative even outside a turn (history hydration); when the field
        // is absent, keep both the tracked pointer and the historical
        // active-turn gate so ordinary session updates cannot erase a live
        // revert by omission.
        const hasRevertField = (info && Object.prototype.hasOwnProperty.call(info, 'revert'))
          || Object.prototype.hasOwnProperty.call(props ?? {}, 'revert');
        const trackedRevert = hasRevertField
          ? (_normalizeRevertState(revert) ?? undefined)
          : _sessions.get(id)?.revert;
        trackSession(id, {
          directory: info?.directory || props?.directory || _sessions.get(id)?.directory,
          revert: trackedRevert,
        });
        if (turn || hasRevertField) {
          _emitRevertState(id, revert);
        }
        // Emit session title update to frontend
        const rawTitle = info?.title || props?.title || props?.name || info?.name;
        _emitSessionTitle(id, rawTitle);
      }
      break;
    }
    case 'session.revert.staged':
    case 'session.revert.committed':
    case 'session.revert.cleared': {
      // v2 splits revert into lifecycle events. They are authoritative and are
      // not tied to an active turn: `committed` arrives at the start of the next
      // prompt, `cleared` on unrevert. Without this branch the host keeps the
      // old boundary and replays it on the next tab activation.
      if (!sessionID) break;
      const next = _revertStateForLifecycle(type, props);
      const existing = _sessions.get(sessionID);
      trackSession(sessionID, {
        directory: existing?.directory,
        revert: next ?? undefined,
      });
      _emitRevertState(sessionID, next);
      break;
    }
    case 'message.part.updated':
    case 'message.part.created':
      // Background children end outside the parent turn, so the engine's
      // synthetic notice has to be inspected before the turn gate.
      _maybeHandleSubagentNotice(props, sessionID);
      // The compaction marker is authoritative on its own; do not hide it
      // behind `turn` (manual compaction may run without an active turn).
      _maybeHandleCompactionPart(props, sessionID, turn);
      // Record-level fact: one part created or changed. Carries its owner so
      // the host can update the right row without guessing.
      {
        const part = props?.part;
        const ownerSession = sessionID || turn?.sessionId || null;
        if (ownerSession && part && typeof part === 'object' && part.id) {
          const ownerMessage = typeof props?.messageID === 'string' && props.messageID
            ? props.messageID
            : (typeof part.messageID === 'string' ? part.messageID : '');
          if (!(engineRegistry.isV2()
              && turn?.shellMessageIds
              && ownerMessage
              && turn.shellMessageIds.has(ownerMessage))) {
            emitPart({ sessionID: ownerSession, messageID: ownerMessage, part });
          }
        }
      }
      if (turn) _handlePartUpdated(props, turn);
      break;
    case 'message.part.delta':
      if (turn) _handlePartDelta(props, turn, sessionID);
      break;
    case 'message.updated': {
      // Track assistant message info (id/role/tokens/cost) for MESSAGE_END and turn usage aggregation.
      if (props?.info && typeof props.info === 'object') {
        const info = props.info;
        // Record-level fact: the whole record, id-stable and repeatable.
        // `parts` is null when the engine only sent the header; the host must
        // then keep the parts it already collected.
        {
          const ownerSession = sessionID || info.sessionID || turn?.sessionId || null;
          // v2 owns the shell row through `session.shell.started/ended`, so its
          // engine message is duplicate plumbing. v1 has no such record synthesis
          // and its shell message is the only user prompt row; `buildRecord`
          // normalizes its role to `user`, so it must pass through.
          const rawShell = info.type === 'shell' || info.role === 'shell';
          const shellMessage = engineRegistry.isV2() && (
            rawShell
            || Boolean(turn?.shellMessageIds && typeof info.id === 'string' && turn.shellMessageIds.has(info.id))
          );
          const recordIsCompaction = info.role === 'compaction'
            || info.type === 'compaction'
            || info.mode === 'compaction'
            || info.agent === 'compaction'
            || info.isCompactSummary === true
            || info.summary === true;
          if (ownerSession && typeof info.id === 'string' && info.id
              && !shellMessage && !recordIsCompaction) {
            let recordParts = Array.isArray(props.parts) ? props.parts : null;
            // v1 shell history/live may provide only a tool part; keep the
            // command text so the row is a user turn, not a tool_result carrier.
            if (!engineRegistry.isV2() && rawShell && typeof info.command === 'string'
                && info.command && !(recordParts || []).some((part) => part?.type === 'text')) {
              recordParts = [
                ...(recordParts || []),
                { id: `${info.id}:prompt`, type: 'text', text: `!${info.command}` },
              ];
            }
            emitRecord(ownerSession, buildRecord({
              ...info,
              turnID: turn?.turnID ?? info.turnID,
            }, recordParts));
          }
        }
        const isCompaction = info.role === 'compaction'
          || info.type === 'compaction'
          || info.mode === 'compaction'
          || info.agent === 'compaction'
          || info.isCompactSummary === true
          || info.summary === true;
        const compactSessionID = sessionID || info.sessionID || turn?.sessionId;
        if (isCompaction && compactSessionID) {
          // A late duplicate update for a compaction that already ended must
          // not create a second record and swallow the post-compaction answer.
          const alreadyEnded = !_activeCompactions.has(compactSessionID)
            && _isCompletedCompaction(compactSessionID, info.id);
          if (!alreadyEnded) {
            const entry = _emitCompactionStarted(compactSessionID, {
              messageID: info.id,
              // The engine's own `reason` cannot tell a user `/compact` from
              // its context-window compaction; the manual mark can.
              reason: compactionReasonFor(compactSessionID, info.reason),
              startedAt: typeof info.time?.created === 'number' ? info.time.created : undefined,
            }, turn);
            if (entry) {
              if (_isPersistedMessageID(info.id)) entry.outputMessageID = info.id;
              if (info.tokens && typeof info.tokens === 'object') entry.tokens = info.tokens;
            }
          }
        }
        const isAssistant = info.role === 'assistant' || info.type === 'assistant';
        if (turn && isAssistant && !isCompaction) {
          if (turn.pendingUsage) {
            // A usage event may arrive before the engine names the assistant
            // message. Attach that fact to the real message instead of keeping
            // a synthetic `default` record.
            if (!info.tokens) info.tokens = turn.pendingUsage.tokens;
            if (info.cost == null) info.cost = turn.pendingUsage.cost;
            turn.pendingUsage = null;
          }
          turn.lastInfo = info;
          if (info.id) {
            turn.assistantMessagesMap.set(info.id, info);
          }
        }
      }
      _maybeHandleSubagentNoticeFromMessage(props, sessionID);
      break;
    }
    case 'message.removed':
      // Where a revert actually lands. opencode's revert only writes a "void from
      // here on" pointer; the real deletion happens on the next prompt: the server
      // runs cleanup(session) first (removing every message from the revert point
      // onward) and only then persists the new user message. cleanup publishes
      // `message.removed` per deleted message.
      //
      // The host must mirror that deletion. Otherwise its state keeps carrying the
      // voided messages, and the next send pushes them straight back to the webview
      // — which is why reverted messages "came back to life" after sending.
      //
      // Not gated on `turn`: the turn is registered before promptAsync so it does
      // exist here, but a removal is authoritative state and should sync regardless.
      if (sessionID && _sessions.has(sessionID) && typeof props?.messageID === 'string' && props.messageID) {
        emitJsonStringMarker('[MESSAGE_REMOVED]', {
          sessionID,
          messageID: props.messageID,
        });
        emitRecordRemoved({ sessionID, messageIDs: [props.messageID] });
      }
      break;
    case 'session.reasoning.started': {
      if (turn) {
        const sid = sessionID || turn.sessionId;
        if (sid && _activeCompactions.has(sid)) break;
        const messageID = _currentAssistantMessageID(turn, props);
        _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
        const partID = _v2PartID(messageID, 'reasoning', props);
        if (partID) {
          emitPart({
            sessionID: sid,
            messageID,
            part: { id: partID, type: 'reasoning', text: '' },
          });
        }
      }
      break;
    }
    case 'session.reasoning.delta':
      if (turn && typeof props?.delta === 'string' && props.delta) {
        const sid = sessionID || turn.sessionId;
        // Reasoning produced while the summary is being written is part of the
        // compaction, not of the answer. Forwarding it used to leave an extra
        // thinking bubble behind the card.
        if (sid && _activeCompactions.has(sid)) break;
        const isV2 = typeof props?.assistantMessageID === 'string' && Boolean(props.assistantMessageID);
        const messageID = _currentAssistantMessageID(turn, props);
        const partID = isV2
          ? _v2PartID(messageID, 'reasoning', props)
          : (typeof props?.partID === 'string' ? props.partID : '');
        if (!isV2) emitJsonStringMarker('[THINKING_DELTA]', props.delta);
        _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
        emitPartDelta({
          sessionID: sid,
          messageID,
          partID,
          kind: 'reasoning',
          text: props.delta,
        });
      }
      break;
    case 'session.reasoning.ended': {
      if (turn) {
        const sid = sessionID || turn.sessionId;
        if (sid && _activeCompactions.has(sid)) break;
        const messageID = _currentAssistantMessageID(turn, props);
        const partID = _v2PartID(messageID, 'reasoning', props);
        const text = typeof props?.text === 'string' ? props.text : '';
        _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
        if (partID && text) {
          emitPart({
            sessionID: sid,
            messageID,
            part: { id: partID, type: 'reasoning', text },
          });
        }
      }
      break;
    }
    case 'session.text.started': {
      if (turn) {
        const sid = sessionID || turn.sessionId;
        if ((sid && _activeCompactions.has(sid)) || turn.isCompaction) break;
        const messageID = _currentAssistantMessageID(turn, props);
        _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
        const partID = _v2PartID(messageID, 'text', props);
        if (partID) {
          emitPart({
            sessionID: sid,
            messageID,
            part: { id: partID, type: 'text', text: '' },
          });
        }
      }
      break;
    }
    case 'session.text.delta':
      if (turn && typeof props?.delta === 'string' && props.delta) {
        const sid = sessionID || turn.sessionId;
        const active = sid ? _activeCompactions.get(sid) : null;
        if (active) {
          active.summary += props.delta;
          emitJsonStringMarker('[COMPACTION_DELTA]', {
            sessionID: sid,
            text: props.delta,
          });
        } else if (turn.isCompaction) {
          // Compatibility for a turn explicitly marked by older callers.
          turn.compactionSummary = (turn.compactionSummary || '') + props.delta;
          emitJsonStringMarker('[COMPACTION_DELTA]', {
            sessionID: sid,
            text: props.delta,
          });
        } else {
          const isV2 = typeof props?.assistantMessageID === 'string' && Boolean(props.assistantMessageID);
          const messageID = _currentAssistantMessageID(turn, props);
          const partID = isV2
            ? _v2PartID(messageID, 'text', props)
            : (typeof props?.partID === 'string' ? props.partID : '');
          // v1 compatibility: no v2 assistantMessageID means the legacy
          // delta channel is still the only carrier. v2 never dual-writes.
          if (!isV2) emitJsonStringMarker('[CONTENT_DELTA]', props.delta);
          _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
          emitPartDelta({
            sessionID: sid,
            messageID,
            partID,
            kind: 'text',
            text: props.delta,
          });
        }
      }
      break;
    case 'session.text.ended': {
      if (turn) {
        const sid = sessionID || turn.sessionId;
        const active = sid ? _activeCompactions.get(sid) : null;
        if (active || turn.isCompaction) break;
        const messageID = _currentAssistantMessageID(turn, props);
        const partID = _v2PartID(messageID, 'text', props);
        const text = typeof props?.text === 'string' ? props.text : '';
        _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
        if (partID && text) {
          emitPart({
            sessionID: sid,
            messageID,
            part: { id: partID, type: 'text', text },
          });
        }
      }
      break;
    }
    case 'session.step.ended': {
      if (turn) {
        const msgId = props.assistantMessageID || turn.lastInfo?.id || '';
        if (msgId) {
          const createdAt = turn.v2CreatedAt?.get(msgId)
            ?? (typeof turn.lastInfo?.time?.created === 'number' ? turn.lastInfo.time.created : turn.createdAt)
            ?? Date.now();
          const completedAt = typeof evt?.created === 'number' ? evt.created : Date.now();
          const info = {
            id: msgId,
            type: 'assistant',
            role: 'assistant',
            turnID: turn.turnID,
            time: { created: createdAt, completed: completedAt },
            tokens: props?.tokens && typeof props.tokens === 'object' ? props.tokens : null,
            cost: props?.cost,
          };
          turn.lastInfo = { ...(turn.lastInfo || {}), ...info };
          turn.assistantMessagesMap.set(msgId, turn.lastInfo);
          emitRecord(sessionID || turn.sessionId, buildRecord(info, null));
        }
      }
      break;
    }
    case 'session.usage.updated': {
      if (turn && props?.tokens && typeof props.tokens === 'object') {
        const msgId = props.assistantMessageID || turn.lastInfo?.id || null;
        if (msgId && msgId !== 'default') {
          turn.lastInfo = {
            ...(turn.lastInfo || {}),
            id: msgId,
            type: 'assistant',
            role: 'assistant',
            tokens: props.tokens,
            cost: props.cost,
          };
          turn.assistantMessagesMap.set(msgId, turn.lastInfo);
        } else {
          // There is no message to own this usage yet. Keep the fact on the
          // turn and attach it when the engine names the assistant message;
          // inventing a `default` record would pollute the transcript.
          turn.pendingUsage = { tokens: props.tokens, cost: props.cost };
        }
        const usage = tokensToUsage(props.tokens);
        if (usage) {
          if (typeof props.cost === 'number' && props.cost > 0) {
            usage.cost = props.cost;
          }
          emitUsage(usage);
        }
      }
      break;
    }
    case 'session.tool.input.started': {
      if (turn) {
        const callID = _resolveToolCallId(props, turn);
        const name = props.name || props.tool;
        if (callID && name) {
          turn.toolNames.set(callID, name);
        }
        _emitV2ToolPart(turn, sessionID, props, evt, { status: 'streaming', input: '' }, name);
      }
      break;
    }
    case 'session.tool.called':
    case 'session.tool.input': {
      if (turn) {
        const callID = _resolveToolCallId(props, turn);
        let name = props.name || props.tool || (callID ? turn.toolNames.get(callID) : null) || 'tool';
        if (name === 'shell') name = 'bash';
        const input = (props.input && typeof props.input === 'object' && !Array.isArray(props.input))
          ? props.input
          : {};
        if (callID) {
          turn.toolNames.set(callID, name);
          const inputJson = JSON.stringify(input);
          const emittedJson = turn.toolUseInput.get(callID);
          if (emittedJson === undefined || (Object.keys(input).length > 0 && emittedJson !== inputJson)) {
            turn.toolUseInput.set(callID, inputJson);
            // Mark the call done for the legacy reconciliation guard, but do
            // not emit a [MESSAGE] copy: the record part below is the fact.
            turn.toolUseDone.add(callID);
          }
          _emitV2ToolPart(turn, sessionID, props, evt, {
            status: 'running',
            input,
            metadata: props.metadata && typeof props.metadata === 'object' ? props.metadata : {},
          }, name);
          const todoTool = name.toLowerCase();
          if ((todoTool === 'todowrite' || todoTool === 'todo') && Array.isArray(input.todos)) {
            _emitTodos(sessionID || turn.sessionId, input.todos, type);
          }
          maybeEmitQuestionPrompt(turn, sessionID, callID, name, input);
          _registerSubagentCall({
            parentSessionId: sessionID || turn.sessionId,
            toolUseId: callID,
            name,
            input,
            metadata: props.metadata,
            output: props.output,
            directory: _sessions.get(sessionID || turn.sessionId)?.directory,
          });
        }
      }
      break;
    }
    case 'session.tool.progress': {
      if (turn) {
        const callID = _resolveToolCallId(props, turn);
        const name = turn.toolNames.get(callID) || props.name || props.tool || 'tool';
        _emitV2ToolPart(turn, sessionID, props, evt, {
          status: 'running',
          input: _toolInputFrom(turn, callID, props),
          metadata: props.metadata && typeof props.metadata === 'object' ? props.metadata : {},
        }, name);
      }
      break;
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      if (turn) {
        const callID = _resolveToolCallId(props, turn);
        if (callID && !turn.toolResultDone.has(callID)) {
          turn.toolResultDone.add(callID);
          const isError = type === 'session.tool.failed' || Boolean(props.error);
          let content = '';
          if (isError) {
            content = props.error || '';
          } else if (Array.isArray(props.content)) {
            content = props.content.map(c => (typeof c === 'object' && c ? (c.text ?? JSON.stringify(c)) : String(c))).join('\n');
          } else {
            content = props.output ?? props.result ?? '';
          }
          const name = turn.toolNames.get(callID) || props.name || props.tool || '';
          const toolInput = _toolInputFrom(turn, callID, props);
          const metadata = props.metadata && typeof props.metadata === 'object' ? props.metadata : {};
          _emitV2ToolPart(turn, sessionID, props, evt, isError
            ? { status: 'error', input: toolInput, metadata, error: content }
            : { status: 'completed', input: toolInput, metadata, output: content }, name);
          if (isSubagentToolName(name)) {
            _registerSubagentCall({
              parentSessionId: sessionID || turn.sessionId,
              toolUseId: callID,
              name,
              input: _toolInputFrom(turn, callID, props),
              metadata: props.metadata,
              output: props.output ?? props.content ?? props.result,
              directory: _sessions.get(sessionID || turn.sessionId)?.directory,
              terminal: true,
              isError,
            });
            // A failed launch never produced a child: do not keep a watch that
            // would otherwise wait for a terminal signal that cannot arrive.
            if (isError) _subagentMonitor.drop(callID);
          }
        }
      }
      break;
    }
    case 'session.shell.started': {
      const shell = props?.shell && typeof props.shell === 'object' ? props.shell : {};
      const shellID = typeof shell.id === 'string' && shell.id ? shell.id : '';
      const command = typeof shell.command === 'string' ? shell.command : '';
      const sid = sessionID || turn?.sessionId || null;
      logDebug('session.shell.started:', shellID, command);
      if (!turn || !sid) break;
      // v2 shell is a command, not a prompt: the host needs a user record and
      // tool card because the engine does not expose one through a message
      // update. v1 keeps its engine shell message and streams an AI reply, so
      // synthesizing here would double-write the row.
      if (!engineRegistry.isV2()) break;
      const recordID = `shell:${turn.turnID || shellID || Date.now()}`;
      turn.shellRecordID = recordID;
      turn.shellPartID = shellID || `${recordID}:tool`;
      turn.shellCommand = command;
      turn.shellEnded = false;
      if (!turn.shellMessageIds) turn.shellMessageIds = new Set();
      if (shellID) turn.shellMessageIds.add(shellID);
      if (turn.turnID) turn.shellMessageIds.add(turn.turnID);
      const createdAt = typeof shell.time?.created === 'number' ? shell.time.created : Date.now();
      turn.shellCreatedAt = createdAt;
      emitRecord(sid, {
        id: recordID,
        role: 'user',
        turnID: turn.turnID ?? null,
        createdAt,
        completedAt: null,
        status: 'streaming',
        parts: null,
      });
      emitPart({
        sessionID: sid,
        messageID: recordID,
        part: { id: 'user-prompt', type: 'text', text: `!${command}` },
      });
      emitPart({
        sessionID: sid,
        messageID: recordID,
        part: {
          id: turn.shellPartID,
          type: 'tool',
          callID: turn.shellPartID,
          tool: 'bash',
          name: 'bash',
          state: { status: 'running', input: { command } },
          time: { created: createdAt },
        },
      });
      break;
    }
    case 'session.shell.ended': {
      const shell = props?.shell && typeof props.shell === 'object' ? props.shell : {};
      const output = props?.output && typeof props.output === 'object' ? props.output : {};
      const shellID = typeof shell.id === 'string' && shell.id ? shell.id : '';
      const exitCode = typeof shell.exit === 'number' ? shell.exit
        : (typeof output.exit === 'number' ? output.exit : 0);
      const rawOutput = output.output || output.stdout || output.stderr || '';
      const sid = sessionID || turn?.sessionId || null;
      logDebug('session.shell.ended:', shellID, 'exit:', exitCode, 'outputLen:', String(rawOutput).length);
      // `shell.ended` is the command terminal for both engine generations.
      // v1 additionally has its engine shell row/parts; v2 has the synthetic
      // user row written by `session.shell.started`.
      if (turn && sid && turn.shellRecordID) {
        turn.shellEnded = true;
        const partID = turn.shellPartID || shellID || `${turn.shellRecordID}:tool`;
        emitPart({
          sessionID: sid,
          messageID: turn.shellRecordID,
          part: {
            id: partID,
            type: 'tool',
            callID: partID,
            tool: 'bash',
            name: 'bash',
            state: exitCode === 0
              ? { status: 'completed', input: { command: turn.shellCommand || '' }, output: String(rawOutput) }
              : {
                status: 'error',
                input: { command: turn.shellCommand || '' },
                error: String(rawOutput) || `Process exited with code ${exitCode}`,
                output: String(rawOutput),
              },
            time: { created: turn.createdAt, end: Date.now() },
          },
        });
        emitRecord(sid, {
          id: turn.shellRecordID,
          role: 'user',
          turnID: turn.turnID ?? null,
          createdAt: turn.shellCreatedAt ?? turn.createdAt,
          completedAt: Date.now(),
          status: 'complete',
          parts: null,
        });
      }
      // The command result is the whole turn. A non-zero exit is a tool error,
      // not a failed turn, so the transport still settles successfully.
      if (turn) {
        _settleTurn(turn, { success: true });
      }
      // Both engine generations end the command turn here. If a later engine
      // version adds an assistant reply, it must emit another explicit turn.
      break;
    }
    case 'session.status': {
      const status = props?.status;
      if (status && typeof status === 'object' && status.type === 'retry') {
        // 结构化透传，而不是拼一段字符串：opencode 的 retry 状态自带人话
        // (message) 和可点击的 action（free_tier_limit → opencode.ai/go 订阅页，
        // account_rate_limit → workspace 配额页）。宿主侧原来根本没有 [STATUS]
        // 分支，这个"到底为什么卡住"的唯一权威信号整条丢失，用户只能干等到
        // 180s 本地超时，看到"可能由于模型服务繁忙或额度耗尽"这种什么都没说的
        // 兜底文案。
        const rawAction = status.action;
        const action = (rawAction && typeof rawAction === 'object')
          ? {
            reason: rawAction.reason ?? null,
            provider: rawAction.provider ?? null,
            title: rawAction.title ?? null,
            message: rawAction.message ?? null,
            label: rawAction.label ?? null,
            link: rawAction.link ?? null,
          }
          : null;
        const payload = {
          sessionID: sessionID || '',
          type: 'retry',
          message: status.message || action?.message || 'OpenCode server rate limit / quota exceeded, retrying...',
          attempt: typeof status.attempt === 'number' ? status.attempt : null,
          next: typeof status.next === 'number' ? status.next : null,
          action,
        };
        // 记在本回合上：供报错文案引用。
        if (turn) turn.lastStatusMessage = payload.message;
        logInfo(`[session.status:retry] session=${sessionID} attempt=${payload.attempt} reason=${action?.reason || '-'} msg=${payload.message}`);
        emitJsonStringMarker('[STATUS]', payload);

        // 如果是免费额度已用尽（free_tier_limit）或超长退避（例如重试时间在 60 秒以上），
        // 这属于不可短时自动恢复的额度耗尽，继续等待只会导致前端一直 loading。
        // 立即结算该回合为失败，并让底层服务端 abort 该会话。
        const isFreeTierLimit = action?.reason === 'free_tier_limit'
          || (typeof payload.message === 'string' && /free usage exceeded|free_tier_limit/i.test(payload.message));
        const isFarFutureRetry = typeof payload.next === 'number' && payload.next - Date.now() > 60_000;

        if (turn && (isFreeTierLimit || isFarFutureRetry)) {
          emitJsonStringMarker('[TURN_ERROR]', {
            message: payload.message,
            error: payload.message,
            action: payload.action || null,
          });
          if (sessionID) {
            sdk.abort(sessionID).catch(() => {});
          }
          _settleTurn(turn, {
            success: false,
            error: new Error(payload.message),
            reason: isFreeTierLimit ? 'free_tier_limit' : 'quota_exceeded',
          });
        }
      }
      break;
    }
    case 'session.idle':
    case 'session.execution.succeeded':
      if (turn) _settleTurn(turn, { success: true });
      else if (sessionID) _handleSubagentChildTerminal(sessionID, 'completed');
      // A compaction is not a turn, so an engine that fails one internally can
      // leave `started` without a terminal event. Close it once the session is
      // demonstrably idle.
      _scheduleIdleCompactionSettle(sessionID);
      break;
    case 'session.step.failed':
    case 'session.next.step.failed': {
      // v2 reports the provider failure here before the terminal idle/end
      // event. Normalize it once so the host can show the real reason
      // immediately even if the later listMessages snapshot is delayed or lost.
      const raw = props?.error || props?.data?.error || { message: type };
      const normalized = sdk.normalizeProviderError(raw, 'error');
      // A user-initiated stop is not a failure. The server reports it through
      // this same event (`error.type: 'aborted'`, message "Step interrupted"),
      // and forwarding it as [TURN_ERROR] made the host paint an error row the
      // user never asked for. The abort path already closes the stream and
      // emits `[TURN_END] reason=aborted`; nothing else is needed here.
      if (turn?.aborted
          || normalized?.kind === 'aborted'
          || /^(step|user) interrupted$/i.test(normalized?.message || '')) {
        logDebug('step failed after abort — [TURN_ERROR] suppressed:', sessionID || '-');
        break;
      }
      if (normalized) {
        emitJsonStringMarker('[TURN_ERROR]', {
          sessionID: sessionID || '',
          ...normalized,
        });
      }
      break;
    }
    case 'session.compacted':
    case 'session.compaction.ended':
    case 'session.next.compaction.ended':
    case 'session.next.compaction.ended.1': {
      // 压缩完成信号。压缩不是 turn（无 active turn / done 信号可达 UI），
      // 必须经 marker 越权上报，宿主才能把结果送到对话列表。
      const compactSessionID = sessionID
        || props?.info?.sessionID
        || props?.data?.sessionID
        || props?.sessionID
        || props?.info?.id
        || '';
      const active = compactSessionID ? _activeCompactions.get(compactSessionID) : null;
      // v1 `session.compacted` carries only `{sessionID}`. The summary is the
      // one accumulated from `message.part.delta`; both hosts deliberately
      // ignore streaming deltas and read the terminal payload.
      const eventSummary = props?.text || props?.summary || props?.data?.text || props?.data?.summary || '';
      const summary = eventSummary || active?.summary || '';
      const eventMessageID = props?.messageID || props?.data?.messageID;
      // `ended` carries the persisted compaction message id. The host adopts it
      // so a live card and the history row are one identity instead of two.
      const messageID = _isPersistedMessageID(eventMessageID)
        ? eventMessageID
        : (active?.outputMessageID || active?.messageID || '');
      const reason = compactionReasonFor(
        compactSessionID,
        props?.reason || props?.data?.reason || active?.reason,
      );
      const startedAt = active?.startedAt;
      const tokens = props?.tokens || props?.data?.tokens || active?.tokens;
      const recent = props?.recent || props?.data?.recent || active?.recent;
      logDebug('session.compacted / compaction.ended:', compactSessionID, 'summaryLength:', summary.length);

      // Without a tracked compaction there is no summary to show. Do not
      // invent an empty "compacted" card for a terminal we never started.
      if (active || summary) {
        _rememberCompletedCompaction(compactSessionID, active);
        _endActiveCompaction(compactSessionID);
        emitJsonStringMarker('[COMPACTION_ENDED]', {
          sessionID: compactSessionID,
          messageID,
          summary,
          reason,
          tokens,
          recent,
          startedAt,
        });
      }
      clearManualCompaction(compactSessionID);
      emitJsonStringMarker('[SESSION_COMPACT_RESULT]', JSON.stringify({
        sessionID: compactSessionID,
        success: true,
      }));
      // The engine continues the same turn after `session.compacted`; reset the
      // routing flag here so the post-compaction answer goes to CONTENT_DELTA.
      _resetTurnCompaction(_activeTurns.get(compactSessionID));
      // Resolve after the markers: the summarize RPC result must never reach the
      // host before the authoritative terminal record update.
      resolvePendingCompaction(compactSessionID, true);
      break;
    }
    case 'session.compaction.started':
    case 'session.next.compaction.started':
    case 'session.next.compaction.started.1': {
      const compactSessionID = sessionID || props?.data?.sessionID || props?.sessionID || props?.info?.id || '';
      // v2.2 names the compaction with `inputID`; older payloads use
      // `messageID`. The final id is adopted from `ended` either way.
      const messageID = props?.inputID || props?.data?.inputID
        || props?.messageID || props?.data?.messageID
        || props?.info?.id || evt?.id || '';
      // Read the manual mark but do not clear it: the compaction is still
      // running and its ended/failed event needs the same answer.
      const reason = compactionReasonFor(compactSessionID, props?.reason || props?.data?.reason);
      // A repeated start belongs to the same compaction: the helper keeps the
      // original start time and emits STARTED only once.
      const entry = _emitCompactionStarted(compactSessionID, { messageID, reason }, turn);
      logDebug(`${type}:`, compactSessionID, reason, 'startedAt:', entry?.startedAt);
      break;
    }
    case 'session.compaction.delta':
    case 'session.next.compaction.delta': {
      const compactSessionID = sessionID || props?.data?.sessionID || props?.sessionID || '';
      const text = typeof props?.text === 'string' ? props.text : (typeof props?.delta === 'string' ? props.delta : '');
      logDebug(`${type}:`, compactSessionID, 'deltaLength:', text.length);
      if (text) {
        const entry = compactSessionID ? _activeCompactions.get(compactSessionID) : null;
        if (entry) entry.summary += text;
        emitJsonStringMarker('[COMPACTION_DELTA]', {
          sessionID: compactSessionID,
          text,
        });
      }
      break;
    }
    case 'session.compaction.failed':
    case 'session.next.compaction.failed':
    case 'session.error':
    case 'session.execution.failed': {
      const isCompactionFailed = type.includes('compaction');
      if (!turn && sessionID) _handleSubagentChildTerminal(sessionID, 'failed');
      const err = props?.error || props?.data?.error || { message: type };
      if (turn && !isCompactionFailed) {
        _settleTurn(turn, { success: false, error: err });
      }
      // 无 active turn 时的错误（如压缩失败）没有其他上报通道，
      // 同样走 marker，宿主按 sessionID + pending 状态过滤。有 active turn
      // 时错误属于当前对话 turn，不能误报为压缩失败。
      if (!turn || isCompactionFailed) {
        const compactSessionID = sessionID
          || props?.info?.sessionID
          || props?.data?.sessionID
          || props?.sessionID
          || props?.info?.id
          || '';
        const active = compactSessionID ? _activeCompactions.get(compactSessionID) : null;
        // A generic `session.error` with no turn is not proof that a compaction
        // failed. Only report one when the engine says so or when a compaction
        // is actually running for this session — otherwise the host would
        // create a phantom failure card.
        if (!isCompactionFailed && !active) {
          break;
        }
        logDebug(`${type} (compaction / no turn):`, compactSessionID, JSON.stringify(err).substring(0, 200));
        const failureMessage = err?.message || String(err);
        const reason = compactionReasonFor(
          compactSessionID,
          props?.reason || props?.data?.reason || active?.reason,
        );
        const eventMessageID = props?.inputID || props?.data?.inputID
          || props?.messageID || props?.data?.messageID;
        const messageID = _isPersistedMessageID(eventMessageID)
          ? eventMessageID
          : (active?.outputMessageID || active?.messageID || '');
        const startedAt = active?.startedAt;
        _rememberCompletedCompaction(compactSessionID, active);
        _endActiveCompaction(compactSessionID);
        clearManualCompaction(compactSessionID);
        _resetTurnCompaction(_activeTurns.get(compactSessionID));
        emitJsonStringMarker('[COMPACTION_FAILED]', {
          sessionID: compactSessionID,
          messageID,
          error: failureMessage,
          reason,
          startedAt,
        });
        emitJsonStringMarker('[SESSION_COMPACT_RESULT]', JSON.stringify({
          sessionID: compactSessionID,
          success: false,
          error: failureMessage,
        }));
        // Resolve after the markers so the host closes the optimistic record first.
        resolvePendingCompaction(compactSessionID, false, failureMessage);
      }
      break;
    }
    // Permission / question prompts — normalize v1+v2 event shapes into a
    // canonical payload the host can hand straight to the webview dialogs.
    case 'permission.asked':
    case 'permission.v2.asked':
    case 'permissionV2.asked':
    case 'permission.requested': {
      const normalized = normalizePermissionRequest(props);
      logDebug('permission asked:', normalized.permissionId, 'tool:', normalized.tool, 'session:', normalized.sessionId);
      emitJsonStringMarker('[PERMISSION_REQUEST]', normalized);
      break;
    }
    case 'form.created':
    case 'form.asked':
    case 'session.form.create':
    case 'session.form.created':
    case 'question.asked':
    case 'question.v2.asked':
    case 'questionV2.asked': {
      const request = normalizeQuestionRequest(props);
      logDebug('question/form asked:', request.requestId, 'session:', request.sessionId,
        'tool:', JSON.stringify(request.tool), 'questions:', request.questions.length,
        'rawProps:', JSON.stringify(props).slice(0, 500));
      emitJsonStringMarker('[QUESTION_REQUEST]', request);
      break;
    }
    // Lifecycle close events: the server may resolve/cancel a pending prompt
    // on its own (turn aborted/errored/expired, or answered via another
    // surface). The webview cards must be torn down accordingly or they stay
    // pending forever and later fail with "Question request not found".
    case 'form.replied':
    case 'form.discarded':
    case 'form.deleted':
    case 'session.form.cancel':
    case 'question.replied':
    case 'question.v2.replied':
    case 'questionV2.replied':
    case 'question.rejected':
    case 'question.v2.rejected':
    case 'questionV2.rejected': {
      const requestId = props?.requestID ?? props?.formID ?? props?.id ?? '';
      logDebug('question/form closed:', type, requestId);
      if (requestId) {
        // `sessionID` is in-band redundancy: the transport envelope already
        // carries it, but a close event is a *falling edge* (the one that used
        // to arrive with no identity at all), so the host cross-checks the two
        // and prefers the envelope when they disagree.
        emitJsonStringMarker('[QUESTION_CLOSED]', { requestId, sessionID: sessionID || '' });
      }
      break;
    }
    case 'permission.replied':
    case 'permission.v2.replied':
    case 'permissionV2.replied': {
      const permissionId = props?.permissionID ?? props?.requestID ?? props?.id ?? '';
      logDebug('permission closed:', type, permissionId);
      if (permissionId) {
        emitJsonStringMarker('[PERMISSION_CLOSED]', { permissionId, sessionID: sessionID || '' });
      }
      break;
    }
    case 'todo.updated': {
      const todos = props?.todos ?? props?.data?.todos;
      _emitTodos(sessionID || props?.sessionID || props?.data?.sessionID, todos, type);
      break;
    }
    default:
      noteUnhandledEventType(type);
      break;
  }
}

/**
 * Store the full part (needed because `message.part.delta` carries no part.type)
 * and react to tool / step-finish transitions.
 */
function _handlePartUpdated(props, turn) {
  const part = props?.part;
  if (!part || typeof part !== 'object') return;
  const partID = part.id;
  if (partID) turn.parts.set(partID, part);
  const ptype = part.type;
  if (ptype === 'tool') {
    const st = part.state && typeof part.state === 'object' ? part.state : {};
    const inputKeys = st.input && typeof st.input === 'object' ? Object.keys(st.input) : [];
    logDebug('_handlePartUpdated tool:', 'tool:', part.tool || part.name, 'status:', st.status, 'inputKeys:', inputKeys, 'inputPreview:', JSON.stringify(st.input ?? {}).substring(0, 200));
    _handleToolPart(part, turn);
  } else if (ptype === 'step-finish' && part.tokens) {
    turn.stepTokens = part.tokens;
    turn.stepTokensMap.set(part.id || String(turn.stepTokensMap.size), part.tokens);
  }
}

/**
 * The message a bare delta belongs to when the engine did not name it.
 *
 * <p>Only used by the compatibility delta events (`session.text.delta` /
 * `session.reasoning.delta`); v2's `message.part.delta` always names its owner.
 * Returning an empty id is deliberate: the host must not invent one.</p>
 */
function _currentAssistantMessageID(turn, props) {
  // v2 names the owning message `assistantMessageID`; v1 compatibility deltas
  // use `messageID`. Both must resolve to the same record id so [RECORD],
  // [PART] and [PART_DELTA] never split one answer across two rows.
  if (typeof props?.assistantMessageID === 'string' && props.assistantMessageID) return props.assistantMessageID;
  if (typeof props?.messageID === 'string' && props.messageID) return props.messageID;
  if (typeof turn?.lastInfo?.id === 'string' && turn.lastInfo.id) return turn.lastInfo.id;
  return '';
}

/**
 * Stable part id for one v2 text/reasoning block.
 *
 * <p>v2 delta events name the block by `assistantMessageID` + `ordinal`, not by
 * a part id. The derived id mirrors opencode's own UI identity, so the same
 * block keeps one identity from the first delta through its final [PART].</p>
 */
function _v2PartID(messageID, kind, props) {
  if (!messageID) return '';
  const ordinal = Number.isInteger(props?.ordinal) ? props.ordinal : 0;
  return `${messageID}:${kind}:${ordinal}`;
}

/**
 * Create the assistant record header once per v2 message.
 *
 * <p>v2 text/reasoning events name the assistant message but do not carry the
 * engine's full message info. The header is therefore minimal; `step.ended`
 * completes it later with tokens/cost. `parts: null` on that completion keeps
 * the parts already collected from deltas.</p>
 */
function _ensureV2AssistantRecord(turn, sessionID, messageID, props, evt) {
  if (!turn || !sessionID || !messageID) return;
  if (!turn.v2RecordedMessages) turn.v2RecordedMessages = new Set();
  if (turn.v2RecordedMessages.has(messageID)) return;
  turn.v2RecordedMessages.add(messageID);
  const createdAt = typeof props?.time?.created === 'number'
    ? props.time.created
    : (typeof evt?.created === 'number' ? evt.created : turn.createdAt || Date.now());
  if (!turn.v2CreatedAt) turn.v2CreatedAt = new Map();
  turn.v2CreatedAt.set(messageID, createdAt);
  emitRecord(sessionID, {
    id: messageID,
    role: 'assistant',
    parentID: null,
    turnID: turn.turnID ?? null,
    turnId: turn.turnId ?? null,
    createdAt,
    completedAt: null,
    status: 'streaming',
    model: null,
    tokens: null,
    cost: null,
    summary: false,
    agent: null,
    parts: null,
  });
}

/**
 * Mirror one v2 tool lifecycle step as a record part.
 *
 * <p>v2 names the tool by `id` and its owner by `assistantMessageID`; the host
 * renders the card from this part, so the tool call is no longer a legacy
 * `[MESSAGE]` side channel.</p>
 */
function _emitV2ToolPart(turn, sessionID, props, evt, state, name) {
  const sid = sessionID || turn?.sessionId;
  const callID = typeof props?.id === 'string' && props.id
    ? props.id
    : (typeof props?.toolID === 'string' ? props.toolID : '');
  if (!sid || !callID) return;
  const messageID = _currentAssistantMessageID(turn, props);
  _ensureV2AssistantRecord(turn, sid, messageID, props, evt);
  const created = typeof props?.time?.created === 'number'
    ? props.time.created
    : (typeof evt?.created === 'number' ? evt.created : Date.now());
  const toolName = name || props?.name || props?.tool || 'tool';
  emitPart({
    sessionID: sid,
    messageID,
    part: {
      id: callID,
      type: 'tool',
      callID,
      tool: toolName,
      name: toolName,
      state,
      time: { created },
    },
  });
}

/**
 * Emit content/reasoning deltas. The part type comes from the tracked part
 * (delta events only carry `field` + `delta`).
 */
function _handlePartDelta(props, turn, sessionID = null) {
  const partID = props?.partID;
  const delta = props?.delta;
  if (typeof delta !== 'string' || !delta) return;
  const part = partID ? turn.parts.get(partID) : null;
  const ptype = part?.type;
  const sid = sessionID || turn.sessionId;
  const active = sid ? _activeCompactions.get(sid) : null;
  const messageID = typeof props?.messageID === 'string' && props.messageID
    ? props.messageID
    : (typeof part?.messageID === 'string' ? part.messageID : '');
  // Delimit the compaction window by the summary message id when it is known.
  // Before `message.updated` names it, every delta belongs to the compaction.
  const isCompactionOutput = Boolean(active)
    && (!active.outputMessageID || !messageID || active.outputMessageID === messageID);
  if (ptype === 'reasoning') {
    if (active) return;
    emitJsonStringMarker('[THINKING_DELTA]', delta);
    emitPartDelta({ sessionID: sid, messageID, partID, kind: 'reasoning', text: delta });
  } else if (ptype === 'text' || !ptype) {
    if (isCompactionOutput) {
      active.summary += delta;
      emitJsonStringMarker('[COMPACTION_DELTA]', {
        sessionID: sid || turn.sessionId,
        text: delta,
      });
    } else if (!active && turn?.isCompaction) {
      // Compatibility for a turn explicitly marked by older callers.
      turn.compactionSummary = (turn.compactionSummary || '') + delta;
      emitJsonStringMarker('[COMPACTION_DELTA]', {
        sessionID: sid || turn.sessionId,
        text: delta,
      });
    } else {
      emitJsonStringMarker('[CONTENT_DELTA]', delta);
      emitPartDelta({ sessionID: sid, messageID, partID, kind: 'text', text: delta });
    }
  }
}

/**
 * Map tool part state transitions onto marker-protocol tool_use / tool_result
 * `[MESSAGE]` blocks. A tool part is emitted once as `tool_use` and once as
 * `tool_result` (when it reaches a terminal state).
 */
export function _handleToolPart(part, turn) {
  const callID = _resolveToolCallId(part, turn);
  let name = part.tool || part.name || 'tool';
  if (name === 'shell') name = 'bash';
  if (callID && turn?.toolNames) {
    turn.toolNames.set(callID, name);
  }
  const state = (part.state && typeof part.state === 'object') ? part.state : {};
  const status = typeof state.status === 'string' ? state.status : '';
  // opencode 的 tool part 生命周期里 state.input 有三种形态：
  //   pending       → ""            （空字符串，参数尚未解析）
  //   input.ended   → "<json 文本>" （仍是字符串）
  //   running 及之后 → { ... }       （真正的参数对象）
  //
  // 旧实现在第一次 part.updated 就 emit，并用 toolUseDone 永久锁死，于是前端
  // 拿到的永远是 input:{} —— Edits 面板从 input 里取不到 path（opencode 的
  // edit/write 用 `path` 字段），编辑列表在对话中和对话结束后都恒为空。
  //
  // 现在改为：参数就绪（对象且非空）后补发一次。宿主的 MessageMerger 按
  // content 块的 id 原地替换（getContentBlockKey → baseContent[idx] = 新块），
  // 所以补发不会产生重复的工具卡片。
  const rawInput = state.input;
  const input = (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) ? rawInput : {};
  const todoTool = name.toLowerCase();
  if ((todoTool === 'todowrite' || todoTool === 'todo') && Array.isArray(input.todos)) {
    _emitTodos(turn?.sessionId, input.todos, 'message.part.updated');
  }
  const inputJson = JSON.stringify(input);
  const emittedJson = turn.toolUseInput.get(callID);
  const inputReady = Object.keys(input).length > 0;
  logDebug('_handleToolPart:', 'name:', name, 'callID:', callID, 'status:', status,
    'inputKeys:', Object.keys(input), 'inputPreview:', inputJson.substring(0, 300),
    'toolUseDone:', turn.toolUseDone.has(callID), 'toolResultDone:', turn.toolResultDone.has(callID));

  if (emittedJson === undefined || (inputReady && emittedJson !== inputJson)) {
    turn.toolUseInput.set(callID, inputJson);
    turn.toolUseDone.add(callID);
    logDebug('emitToolUseMessage:', 'id:', callID, 'name:', name, 'status:', status, 'inputKeys:', Object.keys(input));
    emitToolUseMessage({ id: callID, name, input });
  }
  if ((status === 'completed' || status === 'error' || status === 'failed')
      && !turn.toolResultDone.has(callID)) {
    turn.toolResultDone.add(callID);
    const isError = status === 'error' || status === 'failed';
    // v2 moved the tool output out of `state.output` and into `state.content`
    // (`[{type:'text', text}]`). Reading only `output` emitted an empty
    // tool_result for every v2 part that reaches its terminal state here, and
    // `toolResultDone` then suppressed the richer `session.tool.success` path —
    // the card stayed empty/spinning even though the result existed. `listMessages`
    // already flattens this shape; reuse the same helper so the two paths agree.
    const output = state.output ?? state.content;
    const content = isError ? (state.error || '') : _flattenToolOutput(output);
    logDebug('emitToolResultMessage:', 'toolUseId:', callID, 'isError:', isError,
      'contentLength:', typeof content === 'string' ? content.length : 0);
    emitToolResultMessage({ toolUseId: callID, isError, content });
  }
  if (isSubagentToolName(name) && callID) {
    _registerSubagentCall({
      parentSessionId: turn.sessionId,
      toolUseId: callID,
      name,
      input,
      metadata: state.metadata,
      output: state.output ?? state.content,
      directory: _sessions.get(turn.sessionId)?.directory,
      terminal: status === 'completed' || status === 'error' || status === 'failed',
      isError: status === 'error' || status === 'failed',
    });
    if (status === 'error' || status === 'failed') _subagentMonitor.drop(callID);
  }
}

/**
 * 收尾兜底：用 turn.parts 中保存的最新 part 再走一次 _handleToolPart。
 * 万一某个 opencode 版本没有为 running 状态推送 message.part.updated，
 * 这里仍能把完整参数补发给前端（MessageMerger 按 id 原地替换，不重复）。
 */
function _reconcileToolParts(turn) {
  for (const part of turn.parts.values()) {
    if (!part || part.type !== 'tool') continue;
    _handleToolPart(part, turn);
  }
}

/**
 * Settle the active turn's promise (once).
 *
 * Idempotent by design (`turn.settled`): a duplicate or late terminal signal —
 * a second `session.idle`, an `error` after a local abort — is a no-op rather
 * than a second settle. The authoritative, session-scoped terminal *marker* is
 * emitted separately by `_emitTurnEndOnce()` from the send/shell completion
 * paths, so the wire order stays `[MESSAGE_END] [STREAM_END] [TURN_END]`.
 *
 * @param {object} turn
 * @param {{ success?: boolean, error?: any, reason?: string }} [opts]
 */
function _settleTurn(turn, { success, error, reason } = {}) {
  if (turn.settled) return;
  turn.settled = true;
  turn.settleReason = reason || (success ? 'idle' : 'error');
  if (turn.isCompaction && !turn.compactionTerminated) {
    const active = _activeCompactions.get(turn.sessionId);
    const messageID = active?.outputMessageID || active?.messageID || turn.compactionMessageID || '';
    const startedAt = turn.compactionStartedAt ?? active?.startedAt;
    const reason = turn.compactionReason || active?.reason || compactionReasonFor(turn.sessionId);
    const summary = turn.compactionSummary || active?.summary || '';
    _rememberCompletedCompaction(turn.sessionId, active);
    _endActiveCompaction(turn.sessionId);
    if (success) {
      emitJsonStringMarker('[COMPACTION_ENDED]', {
        sessionID: turn.sessionId,
        messageID,
        summary,
        reason,
        tokens: active?.tokens,
        startedAt,
      });
    } else {
      emitJsonStringMarker('[COMPACTION_FAILED]', {
        sessionID: turn.sessionId,
        messageID,
        error: error?.message || String(error || 'compaction failed'),
        reason,
        startedAt,
      });
    }
    clearManualCompaction(turn.sessionId);
    // A v1 compaction can also settle through the active turn instead of
    // session.compacted. Both are terminal paths for the same pending waiter.
    resolvePendingCompaction(
      turn.sessionId,
      Boolean(success),
      error?.message || String(error || 'compaction failed'),
    );
    _resetTurnCompaction(turn);
    // The turn is finished; a later turn gets a fresh flag from
    // `_emitCompactionStarted`, so keeping this set is the safe default.
    turn.compactionTerminated = true;
  }
  // Tool-part reconciliation can emit `[MESSAGE]` blocks, including on the
  // watchdog path where there is no ambient identity — so give it one.
  runWithIdentity(
    {
      id: turn.requestId ?? null,
      sessionId: turn.sessionId ?? null,
      turnId: turn.turnId ?? null,
    },
    () => _reconcileToolParts(turn),
  );
  // One-shot subagent reconciliation: a background child that finished before
  // its watch was registered (or whose terminal event was missed) is resolved
  // here. This is not a poll — it runs once per settle and only touches calls
  // still pending for this parent.
  _reconcileSubagentsForParent(turn.sessionId);
  turn.success = success;
  // v2 normally completes each record through `session.step.ended`, but v1 has
  // no step terminal and a v2 turn can settle while intermediate tool-call
  // records are still streaming. A turn terminal is authoritative for every
  // assistant record in that turn, not just the last one; otherwise the view
  // aggregates a turn containing stale `streaming` rows and can never stamp
  // its duration. Re-emitting with the engine's completed time is idempotent.
  if (!turn.isCompaction) {
    const assistantIds = new Set();
    if (turn.v2RecordedMessages) {
      for (const id of turn.v2RecordedMessages) assistantIds.add(id);
    }
    if (turn.assistantMessagesMap) {
      for (const id of turn.assistantMessagesMap.keys()) assistantIds.add(id);
    }
    if (turn.lastInfo?.id) assistantIds.add(turn.lastInfo.id);
    for (const id of assistantIds) {
      // `default` is not an engine id. Older usage events could fall back to
      // it; never turn that placeholder into an assistant record.
      if (!id || id === 'default' || !turn.sessionId) continue;
      const known = turn.assistantMessagesMap?.get(id) || (turn.lastInfo?.id === id ? turn.lastInfo : null) || {};
      const createdAt = turn.v2CreatedAt?.get(id)
        ?? (typeof known.time?.created === 'number' ? known.time.created : turn.createdAt)
        ?? Date.now();
      const completedAt = typeof known.time?.completed === 'number'
        ? known.time.completed
        : Date.now();
      emitRecord(turn.sessionId, buildRecord({
        id,
        role: 'assistant',
        turnID: turn.turnID,
        time: { created: createdAt, completed: completedAt },
        tokens: known.tokens ?? (turn.lastInfo?.id === id ? turn.lastInfo?.tokens : null),
        cost: known.cost ?? (turn.lastInfo?.id === id ? turn.lastInfo?.cost : undefined),
      }, null));
    }
    if (turn.shellRecordID && turn.sessionId) {
      emitRecord(turn.sessionId, {
        id: turn.shellRecordID,
        role: 'user',
        turnID: turn.turnID ?? null,
        createdAt: turn.shellCreatedAt ?? turn.createdAt,
        completedAt: Date.now(),
        status: 'complete',
        parts: null,
      });
      if (!turn.shellEnded && turn.shellPartID) {
        emitPart({
          sessionID: turn.sessionId,
          messageID: turn.shellRecordID,
          part: {
            id: turn.shellPartID,
            type: 'tool',
            callID: turn.shellPartID,
            tool: 'bash',
            name: 'bash',
            state: {
              status: 'error',
              error: error?.message || 'Shell command did not finish',
              input: { command: turn.shellCommand || '' },
            },
            time: { created: turn.createdAt, end: Date.now() },
          },
        });
      }
    }
  }
  if (success) {
    // The turn is over, so the engine has the first user message to name the
    // session from. Fire-and-forget: naming must never delay the turn result.
    void _ensureEngineTitle(turn.sessionId, _sessions.get(turn.sessionId)?.directory);
    // The engine may still be finishing the name; make sure the tab sees it
    // even if the title event was missed.
    _scheduleTitleReconcile(turn.sessionId);
    turn.resolve({ ok: true });
  } else {
    const errMsg = error instanceof Error ? error.message
      : typeof error === 'string' ? error
      : typeof error?.message === 'string' ? error.message
      : typeof error?.data?.message === 'string' ? error.data.message
      : typeof error?.data?.responseBody === 'string' ? error.data.responseBody
      : typeof error?.responseBody === 'string' ? error.responseBody
      : typeof error?.error === 'string' ? error.error
      : typeof error?.error?.message === 'string' ? error.error.message
      : JSON.stringify(error);
    turn.reject(new Error(errMsg));
  }
}

/**
 * Emit the turn's session-scoped terminal marker, exactly once.
 *
 * Called from the send/shell completion paths *after* the stream has been
 * closed, so a turn is declared over only once its last content has been
 * delivered. Carries `sessionId` + `turnId` so the receiver can clear the
 * correct session's running state even when that session is not the active one
 * (INV-C), and so a duplicate/late one for an already-settled turn is ignored.
 *
 * @param {object} turn
 * @param {'idle'|'aborted'|'error'|'timeout'|'disconnected'} reason
 */
function _emitTurnEndOnce(turn, reason) {
  if (!turn || turn.turnEndEmitted) return;
  turn.turnEndEmitted = true;
  runWithIdentity(
    {
      id: turn.requestId ?? null,
      sessionId: turn.sessionId ?? null,
      turnId: turn.turnId ?? null,
    },
    () => emitTurnEnd({ sessionId: turn.sessionId, turnId: turn.turnId, reason }),
  );
}

/**
 * Create the prompt/turn correlation id.
 *
 * <p>For v2 this is sent as the prompt's user message id, so the engine and
 * our records share one identity from the first event. The shape matches the
 * engine's `msg_` namespace (a ULID after the prefix) rather than inventing a
 * second id space that would need reconciling later.</p>
 */
function _newTurnID() {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let time = Date.now();
  let timestamp = '';
  for (let i = 0; i < 10; i += 1) {
    timestamp = alphabet[time % 32] + timestamp;
    time = Math.floor(time / 32);
  }
  const bytes = randomBytes(16);
  let randomness = '';
  for (let i = 0; i < 16; i += 1) {
    randomness += alphabet[bytes[i] % 32];
  }
  return `msg_${timestamp}${randomness}`;
}

/**
 * @param {string|null} requestId - the request this turn answers (control plane)
 * @param {string} sessionId - the session the turn belongs to (data plane)
 */
function _createTurn(requestId = null, sessionId = null) {
  const now = Date.now();
  return {
    requestId,
    sessionId,
    // UI-facing turn identity. Assistant records in this turn carry it, and
    // the host/webview group on it instead of inferring adjacency.
    turnID: _newTurnID(),
    // `turnId` is stamped from the first SSE event's `durable.seq`; null until
    // then (and on servers that don't provide one).
    turnId: null,
    settleReason: null,
    turnEndEmitted: false,
    createdAt: now,
    lastActivityAt: now,
    settled: false,
    success: false,
    promise: null,
    resolve: null,
    reject: null,
    aborted: false,
    parts: new Map(),
    toolPartToCallMap: new Map(),
    toolCallToPartMap: new Map(),
    toolUseDone: new Set(),
    // callID → 已发出的 tool_use input 的 JSON 快照。用于判断参数是否已
    // 从 pending 的空值晋级为真正的对象，从而决定是否需要补发。
    toolUseInput: new Map(),
    toolResultDone: new Set(),
    stepTokens: null,
    stepTokensMap: new Map(),
    lastInfo: null,
    pendingUsage: null,
    assistantMessagesMap: new Map(),
    toolNames: new Map(),
    // 最近一次 session.status:retry 的人话原因，供 180s 兜底文案引用。
    lastStatusMessage: null,
    // callIDs whose question prompt has already been emitted. Tool input
    // arrives incrementally (`session.tool.input` can fire several times for
    // one call), so without this the webview would pop the same dialog again.
    questionPrompted: new Set(),
    // v2 assistant message ids whose record header was already emitted. Kept
    // separate from `assistantMessagesMap` because that map is populated by
    // step/usage events, which can arrive after the first text delta.
    v2RecordedMessages: new Set(),
    // created timestamps for the same ids, so step.ended can complete the
    // record without moving it to the end of the ledger.
    v2CreatedAt: new Map(),
  };
}

export function _resolveToolCallId(propsOrPart, turn) {
  if (!propsOrPart) return 'tool-1';
  const explicitCallId = propsOrPart.callID || propsOrPart.callId || propsOrPart.toolID || propsOrPart.toolId || propsOrPart.state?.callID;
  const partId = propsOrPart.id;

  if (turn) {
    if (explicitCallId && partId) {
      turn.toolPartToCallMap?.set(partId, explicitCallId);
      turn.toolCallToPartMap?.set(explicitCallId, partId);
      return explicitCallId;
    }
    if (explicitCallId) {
      return explicitCallId;
    }
    if (partId) {
      if (turn.toolPartToCallMap?.has(partId)) {
        return turn.toolPartToCallMap.get(partId);
      }
      return partId;
    }
  }
  return explicitCallId || partId || 'tool-1';
}

// =============================================================================
// Session helpers
// =============================================================================

/**
 * Resolve the session for a request: reuse the caller's id when it exists,
 * otherwise create a new session.
 *
 * `selection` ({ agent, model, variant }) is forwarded to session creation so a
 * brand-new v2 session starts on the agent/model the user picked. v1 ignores it
 * — there the selection travels on every prompt instead.
 *
 * @param {string|null} requestedId
 * @param {string} directory
 * @param {{agent?: string, model?: object|null, variant?: string}} [selection]
 * @returns {Promise<{ id: string, created: boolean }>}
 */
async function _resolveSession(requestedId, directory, selection) {
  if (requestedId) {
    try {
      const existing = await sdk.getSession(requestedId, directory);
      if (existing?.id) {
        const existingDir = existing.location?.directory || existing.directory;
        if (existingDir && directory && sdk.normalizeDirForMatch(existingDir) !== sdk.normalizeDirForMatch(directory)) {
          logWarn('opencode-daemon-service', `Session ${requestedId} directory mismatch: session belongs to ${existingDir}, requested directory is ${directory}. Discarding stale session ID and creating new session.`);
        } else {
          trackSession(existing.id, { directory: existingDir || directory, revert: existing.revert });
          return { id: existing.id, created: false };
        }
      }
    } catch (err) {
      logDebug('getSession failed, will create:', err?.message || err);
    }
  }
  const created = await sdk.createSession('', directory, selection);
  const id = created?.id;
  if (!id) {
    throw new Error(`opencode createSession returned no id: ${JSON.stringify(created)}`);
  }
  trackSession(id, { directory, revert: created.revert });
  return { id, created: true };
}

/**
 * Session-scoped agent/model for opencode v2.
 *
 * v2 stores the selection on the session, so it must be pushed at three points
 * rather than on every turn:
 *
 *   1. session creation   — handled by `createSession(..., selection)`
 *   2. the user changing it — the next send sees a different key
 *   3. switching back to a session (tab switch) — `_lastSelectionSessionId`
 *      differs, which forces one re-apply even when the values look identical
 *
 * The point of (3) is calibration: a user may have changed the model from the
 * TUI, so the plugin's view can be stale. Re-applying on activation makes the
 * two converge without paying a round-trip on every message.
 *
 * Deliberately NOT a value cache that suppresses calls: `_appliedSelections`
 * only answers "has this exact selection been pushed for this session since it
 * was last activated". Same session + same selection + no switch => skip.
 */
let _lastSelectionSessionId = null;
const _appliedSelections = new Map();
/**
 * Upper bound for the marker map.
 *
 * The daemon has no session-close hook (the host closes tabs locally), so an
 * unbounded map would grow with every session ever touched. Markers are tiny
 * and a miss only costs one redundant re-apply, so evicting the oldest is safe.
 */
const _APPLIED_SELECTION_LIMIT = 256;

/** Key used to detect that the selection changed within one activation. */
function _selectionKey(agent, modelRef, variant) {
  return [
    agent || '',
    modelRef ? `${modelRef.providerID}/${modelRef.id}` : '',
    variant || '',
  ].join('|');
}

async function _syncSessionSelection(sessionId, { agent, model, variant }) {
  // v1 carries agent/model/variant on the prompt itself; nothing to push.
  if (!engineRegistry.isV2()) return;
  if (!sessionId) return;

  const modelRef = sdk.toV2ModelRef(model, variant);
  const key = _selectionKey(agent, modelRef, variant);
  const switched = _lastSelectionSessionId !== sessionId;
  _lastSelectionSessionId = sessionId;

  if (!switched && _appliedSelections.get(sessionId) === key) {
    return;
  }

  try {
    // Order matters. Switching the model updates the session's runtime model,
    // but does not rebuild the session system prompt (which contains the model
    // name). A following agent switch — even to the same agent — rebuilds that
    // prompt, so the next model self-report/instructions match the new model.
    // Apply model first, then agent; reversing this leaves the old model name
    // in the system prompt until the session is recreated.
    if (modelRef) await sdk.setSessionModel(sessionId, modelRef);
    if (agent) await sdk.setSessionAgent(sessionId, agent);
    _appliedSelections.set(sessionId, key);
    if (_appliedSelections.size > _APPLIED_SELECTION_LIMIT) {
      const oldest = _appliedSelections.keys().next().value;
      if (oldest !== undefined) _appliedSelections.delete(oldest);
    }
    logDebug(
      `session selection applied: session=${sessionId}`
      + ` agent=${agent || '-'} model=${modelRef ? `${modelRef.providerID}/${modelRef.id}` : '-'}`
      + ` variant=${variant || '-'}${switched ? ' (reactivated)' : ''}`
    );
  } catch (err) {
    // Never block the turn on a sync failure: the prompt still works, it may
    // just run on the previously selected agent/model. Clear the marker so the
    // next send retries.
    _appliedSelections.delete(sessionId);
    logDebug(`session selection sync failed: session=${sessionId}`, err?.message || err);
  }
}

/** Forget a closed session's selection marker (kept for hosts that can signal it). */
export function forgetSessionSelection(sessionId) {
  if (!sessionId) return;
  _appliedSelections.delete(sessionId);
  if (_lastSelectionSessionId === sessionId) _lastSelectionSessionId = null;
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Send a message over the persistent opencode connection.
 *
 * @param {object} [params] - { sessionId?, message, model?, mode?, cwd?, attachments?, prompt? }
 */
export async function sendMessagePersistent(params = {}) {
  const safeParams = params || {};
  const startedAt = Date.now();

  const directory = selectWorkingDirectory(safeParams.cwd || null);
  await _ensureReady(directory);

  const rawMessage = typeof safeParams.message === 'string' ? safeParams.message : '';
  const requestedId = (typeof safeParams.sessionId === 'string' && safeParams.sessionId.trim())
    ? safeParams.sessionId.trim()
    : null;
  const agent = resolveAgentParam(safeParams);
  const model = resolveModelParam(safeParams.model);
  // 推理力度 → opencode model variant（docs/models#variants，按模型变化）。
  // 'default' is not a real variant: it means "send none" so opencode applies the
  // model's own catalog settings (a session with no variant reports back
  // `variant: "default"`). Normalising it here keeps v1 (prompt body) and v2
  // (Model.Ref) identical — neither engine ever receives the literal 'default'.
  const rawEffort = (typeof safeParams.reasoningEffort === 'string') ? safeParams.reasoningEffort.trim() : '';
  const variant = (rawEffort && rawEffort !== 'default') ? rawEffort : undefined;

  // 斜杠命令经 safeParams.command 走 /session/{id}/command（见下方分支）。
  if (safeParams.prompt) {
    logDebug('prompt (legacy slash-command text) ignored:', safeParams.prompt);
  }

  // ── Resolve/create the session ──────────────────────────────────────────
  const { id: sessionId, created } = await _resolveSession(
    requestedId,
    directory,
    { agent, model, variant },
  );
  // v2 keeps agent/model/variant on the session, so a fresh session already has
  // them (seeded at creation) and an existing one needs them re-applied when the
  // user changed the selection or switched back to this session.
  if (!created) {
    await _syncSessionSelection(sessionId, { agent, model, variant });
  }
  // Announce the canonical id before binding it. The marker is the host's
  // bootstrap signal: it must still carry the request id but no session, so the
  // host can attach the brand-new session to the pending send that created it
  // (docs/full-refactor-architecture-plan.md §8.2.1). Every later line is
  // stamped with the session bound below.
  emitSessionId(sessionId);
  bindSession(sessionId);

  // ── Build file parts for attachments (images + any other file type) ────
  // opencode FilePartInput: { type:'file', mime, filename?, url }
  // url is a `data:` URL (content travels inline, works against remote
  // servers too) or a `file://` URL for path-only @-references.
  // Non-multimodal text/code files are decoded to textAttachments and inlined
  // into promptText to prevent 400 errors from LLM providers.
  let fileParts = [];
  let textAttachments = [];
  let attachmentErrors = [];
  try {
    const built = buildFileParts(safeParams.attachments || []);
    fileParts = built.parts;
    textAttachments = built.textAttachments || [];
    attachmentErrors = built.errors;
  } catch (err) {
    logDebug('build attachment file parts failed:', err?.message || err);
    attachmentErrors.push(`attachments: ${err?.message || err}`);
  }
  for (const message of attachmentErrors) {
    console.error(`[opencode] attachment skipped — ${message}`);
    logDebug('attachment skipped:', message);
  }

  // opencode requires non-empty text even for attachment-only turns.
  const onlyImages = fileParts.length > 0
    && textAttachments.length === 0
    && fileParts.every((p) => String(p.mime).startsWith('image/'));
  const fallbackText = onlyImages
    ? GROK_IMAGE_ONLY_FALLBACK_TEXT
    : ATTACHMENT_ONLY_FALLBACK_TEXT;
  let promptText = rawMessage.trim();
  if (!promptText && (fileParts.length > 0 || textAttachments.length > 0)) {
    promptText = fallbackText;
  }

  if (textAttachments.length > 0) {
    const inlined = formatInlinedAttachments(textAttachments);
    promptText = (promptText ? promptText + inlined : inlined).trim();
  }

  // ── Normalize / Validate command parameter ──────────────────────────────
  let validSlashCommand = null;
  let commandArgs = '';
  if (typeof safeParams.command === 'string' && safeParams.command.trim()) {
    const rawCmd = safeParams.command.trim();
    // Valid slash command identifier: letters, numbers, _, -
    if (/^[a-zA-Z0-9_-]+$/.test(rawCmd)) {
      validSlashCommand = rawCmd;
      commandArgs = typeof safeParams.commandArguments === 'string' ? safeParams.commandArguments : '';
    } else {
      logDebug('Invalid slash command name ignored, falling back to prompt:', rawCmd);
      const fallbackMsg = rawCmd.startsWith('/') ? rawCmd : `/${rawCmd}`;
      const extraArgs = typeof safeParams.commandArguments === 'string' && safeParams.commandArguments.trim()
        ? ` ${safeParams.commandArguments.trim()}`
        : '';
      const combined = `${fallbackMsg}${extraArgs}`;
      promptText = promptText ? `${combined}\n${promptText}` : combined;
    }
  }

  if (!validSlashCommand && !promptText && fileParts.length === 0) {
    const errorMsg = attachmentErrors.length > 0
      ? `No supported attachments: ${attachmentErrors.join('; ')}`
      : 'Message content is empty';
    console.log(JSON.stringify({ success: false, error: errorMsg, elapsedMs: Date.now() - startedAt }));
    emitSendError(errorMsg, 'OpenCode');
    return;
  }

  // ── Route ! shell command directly to sendShellPersistent ───────────────
  if (!validSlashCommand && fileParts.length === 0 && textAttachments.length === 0 && promptText.startsWith('!') && promptText.length > 1) {
    const rawShellCmd = promptText.slice(1).trim();
    if (rawShellCmd) {
      logDebug('sendMessagePersistent routing ! command to sendShellPersistent:', rawShellCmd);
      return sendShellPersistent({
        ...safeParams,
        sessionId,
        command: rawShellCmd,
      });
    }
  }

  // A staged revert belongs to the turn boundary. Commit only after the send
  // has passed validation and the shell route: an empty prompt or a routed
  // shell must not consume the undo state before its own turn starts.
  if (!created) {
    await _commitStagedRevert(sessionId, directory);
  }

  // ── Register turn + emit stream-start markers ───────────────────────────
  beginStream(sessionId);

  const currentReqId = requestContext.getStore()?.id ?? null;
  const turn = _createTurn(currentReqId, sessionId);
  turn.promise = new Promise((resolve, reject) => {
    turn.resolve = resolve;
    turn.reject = reject;
  });
  _activeTurns.set(sessionId, turn);

  // v2 knows the prompt's user message id before the engine answers. Hand the
  // host that identity so its provisional prompt row can become the engine
  // row; v1 still gets the engine's own user record.
  if (engineRegistry.isV2()) {
    emitTurnStart({
      sessionId,
      requestId: currentReqId,
      turnID: turn.turnID,
    });
  }

  logDebug(
    `send session=${sessionId} agent=${agent || '-'} model=${safeParams.model || '-'}`
    + ` command=${validSlashCommand || '-'} attachments=${fileParts.length}`
    + ` skipped=${attachmentErrors.length} promptLen=${promptText.length}`
  );

  try {
    if (validSlashCommand) {
      // opencode 原生斜杠命令：POST /session/{id}/command。回复经同一
      // SSE 事件流返回，turn/流式标记在上面已注册，与普通消息完全一致。
      // 注意：该端点 model 要求字符串（"provider/model"），与 promptAsync
      // 的 {providerID, modelID} 对象不同——传原始字符串。
      await sdk.sendCommand(sessionId, validSlashCommand, {
        arguments: commandArgs,
        messageID: turn.turnID,
        model: typeof safeParams.model === 'string' && safeParams.model.trim() ? safeParams.model.trim() : undefined,
        agent,
        variant,
        directory,
        parts: fileParts,
      });
    } else {
      await sdk.promptAsync(sessionId, promptText, {
        messageID: turn.turnID,
        model: model || undefined,
        agent,
        variant,
        directory,
        parts: fileParts,
      });
    }

    // Wait for session.idle / session.error / abort to settle the turn.
    await turn.promise;
  } catch (err) {
    if (turn.aborted) {
      // Graceful abort — clean "interrupted" result, no error toast.
      // `aborted: true` is the machine-readable signal the host uses to skip
      // its error path; there is deliberately no `error` string here, because
      // any consumer that sees one would render it as a failure.
      endStream({ sessionId });
      _emitTurnEndOnce(turn, 'aborted');
      console.log(JSON.stringify({ success: false, aborted: true, elapsedMs: Date.now() - startedAt }));
      return;
    }
    if (!turn.settled) {
      _settleTurn(turn, { success: false, error: err, reason: 'error' });
    }
    endStream({ sessionId });
    _emitTurnEndOnce(turn, turn.settleReason || 'error');
    const rawMsg = err?.message || (typeof err === 'string' ? err : JSON.stringify(err));
    let message = rawMsg;
    try {
      const parsed = JSON.parse(rawMsg);
      message = parsed?.message
        || parsed?.data?.message
        || parsed?.data?.responseBody
        || parsed?.responseBody
        || parsed?.error?.message
        || parsed?.error
        || rawMsg;
    } catch { /* not JSON, keep raw */ }
    console.log(JSON.stringify({ success: false, error: message, elapsedMs: Date.now() - startedAt }));
    emitSendError(message, 'OpenCode');
    return;
  } finally {
    _activeTurns.delete(sessionId);
    // 本回合产生了新的 token 用量，context usage 缓存失效。
    _contextUsageCache.delete(`${sessionId}::${directory || ''}`);
  }

  // ── Success: usage + full message + end markers ─────────────────────────
  // turn.lastInfo 由 SSE message.updated 积累（含 tokens）。它就绪时直接用，
  // 只有缺失才回退全量 listMessages——长会话每回合结束做一次 O(全部历史)
  // 的拉取是内存峰值与延迟的稳定增长点。
  const finalMessage = (turn.lastInfo && turn.lastInfo.tokens)
    ? turn.lastInfo
    : await _fetchFinalAssistantMessage(sessionId, directory);
  const usage = aggregateTurnUsage(turn, finalMessage);
  if (usage) emitUsage(usage);
  endStream({ sessionId, message: finalMessage || turn.lastInfo || { sessionID: sessionId } });
  _emitTurnEndOnce(turn, turn.aborted ? 'aborted' : 'idle');
  console.log(JSON.stringify({ success: true, sessionId }));
}

/**
 * Run a shell command in the session context (opencode native `!` semantics).
 * The server executes the command, records it as a bash tool part, and streams
 * an AI reply over SSE — same lifecycle as sendMessagePersistent.
 *
 * @param {object} [params] - { sessionId?, command, model?, mode?, cwd? }
 */
export async function sendShellPersistent(params = {}) {
  const safeParams = params || {};
  const startedAt = Date.now();

  const directory = selectWorkingDirectory(safeParams.cwd || null);
  await _ensureReady(directory);

  const rawCommand = typeof safeParams.command === 'string' ? safeParams.command.trim() : '';
  const requestedId = (typeof safeParams.sessionId === 'string' && safeParams.sessionId.trim())
    ? safeParams.sessionId.trim()
    : null;
  const agent = resolveAgentParam(safeParams);
  const model = resolveModelParam(safeParams.model);

  if (!rawCommand) {
    console.log(JSON.stringify({ success: false, error: 'Empty shell command', elapsedMs: Date.now() - startedAt }));
    return;
  }

  // ── Resolve/create the session ──────────────────────────────────────────
  const { id: sessionId, created } = await _resolveSession(
    requestedId,
    directory,
    { agent, model },
  );
  // Shell commands run under the session's agent too (plan mode gates bash), so
  // the same activation-time sync applies here.
  if (!created) {
    await _syncSessionSelection(sessionId, { agent, model });
  }
  emitSessionId(sessionId);
  bindSession(sessionId);

  // Direct shell sends bypass sendMessagePersistent, so they must consume a
  // staged revert at the same boundary as a normal prompt.
  if (!created) {
    await _commitStagedRevert(sessionId, directory);
  }

  // ── Register turn + emit stream-start markers ───────────────────────────
  beginStream(sessionId);

  const currentReqId = requestContext.getStore()?.id ?? null;
  const turn = _createTurn(currentReqId, sessionId);
  turn.promise = new Promise((resolve, reject) => {
    turn.resolve = resolve;
    turn.reject = reject;
  });
  _activeTurns.set(sessionId, turn);

  logDebug(`shell session=${sessionId} agent=${agent || '-'} cmdLen=${rawCommand.length}`);

  try {
    await sdk.shellAsync(sessionId, rawCommand, {
      id: turn.turnID,
      model: model || undefined,
      agent,
      directory,
    });

    // Wait for session.shell.ended / session.idle / session.error / abort to settle the turn.
    let timerId = null;
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error('Shell execution timed out after 180s')), 180000);
    });
    try {
      await Promise.race([turn.promise, timeoutPromise]);
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  } catch (err) {
    if (turn.aborted) {
      endStream({ sessionId });
      _emitTurnEndOnce(turn, 'aborted');
      console.log(JSON.stringify({ success: false, aborted: true, elapsedMs: Date.now() - startedAt }));
      return;
    }
    if (!turn.settled) {
      _settleTurn(turn, {
        success: false,
        error: err,
        reason: /timed out/i.test(err?.message || '') ? 'timeout' : 'error',
      });
    }
    endStream({ sessionId });
    _emitTurnEndOnce(turn, turn.settleReason === 'disconnected' ? 'disconnected' : 'error');
    const rawMsg = err?.message || (typeof err === 'string' ? err : JSON.stringify(err));
    let message = rawMsg;
    try {
      const parsed = JSON.parse(rawMsg);
      message = parsed?.message || parsed?.data?.message || parsed?.error?.message || rawMsg;
    } catch { /* not JSON, keep raw */ }
    console.log(JSON.stringify({ success: false, error: message, elapsedMs: Date.now() - startedAt }));
    emitSendError(message, 'OpenCode');
    return;
  } finally {
    _activeTurns.delete(sessionId);
  }

  // A shell turn has no assistant reply to finish: the completed shell record
  // and tool part are the entire result. Do not fetch "the final assistant"
  // here, or a previous prompt's usage/message would be replayed as if it
  // belonged to this command.
  endStream({ sessionId });
  _emitTurnEndOnce(turn, 'idle');
  console.log(JSON.stringify({ success: true, sessionId }));
  return;

  // ── Success: usage + full message + end markers ─────────────────────────
  // turn.lastInfo 由 SSE message.updated 积累（含 tokens）。它就绪时直接用，
  // 只有缺失才回退全量 listMessages——长会话每回合结束做一次 O(全部历史)
  // 的拉取是内存峰值与延迟的稳定增长点。
  const finalMessage = (turn.lastInfo && turn.lastInfo.tokens)
    ? turn.lastInfo
    : await _fetchFinalAssistantMessage(sessionId, directory);
  const usage = aggregateTurnUsage(turn, finalMessage);
  if (usage) emitUsage(usage);
  endStream({ sessionId, message: finalMessage || turn.lastInfo || { sessionID: sessionId } });
  _emitTurnEndOnce(turn, turn.aborted ? 'aborted' : 'idle');
  console.log(JSON.stringify({ success: true, sessionId }));
}

/**
 * Fetch the final assistant message for a completed turn (authoritative source
 * for tokens/parts in `[MESSAGE_END]`).
 */
async function _fetchFinalAssistantMessage(sessionId, directory) {
  try {
    // 仅用于补齐 token 统计，拿不到就退回 turn 自身的数据。
    const messages = await sdk.listMessages(sessionId, directory, { tolerateError: true });
    if (Array.isArray(messages)) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        // session.messages returns { info, parts } entries; info is the
        // assistant-message object (id/role/tokens/modelID/providerID/sessionID).
        const info = m && typeof m.info === 'object' ? m.info : m;
        if (info?.role === 'assistant') return info;
      }
    }
  } catch (err) {
    logDebug('listMessages failed:', err?.message || err);
  }
  return null;
}

/**
 * Pre-warm: ensure `opencode serve` + SDK client + SSE subscription are ready
 * and resolve (or create) a session so the host can reuse its id.
 *
 * @param {object} [params] - { sessionId?, cwd? }
 */
export async function preconnectPersistent(params = {}) {
  const safeParams = params || {};
  const directory = selectWorkingDirectory(safeParams.cwd || null);
  await _ensureReady(directory);

  const requestedId = (typeof safeParams.sessionId === 'string' && safeParams.sessionId.trim())
    ? safeParams.sessionId.trim()
    : null;
  if (requestedId) {
    const { id: sessionId } = await _resolveSession(requestedId, directory);
    bindSession(sessionId);
    emitSessionId(sessionId);
    console.log(`[STATUS] preconnect ready sessionId=${sessionId} server=${serveManager.getServerUrl() || '-'}`);
  } else {
    console.log(`[STATUS] preconnect ready server=${serveManager.getServerUrl() || '-'}`);
  }
}

/**
 * Abort the active turn(s). Bypasses the command queue in daemon.js (runs
 * immediately, like the claude abort path).
 *
 * The turn is settled **locally and immediately** in addition to the HTTP
 * abort. Waiting for the server to echo a terminal event is not sufficient:
 * opencode does not always answer an abort, and the old code then sat on
 * `TURN_TIMEOUT_MS` (180 s) with the UI still spinning — that is literally the
 * "stop button doesn't stop the spinner" symptom. Settling here makes the local
 * teardown independent of server behaviour; the HTTP abort still runs so the
 * server stops generating.
 *
 * @param {string} [targetSessionId] - Optional session ID to abort. If omitted, aborts all active turns.
 */
export async function abortCurrentTurn(targetSessionId) {
  // 防御：opencode 只接受 `ses_*` 形式的 session id，其它值会被服务端以
  // `Expected a string starting with "ses"` 拒绝。而这里的失败是静默的
  // （catch 里只 logDebug），对外表现为「UI 已经停止 loading、服务端仍在重试」。
  // 历史上 channelId（随机 UUID）正是从这个口子进来的，所以在此收口：
  // 非 `ses_` 的目标一律降级为「中止所有活跃 turn」。
  let target = typeof targetSessionId === 'string' ? targetSessionId.trim() : '';
  if (target && !target.startsWith('ses')) {
    logDebug(`abort: non-session target "${target}" ignored (expected ses_*); falling back to all active turns`);
    target = '';
  }
  const sessions = target
    ? [target] // 只要指定了 target，即使 _activeTurns 没命中（或还在排队初始化），也无条件通知底层服务端 abort
    : [..._activeTurns.keys()];
  if (sessions.length === 0) return;
  for (const sessionId of sessions) {
    const turn = _activeTurns.get(sessionId);
    if (turn) {
      turn.aborted = true;
      // Rejects the awaiting send → it closes the stream and emits
      // `[TURN_END] {reason:'aborted'}` in the normal, ordered position.
      _settleTurn(turn, {
        success: false,
        error: new Error('User interrupted'),
        reason: 'aborted',
      });
    }
    try {
      await sdk.abort(sessionId);
    } catch (err) {
      logDebug('abort failed:', err?.message || err);
    }
  }
}

/** @type {Map<string, { usedTokens: number|null, maxTokens: number|null, at: number }>} */
const _contextUsageCache = new Map();
const CONTEXT_USAGE_CACHE_TTL_MS = 30_000;

/**
 * Best-effort context usage for a session. opencode does not expose a context
 * window the way claude does — surface token usage from the last assistant
 * message (used/max when known). 结果按 sessionId+directory 做 30s TTL 缓存：
 * 该查询可能被前端频繁触发，而全量 listMessages 在长会话上代价很高。
 *
 * @param {object} [params] - { sessionId?, cwd? }
 */
export async function getContextUsagePersistent(params = {}) {
  const safeParams = params || {};
  let usedTokens = null;
  let maxTokens = null;

  const sessionId = (typeof safeParams.sessionId === 'string' && safeParams.sessionId.trim())
    ? safeParams.sessionId.trim()
    : null;
  if (sessionId) {
    const directory = selectWorkingDirectory(safeParams.cwd || null);
    const cacheKey = `${sessionId}::${directory || ''}`;
    const cached = _contextUsageCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CONTEXT_USAGE_CACHE_TTL_MS) {
      usedTokens = cached.usedTokens;
      maxTokens = cached.maxTokens;
    } else {
      try {
        // 用量估算的兜底：失败就退回缓存/默认值，不要中断状态推送。
        const messages = await sdk.listMessages(sessionId, directory, { tolerateError: true });
        let foundModelId = safeParams.model || null;
        let foundProviderId = null;
        if (Array.isArray(messages)) {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const m = messages[i];
            const info = m && typeof m.info === 'object' ? m.info : m;
            const isAssistant = info?.role === 'assistant' || info?.type === 'assistant';
            if (isAssistant && info?.tokens) {
              const cache = info.tokens.cache && typeof info.tokens.cache === 'object' ? info.tokens.cache : {};
              const inp = Number(info.tokens.input) || 0;
              const out = Number(info.tokens.output) || 0;
              const rzn = Number(info.tokens.reasoning) || 0;
              const cr = Number(cache.read) || 0;
              const cw = Number(cache.write) || 0;
              usedTokens = Number(info.tokens.total) || (inp + out + rzn + cr + cw);
              foundModelId = info.modelID || foundModelId;
              foundProviderId = info.providerID || null;
              break;
            }
          }
        }
        if (foundModelId) {
          try {
            const providers = await sdk.getProviders(directory);
            if (Array.isArray(providers)) {
              for (const p of providers) {
                if (foundProviderId && p?.id !== foundProviderId) continue;
                const bareModel = typeof foundModelId === 'string' ? foundModelId.split('/').pop() : '';
                const mInfo = p?.models?.[foundModelId]
                  || (bareModel ? p?.models?.[bareModel] : null)
                  || Object.values(p?.models || {}).find(m => m?.id === foundModelId || m?.id === bareModel || m?.name === foundModelId || m?.name === bareModel);
                if (mInfo?.limit?.context) {
                  const limit = Number(mInfo.limit.context);
                  if (Number.isFinite(limit) && limit > 0) {
                    maxTokens = limit;
                    break;
                  }
                }
              }
            }
          } catch (e) {
            logDebug('getContextUsage getProviders failed:', e?.message || e);
          }
        }
        _contextUsageCache.set(cacheKey, { usedTokens, maxTokens, at: Date.now() });
        if (_contextUsageCache.size > 100) {
          const oldest = _contextUsageCache.keys().next().value;
          if (oldest !== undefined) _contextUsageCache.delete(oldest);
        }
      } catch (err) {
        logDebug('getContextUsage listMessages failed:', err?.message || err);
      }
    }
  }
  console.log(JSON.stringify({ success: true, data: { usedTokens, maxTokens, sessionId: sessionId || null } }));
}

/**
 * Shut down the persistent opencode runtime: abort any active turns, close the
 * SSE subscription and stop the serve process.
 */
export async function shutdownPersistentRuntimes() {
  // Abort active turns so awaiting sends settle (as "interrupted").
  for (const sessionId of [..._activeTurns.keys()]) {
    const turn = _activeTurns.get(sessionId);
    if (turn) turn.aborted = true;
    try {
      await sdk.abort(sessionId);
    } catch {
      // best-effort
    }
  }
  _activeTurns.clear();
  for (const entry of _activeCompactions.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  _activeCompactions.clear();
  _messageSessions.clear();
  _completedCompactions.clear();

  // Close every per-directory SSE subscription.
  for (const sub of _sseSubs.values()) {
    try {
      sub.controller.abort();
    } catch {
      // best-effort
    }
  }
  _sseSubs.clear();

  try {
    await serveManager.stop();
  } catch (err) {
    logDebug('serve stop failed:', err?.message || err);
  }
  _serveStarted = false;
  sdk.resetClient();
  _sessions.clear();
}
