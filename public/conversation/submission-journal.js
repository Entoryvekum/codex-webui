// Keep only inputs that have not yet been observed in native history. Separate
// keys let tabs save different submissions without replacing each other's data.
export function createSubmissionJournal({ storage, profile = null, onError = () => {} }) {
  const signatures = new Map();
  let reportedError = false;
  const prefix = context => `codex-webui-unconfirmed-input:${JSON.stringify([profile, context.threadId])}:`;
  const key = (context, clientId) => prefix(context) + encodeURIComponent(clientId);
  function access(operation, fallback) {
    try { return operation(typeof storage === 'function' ? storage() : storage) }
    catch { if (!reportedError) { reportedError = true; onError() } return fallback }
  }
  return {
    read(context) {
      if (!context.threadId) return [];
      return access(storage => {
        const records = [], keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
        for (const name of keys) {
          if (!name?.startsWith(prefix(context))) continue;
          const raw = storage.getItem(name);
          let record;
          try { record = JSON.parse(raw) } catch { continue }
          if (record?.version !== 1 || typeof record.clientUserMessageId !== 'string' || !Array.isArray(record.input) || name !== key(context, record.clientUserMessageId)) continue;
          if (context.retiredTurnIds?.includes(record.turnId)) { storage.removeItem(name); continue }
          signatures.set(name, raw); records.push(record);
        }
        return records;
      }, []);
    },
    write(context, record) {
      if (!context.threadId) return;
      return access(storage => {
        const name = key(context, record.clientUserMessageId), raw = JSON.stringify({ version: 1, ...record });
        // Do not resurrect an unchanged copy removed by another tab after it
        // confirmed the native input. Ordinary output updates never rewrite it.
        if (signatures.get(name) === raw) return true;
        storage.setItem(name, raw); signatures.set(name, raw);
        return true;
      }, false);
    },
    remove(context, clientId) {
      if (!context.threadId) return;
      return access(storage => { const name = key(context, clientId); storage.removeItem(name); signatures.delete(name); return true }, false);
    },
  };
}
