import { test } from 'node:test';
import assert from 'node:assert/strict';

import { currentContext } from '../../request-context.js';
import { emitTurnStart } from '../../utils/marker-protocol.js';
import {
  _handleEvent,
  _activeTurns,
  _createTurn,
  _settleTurn,
  _trackSession,
} from './opencode-daemon-service.js';
import * as engineRegistry from './engine-registry.js';

/**
 * The transcript contract requires record-level facts with the engine's own
 * identity: every message, part and deletion must name what it belongs to.
 * These tests pin that; the legacy markers are asserted separately so the
 * migration window cannot silently lose them.
 */

function captureEmits(fn) {
  const captured = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk) {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    captured.push({ line: text.trim(), ctx: currentContext() });
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = originalWrite;
  }
  return captured;
}

function payloadOf(captured, tag) {
  const entry = captured.find((e) => e.line.startsWith(`${tag} `));
  if (!entry) return null;
  return JSON.parse(entry.line.slice(tag.length + 1));
}

function withTurn(sessionId, fn) {
  const turn = _createTurn('req-1', sessionId);
  turn.promise = new Promise(() => {});
  _activeTurns.set(sessionId, turn);
  try {
    return fn(turn);
  } finally {
    _activeTurns.delete(sessionId);
  }
}

function withEngine(mode, fn) {
  engineRegistry.reset();
  if (mode === 'v2') {
    engineRegistry.lock('v2', { probePath: '/api/info', status: 200, apiVersion: 2 });
  } else {
    engineRegistry.lock('v1', { probePath: '/config', status: 200 });
  }
  try {
    return fn();
  } finally {
    engineRegistry.reset();
  }
}

function withV2Turn(sessionId, fn) {
  return withEngine('v2', () => withTurn(sessionId, fn));
}

test('[TURN_START] names the prompt turn without carrying user content', () => {
  const emitted = captureEmits(() => {
    emitTurnStart({
      sessionId: 'ses_prompt',
      requestId: 'req-9',
      turnID: 'msg_prompt',
    });
  });

  const payload = payloadOf(emitted, '[TURN_START]');
  assert.deepEqual(payload, {
    sessionId: 'ses_prompt',
    requestId: 'req-9',
    turnID: 'msg_prompt',
  });
});

test('[v2] usage without an assistant id is held on the turn, not a default record', () => {
  withV2Turn('ses_usage', (turn) => {
    turn.resolve = () => {};
    turn.reject = () => {};
    captureEmits(() => {
      _handleEvent({
        type: 'session.usage.updated',
        properties: {
          sessionID: 'ses_usage',
          tokens: { input: 10, output: 5 },
          cost: 0.02,
        },
      });
    });

    assert.equal(turn.assistantMessagesMap.has('default'), false);
    assert.equal(turn.lastInfo, null);
    assert.deepEqual(turn.pendingUsage, {
      tokens: { input: 10, output: 5 },
      cost: 0.02,
    });

    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.updated',
        properties: {
          sessionID: 'ses_usage',
          info: {
            id: 'msg_usage',
            role: 'assistant',
            type: 'assistant',
            time: { created: 100 },
          },
        },
      });
      _settleTurn(turn, { success: true });
    });

    const records = emitted
      .filter((entry) => entry.line.startsWith('[RECORD] '))
      .map((entry) => JSON.parse(entry.line.slice('[RECORD] '.length)).record);
    assert.equal(records.some((record) => record.id === 'default'), false);
    assert.equal(turn.assistantMessagesMap.get('msg_usage')?.tokens?.input, 10);
    assert.equal(turn.pendingUsage, null);
  });
});

test('[RECORD] carries id, role and status for a header-only update', () => {
  withTurn('ses_rec', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.updated',
        properties: {
          sessionID: 'ses_rec',
          info: {
            id: 'msg_a',
            role: 'assistant',
            time: { created: 100 },
            modelID: 'claude',
          },
        },
      });
    });

    const payload = payloadOf(emitted, '[RECORD]');
    assert.ok(payload, 'record marker must be emitted');
    assert.equal(payload.sessionID, 'ses_rec');
    assert.equal(payload.record.id, 'msg_a');
    assert.equal(payload.record.role, 'assistant');
    assert.equal(payload.record.status, 'streaming');
    assert.equal(payload.record.createdAt, 100);
    assert.equal(payload.record.model, 'claude');
    assert.equal(payload.record.turnID, _activeTurns.get('ses_rec')?.turnID);
    // A header-only update must not claim the record has no parts.
    assert.equal(payload.record.parts, null);
  });
});

test('[RECORD] keeps parts when the engine sends them, and marks completion', () => {
  withTurn('ses_rec', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.updated',
        properties: {
          sessionID: 'ses_rec',
          info: {
            id: 'msg_b',
            role: 'assistant',
            time: { created: 100, completed: 140 },
            tokens: { input: 10, output: 20 },
            cost: 0.01,
          },
          parts: [{ id: 'prt_1', type: 'text', text: 'hi', messageID: 'msg_b' }],
        },
      });
    });

    const payload = payloadOf(emitted, '[RECORD]');
    assert.equal(payload.record.status, 'complete');
    assert.equal(payload.record.completedAt, 140);
    assert.equal(payload.record.cost, 0.01);
    assert.deepEqual(payload.record.tokens, { input: 10, output: 20 });
    assert.equal(payload.record.parts.length, 1);
    assert.equal(payload.record.parts[0].id, 'prt_1');
  });
});

test('[PART] names its owning message', () => {
  withTurn('ses_rec', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_rec',
          part: { id: 'prt_2', type: 'tool', messageID: 'msg_b', tool: 'read' },
        },
      });
    });

    const payload = payloadOf(emitted, '[PART]');
    assert.ok(payload, 'part marker must be emitted');
    assert.equal(payload.sessionID, 'ses_rec');
    assert.equal(payload.messageID, 'msg_b');
    assert.equal(payload.part.id, 'prt_2');
    assert.equal(payload.part.messageID, 'msg_b');
  });
});

test('[PART_DELTA] carries message and part identity', () => {
  withTurn('ses_rec', (turn) => {
    turn.parts.set('prt_1', { id: 'prt_1', type: 'text', messageID: 'msg_c' });
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.part.delta',
        properties: {
          sessionID: 'ses_rec',
          partID: 'prt_1',
          delta: 'hello',
        },
      });
    });

    const payload = payloadOf(emitted, '[PART_DELTA]');
    assert.ok(payload, 'part delta must be emitted');
    assert.equal(payload.messageID, 'msg_c');
    assert.equal(payload.partID, 'prt_1');
    assert.equal(payload.kind, 'text');
    assert.equal(payload.text, 'hello');
    // The legacy marker stays for the migration window.
    assert.ok(emitted.some((e) => e.line.startsWith('[CONTENT_DELTA] ')));
  });
});

test('[PART_DELTA] distinguishes reasoning from text', () => {
  withTurn('ses_rec', (turn) => {
    turn.parts.set('prt_9', { id: 'prt_9', type: 'reasoning', messageID: 'msg_d' });
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.part.delta',
        properties: { sessionID: 'ses_rec', partID: 'prt_9', delta: 'thinking…' },
      });
    });

    const payload = payloadOf(emitted, '[PART_DELTA]');
    assert.equal(payload.kind, 'reasoning');
    assert.ok(emitted.some((e) => e.line.startsWith('[THINKING_DELTA] ')));
  });
});

test('[RECORD_REMOVED] is the deletion fact, alongside the legacy marker', () => {
  _trackSession('ses_rec', { directory: '/tmp' });
  const emitted = captureEmits(() => {
    _handleEvent({
      type: 'message.removed',
      properties: { sessionID: 'ses_rec', messageID: 'msg_gone' },
    });
  });

  const payload = payloadOf(emitted, '[RECORD_REMOVED]');
  assert.ok(payload, 'record removal must be emitted');
  assert.deepEqual(payload.messageIDs, ['msg_gone']);
  assert.ok(emitted.some((e) => e.line.startsWith('[MESSAGE_REMOVED] ')));
});

test('a message without an id emits no record fact (nothing to address)', () => {
  withTurn('ses_rec', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'message.updated',
        properties: { sessionID: 'ses_rec', info: { role: 'assistant', time: { created: 1 } } },
      });
    });
    assert.equal(payloadOf(emitted, '[RECORD]'), null);
  });
});

test('[v2] session.text.delta opens the assistant record and a stable part', () => {
  withTurn('ses_v2', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.text.delta',
        properties: {
          sessionID: 'ses_v2',
          assistantMessageID: 'msg_v2',
          ordinal: 0,
          delta: 'hello',
        },
      });
    });

    const record = payloadOf(emitted, '[RECORD]');
    assert.ok(record, 'v2 text must create a record header');
    assert.equal(record.record.id, 'msg_v2');
    assert.equal(record.record.role, 'assistant');
    assert.equal(record.record.status, 'streaming');

    const delta = payloadOf(emitted, '[PART_DELTA]');
    assert.ok(delta, 'v2 text must emit a part delta');
    assert.equal(delta.messageID, 'msg_v2');
    assert.equal(delta.partID, 'msg_v2:text:0');
    assert.equal(delta.kind, 'text');
    assert.equal(delta.text, 'hello');
  });
});

test('[v2] session.shell.started writes the user prompt and its bash tool part', () => {
  withV2Turn('ses_v2', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.shell.started',
        properties: {
          sessionID: 'ses_v2',
          shell: { id: 'shell_1', command: 'printf hi', time: { created: 70 } },
        },
      });
    });

    const record = payloadOf(emitted, '[RECORD]');
    assert.ok(record, 'shell start must create a user record');
    assert.equal(record.record.role, 'user');
    assert.equal(record.record.status, 'streaming');
    assert.equal(record.record.id, 'shell:' + _activeTurns.get('ses_v2')?.turnID);
    assert.equal(record.record.turnID, _activeTurns.get('ses_v2')?.turnID);

    const parts = emitted
      .filter((entry) => entry.line.startsWith('[PART] '))
      .map((entry) => JSON.parse(entry.line.slice('[PART] '.length)));
    const prompt = parts.find((entry) => entry.part.type === 'text');
    const tool = parts.find((entry) => entry.part.type === 'tool');
    assert.equal(prompt?.part.text, '!printf hi');
    assert.equal(tool?.part.id, 'shell_1');
    assert.equal(tool?.part.state.status, 'running');
    assert.equal(tool?.part.state.input.command, 'printf hi');
  });
});

test('[v2] session.shell.ended completes the shell row and settles the turn', () => {
  withV2Turn('ses_v2', (turn) => {
    turn.resolve = () => {};
    turn.reject = () => {};
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.shell.started',
        properties: {
          sessionID: 'ses_v2',
          shell: { id: 'shell_1', command: 'printf hi', time: { created: 70 } },
        },
      });
      _handleEvent({
        type: 'session.shell.ended',
        properties: {
          sessionID: 'ses_v2',
          shell: { id: 'shell_1', exit: 0 },
          output: { output: 'hi' },
        },
      });
    });

    const records = emitted
      .filter((entry) => entry.line.startsWith('[RECORD] '))
      .map((entry) => JSON.parse(entry.line.slice('[RECORD] '.length)));
    const completed = records.find((entry) => entry.record.status === 'complete');
    assert.ok(completed, 'shell end must complete the user row');
    assert.equal(completed.record.id, 'shell:' + turn.turnID);

    const parts = emitted
      .filter((entry) => entry.line.startsWith('[PART] '))
      .map((entry) => JSON.parse(entry.line.slice('[PART] '.length)));
    const tool = parts.find((entry) => entry.part.state?.status === 'completed');
    assert.equal(tool?.part.state.output, 'hi');
    assert.equal(turn.settled, true, 'v2 command-shell has no later AI idle');
  });
});

test('[v2] settling a turn completes every assistant record, not only the last', () => {
  withTurn('ses_v2', (turn) => {
    turn.resolve = () => {};
    turn.reject = () => {};
    const emitted = captureEmits(() => {
      for (const [id, created] of [['a1', 10], ['a2', 20]]) {
        _handleEvent({
          type: 'message.updated',
          properties: {
            sessionID: 'ses_v2',
            info: { id, role: 'assistant', type: 'assistant', time: { created } },
            parts: [],
          },
        });
      }
      _settleTurn(turn, { success: true });
    });

    const records = emitted
      .filter((entry) => entry.line.startsWith('[RECORD] '))
      .map((entry) => JSON.parse(entry.line.slice('[RECORD] '.length)).record)
      .filter((record) => record.role === 'assistant');
    const byId = new Map(records.map((record) => [record.id, record]));
    assert.equal(byId.get('a1')?.status, 'complete');
    assert.equal(byId.get('a2')?.status, 'complete');
    assert.equal(byId.get('a1')?.turnID, turn.turnID);
    assert.equal(byId.get('a2')?.turnID, turn.turnID);
  });
});

test('[v1] shell stays a prompt-shaped turn and its engine row is a user record', () => {
  engineRegistry.reset();
  engineRegistry.lock('v1', { probePath: '/config', status: 200 });
  try {
    withTurn('ses_v1', (turn) => {
      turn.resolve = () => {};
      turn.reject = () => {};
      const emitted = captureEmits(() => {
        _handleEvent({
          type: 'session.shell.started',
          properties: {
            sessionID: 'ses_v1',
            shell: { id: 'sh_1', command: 'pwd', time: { created: 70 } },
          },
        });
        _handleEvent({
          type: 'message.updated',
          properties: {
            sessionID: 'ses_v1',
            info: {
              id: 'sh_1',
              type: 'shell',
              role: 'shell',
              command: 'pwd',
              time: { created: 70 },
            },
            parts: [],
          },
        });
        _handleEvent({
          type: 'session.shell.ended',
          properties: {
            sessionID: 'ses_v1',
            shell: { id: 'sh_1', exit: 0 },
            output: { output: '/tmp' },
          },
        });
      });

      const records = emitted
        .filter((entry) => entry.line.startsWith('[RECORD] '))
        .map((entry) => JSON.parse(entry.line.slice('[RECORD] '.length)).record);
      const shell = records.find((record) => record.id === 'sh_1');
      assert.equal(shell?.role, 'user');
      assert.equal(shell?.turnID, turn.turnID);
      assert.equal(turn.settled, true, 'shell.ended is the command terminal in v1 too');
    });
  } finally {
    engineRegistry.reset();
  }
});

test('[v2] engine shell messages do not duplicate the user shell row', () => {
  withV2Turn('ses_v2', (turn) => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.shell.started',
        properties: {
          sessionID: 'ses_v2',
          shell: { id: turn.turnID, command: 'printf hi', time: { created: 70 } },
        },
      });
      _handleEvent({
        type: 'message.updated',
        properties: {
          sessionID: 'ses_v2',
          info: { id: turn.turnID, type: 'shell', role: 'shell', time: { created: 70 } },
          parts: [{ id: 'engine-shell-text', type: 'text', text: 'hi', messageID: turn.turnID }],
        },
      });
      _handleEvent({
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_v2',
          part: { id: 'engine-shell-text', type: 'text', text: 'hi', messageID: turn.turnID },
        },
      });
    });

    const records = emitted
      .filter((entry) => entry.line.startsWith('[RECORD] '))
      .map((entry) => JSON.parse(entry.line.slice('[RECORD] '.length)).record);
    assert.equal(records.filter((record) => record.id === turn.turnID).length, 0);
    const parts = emitted
      .filter((entry) => entry.line.startsWith('[PART] '))
      .map((entry) => JSON.parse(entry.line.slice('[PART] '.length)));
    assert.equal(parts.filter((entry) => entry.part.id === 'engine-shell-text').length, 0);
  });
});

test('[v2] session.step.ended completes the record without wiping parts', () => {
  withTurn('ses_v2', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.text.delta',
        properties: {
          sessionID: 'ses_v2',
          assistantMessageID: 'msg_v2',
          ordinal: 0,
          delta: 'hello',
        },
      });
      _handleEvent({
        type: 'session.step.ended',
        created: 200,
        properties: {
          sessionID: 'ses_v2',
          assistantMessageID: 'msg_v2',
          tokens: { input: 1, output: 2 },
          cost: 0.01,
        },
      });
    });

    const records = emitted
      .filter((entry) => entry.line.startsWith('[RECORD] '))
      .map((entry) => JSON.parse(entry.line.slice('[RECORD] '.length)));
    const completed = records.find((entry) => entry.record.status === 'complete');
    assert.ok(completed, 'step.ended must complete the record');
    assert.equal(completed.record.id, 'msg_v2');
    assert.equal(completed.record.completedAt, 200);
    assert.deepEqual(completed.record.tokens, { input: 1, output: 2 });
    assert.equal(completed.record.cost, 0.01);
    assert.equal(completed.record.parts, null, 'header-only completion must keep collected parts');
  });
});

test('[v2] session.tool.called writes a tool part owned by the assistant', () => {
  withTurn('ses_v2', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.tool.called',
        created: 50,
        properties: {
          sessionID: 'ses_v2',
          assistantMessageID: 'msg_tool',
          id: 'tool_1',
          name: 'read',
          input: { path: 'a.ts' },
        },
      });
    });

    const part = payloadOf(emitted, '[PART]');
    assert.ok(part, 'tool call must emit a record part');
    assert.equal(part.messageID, 'msg_tool');
    assert.equal(part.part.id, 'tool_1');
    assert.equal(part.part.callID, 'tool_1');
    assert.equal(part.part.type, 'tool');
    assert.equal(part.part.state.status, 'running');
    assert.deepEqual(part.part.state.input, { path: 'a.ts' });
  });
});

test('[v2] session.tool.success marks the tool part completed', () => {
  withTurn('ses_v2', () => {
    const emitted = captureEmits(() => {
      _handleEvent({
        type: 'session.tool.success',
        created: 60,
        properties: {
          sessionID: 'ses_v2',
          assistantMessageID: 'msg_tool',
          id: 'tool_1',
          name: 'read',
          content: [{ text: 'file body' }],
        },
      });
    });

    const part = payloadOf(emitted, '[PART]');
    assert.ok(part, 'tool result must update the record part');
    assert.equal(part.part.state.status, 'completed');
    assert.equal(part.part.state.output, 'file body');
  });
});
