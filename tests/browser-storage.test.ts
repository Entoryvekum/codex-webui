import { expect, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBrowserDatabase } from '../public/storage/database.js';
import { createDisplayStorage } from '../public/storage/display-state.js';
import { createPreferences } from '../public/storage/preferences.js';

function localStorage() {
  const values = new Map<string, string>();
  return {
    values,
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => values.delete(key),
  };
}
const reasoning = (thread = 'chat', turn = 'turn') =>
  `codex-webui-reasoning-tokens:${thread}:${turn}`;
const expansion = (id: string) => `codex-webui-activity-item:chat:turn:${id}`;
const makeDatabase = (factory = new IDBFactory()) =>
  createBrowserDatabase({ name: 'display-test', indexedDB: factory });

test('verified migration preserves every count and profile while releasing only display keys', async () => {
  const storage = localStorage(),
    database = makeDatabase();
  const keys = [reasoning(), reasoning() + ':profile:bifrost', expansion('one')];
  for (const key of keys)
    storage.setItem(
      key,
      JSON.stringify({ version: 3, groups: [{ id: key, tokens: 1776, members: ['reasoning'] }] }),
    );
  storage.setItem('codex-webui-permission-mode', 'default');
  storage.setItem('codex-webui-unconfirmed-input:important', 'keep');
  storage.setItem('unrelated', 'keep');
  const before = new Map(storage.values);
  const display = createDisplayStorage({ storage, database });
  await display.initialize();
  await display.prepare('chat');
  const saved = new Map((await database.readAll()).map((record) => [record.key, record.raw]));
  for (const key of keys) {
    expect(saved.get(key)).toBe(before.get(key));
    expect(storage.getItem(key)).toBeNull();
  }
  expect(display.getItem(reasoning())).toBe(before.get(reasoning()));
  expect(storage.values.size).toBe(3);
  const other = createDisplayStorage({ storage, database, profile: 'bifrost' });
  await other.initialize();
  await other.prepare('chat');
  expect(other.getItem(reasoning())).toBe(before.get(reasoning() + ':profile:bifrost'));
});

test('migration never overwrites an existing database value or removes its conflicting legacy copy', async () => {
  const storage = localStorage(),
    database = makeDatabase(),
    key = reasoning();
  storage.setItem(key, 'old');
  await database.write(key, JSON.stringify([null, 'chat']), 'new');
  const display = createDisplayStorage({ storage, database });
  await display.initialize();
  await display.prepare('chat');
  expect(display.getItem(key)).toBe('new');
  expect(storage.getItem(key)).toBe('old');
});

test('a failed migration keeps legacy data intact, including earlier committed batches', async () => {
  const storage = localStorage(),
    disk = makeDatabase();
  let batches = 0;
  for (let i = 0; i < 140; i++) storage.setItem(reasoning('chat', String(i)), 'count-' + i);
  const before = new Map(storage.values),
    errors: Error[] = [];
  const display = createDisplayStorage({
    storage,
    database: {
      ...disk,
      importLegacy(records) {
        if (++batches === 2) throw new Error('Failed batch');
        return disk.importLegacy(records);
      },
    },
    onError: (error) => errors.push(error),
  });
  await display.initialize();
  expect(storage.values).toEqual(before);
  expect(errors).toHaveLength(1);
  const retry = createDisplayStorage({ storage, database: disk });
  await retry.initialize();
  await retry.prepare('chat');
  expect(storage.values.size).toBe(0);
  expect(retry.getItem(reasoning('chat', '139'))).toBe('count-139');
});

test('database display writes never refill localStorage and fresh instances recover them', async () => {
  const storage = localStorage(),
    factory = new IDBFactory(),
    display = createDisplayStorage({ storage, database: makeDatabase(factory) });
  await display.initialize();
  display.setItem(reasoning(), 'count');
  await display.flush();
  expect(storage.values.size).toBe(0);
  const refreshed = createDisplayStorage({ storage, database: makeDatabase(factory) });
  await refreshed.initialize();
  await refreshed.prepare('chat');
  expect(refreshed.getItem(reasoning())).toBe('count');
});

test('expansion LRU is bounded independently of persistent reasoning measurements', async () => {
  const storage = localStorage(),
    database = makeDatabase(),
    display = createDisplayStorage({ storage, database, maxExpansions: 2 });
  await display.initialize();
  display.setItem(reasoning(), 'important-count');
  display.setItem(expansion('a'), 'open');
  display.setItem(expansion('b'), 'closed');
  display.setItem(expansion('a'), 'closed');
  display.setItem(expansion('c'), 'open');
  await display.flush();
  const saved = new Map((await database.readAll()).map((record) => [record.key, record.raw]));
  expect(saved.get(reasoning())).toBe('important-count');
  expect(saved.has(expansion('b'))).toBe(false);
  expect(saved.get(expansion('a'))).toBe('closed');
  expect(saved.size).toBe(3);
});

test('thread deletion follows pending writes and leaves other threads and profiles intact', async () => {
  const storage = localStorage(),
    database = makeDatabase(),
    display = createDisplayStorage({ storage, database });
  await display.initialize();
  display.setItem(reasoning(), 'delete');
  display.setItem(reasoning('other'), 'keep');
  await database.write(
    reasoning() + ':profile:bifrost',
    JSON.stringify(['bifrost', 'chat']),
    'other-profile',
  );
  const removed = display.removeThread('chat');
  display.setItem(reasoning(), 'stale-update');
  await removed;
  await display.flush();
  const saved = new Map((await database.readAll()).map((record) => [record.key, record.raw]));
  expect(saved.has(reasoning())).toBe(false);
  expect(saved.get(reasoning('other'))).toBe('keep');
  expect(saved.get(reasoning() + ':profile:bifrost')).toBe('other-profile');
});

test('evicted thread caches reload from the database without deleting their measurements', async () => {
  const storage = localStorage(),
    database = makeDatabase();
  for (const thread of ['one', 'two', 'three'])
    await database.write(reasoning(thread), JSON.stringify([null, thread]), thread);
  const display = createDisplayStorage({ storage, database, maxThreads: 2 });
  await display.initialize();
  for (const thread of ['one', 'two', 'three']) await display.prepare(thread);
  expect(display.getItem(reasoning('one'))).toBeNull();
  await display.prepare('one');
  expect(display.getItem(reasoning('one'))).toBe('one');
  expect((await database.readAll()).length).toBe(3);
});

test("reopening a cached thread picks up another tab's persisted counts", async () => {
  const storage = localStorage(),
    database = makeDatabase(),
    key = reasoning(),
    scope = JSON.stringify([null, 'chat']);
  await database.write(key, scope, 'old');
  const display = createDisplayStorage({ storage, database });
  await display.initialize();
  await display.prepare('chat');
  expect(display.getItem(key)).toBe('old');
  await database.write(key, scope, 'new');
  await display.prepare('chat');
  expect(display.getItem(key)).toBe('new');
});

test('an older preload cannot overwrite a count updated while its read was pending', async () => {
  const storage = localStorage(),
    disk = makeDatabase(),
    key = reasoning(),
    scope = JSON.stringify([null, 'chat']);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve)),
    reading = new Promise<void>((resolve) => (started = resolve));
  await disk.write(key, scope, 'old');
  const display = createDisplayStorage({
    storage,
    database: {
      ...disk,
      async read(scope) {
        const result = await disk.read(scope);
        started();
        await gate;
        return result;
      },
    },
  });
  await display.initialize();
  const preparing = display.prepare('chat');
  await reading;
  display.setItem(key, 'new');
  release();
  await preparing;
  await display.flush();
  expect(display.getItem(key)).toBe('new');
  expect((await disk.read(scope))[0].raw).toBe('new');
});

test('unsupported databases use a bounded fallback without evicting existing measurements', () => {
  const storage = localStorage();
  storage.setItem(reasoning(), 'existing');
  const display = createDisplayStorage({
    storage,
    database: { available: () => false },
    fallbackBudget: 1,
  });
  display.setItem(reasoning('another'), 'new');
  expect(storage.values.size).toBe(1);
  expect(display.getItem(reasoning())).toBe('existing');
  expect(display.getItem(reasoning('another'))).toBe('new');
});

test('preference fallback remains profile scoped and does not block navigation on quota errors', () => {
  const storage = localStorage();
  storage.setItem('permission', 'default');
  storage.setItem = () => {
    throw new Error('Full');
  };
  const prefs = createPreferences({ storage, profile: 'bifrost' });
  prefs.setItem('permission', 'review');
  expect(prefs.getItem('permission')).toBe('review');
  expect(storage.getItem('permission')).toBe('default');
});
