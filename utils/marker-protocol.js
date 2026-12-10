/**
 * Shared bridge marker protocol used by CLI providers (Grok / Kimi / OpenCode).
 * Java MarkerCliBridge parses these lines into MessageCallback events.
 */

export function emitJsonStringMarker(tag, text) {
  process.stdout.write(`${tag} ${JSON.stringify(text)}\n`);
}

export function emitSendError(message, label = 'CLI') {
  console.log(`[SEND_ERROR] ${JSON.stringify({ error: String(message || `Unknown ${label} error`) })}`);
}

export function emitSessionId(sessionId) {
  if (sessionId) {
    console.log(`[SESSION_ID] ${sessionId}`);
  }
}

/**
 * Emit the control-plane identity of a turn before its prompt starts.
 *
 * <p>v2 accepts the prompt's user message id from the client, so the daemon
 * knows the turn identity before the engine emits anything. The host uses this
 * mapping to give its provisional prompt row the engine id; it is not a second
 * user record and carries no prompt content.</p>
 *
 * @param {{ sessionId?: string, requestId?: string|null, turnID?: string }} info
 */
export function emitTurnStart({ sessionId, requestId = null, turnID } = {}) {
  if (!sessionId || !turnID) return;
  console.log(`[TURN_START] ${JSON.stringify({
    sessionId,
    requestId: typeof requestId === 'string' && requestId ? requestId : null,
    turnID,
  })}`);
}

export function emitUsage(usage) {
  if (usage && typeof usage === 'object') {
    console.log(`[USAGE] ${JSON.stringify(usage)}`);
  }
}

export function emitMessageMarker(messageObject) {
  console.log(`[MESSAGE] ${JSON.stringify(messageObject)}`);
}

/**
 * Begin a stream. When `sessionId` is supplied, it is appended to the
 * `[MESSAGE_START]` line (`[MESSAGE_START] <sessionId>`) so the host can
 * capture the canonical session id from the very first marker (opencode).
 */
export function beginStream(sessionId) {
  console.log(sessionId ? `[MESSAGE_START] ${sessionId}` : '[MESSAGE_START]');
  console.log('[STREAM_START]');
}

/**
 * End a stream. When `message` (object) is supplied it is JSON-serialized onto
 * the `[MESSAGE_END]` line; when `sessionId` is supplied it is appended to
 * `[STREAM_END]` (opencode). Bare calls keep the legacy tag-only output.
 * @param {{ sessionId?: string, message?: object }} [opts]
 */
export function endStream({ sessionId, message } = {}) {
  if (message) {
    console.log(`[MESSAGE_END] ${JSON.stringify(message)}`);
  } else {
    console.log('[MESSAGE_END]');
  }
  console.log(sessionId ? `[STREAM_END] ${sessionId}` : '[STREAM_END]');
}

/**
 * Emit the session-scoped, idempotent terminal event for a turn.
 *
 * This is the authoritative "the turn is over" signal (INV-C). Unlike the
 * `[STREAM_END]` data-plane marker it carries `sessionId` + `turnId` in the
 * payload, so the receiver can clear the right session's running state even
 * when that session is not the active one — and can ignore a duplicate/late
 * one for a turn it has already settled.
 *
 * `reason` values: 'idle' | 'aborted' | 'error' | 'timeout' | 'disconnected'.
 *
 * @param {{ sessionId: string, turnId?: number|null, reason?: string }} info
 */
export function emitTurnEnd({ sessionId, turnId = null, reason = 'idle' } = {}) {
  if (!sessionId) return;
  console.log(`[TURN_END] ${JSON.stringify({ sessionId, turnId, reason })}`);
}

/**
 * Emit Claude-compatible tool_use / tool_result MESSAGE markers.
 */
export function emitToolUseMessage({ id, name, input }) {
  const safeInput = input && typeof input === 'object' ? input : {};
  console.error(`[DEBUG emitToolUse] name=${name} id=${id} inputKeys=${Object.keys(safeInput)} inputPreview=${JSON.stringify(safeInput).substring(0, 300)}`);
  emitMessageMarker({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: id || 'tool-1',
          name: name || 'tool',
          input: input && typeof input === 'object' ? input : {},
        },
      ],
    },
  });
}

export function emitToolResultMessage({ toolUseId, content, isError = false }) {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  emitMessageMarker({
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId || 'tool-1',
          is_error: Boolean(isError),
          content: text,
        },
      ],
    },
  });
}

// =============================================================================
// Record-level facts (transcript protocol v1)
//
// These markers carry the engine's own identity (message id, part id, turn id)
// so the host never has to infer "which row is this" from arrival order or
// content. They are emitted alongside the legacy markers during the migration;
// a host that does not know them ignores them.
// =============================================================================

/**
 * Normalize one engine message into the record shape the transcript contract
 * uses. Fields the engine already owns are passed through unchanged; nothing
 * here is display policy.
 *
 * @param {object|null|undefined} info   engine message info
 * @param {object[]|null|undefined} parts engine parts belonging to it
 */
export function buildRecord(info, parts) {
  const safeInfo = info && typeof info === 'object' ? info : {};
  const time = safeInfo.time && typeof safeInfo.time === 'object' ? safeInfo.time : {};
  const created = typeof time.created === 'number' ? time.created : null;
  const completed = typeof time.completed === 'number' ? time.completed : null;
  const rawRole = typeof safeInfo.role === 'string' && safeInfo.role
    ? safeInfo.role
    : (typeof safeInfo.type === 'string' && safeInfo.type ? safeInfo.type : 'assistant');
  // A shell message is the user's command row, never an assistant reply.
  // Normalize it at the record boundary so neither host nor view has to know
  // the engine's `shell` role.
  const role = rawRole === 'shell' || safeInfo.type === 'shell' ? 'user' : rawRole;
  const status = role === 'assistant'
    ? (completed != null ? 'complete' : 'streaming')
    : 'complete';
  return {
    id: typeof safeInfo.id === 'string' ? safeInfo.id : '',
    role,
    parentID: typeof safeInfo.parentID === 'string' ? safeInfo.parentID : null,
    // Correlates every assistant record produced by one user prompt. For v2
    // this is also the prompt's user message id, because the client supplies
    // it on the prompt request; the engine therefore never has to expose a
    // separate turn concept.
    turnID: typeof safeInfo.turnID === 'string' && safeInfo.turnID ? safeInfo.turnID : null,
    createdAt: created,
    completedAt: completed,
    status,
    model: typeof safeInfo.modelID === 'string' ? safeInfo.modelID : null,
    tokens: safeInfo.tokens && typeof safeInfo.tokens === 'object' ? safeInfo.tokens : null,
    cost: typeof safeInfo.cost === 'number' ? safeInfo.cost : null,
    summary: safeInfo.summary === true,
    agent: typeof safeInfo.agent === 'string' ? safeInfo.agent : null,
    // null means "not provided; keep what the host already has"; [] means the
    // engine really has no parts. The distinction matters because a record
    // update must not wipe parts the host collected from earlier facts.
    parts: Array.isArray(parts) ? parts : null,
  };
}

/** `[RECORD] {sessionID, record}` — one whole record, id-stable, repeatable. */
export function emitRecord(sessionID, record) {
  if (!sessionID || !record || typeof record !== 'object' || !record.id) return;
  console.log(`[RECORD] ${JSON.stringify({ sessionID, record })}`);
}

/**
 * `[PART] {sessionID, messageID, part}` — one part created or changed
 * (tool state, text finalization, pruning of old output).
 */
export function emitPart({ sessionID, messageID, part }) {
  if (!sessionID || !part || typeof part !== 'object' || !part.id) return;
  const owner = messageID || (typeof part.messageID === 'string' ? part.messageID : '');
  if (!owner) return;
  console.log(`[PART] ${JSON.stringify({ sessionID, messageID: owner, part })}`);
}

/**
 * `[PART_DELTA] {sessionID, messageID, partID, kind, text}` — text appended to
 * one part. `kind` is `text` or `reasoning`.
 */
export function emitPartDelta({ sessionID, messageID, partID, kind, text }) {
  if (!sessionID || typeof text !== 'string' || !text) return;
  if (!messageID && !partID) return;
  console.log(`[PART_DELTA] ${JSON.stringify({
    sessionID,
    messageID: messageID || '',
    partID: partID || '',
    kind: kind === 'reasoning' ? 'reasoning' : 'text',
    text,
  })}`);
}

/** `[RECORD_REMOVED] {sessionID, messageIDs[]}` — the only deletion channel. */
export function emitRecordRemoved({ sessionID, messageIDs }) {
  const ids = Array.isArray(messageIDs)
    ? messageIDs.filter((id) => typeof id === 'string' && id)
    : [];
  if (!sessionID || ids.length === 0) return;
  console.log(`[RECORD_REMOVED] ${JSON.stringify({ sessionID, messageIDs: ids })}`);
}

export function safePromptArg(text) {
  if (typeof text === 'string' && text.startsWith('-')) {
    return ` ${text}`;
  }
  return text ?? '';
}

export function isNonEmptySessionId(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed.includes('..')) return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  return true;
}
