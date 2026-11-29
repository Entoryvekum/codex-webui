import { expect, test } from 'bun:test';
import { createSubmissionJournal } from '../public/conversation/submission-journal.js';
import { createConversationStore, assertConversationInvariants } from '../public/conversation/store.js';
import { historyEvent, notificationEvent, snapshotEvent } from '../public/conversation/events.js';

function memoryStorage() {
  const data = new Map<string, string>();
  let writes = 0;
  return {
    get length() { return data.size }, key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem(key: string, value: string) { writes++; data.set(key, value) },
    removeItem(key: string) { data.delete(key) }, get writes() { return writes },
  };
}
function setup(storage = memoryStorage(), profile = 'bifrost', threadId = 'thread', retiredTurnIds = []) {
  const journal = createSubmissionJournal({ storage, profile });
  const store = createConversationStore({ profile, threadId, retiredTurnIds }, { submissionJournal: journal });
  return { storage, journal, store };
}
const submit = (clientUserMessageId = 'client', kind = 'start') => ({ type: 'submit', clientUserMessageId, kind, input: [{ type: 'text', text: 'An input interrupted before it reached native history.' }] });
const accepted = (clientUserMessageId = 'client', turnId = 'turn') => ({ type: 'accepted', clientUserMessageId, turnId, turn: { id: turnId, status: 'inProgress', items: [] } });
const nativeUser = (clientId: string | null = 'client', id = 'native-user') => ({ id, type: 'userMessage', ...(clientId ? { clientId } : {}), content: submit().input });

test('start acknowledgment and interruption retain input across refresh without a native user item', () => {
  const { store, storage } = setup();
  store.dispatch(submit()); store.dispatch(accepted());
  store.dispatch(snapshotEvent({ id: 'turn', status: 'interrupted', items: [] }));
  expect(storage.length).toBe(1);
  const refreshed = setup(storage).store;
  expect(refreshed.turns()).toEqual([]); expect(refreshed.pending()).toHaveLength(1);
  refreshed.dispatch(historyEvent({ data: [{ id: 'turn', status: 'interrupted', items: [] }] }));
  expect(refreshed.turn('turn').items).toMatchObject([{ id: 'local-client', type: 'userMessage', content: submit().input }]);
  expect(refreshed.state.activeTurnId).toBe(''); expect(refreshed.nextQueued()).toBeNull();
  expect(refreshed.pending()).toEqual([]); assertConversationInvariants(refreshed);
});

test('a native history page omitting the aborted turn keeps a recovery copy without fabricating a turn', () => {
  const { store, storage } = setup(); store.dispatch(submit()); store.dispatch(accepted());
  const refreshed = setup(storage).store;
  refreshed.dispatch(historyEvent({ data: [{ id: 'newer', status: 'completed', items: [] }] }));
  expect(refreshed.state.order).toEqual(['newer']); expect(refreshed.pending()[0].input).toEqual(submit().input);
  const again = setup(storage).store;
  again.dispatch(historyEvent({ data: [{ id: 'turn', status: 'interrupted', items: [] }] }));
  expect(again.pending()).toEqual([]); expect(again.turn('turn').items[0].content).toEqual(submit().input);
  assertConversationInvariants(again);
});

test('only a populated user input in native history removes recovery, and it merges without duplicates', () => {
  const { store, storage } = setup();
  store.dispatch(submit()); store.dispatch(accepted());
  store.dispatch(notificationEvent('item/completed', { threadId: 'thread', turnId: 'turn', item: nativeUser() }));
  expect(storage.length).toBe(1); // Stream confirmation is not a history read.
  const refreshed = setup(storage).store;
  refreshed.dispatch(historyEvent({ data: [{ id: 'turn', status: 'inProgress', items: [{ ...nativeUser(), content: [] }] }] }));
  expect(storage.length).toBe(1);
  refreshed.dispatch(historyEvent({ data: [{ id: 'turn', status: 'completed', items: [nativeUser()] }] }));
  expect(storage.length).toBe(0);
  expect(refreshed.turn('turn').items).toHaveLength(1);
  expect(refreshed.turn('turn').items[0].id).toBe('native-user'); assertConversationInvariants(refreshed);
});

test('native opening input without clientId confirms only the RPC-bound turn', () => {
  const { store, storage } = setup(); store.dispatch(submit()); store.dispatch(accepted());
  store.dispatch(historyEvent({ data: [{ id: 'other', items: [nativeUser(null)] }] }));
  expect(storage.length).toBe(1);
  store.dispatch(historyEvent({ data: [{ id: 'turn', items: [nativeUser(null)] }] }));
  expect(storage.length).toBe(0); expect(store.turn('turn').items).toHaveLength(1);
});

test('a streamed steering ID survives multiple refreshes and confirms even when history omits clientId', () => {
  const { store, storage } = setup(); store.dispatch(submit('client', 'steer')); store.dispatch(accepted());
  store.dispatch(notificationEvent('item/completed', { threadId: 'thread', turnId: 'turn', item: nativeUser() }));
  const once = setup(storage).store;
  once.dispatch(snapshotEvent({ id: 'turn', status: 'interrupted', items: [] }));
  const twice = setup(storage).store;
  twice.dispatch(historyEvent({ data: [{ id: 'turn', status: 'interrupted', items: [nativeUser(null)] }] }));
  expect(storage.length).toBe(0); expect(twice.turn('turn').items).toHaveLength(1);
});

test('restoring queued and uncertain submissions never automatically retries or starts a turn', () => {
  const { store, storage } = setup(); store.dispatch(submit('queued', 'queue'));
  store.dispatch({ type: 'delivery', clientUserMessageId: 'queued', status: 'queued', queuedSubmissionId: 'server-queue' });
  store.dispatch(submit('unknown')); store.dispatch({ type: 'delivery', clientUserMessageId: 'unknown', status: 'awaiting-confirmation' });
  const refreshed = setup(storage).store;
  expect(refreshed.pending().map(record => record.status)).toEqual(['awaiting-confirmation', 'awaiting-confirmation']);
  expect(refreshed.nextQueued()).toBeNull(); expect(refreshed.state.activeTurnId).toBe('');
  // Only the authoritative queue can re-enable its existing queued entry.
  refreshed.dispatch({ type: 'queue', submissions: [{ id: 'server-queue', clientUserMessageId: 'queued', input: submit().input }] });
  expect(refreshed.nextQueued()?.clientUserMessageId).toBe('queued');
});

test('copies are isolated per profile, thread and submission across tabs', () => {
  const { store, storage } = setup(); store.dispatch(submit('one'));
  const otherTab = setup(storage).store; otherTab.dispatch(submit('two'));
  expect(setup(storage).store.pending().map(record => record.clientUserMessageId)).toEqual(['one', 'two']);
  expect(setup(storage, 'other-profile').store.pending()).toEqual([]);
  expect(setup(storage, 'bifrost', 'other-thread').store.pending()).toEqual([]);
  store.dispatch({ type: 'discardSubmission', clientUserMessageId: 'one' });
  otherTab.dispatch({ type: 'usage', tokenUsage: {} });
  expect(setup(storage).store.pending().map(record => record.clientUserMessageId)).toEqual(['two']);
});

test('reverting retires recovery copies, and discarding a copy never deletes native messages', () => {
  const { store, storage } = setup(); store.dispatch(submit()); store.dispatch(accepted());
  const reverted = setup(storage, 'bifrost', 'thread', ['turn']).store;
  expect(storage.length).toBe(0); expect(reverted.turns()).toEqual([]);
  reverted.dispatch(submit()); reverted.dispatch(accepted());
  reverted.dispatch(historyEvent({ data: [{ id: 'turn-2', items: [nativeUser()] }] }));
  reverted.dispatch({ type: 'discardSubmission', clientUserMessageId: 'client' });
  expect(reverted.turn('turn-2').items[0].id).toBe('native-user'); assertConversationInvariants(reverted);
});

test('streaming output does not rewrite inputs and unavailable storage does not break delivery', () => {
  const { store, storage } = setup(); store.dispatch(submit()); store.dispatch(accepted());
  const writes = storage.writes;
  for (let i = 0; i < 20; i++) store.dispatch(notificationEvent('item/agentMessage/delta', { threadId: 'thread', turnId: 'turn', itemId: 'answer', delta: 'output' }));
  expect(storage.writes).toBe(writes);
  let errors = 0;
  const journal = createSubmissionJournal({ storage: () => { throw new Error('Unavailable storage') }, onError: () => { errors++ } });
  const unavailable = createConversationStore({ threadId: 'thread' }, { submissionJournal: journal });
  unavailable.dispatch(submit()); unavailable.dispatch(accepted());
  expect(unavailable.turn('turn').items[0].content).toEqual(submit().input); expect(errors).toBe(1);
});
