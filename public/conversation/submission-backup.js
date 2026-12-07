// IndexedDB provides recovery storage independently of localStorage's small
// preference/cache quota. A write is successful only when its transaction commits.
export function createSubmissionBackup({ indexedDB = () => globalThis.indexedDB, clock = globalThis, timeoutMs = 5000 } = {}) {
  let opening = null;
  const factory = () => typeof indexedDB === 'function' ? indexedDB() : indexedDB;
  const unavailable = () => Object.assign(new Error('Browser recovery storage is unavailable'), { name: 'StorageUnavailableError' });
  function open() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let request, settled = false;
      const timer = clock.setTimeout(() => fail(unavailable()), timeoutMs);
      function fail(error) {
        if (settled) return;
        settled = true; clock.clearTimeout(timer); reject(error);
      }
      try {
        const db = factory(); if (!db) throw unavailable();
        request = db.open('codex-webui-input-recovery', 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore('inputs', { keyPath: 'key' });
          store.createIndex('scope', 'scope');
        };
        request.onerror = () => fail(request.error || unavailable());
        request.onblocked = () => fail(unavailable());
        request.onsuccess = () => {
          const db = request.result;
          if (settled) { db.close(); return }
          settled = true; clock.clearTimeout(timer);
          db.onversionchange = () => { db.close(); opening = null };
          resolve(db);
        };
      } catch (error) { fail(error) }
    }).catch(error => { opening = null; throw error });
    return opening;
  }
  async function transact(mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let transaction, request;
      const timer = clock.setTimeout(() => {
        try { transaction?.abort() } catch { /* It may have already finished. */ }
        reject(unavailable());
      }, timeoutMs);
      try {
        transaction = db.transaction('inputs', mode);
        transaction.oncomplete = () => { clock.clearTimeout(timer); resolve(request.result) };
        transaction.onabort = transaction.onerror = () => { clock.clearTimeout(timer); reject(transaction.error || request?.error || unavailable()) };
        request = operation(transaction.objectStore('inputs'));
      } catch (error) { clock.clearTimeout(timer); reject(error) }
    });
  }
  return {
    available() { try { return Boolean(factory()) } catch { return false } },
    read: scope => transact('readonly', store => store.index('scope').getAll(scope)),
    write: (key, scope, raw) => transact('readwrite', store => store.put({ key, scope, raw })),
    remove: key => transact('readwrite', store => store.delete(key)),
  };
}

export function recoveryStorageErrorMessage(error) {
  if (['QuotaExceededError', 'NS_ERROR_DOM_QUOTA_REACHED'].includes(error?.name) || [22, 1014].includes(error?.code)) return 'Browser storage is full. Could not save a local recovery copy.';
  if (['SecurityError', 'NotAllowedError'].includes(error?.name)) return 'Browser storage is blocked. Allow site storage before editing messages.';
  return 'Could not save a local recovery copy';
}
