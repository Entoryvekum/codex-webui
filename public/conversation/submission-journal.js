// Keep only inputs that have not yet been observed in native history. Separate
// keys let tabs save different submissions without replacing each other's data.
export function createSubmissionJournal({
  storage,
  backup = null,
  profile = null,
  onError = () => {},
}) {
  const signatures = new Map();
  const backupRecords = new Map(),
    pending = new Map(),
    versions = new Map();
  let revision = 0,
    lastError = null;
  let reportedError = false;
  const prefix = (context) =>
    `codex-webui-unconfirmed-input:${JSON.stringify([profile, context.threadId])}:`;
  const key = (context, clientId) => prefix(context) + encodeURIComponent(clientId);
  const local = () => (typeof storage === 'function' ? storage() : storage);
  const hasBackup = () => Boolean(backup && backup.available());
  function report(error) {
    lastError = error;
    if (!reportedError) {
      reportedError = true;
      onError(error);
    }
  }
  function access(operation, fallback) {
    try {
      return operation(local());
    } catch (error) {
      if (!hasBackup()) report(error);
      return fallback;
    }
  }
  function queueBackup(name, scope, raw, localError) {
    if (pending.get(name)?.raw === raw) return pending.get(name).promise;
    const version = ++revision,
      previous = pending.get(name)?.promise,
      committedRaw = signatures.get(name);
    versions.set(name, version);
    if (raw === null) {
      backupRecords.delete(name);
      signatures.delete(name);
    } else backupRecords.set(name, raw);
    const promise = Promise.resolve(previous)
      .then(async () => {
        if (raw === null) await backup.remove(name);
        else await backup.write(name, scope, raw);
        if (versions.get(name) === version && raw !== null) signatures.set(name, raw);
        return true;
      })
      .catch((error) => {
        if (versions.get(name) === version) {
          signatures.delete(name);
          if (committedRaw) backupRecords.set(name, committedRaw);
          else backupRecords.delete(name);
        }
        report(error?.name === 'StorageUnavailableError' && localError ? localError : error);
        return false;
      })
      .finally(() => {
        if (pending.get(name)?.version === version) pending.delete(name);
      });
    pending.set(name, { version, raw, promise });
    return promise;
  }
  function decode(name, raw, context) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      return null;
    }
    if (
      record?.version !== 1 ||
      typeof record.clientUserMessageId !== 'string' ||
      !Array.isArray(record.input) ||
      name !== key(context, record.clientUserMessageId)
    )
      return null;
    return record;
  }
  async function loadBackup(context) {
    const scope = prefix(context);
    await Promise.all(
      [...pending].filter(([name]) => name.startsWith(scope)).map(([, task]) => task.promise),
    );
    const fence = revision;
    try {
      const records = await backup.read(scope);
      for (const name of backupRecords.keys()) {
        if (name.startsWith(scope) && (versions.get(name) || 0) <= fence) {
          backupRecords.delete(name);
          signatures.delete(name);
        }
      }
      for (const { key: name, raw } of records) {
        if (
          name?.startsWith(scope) &&
          (versions.get(name) || 0) <= fence &&
          decode(name, raw, context)
        ) {
          backupRecords.set(name, raw);
          signatures.set(name, raw);
        }
      }
    } catch (error) {
      lastError = error;
    }
  }
  const journal = {
    // Preload only the selected thread. Navigation waits for this before reset,
    // so recovery copies use the same ordering/identity rules as localStorage.
    prepare(context) {
      if (!context.threadId || !hasBackup()) return;
      return loadBackup(context);
    },
    read(context) {
      if (!context.threadId) return [];
      const scope = prefix(context),
        saved = new Map();
      access((storage) => {
        const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
        for (const name of keys) {
          if (name?.startsWith(scope)) saved.set(name, storage.getItem(name));
        }
      });
      for (const [name, raw] of backupRecords) if (name.startsWith(scope)) saved.set(name, raw);
      const records = [];
      for (const [name, raw] of saved) {
        const record = decode(name, raw, context);
        if (!record) continue;
        if (context.retiredTurnIds?.includes(record.turnId)) {
          journal.remove(context, record.clientUserMessageId);
          continue;
        }
        if (!pending.has(name)) signatures.set(name, raw);
        records.push(record);
      }
      return records;
    },
    write(context, record) {
      if (!context.threadId) return false;
      const name = key(context, record.clientUserMessageId),
        raw = JSON.stringify({ version: 1, ...record });
      // Do not resurrect an unchanged copy removed by another tab after it
      // confirmed the native input. Ordinary output updates never rewrite it.
      if (pending.get(name)?.raw === raw || (!pending.has(name) && signatures.get(name) === raw))
        return true;
      if (backupRecords.has(name) || pending.has(name)) {
        queueBackup(name, prefix(context), raw);
        return true;
      }
      try {
        local().setItem(name, raw);
        versions.set(name, ++revision);
        signatures.set(name, raw);
        return true;
      } catch (error) {
        if (hasBackup()) {
          queueBackup(name, prefix(context), raw, error);
          return true;
        }
        report(error);
        return false;
      }
    },
    async persist(context, record) {
      if (!journal.write(context, record)) return false;
      // The caller must await a committed backup before destructive editing.
      return (await pending.get(key(context, record.clientUserMessageId))?.promise) ?? true;
    },
    remove(context, clientId) {
      if (!context.threadId) return;
      const name = key(context, clientId);
      const removed = access((storage) => {
        storage.removeItem(name);
        return true;
      }, false);
      signatures.delete(name);
      if (hasBackup()) {
        queueBackup(name, prefix(context), null);
        return true;
      }
      return removed;
    },
    lastError: () => lastError,
  };
  return journal;
}
