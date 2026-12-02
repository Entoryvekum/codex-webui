const DRAFT_KEY = 'codex-webui-new-thread-model-settings';
const threadKey = id => `codex-webui-thread-model-settings:${id}`;
const same = (a, b) => a.model === b.model && a.effort === b.effort;
function selection(value) {
  const result = {};
  for (const key of ['model', 'effort']) if (typeof value?.[key] === 'string' && value[key]) result[key] = value[key];
  return result;
}

// Native settings describe the conversation; pending picks describe its next
// request. Neither can borrow the model chosen in a different conversation.
export function createModelSettings(storage) {
  const native = new Map();
  let revision = 0;
  function pending(id) {
    const raw = storage.getItem(id ? threadKey(id) : DRAFT_KEY);
    if (raw !== null) { try { return selection(JSON.parse(raw)) } catch { return {} } }
    if (id) return {};
    // Legacy global preferences seed only the new-chat draft, never history.
    const model = storage.getItem('codex-webui-model');
    return selection({ model, effort: model ? storage.getItem(`codex-webui-effort:${model}`) : null });
  }
  return {
    storageKey(id) { return id ? threadKey(id) : DRAFT_KEY },
    beginRead() { return ++revision },
    pending,
    choose(id, value) { storage.setItem(id ? threadKey(id) : DRAFT_KEY, JSON.stringify(selection(value))) },
    remember(thread) { if (thread?.id && !native.has(thread.id)) this.observe(thread) },
    observe(thread, version = ++revision) {
      if (!thread?.id || (native.get(thread.id)?.version || 0) > version) return;
      const previous = native.get(thread.id)?.value || {}, value = { ...previous };
      if (typeof thread.model === 'string' && thread.model) {
        if (thread.model !== previous.model) delete value.effort;
        value.model = thread.model;
      }
      if (Object.hasOwn(thread, 'reasoningEffort')) {
        delete value.effort;
        if (typeof thread.reasoningEffort === 'string' && thread.reasoningEffort) value.effort = thread.reasoningEffort;
      }
      native.delete(thread.id);native.set(thread.id, { value, version });
      if (native.size > 1024) native.delete(native.keys().next().value);
      const saved = pending(thread.id), keys = Object.keys(saved);
      if (keys.length && keys.every(key => saved[key] === value[key])) storage.removeItem(threadKey(thread.id));
    },
    current(thread) {
      if (!thread?.id) return pending(null);
      const saved = pending(thread.id), known = native.get(thread.id)?.value || selection({ model: thread.model, effort: thread.reasoningEffort });
      const value = { ...known };
      if (saved.model && saved.model !== known.model) delete value.effort;
      return { ...value, ...saved };
    },
    confirm(id, policy, expected, version = ++revision) {
      const thread = { id };
      if (policy.model) thread.model = policy.model;
      if (policy.effort) thread.reasoningEffort = policy.effort;
      this.observe(thread, version);
      if (same(pending(id), expected)) storage.removeItem(threadKey(id));
    },
    remove(id) { native.delete(id);storage.removeItem(threadKey(id)) },
  };
}
