const activities = new Set(['running', 'waitingOnApproval', 'waitingOnUserInput', 'idle', 'unknown']);

export function nativeThreadActivity(status) {
  if (status?.type === 'idle') return 'idle';
  if (status?.type === 'systemError') return 'unknown';
  if (status?.type !== 'active') return null;
  if (status.activeFlags?.includes('waitingOnApproval')) return 'waitingOnApproval';
  if (status.activeFlags?.includes('waitingOnUserInput')) return 'waitingOnUserInput';
  return 'running';
}

export function threadActivityValue(thread) {
  return activities.has(thread?.activity) ? thread.activity : nativeThreadActivity(thread?.status) || 'unknown';
}

// Overview state is independent of the open conversation. A late list response
// must not replace a newer event, newer poll, or a connection reset.
export function createThreadActivityTracker() {
  const entries = new Map();
  let revision = 0, connectionRevision = 0;
  function save(id, activity, version, turnId = entries.get(id)?.turnId) {
    entries.delete(id);
    entries.set(id, { activity, version, turnId: activity === 'idle' ? null : turnId });
    if (entries.size > 2048) entries.delete(entries.keys().next().value);
  }
  return {
    beginRead() { return ++revision },
    apply(threads, version) {
      if (version < connectionRevision) return;
      for (const thread of threads) {
        if (!thread?.id || (entries.get(thread.id)?.version || 0) > version) continue;
        save(thread.id, threadActivityValue(thread), version);
      }
    },
    update(id, activity) { if (id && activities.has(activity)) save(id, activity, ++revision) },
    startTurn(id, turnId) { if (id) save(id, 'running', ++revision, turnId) },
    finishTurn(id, turnId) {
      const known = entries.get(id)?.turnId;
      if (!id || known && turnId && known !== turnId) return;
      save(id, 'idle', ++revision);
    },
    get(id, connected = true) { return connected ? entries.get(id)?.activity || 'unknown' : 'unknown' },
    disconnect() { connectionRevision = ++revision; entries.clear() },
    remove(id) { entries.delete(id) },
  };
}
