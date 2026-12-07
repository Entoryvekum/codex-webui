import { expect, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import { createSubmissionBackup, recoveryStorageErrorMessage } from '../public/conversation/submission-backup.js';
import { createSubmissionJournal } from '../public/conversation/submission-journal.js';
import { createConversationStore } from '../public/conversation/store.js';
import { historyEvent } from '../public/conversation/events.js';

const context = { threadId: 'thread' };
const input = (id = 'edited') => ({ clientUserMessageId: id, input: [{ type: 'text', text: 'Only a short edit.' }], kind: 'start', status: 'awaiting-confirmation' });
function fullStorage() {
  return { length: 0, key: () => null, getItem: () => null, removeItem() {}, setItem() { throw new DOMException('Full', 'QuotaExceededError') } };
}
const backup = (factory = new IDBFactory()) => createSubmissionBackup({ indexedDB: factory });

test('a short edit survives refresh through IndexedDB when localStorage is full', async () => {
  const factory = new IDBFactory(), storage = fullStorage(), errors: Error[] = [];
  const journal = createSubmissionJournal({ storage, backup: backup(factory), onError: error => errors.push(error) });
  expect(await journal.persist(context, input())).toBe(true);
  expect(errors).toEqual([]);
  const refreshed = createSubmissionJournal({ storage, backup: backup(factory) });
  await refreshed.prepare(context);
  const store = createConversationStore(context, { submissionJournal: refreshed });
  expect(store.pending()[0].input).toEqual(input().input);
  expect(store.nextQueued()).toBeNull();
  expect(store.state.activeTurnId).toBe('');
});

test('IndexedDB recovery stays isolated by profile, thread and message', async () => {
  const factory = new IDBFactory(), storage = fullStorage();
  for (const [profile, threadId, id] of [['one', 'a', 'first'], ['two', 'a', 'second'], ['one', 'b', 'third']]) {
    const journal = createSubmissionJournal({ storage, backup: backup(factory), profile });
    expect(await journal.persist({ threadId }, input(id))).toBe(true);
  }
  const journal = createSubmissionJournal({ storage, backup: backup(factory), profile: 'one' });
  await journal.prepare({ threadId: 'a' });
  expect(journal.read({ threadId: 'a' }).map(record => record.clientUserMessageId)).toEqual(['first']);
  expect(journal.read({ threadId: 'b' })).toEqual([]);
  await journal.prepare({ threadId: 'b' });
  expect(journal.read({ threadId: 'b' }).map(record => record.clientUserMessageId)).toEqual(['third']);
});

test('acceptance metadata and confirmed-history cleanup reach the fallback database in order', async () => {
  const factory = new IDBFactory(), storage = fullStorage();
  const journal = createSubmissionJournal({ storage, backup: backup(factory) });
  expect(await journal.persist(context, input())).toBe(true);
  const store = createConversationStore(context, { submissionJournal: journal });
  store.dispatch({ type: 'accepted', clientUserMessageId: 'edited', turnId: 'native-turn', turn: { id: 'native-turn', status: 'inProgress', items: [] } });
  await journal.prepare(context);
  const refreshed = createSubmissionJournal({ storage, backup: backup(factory) });
  await refreshed.prepare(context);
  expect(refreshed.read(context)[0].turnId).toBe('native-turn');
  store.dispatch(historyEvent({ data: [{ id: 'native-turn', status: 'completed', items: [{ id: 'native-user', type: 'userMessage', clientId: 'edited', content: input().input }] }] }));
  await journal.prepare(context);
  await refreshed.prepare(context);
  expect(refreshed.read(context)).toEqual([]);
});

test('a queued backup write cannot resurrect a subsequently discarded input', async () => {
  const factory = new IDBFactory(), journal = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });
  journal.write(context, input());
  journal.remove(context, 'edited');
  await journal.prepare(context);
  const refreshed = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });
  await refreshed.prepare(context);
  expect(refreshed.read(context)).toEqual([]);
});

test('a delayed backup read cannot restore an input discarded while it was loading', async () => {
  const factory = new IDBFactory(), disk = backup(factory);
  let release!: () => void, observed!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve }), reading = new Promise<void>(resolve => { observed = resolve });
  const journal = createSubmissionJournal({ storage: fullStorage(), backup: { ...disk, async read(scope) { const records = await disk.read(scope); observed(); await gate; return records } } });
  await journal.persist(context, input());
  const preparing = journal.prepare(context);await reading;
  journal.remove(context, 'edited');release();await preparing;
  expect(journal.read(context)).toEqual([]);
  const refreshed = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });
  await journal.prepare(context);await refreshed.prepare(context);
  expect(refreshed.read(context)).toEqual([]);
});

test('a later write returning to a previously committed value still supersedes an in-flight change', async () => {
  const factory = new IDBFactory(), journal = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });
  await journal.persist(context, input());
  journal.write(context, { ...input(), status: 'starting' });
  expect(await journal.persist(context, input())).toBe(true);
  const refreshed = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });await refreshed.prepare(context);
  expect(refreshed.read(context)[0].status).toBe('awaiting-confirmation');
});

test('retiring a turn deletes only its recovery copy, keeping an unbound edited replacement', async () => {
  const factory = new IDBFactory(), journal = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });
  await journal.persist(context, { ...input('old'), turnId: 'retired' });
  await journal.persist(context, input('replacement'));
  expect(journal.read({ ...context, retiredTurnIds: ['retired'] }).map(record => record.clientUserMessageId)).toEqual(['replacement']);
  await journal.prepare(context);
  const refreshed = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });
  await refreshed.prepare(context);
  expect(refreshed.read(context).map(record => record.clientUserMessageId)).toEqual(['replacement']);
});

test('legacy local copies remain intact and coexist with fallback copies', async () => {
  const values = new Map<string, string>();
  let full = false;
  const storage = { get length() { return values.size }, key: (i: number) => [...values.keys()][i], getItem: (key: string) => values.get(key), removeItem: (key: string) => values.delete(key), setItem(key: string, value: string) { if (full) throw new DOMException('Full', 'QuotaExceededError'); values.set(key, value) } };
  const factory = new IDBFactory(), journal = createSubmissionJournal({ storage, backup: backup(factory) });
  journal.write(context, input('legacy'));values.set('unrelated-preference', 'keep');full = true;
  expect(await journal.persist(context, input('fallback'))).toBe(true);
  const refreshed = createSubmissionJournal({ storage, backup: backup(factory) });await refreshed.prepare(context);
  expect(refreshed.read(context).map(record => record.clientUserMessageId)).toEqual(['legacy', 'fallback']);
  expect(values.get('unrelated-preference')).toBe('keep');expect(values.size).toBe(2);
});

test('an aborted IndexedDB transaction is a failed backup even after put succeeds', async () => {
  const factory = new IDBFactory();
  const abortingFactory = {
    open(...args: any[]) {
      const request = factory.open(...args);
      request.addEventListener('success', () => {
        const db = request.result, transact = db.transaction.bind(db);
        db.transaction = (...args: any[]) => {
          const tx = transact(...args);
          if (args[1] === 'readwrite') {
            const objectStore = tx.objectStore.bind(tx);
            tx.objectStore = name => {
              const store = objectStore(name), put = store.put.bind(store);
              store.put = value => { const request = put(value); request.addEventListener('success', () => tx.abort()); return request };
              return store;
            };
          }
          return tx;
        };
      });
      return request;
    },
  };
  const journal = createSubmissionJournal({ storage: fullStorage(), backup: createSubmissionBackup({ indexedDB: abortingFactory }) });
  expect(await journal.persist(context, input())).toBe(false);
  const refreshed = createSubmissionJournal({ storage: fullStorage(), backup: backup(factory) });await refreshed.prepare(context);
  expect(refreshed.read(context)).toEqual([]);
});

test('blocked database opens fail promptly and report denied storage distinctly from quota', async () => {
  const denied = Object.assign(new Error('Denied'), { name: 'SecurityError' });
  const journal = createSubmissionJournal({ storage: fullStorage(), backup: createSubmissionBackup({ indexedDB: { open() { throw denied } } }) });
  expect(await journal.persist(context, input())).toBe(false);
  expect(recoveryStorageErrorMessage(journal.lastError())).toContain('storage is blocked');
  expect(recoveryStorageErrorMessage(new DOMException('Full', 'QuotaExceededError'))).toContain('storage is full');
  const blocked = createSubmissionBackup({ indexedDB: { open() { const request: any = {}; queueMicrotask(() => request.onblocked()); return request } } });
  await expect(blocked.write('key', 'scope', '{}')).rejects.toThrow('unavailable');
});
