// Browser persistence resolves writes only after their transaction commits.
export function createBrowserDatabase({
  name,
  storeName = 'records',
  indexedDB = () => globalThis.indexedDB,
  clock = globalThis,
  timeoutMs = 5000,
} = {}) {
  let opening = null;
  const factory = () => (typeof indexedDB === 'function' ? indexedDB() : indexedDB);
  const unavailable = () =>
    Object.assign(new Error('Browser recovery storage is unavailable'), {
      name: 'StorageUnavailableError',
    });
  function open() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let request,
        settled = false;
      const timer = clock.setTimeout(() => fail(unavailable()), timeoutMs);
      function fail(error) {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        reject(error);
      }
      try {
        const db = factory();
        if (!db) throw unavailable();
        request = db.open(name, 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore(storeName, { keyPath: 'key' });
          store.createIndex('scope', 'scope');
        };
        request.onerror = () => fail(request.error || unavailable());
        request.onblocked = () => fail(unavailable());
        request.onsuccess = () => {
          const db = request.result;
          if (settled) {
            db.close();
            return;
          }
          settled = true;
          clock.clearTimeout(timer);
          db.onversionchange = () => {
            db.close();
            opening = null;
          };
          resolve(db);
        };
      } catch (error) {
        fail(error);
      }
    }).catch((error) => {
      opening = null;
      throw error;
    });
    return opening;
  }
  async function transact(mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let transaction, request;
      const timer = clock.setTimeout(() => {
        try {
          transaction?.abort();
        } catch {
          /* It may have already finished. */
        }
        reject(unavailable());
      }, timeoutMs);
      try {
        transaction = db.transaction(storeName, mode);
        transaction.oncomplete = () => {
          clock.clearTimeout(timer);
          resolve(typeof request === 'function' ? request() : request?.result);
        };
        transaction.onabort = transaction.onerror = () => {
          clock.clearTimeout(timer);
          reject(transaction.error || request?.error || unavailable());
        };
        request = operation(transaction.objectStore(storeName));
      } catch (error) {
        clock.clearTimeout(timer);
        reject(error);
      }
    });
  }
  return {
    available() {
      try {
        return Boolean(factory());
      } catch {
        return false;
      }
    },
    readAll: () => transact('readonly', (store) => store.getAll()),
    importLegacy: (records) =>
      transact('readwrite', (store) => {
        for (const record of records) {
          const request = store.get(record.key);
          request.onsuccess = () => {
            if (!request.result) store.put(record);
          };
        }
      }),
    removeScope: (scope) =>
      transact('readwrite', (store) => {
        const request = store.index('scope').openKeyCursor(scope);
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            store.delete(cursor.primaryKey);
            cursor.continue();
          }
        };
      }),
    read: (scope) => transact('readonly', (store) => store.index('scope').getAll(scope)),
    write: (key, scope, raw, metadata = {}) =>
      transact('readwrite', (store) => store.put({ ...metadata, key, scope, raw })),
    remove: (key) => transact('readwrite', (store) => store.delete(key)),
  };
}
