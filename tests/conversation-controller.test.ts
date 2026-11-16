import { expect, test } from 'bun:test';
import { createConversationStore } from '../public/conversation/store.js';
import { createConversationController } from '../public/conversation/controller.js';
import { fakeClock, controlledRpc } from './helpers/conversation-scheduler';
import { running, user } from './fixtures/conversation/inputs';

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() };
function setup() {
  const store = createConversationStore({ threadId: 'thread' }), network = controlledRpc(), clock = fakeClock();
  const controller = createConversationController({ store, rpc: network.rpc, clock });
  return { store, network, clock, controller };
}

test('an old history response cannot enter the same thread after revert', async () => {
  const { store, network, controller } = setup();
  const pending = controller.history({ threadId: 'thread' });
  store.reset({ threadId: 'thread' }); network.calls[0].resolve({ data: [running] });
  await expect(pending).rejects.toMatchObject({ staleConversation: true }); expect(store.turns()).toEqual([]);
});

test('stream confirmation wins over a delayed queue acknowledgment', async () => {
  const { store, network, controller } = setup();
  const pending = controller.send({ method: 'thread/queue/add', params: { threadId: 'thread', input: user().content }, clientUserMessageId: 'client-one', kind: 'queue' });
  controller.notify('item/completed', { threadId: 'thread', turnId: running.id, item: user() });
  network.calls[0].resolve({ queuedSubmission: { id: 'queue-one' } }); await pending;
  expect(store.state.submissions.get('client-one').status).toBe('accepted'); expect(store.pending()).toEqual([]);
});

test('a lost response keeps one submission without automatic retry', async () => {
  const { store, network, controller } = setup();
  const pending = controller.send({ method: 'turn/start', params: { threadId: 'thread', input: user().content }, clientUserMessageId: 'client-one' });
  network.calls[0].reject(new TypeError('Network connection lost')); await expect(pending).rejects.toThrow();
  expect(store.pending()[0].status).toBe('awaiting-confirmation'); expect(network.calls).toHaveLength(1);
});

test('explicit rejection remains distinguishable from unknown delivery', async () => {
  const { store, network, controller } = setup();
  const pending = controller.send({ method: 'turn/start', params: { input: user().content }, clientUserMessageId: 'client-one' });
  network.calls[0].reject(Object.assign(new Error('Rejected'), { code: 'thread_active_writer' })); await expect(pending).rejects.toThrow();
  expect(store.pending()[0].status).toBe('failed');
});

test('injected polling clock stops after context changes without cancelling remote work', async () => {
  const { store, network, clock, controller } = setup();
  controller.schedulePoll(800); clock.advance(799); expect(network.calls).toHaveLength(0);
  clock.advance(1); expect(network.calls).toHaveLength(1);
  store.reset({ threadId: 'other' }); network.calls[0].resolve({ data: [running] }); await flush();
  expect(store.turns()).toEqual([]); expect(clock.pending).toBe(0); expect(network.calls).toHaveLength(1);
});

test('a stale queue read does not erase a just-confirmed message', async () => {
  const { store, network, controller } = setup();
  const reading = controller.queue('thread');
  const sending = controller.send({ method: 'turn/steer', params: { input: user().content, expectedTurnId: running.id }, clientUserMessageId: 'client-one', kind: 'steer' });
  network.calls[1].resolve({ turnId: running.id }); await sending;
  network.calls[0].resolve({ data: [], nextCursor: null }); await reading;
  expect(store.state.submissions.get('client-one').status).toBe('accepted'); expect(store.turn(running.id).items).toHaveLength(1);
});
