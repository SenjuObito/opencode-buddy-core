import test from 'node:test';
import assert from 'node:assert/strict';
import * as registry from './engine-registry.js';
import {
  commitRevertSession,
  createSession,
  findFiles,
  getAgents,
  listFiles,
  listMessages,
  listMessagesPage,
  listAllMessages,
  listSessions,
  normalizeDirForMatch,
  normalizeMessageEntry,
  promptAsync,
  resetClient,
  revertSession,
  setBaseUrl,
  setSessionAgent,
  setSessionModel,
  shareSession,
  shellAsync,
  summarizeSession,
  toV2ModelRef,
  unshareSession,
} from './opencode-sdk-client.js';
import { resolvePendingCompaction, clearPendingCompactions, compactionReasonFor } from './compaction-tracker.js';

/**
 * Route-contract tests for the v2 message endpoint.
 *
 * Background: `listMessages` used to request `/session/{id}/message` — no `/api`
 * prefix — on the belief that v2 dropped the prefix. That path is not a server
 * route, so the web UI's SPA handler answered `200 text/html` and the client
 * died in `res.json()` with `Unexpected token '<'`, which is what surfaced to the
 * user as "loading a history session fails". The authoritative route table is the
 * server's own `/openapi.json`; the prefix is required.
 *
 * These tests pin the URL, so the same mistake cannot come back silently.
 */

const SESSION_ID = 'ses_route_contract';

/** Install a fetch stub and hand back the recorded requests. */
function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const href = typeof url === 'string' ? url : url?.url ?? String(url);
    calls.push({ href, path: new URL(href).pathname, init });
    return handler(href, init);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (key) => (String(key).toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function htmlResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (key) => (String(key).toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null),
    },
    json: async () => {
      throw new SyntaxError('Unexpected token \'<\', "<!doctype "... is not valid JSON');
    },
    text: async () => '<!doctype html><html></html>',
  };
}

/** Force the registry into a locked v2 state without any probing or spawning. */
function lockV2() {
  registry.reset();
  registry.lock('v2', { probePath: '/api/info', status: 200, apiVersion: 2 });
  setBaseUrl('http://localhost:4096');
  resetClient();
}

test('v2 listMessages requests /api/session/{id}/message (with the /api prefix)', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: [] }));
  try {
    await listMessages(SESSION_ID);
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/message`);
    // The prefix-less form is the SPA route; it must never be the primary request.
    assert.notEqual(stub.calls[0].path, `/session/${SESSION_ID}/message`);
  } finally {
    stub.restore();
  }
});

test('v2 listMessages parses the data array returned by the real route', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        { id: 'msg_b', time: { created: 200 }, info: { id: 'msg_b' }, parts: [] },
        { id: 'msg_a', time: { created: 100 }, info: { id: 'msg_a' }, parts: [] },
      ],
    }),
  );
  try {
    const entries = await listMessages(SESSION_ID);
    assert.equal(entries.length, 2);
    // Chronological order is part of the contract: newest-first from the server.
    assert.equal(entries[0].info.id, 'msg_a');
    assert.equal(entries[1].info.id, 'msg_b');
  } finally {
    stub.restore();
  }
});

test('an HTML SPA response is reported as a route problem, not a JSON syntax error', async () => {
  lockV2();
  const stub = stubFetch(() => htmlResponse());
  try {
    await assert.rejects(
      () => listMessages(SESSION_ID),
      (err) => {
        // The confusing `Unexpected token '<'` must not be what the caller sees:
        // it names the payload instead of the actual cause (a wrong route).
        assert.match(err.message, /does not exist on this engine build/);
        assert.doesNotMatch(err.message, /Unexpected token/);
        return true;
      },
    );
  } finally {
    stub.restore();
  }
});

test('tolerateError turns both a bad route and a bad status into an empty list', async () => {
  lockV2();
  const stub = stubFetch(() => htmlResponse());
  try {
    assert.deepEqual(await listMessages(SESSION_ID, undefined, { tolerateError: true }), []);
  } finally {
    stub.restore();
  }

  const stub404 = stubFetch(() => jsonResponse({}, 404));
  try {
    assert.deepEqual(await listMessages(SESSION_ID, undefined, { tolerateError: true }), []);
  } finally {
    stub404.restore();
  }
});

// =============================================================================
// v2 session-scoped agent / model
//
// v2 moved agent/model from message scope to session scope: `POST /prompt` has
// no such fields, and the session keeps whatever it was created with until
// `/agent` or `/model` changes it. These tests pin both halves — creation seeds
// the selection, and the prompt body must never carry it again.
// =============================================================================

const V2_MODEL = { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' };

function lockV1() {
  registry.reset();
  registry.lock('v1', { probePath: '/config', status: 200 });
  setBaseUrl('http://localhost:4096');
  resetClient();
}

test('toV2ModelRef renames modelID to id and folds in the variant', () => {
  assert.deepEqual(toV2ModelRef(V2_MODEL, 'high'), {
    id: 'deepseek-v4.1-flash-free',
    providerID: 'opencode',
    variant: 'high',
  });

  // No variant: the field is omitted rather than sent empty.
  assert.deepEqual(toV2ModelRef(V2_MODEL), {
    id: 'deepseek-v4.1-flash-free',
    providerID: 'opencode',
  });
});

test('toV2ModelRef refuses a bare model id (Model.Ref requires a provider)', () => {
  assert.equal(toV2ModelRef({ providerID: '', modelID: 'gpt-5' }), null);
  assert.equal(toV2ModelRef(null), null);
  assert.equal(toV2ModelRef({ providerID: 'opencode' }), null);
});

test('v2 createSession seeds agent and model on the new session', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: { id: SESSION_ID } }));
  try {
    await createSession('', '/repo', { agent: 'plan', model: V2_MODEL, variant: 'high' });
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, '/api/session');
    const body = JSON.parse(stub.calls[0].init.body);
    assert.equal(body.agent, 'plan');
    assert.deepEqual(body.model, {
      id: 'deepseek-v4.1-flash-free',
      providerID: 'opencode',
      variant: 'high',
    });
    assert.equal(body.location.directory, '/repo');
  } finally {
    stub.restore();
  }
});

test('v2 setSessionAgent posts to /agent', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({}));
  try {
    const applied = await setSessionAgent(SESSION_ID, 'plan');
    assert.equal(applied, true);
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/agent`);
    assert.deepEqual(JSON.parse(stub.calls[0].init.body), { agent: 'plan' });
  } finally {
    stub.restore();
  }
});

test('v2 setSessionModel posts /model with Model.Ref shape', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({}));
  try {
    const ref = toV2ModelRef(V2_MODEL, 'high');
    const applied = await setSessionModel(SESSION_ID, ref);
    assert.equal(applied, true);
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/model`);
    const body = JSON.parse(stub.calls[0].init.body);
    assert.deepEqual(body, {
      model: { id: 'deepseek-v4.1-flash-free', providerID: 'opencode', variant: 'high' },
    });
    // The v1 field name must never leak into the v2 payload.
    assert.equal(body.model.modelID, undefined);
  } finally {
    stub.restore();
  }
});

test('v1 never calls the v2 selection endpoints', async () => {
  lockV1();
  const stub = stubFetch(() => jsonResponse({}));
  try {
    assert.equal(await setSessionAgent(SESSION_ID, 'plan'), false);
    assert.equal(await setSessionModel(SESSION_ID, toV2ModelRef(V2_MODEL)), false);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('v2 prompt body carries no agent/model (they live on the session)', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({}));
  try {
    await promptAsync(SESSION_ID, 'hello', {
      agent: 'plan',
      model: V2_MODEL,
      variant: 'high',
    });
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/prompt`);
    const body = JSON.parse(stub.calls[0].init.body);
    assert.equal(body.text, 'hello');
    assert.equal(body.agent, undefined);
    assert.equal(body.model, undefined);
  } finally {
    stub.restore();
  }
});

test('v2 prompt carries the client turn id as the user message id', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: { id: 'msg_client_turn' } }));
  try {
    const result = await promptAsync(SESSION_ID, 'hello', {
      messageID: 'msg_client_turn',
    });
    const body = JSON.parse(stub.calls[0].init.body);
    assert.equal(body.id, 'msg_client_turn');
    assert.equal(result.id, 'msg_client_turn');
  } finally {
    stub.restore();
  }
});

test('v2 shell history becomes a user prompt with a bash tool part', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({
    data: [{
      id: 'msg_shell_history',
      type: 'shell',
      time: { created: 100, completed: 200 },
      command: 'pwd',
      output: { output: '/tmp\n' },
      exit: 0,
    }],
  }));
  try {
    const page = await listMessagesPage(SESSION_ID, '', {});
    assert.equal(page.entries.length, 1);
    const entry = page.entries[0];
    assert.equal(entry.info.role, 'user');
    assert.equal(entry.info.time.completed, 200);
    const text = entry.parts.find((part) => part.type === 'text');
    const tool = entry.parts.find((part) => part.type === 'tool');
    assert.equal(text?.text, '!pwd');
    assert.equal(tool?.tool, 'bash');
    assert.equal(tool?.state.status, 'completed');
    assert.equal(tool?.state.output, '/tmp\n');
  } finally {
    stub.restore();
  }
});

test('v2 shell sends only the documented id + command body', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({}, 204));
  try {
    await shellAsync(SESSION_ID, 'printf hi', {
      id: 'msg_shell_turn',
      agent: 'plan',
      model: V2_MODEL,
      directory: '/tmp/work',
    });
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/shell`);
    const body = JSON.parse(stub.calls[0].init.body);
    assert.deepEqual(body, { command: 'printf hi', id: 'msg_shell_turn' });
  } finally {
    stub.restore();
  }
});

test('v2 setSessionModel retries without the variant when the model rejects it', async () => {
  lockV2();
  let attempts = 0;
  const stub = stubFetch(() => {
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: false,
        status: 422,
        json: async () => ({}),
        text: async () => 'Variant unavailable for opencode/mimo-v2.6-flash-free: high',
      };
    }
    return jsonResponse({});
  });
  try {
    const applied = await setSessionModel(SESSION_ID, {
      id: 'mimo-v2.6-flash-free',
      providerID: 'opencode',
      variant: 'high',
    });
    // The model switch still lands; only the unsupported variant is dropped.
    assert.equal(applied, true);
    assert.equal(stub.calls.length, 2);
    const retry = JSON.parse(stub.calls[1].init.body);
    assert.deepEqual(retry.model, { id: 'mimo-v2.6-flash-free', providerID: 'opencode' });
    assert.equal(retry.model.variant, undefined);
  } finally {
    stub.restore();
  }
});

test('v2 setSessionModel surfaces unrelated failures without retrying', async () => {
  lockV2();
  const stub = stubFetch(() => ({
    ok: false,
    status: 500,
    json: async () => ({}),
    text: async () => 'internal boom',
  }));
  try {
    await assert.rejects(
      () => setSessionModel(SESSION_ID, { id: 'x', providerID: 'opencode', variant: 'high' }),
      /HTTP 500/,
    );
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test('toV2ModelRef drops the pseudo-variant "default"', () => {
  // "default" is the UI's way of saying "send no variant". No opencode model
  // declares it, so forwarding it would ask for a level that does not exist.
  // Omitting the field is what makes the server report `variant: "default"`.
  assert.deepEqual(toV2ModelRef(V2_MODEL, 'default'), {
    id: 'deepseek-v4.1-flash-free',
    providerID: 'opencode',
  });
  // Blank / whitespace-only input behaves the same.
  assert.deepEqual(toV2ModelRef(V2_MODEL, '   '), {
    id: 'deepseek-v4.1-flash-free',
    providerID: 'opencode',
  });
  // A real variant is still forwarded.
  assert.equal(toV2ModelRef(V2_MODEL, 'high').variant, 'high');
});

test('v2 createSession omits the variant when the effort is default', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: { id: SESSION_ID } }));
  try {
    await createSession('', '/repo', { agent: 'plan', model: V2_MODEL, variant: 'default' });
    const body = JSON.parse(stub.calls[0].init.body);
    assert.equal(body.agent, 'plan');
    assert.deepEqual(body.model, { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' });
    assert.equal(body.model.variant, undefined);
  } finally {
    stub.restore();
  }
});

test('v2 listSessions strictly filters sessions by directory and does not leak other projects', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        { id: 'ses_1', location: { directory: 'd:/source/repos/project-a' }, title: 'Project A session' },
        { id: 'ses_2', location: { directory: 'd:/source/repos/project-b' }, title: 'Project B session' },
      ],
    }),
  );
  try {
    // When requesting project-a, only project-a sessions are returned
    const projASessions = await listSessions('D:\\source\\repos\\project-a');
    assert.equal(projASessions.length, 1);
    assert.equal(projASessions[0].id, 'ses_1');

    // When requesting a brand new project-c (0 matching sessions), it returns [] instead of leaking project A or B
    const projCSessions = await listSessions('D:\\source\\repos\\project-c');
    assert.equal(projCSessions.length, 0);
  } finally {
    stub.restore();
  }
});

test('v2 listSessions forwards parentID so child sessions are discovered server-side', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        { id: 'ses_child', parentID: 'ses_parent', location: { directory: '/repo' }, title: 'Explore repo' },
      ],
    }),
  );
  try {
    const children = await listSessions('/repo', 200, 'ses_parent');
    assert.equal(stub.calls.length, 1);
    assert.match(stub.calls[0].href, /[?&]parentID=ses_parent(?:&|$)/);
    assert.equal(children.length, 1);
    assert.equal(children[0].id, 'ses_child');
  } finally {
    stub.restore();
  }
});

test('v2 listSessions scopes the request to the directory', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [{ id: 'ses_root', location: { directory: '/repo' }, title: 'Root session' }],
    }),
  );
  try {
    const sessions = await listSessions('/repo');
    assert.equal(stub.calls.length, 1);
    assert.match(stub.calls[0].href, /[?&]directory=%2Frepo(?:&|$)/);
    assert.deepEqual(sessions.map((session) => session.id), ['ses_root']);
  } finally {
    stub.restore();
  }
});

test('v2 listSessions hides subagent child sessions from the history list', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        { id: 'ses_root', location: { directory: '/repo' }, title: 'Root session' },
        { id: 'ses_child', parentID: 'ses_root', location: { directory: '/repo' }, title: 'Explore repo' },
        { id: 'ses_grandchild', parentID: 'ses_child', location: { directory: '/repo' }, title: 'Nested child' },
      ],
    }),
  );
  try {
    const sessions = await listSessions('/repo');
    assert.deepEqual(sessions.map((session) => session.id), ['ses_root']);
  } finally {
    stub.restore();
  }
});

test('v2 listSessions recovers a project whose scoped query missed on path spelling', async () => {
  lockV2();
  const stub = stubFetch((href) => {
    if (href.includes('directory=')) {
      return jsonResponse({ data: [] });
    }
    return jsonResponse({
      data: [
        { id: 'ses_root', location: { directory: 'd:/source/repos/project-a' }, title: 'Root session' },
        { id: 'ses_other', location: { directory: 'd:/source/repos/project-b' }, title: 'Other project' },
      ],
    });
  });
  try {
    const sessions = await listSessions('D:\\source\\repos\\project-a');
    assert.equal(stub.calls.length, 2);
    assert.deepEqual(sessions.map((session) => session.id), ['ses_root']);
  } finally {
    stub.restore();
  }
});

test('v1 listSessions hides subagent child sessions from the history list', async () => {
  lockV1();
  const stub = stubFetch(() =>
    jsonResponse([
      { id: 'ses_root', directory: '/repo', title: 'Root session' },
      { id: 'ses_child', parentID: 'ses_root', directory: '/repo', title: 'Explore repo' },
    ]),
  );
  try {
    const sessions = await listSessions('/repo');
    assert.deepEqual(sessions.map((session) => session.id), ['ses_root']);
  } finally {
    stub.restore();
  }
});

test('v1 listSessions keeps parentID filtering for child discovery', async () => {
  lockV1();
  const stub = stubFetch(() =>
    jsonResponse([
      { id: 'ses_root', directory: '/repo', title: 'Root session' },
      { id: 'ses_child', parentID: 'ses_parent', directory: '/repo', title: 'Explore repo' },
      { id: 'ses_sibling', parentID: 'ses_other', directory: '/repo', title: 'Another child' },
    ]),
  );
  try {
    const sessions = await listSessions('/repo', 200, 'ses_parent');
    assert.deepEqual(sessions.map((session) => session.id), ['ses_child']);
  } finally {
    stub.restore();
  }
});

test('v2 listSessions unifies location.directory and the model object for the host', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        {
          id: 'ses_1',
          location: { directory: 'd:/source/repos/project-a' },
          model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free', variant: 'low' },
          agent: 'build',
          title: 'Project A session',
        },
      ],
    }),
  );
  try {
    const sessions = await listSessions('D:\\source\\repos\\project-a');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].directory, 'd:/source/repos/project-a');
    assert.equal(sessions[0].model, 'opencode/deepseek-v4.1-flash-free');
    assert.equal(sessions[0].agent, 'build');
  } finally {
    stub.restore();
  }
});

test('normalizeDirForMatch folds case for Windows-shaped paths on every host', () => {
  // A drive-letter or UNC path can only come from a Windows filesystem, which is
  // case-insensitive. The result must not depend on which OS the bridge runs on:
  // sessions recorded on Windows otherwise stop matching when this code runs on
  // Linux (CI, containers, WSL-adjacent setups).
  assert.equal(
    normalizeDirForMatch('D:\\Source\\Repos\\Project-A\\'),
    normalizeDirForMatch('d:/source/repos/project-a'),
  );
  assert.equal(
    normalizeDirForMatch('\\\\Server\\Share\\Project'),
    normalizeDirForMatch('//server/share/project'),
  );
});

test('normalizeDirForMatch keeps POSIX paths case-sensitive off Windows', () => {
  // Trailing slashes are always normalised away.
  assert.equal(normalizeDirForMatch('/repo/a/'), normalizeDirForMatch('/repo/a'));

  // Windows paths are case-insensitive by definition, so there is nothing to
  // assert there. Everywhere else `/repo/A` and `/repo/a` are two different
  // directories, and folding them would merge unrelated projects' sessions.
  if (process.platform === 'win32') return;
  assert.notEqual(normalizeDirForMatch('/repo/A'), normalizeDirForMatch('/repo/a'));
});

test('v2 listMessages preserves compaction message as isCompactSummary', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        {
          type: 'compaction',
          id: 'cmp_123',
          status: 'completed',
          summary: 'The session was compacted.',
          recent: 'Recent context.',
          reason: 'manual',
          time: { created: 1000 },
        },
        {
          type: 'user',
          id: 'usr_1',
          text: 'Hello again',
          time: { created: 2000 },
        },
      ],
    }),
  );
  try {
    const messages = await listMessages(SESSION_ID);
    assert.equal(messages.length, 2);
    const compactEntry = messages[0];
    assert.equal(compactEntry.info.role, 'compaction');
    assert.equal(compactEntry.info.isCompactSummary, true);
    assert.equal(compactEntry.info.compactMetadata?.trigger, 'manual');
    assert.equal(compactEntry.info.compactMetadata?.userContext, undefined);
    assert.equal(compactEntry.info.compactionStatus, 'completed');
    assert.equal(compactEntry.info.compactionReason, 'manual');
    assert.equal(compactEntry.parts[0]?.text, 'The session was compacted.');
  } finally {
    stub.restore();
  }
});

test('v1 normalizeMessageEntry normalizes assistant compaction summary', () => {
  const v1Entry = {
    info: {
      id: 'msg_v1_comp',
      role: 'assistant',
      mode: 'compaction',
      agent: 'compaction',
      summary: true,
    },
    parts: [{ type: 'text', text: 'Summary of session' }],
  };
  const normalized = normalizeMessageEntry(v1Entry, SESSION_ID);
  assert.equal(normalized.info.role, 'compaction');
  assert.equal(normalized.info.isCompactSummary, true);
  assert.equal(normalized.info.compactMetadata?.trigger, 'manual');
  assert.equal(normalized.parts[0]?.text, 'Summary of session');
});

test('v2 compaction history keeps status, reason, tokens and error', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        {
          type: 'compaction',
          id: 'cmp_failed',
          status: 'failed',
          reason: 'auto',
          error: { type: 'compaction.unavailable', message: 'Nothing to compact yet' },
          tokens: { total: 1234 },
          time: { created: 3000 },
        },
      ],
    }),
  );
  try {
    const messages = await listMessages(SESSION_ID);
    assert.equal(messages.length, 1);
    const info = messages[0].info;
    assert.equal(info.role, 'compaction');
    assert.equal(info.compactionStatus, 'failed');
    assert.equal(info.compactionReason, 'auto');
    assert.equal(info.tokens.total, 1234);
    assert.equal(info.error.message, 'Nothing to compact yet');
  } finally {
    stub.restore();
  }
});

test('v2 shareSession posts to /api/session/{id}/share', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ id: SESSION_ID, share: { url: 'https://opencode.ai/s/x' } }));
  try {
    const share = await shareSession(SESSION_ID, '/repo');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/share`);
    assert.equal(stub.calls[0].init.method, 'POST');
    assert.equal(stub.calls[0].init.headers['x-opencode-directory'], encodeURIComponent('/repo'));
    assert.equal(share.share.url, 'https://opencode.ai/s/x');
  } finally {
    stub.restore();
  }
});

test('v2 shareSession falls back to the unprefixed route on 404', async () => {
  lockV2();
  const stub = stubFetch((href) =>
    href.includes('/api/session/')
      ? jsonResponse({ error: 'not found' }, 404)
      : jsonResponse({ share: { url: 'https://opencode.ai/s/y' } }),
  );
  try {
    const share = await shareSession(SESSION_ID);
    assert.equal(stub.calls.length, 2);
    assert.equal(stub.calls[1].path, `/session/${SESSION_ID}/share`);
    assert.equal(share.share.url, 'https://opencode.ai/s/y');
  } finally {
    stub.restore();
  }
});

test('v2 getAgents requests /api/agent and forwards the directory header', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      location: { directory: '/repo' },
      data: [
        { id: 'build', mode: 'primary', hidden: false },
        { id: 'winui-dev', mode: 'primary', hidden: false },
      ],
    }),
  );
  try {
    const agents = await getAgents('/repo');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, '/api/agent');
    // Without this header the engine resolves agents against its own cwd, so a
    // project-level primary agent is missing from the mode selector.
    assert.equal(stub.calls[0].init.headers['x-opencode-directory'], encodeURIComponent('/repo'));
    assert.deepEqual(agents.map((a) => a.id), ['build', 'winui-dev']);
  } finally {
    stub.restore();
  }
});

test('v2 getAgents omits the directory header when no directory is given', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: [{ id: 'build', mode: 'primary' }] }));
  try {
    await getAgents();
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].init.headers['x-opencode-directory'], undefined);
  } finally {
    stub.restore();
  }
});

test('v2 unshareSession deletes /api/session/{id}/share', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ id: SESSION_ID }));
  try {
    await unshareSession(SESSION_ID);
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/share`);
    assert.equal(stub.calls[0].init.method, 'DELETE');
  } finally {
    stub.restore();
  }
});

test('v2 listMessages puts an untimed compaction record at the end', async () => {  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({
      data: [
        {
          type: 'compaction',
          reason: 'manual',
          summary: '## Objective\nThe session was compacted.',
          metadata: { keepID: 'msg_keep' },
        },
        {
          type: 'user',
          id: 'usr_1',
          text: 'Hello again',
          time: { created: 2000 },
        },
      ],
    }),
  );
  try {
    const messages = await listMessages(SESSION_ID);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].info.role, 'user');
    assert.equal(messages[1].info.role, 'compaction');
    assert.equal(messages[1].info.compactMetadata?.trigger, 'manual');
    assert.equal(messages[1].info.compactMetadata?.userContext, undefined);
  } finally {
    stub.restore();
  }
});

test('v2 summarizeSession sends POST to /api/session/{id}/compact and awaits pending compaction', async () => {
  lockV2();
  clearPendingCompactions();
  const stub = stubFetch((url) => {
    if (url.includes('/api/session/ses_comp_test/compact')) {
      // Simulate asynchronous resolution from SSE event 50ms later
      setTimeout(() => {
        resolvePendingCompaction('ses_comp_test', true);
      }, 50);
      return { ok: true, status: 204, text: async () => '' };
    }
    return jsonResponse({});
  });
  try {
    await summarizeSession('ses_comp_test');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, '/api/session/ses_comp_test/compact');
  } finally {
    stub.restore();
    clearPendingCompactions();
  }
});

test('v2 summarizeSession rejects when compaction fails in background', async () => {
  lockV2();
  clearPendingCompactions();
  const stub = stubFetch((url) => {
    if (url.includes('/api/session/ses_comp_fail/compact')) {
      setTimeout(() => {
        resolvePendingCompaction('ses_comp_fail', false, 'Compaction quota exceeded');
      }, 50);
      return { ok: true, status: 204, text: async () => '' };
    }
    return jsonResponse({});
  });
  try {
    await assert.rejects(
      async () => {
        await summarizeSession('ses_comp_fail');
      },
      {
        message: 'Compaction quota exceeded',
      },
    );
  } finally {
    stub.restore();
    clearPendingCompactions();
  }
});

test('v1 summarizeSession waits for the terminal and keeps the manual mark until then', async () => {
  lockV1();
  clearPendingCompactions();
  let reasonAtTerminal = null;
  let settled = false;
  const stub = stubFetch((url) => {
    if (url.includes('/session/ses_v1_comp/summarize')) {
      setTimeout(() => {
        reasonAtTerminal = compactionReasonFor('ses_v1_comp', 'auto');
        resolvePendingCompaction('ses_v1_comp', true);
      }, 30);
      return jsonResponse({});
    }
    return jsonResponse({});
  });
  try {
    const promise = summarizeSession('ses_v1_comp', undefined, 'opencode/test-model');
    promise.then(() => { settled = true; }, () => { settled = true; });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(settled, false, 'the HTTP response alone must not complete the command');

    await promise;
    assert.equal(reasonAtTerminal, 'manual', 'the manual mark must survive until the terminal');
    assert.equal(compactionReasonFor('ses_v1_comp', 'auto'), 'auto', 'the terminal consumes the mark');
  } finally {
    stub.restore();
    clearPendingCompactions();
  }
});

test('v1 summarizeSession rejects when the compaction terminal reports failure', async () => {
  lockV1();
  clearPendingCompactions();
  const stub = stubFetch((url) => {
    if (url.includes('/session/ses_v1_comp_fail/summarize')) {
      setTimeout(() => {
        resolvePendingCompaction('ses_v1_comp_fail', false, 'v1 compaction failed');
      }, 30);
      return jsonResponse({});
    }
    return jsonResponse({});
  });
  try {
    await assert.rejects(
      () => summarizeSession('ses_v1_comp_fail', undefined, 'opencode/test-model'),
      { message: 'v1 compaction failed' },
    );
  } finally {
    stub.restore();
    clearPendingCompactions();
  }
});


/**
 * `@` file candidates: `fs.list` is the navigation half, `fs.find` the search
 * half. `fs.find("")` is a fuzzy search with nothing to match and answers `[]`,
 * which is exactly the bug that made typing `@` show no files at all.
 */

test('v2 listFiles requests /api/fs/list with the path and the directory header', async () => {
  lockV2();
  const stub = stubFetch(() =>
    jsonResponse({ data: [{ path: 'src\\host\\', type: 'directory' }, { name: 'README.md' }] }),
  );
  try {
    const entries = await listFiles({ path: 'src', directory: '/repo' });
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].path, '/api/fs/list');
    assert.equal(stub.calls[0].href.includes('path=src'), true);
    // Only the header scopes the request; a `directory` query parameter is ignored.
    assert.equal(stub.calls[0].init.headers['x-opencode-directory'], encodeURIComponent('/repo'));
    assert.deepEqual(entries, [
      { path: 'src\\host\\', type: 'directory' },
      { path: 'README.md', type: 'file' },
    ]);
  } finally {
    stub.restore();
  }
});

test('v2 listFiles asks for the project root with an empty path', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: [{ path: 'package.json', type: 'file' }] }));
  try {
    await listFiles({ path: '', directory: '/repo' });
    assert.equal(stub.calls[0].path, '/api/fs/list');
    assert.equal(stub.calls[0].href.endsWith('/api/fs/list?path='), true);
  } finally {
    stub.restore();
  }
});

test('v2 listFiles never lets a webview path escape the project', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: [{ path: 'secret', type: 'file' }] }));
  try {
    assert.deepEqual(await listFiles({ path: '../../etc', directory: '/repo' }), []);
    assert.deepEqual(await listFiles({ path: 'C:\\Windows', directory: '/repo' }), []);
    assert.equal(stub.calls.length, 0, 'unsafe paths must not reach the server');
  } finally {
    stub.restore();
  }
});

test('v2 listFiles treats a vanished directory as empty, not as an error', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ error: 'not found' }, 404));
  try {
    assert.deepEqual(await listFiles({ path: 'gone', directory: '/repo' }), []);
  } finally {
    stub.restore();
  }
});

test('v2 findFiles scopes the fuzzy search to the directory header', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: [{ path: 'src/host/FileHandler.ts', type: 'file' }] }));
  try {
    const entries = await findFiles({ query: 'src/ho', directory: '/repo' });
    assert.equal(stub.calls[0].path, '/api/fs/find');
    assert.equal(stub.calls[0].href.includes('query=src%2Fho'), true);
    // Without the header the engine searches its own cwd and the relative paths
    // are resolved against the wrong project.
    assert.equal(stub.calls[0].init.headers['x-opencode-directory'], encodeURIComponent('/repo'));
    assert.deepEqual(entries, [{ path: 'src/host/FileHandler.ts', type: 'file' }]);
  } finally {
    stub.restore();
  }
});

// ── Transcript pagination (the endpoint pages; default page is 50) ────────

test('v2 listMessagesPage forwards the page size and returns the server cursor', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({
    data: [{ info: { id: 'msg_1', role: 'assistant', time: { created: 100 } }, parts: [] }],
    cursor: { previous: 'CUR_PREV', next: 'CUR_NEXT' },
  }));
  try {
    const page = await listMessagesPage(SESSION_ID, '/repo', { limit: 200 });
    assert.equal(new URL(stub.calls[0].href).searchParams.get('limit'), '200');
    assert.equal(page.entries.length, 1);
    assert.deepEqual(page.cursor, { previous: 'CUR_PREV', next: 'CUR_NEXT' });
  } finally {
    stub.restore();
  }
});

test('v2 listMessagesPage reports the pre-filter page size so hosts can page', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({
    // A real engine page mixes transcript rows with non-transcript ones
    // (`idle`, `synthetic`). The latter are dropped here, so counting the
    // returned entries would make a full page look short — and the host would
    // conclude there is no older page. rawCount keeps the server's page size.
    data: [
      { info: { id: 'msg_3', role: 'assistant', time: { created: 300 } }, parts: [] },
      { id: 'msg_idle', type: 'idle', time: { created: 200 } },
      { info: { id: 'msg_1', role: 'user', time: { created: 100 } }, parts: [] },
    ],
    cursor: { previous: 'CUR_PREV', next: 'CUR_NEXT' },
  }));
  try {
    const page = await listMessagesPage(SESSION_ID, '/repo', { limit: 200 });
    assert.equal(page.entries.length, 2, 'idle rows are not transcript entries');
    assert.equal(page.rawCount, 3, 'rawCount counts what the server returned');
  } finally {
    stub.restore();
  }
});

test('v1 listMessagesPage leaves rawCount null: one call is the whole transcript', async () => {
  lockV1();
  const stub = stubFetch(() => jsonResponse([{ info: { id: 'msg_1', role: 'user' }, parts: [] }]));
  try {
    const page = await listMessagesPage(SESSION_ID, '/repo', { limit: 200 });
    assert.equal(page.rawCount, null);
    assert.deepEqual(page.cursor, { previous: null, next: null });
  } finally {
    stub.restore();
  }
});

test('v2 listMessagesPage clamps limit to the server max and never sends cursor with order', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: [], cursor: { previous: null, next: null } }));
  try {
    await listMessagesPage(SESSION_ID, undefined, { limit: 5000 });
    await listMessagesPage(SESSION_ID, undefined, { cursor: 'CUR', order: 'desc', type: 'user' });
    const first = new URL(stub.calls[0].href);
    const second = new URL(stub.calls[1].href);
    // >200 is a 400 on this route; the client must clamp instead of failing.
    assert.equal(first.searchParams.get('limit'), '200');
    assert.equal(second.searchParams.get('cursor'), 'CUR');
    // cursor + order is rejected by the server; the cursor owns the order.
    assert.equal(second.searchParams.get('order'), null);
    assert.equal(second.searchParams.get('type'), 'user');
  } finally {
    stub.restore();
  }
});

test('listAllMessages walks every cursor and returns one chronological list', async () => {
  lockV2();
  const pages = [
    {
      data: [
        { info: { id: 'msg_3', role: 'assistant', time: { created: 300 } }, parts: [] },
        { info: { id: 'msg_2', role: 'assistant', time: { created: 200 } }, parts: [] },
      ],
      cursor: { previous: null, next: 'CUR_2' },
    },
    {
      data: [{ info: { id: 'msg_1', role: 'user', time: { created: 100 } }, parts: [] }],
      cursor: { previous: 'CUR_PREV', next: null },
    },
  ];
  let index = 0;
  const stub = stubFetch(() => jsonResponse(pages[index++]));
  try {
    const all = await listAllMessages(SESSION_ID, undefined, { limit: 200 });
    assert.deepEqual(all.map((entry) => entry.info.id), ['msg_1', 'msg_2', 'msg_3']);
    assert.equal(stub.calls.length, 2);
    assert.equal(new URL(stub.calls[1].href).searchParams.get('cursor'), 'CUR_2');
  } finally {
    stub.restore();
  }
});

test('v2 revertSession stages the message and applies its file snapshot', async () => {
  lockV2();
  const stub = stubFetch(() => jsonResponse({ data: { messageID: 'msg_revert' } }));
  try {
    await revertSession(SESSION_ID, 'msg_revert');
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/revert/stage`);
    assert.deepEqual(JSON.parse(stub.calls[0].init.body), {
      messageID: 'msg_revert',
      files: true,
    });
  } finally {
    stub.restore();
  }
});

test('v2 commitRevertSession posts to /revert/commit and reports the commit', async () => {
  lockV2();
  const stub = stubFetch(() => ({ ok: true, status: 204, text: async () => '' }));
  try {
    assert.equal(await commitRevertSession(SESSION_ID), true);
    assert.equal(stub.calls[0].path, `/api/session/${SESSION_ID}/revert/commit`);
    assert.equal(stub.calls[0].init.method, 'POST');
  } finally {
    stub.restore();
  }
});

test('v2 commitRevertSession treats 404 as no staged revert', async () => {
  lockV2();
  const stub = stubFetch(() => ({ ok: false, status: 404, text: async () => '' }));
  try {
    assert.equal(await commitRevertSession(SESSION_ID), false);
  } finally {
    stub.restore();
  }
});
