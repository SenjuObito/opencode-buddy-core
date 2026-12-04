import { test } from 'node:test';
import assert from 'node:assert/strict';

import { currentContext } from '../../request-context.js';
import {
  _handleEvent,
  _activeTurns,
  _createTurn,
  _trackSession,
} from './opencode-daemon-service.js';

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
