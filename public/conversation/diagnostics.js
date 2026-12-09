const sources = new Set(['stream', 'history', 'poll', 'live', 'local']);
const statuses = new Set([
  'submitting',
  'queued',
  'starting',
  'accepted',
  'awaiting-confirmation',
  'failed',
  'inProgress',
  'completed',
  'interrupted',
]);
const events = new Set([
  'history',
  'snapshot',
  'item',
  'delta',
  'terminalInput',
  'submit',
  'accepted',
  'delivery',
  'queue',
  'usage',
  'progress',
  'restoreReasoning',
  'running',
  'approval',
  'resolved',
  'interruptedByUser',
  'request',
  'reconcile',
]);
const reasons = new Set([
  'applied',
  'stale-context',
  'retired-turn',
  'unknown-event',
  'ownership',
  'render',
  'request-failed',
  'ambiguous-identity',
]);
const methods = new Set([
  'thread/start',
  'thread/read',
  'thread/resume',
  'thread/turns/list',
  'host/thread/live',
  'turn/start',
  'turn/steer',
  'thread/queue/add',
  'thread/queue/list',
  'thread/queue/start',
]);
const stages = new Set(['started', 'completed', 'failed', 'ignored']);

// Whitelist metadata, rather than recursively removing known sensitive fields.
// IDs are salted pseudonyms; body, output, errors, profile/config and paths are
// never accepted. The ring and its identity bookkeeping are both bounded.
export function createConversationDiagnostics({
  maxEntries = 500,
  maxBytes = 128 * 1024,
  salt = Math.random().toString(36),
} = {}) {
  const entries = [];
  let bytes = 0,
    sequence = 0;
  function pseudonym(value) {
    if (value == null) return undefined;
    let hash = 2166136261;
    for (const char of `${salt}:${String(value)}`)
      hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return `id-${(hash >>> 0).toString(16)}`;
  }
  function record(event, state, reason = 'applied') {
    const entry = {
      seq: ++sequence,
      event: events.has(event?.type) ? event.type : 'unknown',
      source: sources.has(event?.source) ? event.source : 'local',
      generation: Number(state.context?.generation) || 0,
      revision: Number(state.revision) || 0,
      requestGeneration: Number.isFinite(event?.context?.generation)
        ? event.context.generation
        : undefined,
      readRevision: Number.isFinite(event?.since) ? event.since : undefined,
      method: methods.has(event?.method) ? event.method : undefined,
      stage: stages.has(event?.stage) ? event.stage : undefined,
      reason: reasons.has(reason) ? reason : 'unknown-event',
      thread: pseudonym(state.context?.threadId),
      turn: pseudonym(event?.turnId || event?.turn?.id),
      item: pseudonym(event?.itemId || event?.item?.id),
      submission: pseudonym(event?.clientUserMessageId),
      status: statuses.has(event?.status || event?.turn?.status)
        ? event.status || event.turn.status
        : undefined,
      turns: state.order.length,
      pending: state.queue.length,
    };
    const size = JSON.stringify(entry).length;
    entries.push({ entry, size });
    bytes += size;
    while (entries.length > Math.max(1, maxEntries) || bytes > Math.max(1, maxBytes))
      bytes -= entries.shift().size;
  }
  return {
    record,
    export: () => ({
      format: 'codex-webui-conversation-diagnostics',
      version: 1,
      build: 'conversation-state-v1',
      entries: entries.map(({ entry }) => ({ ...entry })),
    }),
    clear: () => {
      entries.length = 0;
      bytes = 0;
    },
    get bytes() {
      return bytes;
    },
  };
}
