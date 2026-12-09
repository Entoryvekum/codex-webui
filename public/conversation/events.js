// Input adapters carry coverage and request context explicitly. They contain no
// rendering or transport code. Local revision is a read fence, not a server seq.
export const TERMINAL = new Set([
  'completed',
  'failed',
  'interrupted',
  'declined',
  'cancelled',
  'canceled',
]);

export function snapshotEvent(turn, options = {}) {
  return { type: 'snapshot', turn, source: 'poll', coverage: 'partial', ...options };
}

export function historyEvent(result, options = {}) {
  return {
    type: 'history',
    turns: [...(result.data || [])].reverse(),
    source: 'history',
    coverage: 'full',
    ...options,
    ...(options.page ? { page: { cursor: result.nextCursor || null } } : {}),
  };
}

export function notificationEvent(method, params) {
  const base = { source: 'stream', threadId: params.threadId, turnId: params.turnId };
  if (method === 'turn/started' || method === 'turn/completed')
    return snapshotEvent(params.turn, { ...base, coverage: 'partial' });
  if (method === 'item/started' || method === 'item/completed') {
    const status =
      method === 'item/started'
        ? 'inProgress'
        : TERMINAL.has(params.item?.status)
          ? params.item.status
          : 'completed';
    return { ...base, type: 'item', item: { ...params.item, status } };
  }
  const fields = {
    'item/agentMessage/delta': ['agentMessage', 'text'],
    'item/reasoning/summaryTextDelta': ['reasoning', 'summary'],
    'item/reasoning/summaryPartAdded': ['reasoning', 'summary'],
    'item/reasoning/textDelta': ['reasoning', 'content'],
    'item/commandExecution/outputDelta': ['commandExecution', 'aggregatedOutput'],
    'item/fileChange/outputDelta': ['fileChange', 'aggregatedOutput'],
  };
  if (fields[method])
    return {
      ...base,
      type: 'delta',
      itemId: params.itemId,
      itemType: fields[method][0],
      field: fields[method][1],
      index: params.summaryIndex ?? params.contentIndex ?? 0,
      delta: params.delta || '',
    };
  if (method === 'item/fileChange/patchUpdated')
    return {
      ...base,
      type: 'item',
      item: {
        id: params.itemId,
        type: 'fileChange',
        status: 'inProgress',
        changes: params.changes || [],
      },
    };
  if (method === 'item/commandExecution/terminalInteraction')
    return { ...base, type: 'terminalInput', itemId: params.itemId, stdin: params.stdin || '' };
  if (method === 'thread/tokenUsage/updated')
    return { ...base, type: 'usage', tokenUsage: params.tokenUsage };
  if (method === 'error' && params.turnId && !params.willRetry)
    return snapshotEvent(
      { id: params.turnId, status: 'failed', error: params.error || { message: params.message } },
      base,
    );
  return null;
}
