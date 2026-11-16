import { describe, expect, test } from 'bun:test';
import { createConversationStore, assertConversationInvariants } from '../public/conversation/store.js';
import { historyEvent, notificationEvent, snapshotEvent } from '../public/conversation/events.js';
import { user, answer, previous, running, partial } from './fixtures/conversation/inputs';
import { interleavings, seededSchedule } from './helpers/conversation-scheduler';

const create = () => createConversationStore({ threadId: 'thread', profile: 'sample', provider: 'provider' });
const submit = { type: 'submit', clientUserMessageId: 'client-one', input: user().content, kind: 'start' };

describe('conversation identity and ordering', () => {
  test('opening input, output and late older pages have a single causal order', () => {
    for (const schedule of interleavings([[submit, { type: 'accepted', clientUserMessageId: 'client-one', turnId: running.id }], [historyEvent({ data: [previous] })], [snapshotEvent(running), snapshotEvent(partial)]])) {
      const store = create();
      for (const event of schedule) { store.dispatch(event); assertConversationInvariants(store) }
      // Acceptance before the local submit is not a legal local operation. A
      // native input may nevertheless be observed before the local record.
      expect(store.state.order).toEqual([previous.id, running.id]);
      expect(store.turn(running.id).items.filter(item => item.type === 'userMessage')).toHaveLength(1);
      expect(store.turn(running.id).items[0].content).toEqual(user().content);
    }
  });

  test('client/native aliases preserve the same entity and do not match equal text', () => {
    const store = create(); store.dispatch(submit);
    const key = store.state.submissions.get('client-one').key;
    store.dispatch(snapshotEvent(running));
    expect(store.lookup(running.id, 'native-user').key).toBe(key);
    store.dispatch({ type: 'item', turnId: running.id, item: user('different-user', 'different-client') });
    expect(store.turn(running.id).items.filter(item => item.type === 'userMessage')).toHaveLength(2);
    assertConversationInvariants(store);
  });

  test('native input discovered before local submission binds immediately', () => {
    const store = create(); store.dispatch(snapshotEvent(running)); store.dispatch(submit);
    expect(store.state.submissions.get('client-one').status).toBe('accepted');
    expect(store.pending()).toHaveLength(0);
    expect(store.turn(running.id).items.filter(item => item.type === 'userMessage')).toHaveLength(1);
  });

  test('item identities are scoped to turn even when native IDs repeat', () => {
    const store = create();
    for (const id of ['one', 'two']) store.dispatch(snapshotEvent({ id, items: [user()] }));
    expect(store.lookup('one', 'native-user').key).not.toBe(store.lookup('two', 'native-user').key);
  });

  test('history ordering uses page overlap, never lexical UUID order', () => {
    const store = create();
    for (const ids of [['a', 'z'], ['z', 'b'], ['b', 'q']]) store.dispatch(historyEvent({ data: ids.map(id => ({ id, items: [] })) }));
    expect(store.state.order).toEqual(['q', 'b', 'z', 'a']);
  });

  test('a user recovered after output is inserted at its native position', () => {
    const store = create(); store.dispatch(snapshotEvent({ ...running, items: [answer()] }));
    store.dispatch(historyEvent({ data: [running] }));
    expect(store.turn(running.id).items.map(item => item.type)).toEqual(['userMessage', 'agentMessage']);
  });
});

describe('partial reads and generation fences', () => {
  test('empty and notLoaded snapshots do not delete content or terminal status', () => {
    const store = create(); store.dispatch(snapshotEvent({ ...running, status: 'failed', error: { message: 'Synthetic failure' } }));
    store.dispatch(snapshotEvent(partial)); store.dispatch(snapshotEvent({ ...partial, items: [answer('wrong')] }, { coverage: 'notLoaded' }));
    expect(store.turn(running.id).status).toBe('failed'); expect(store.state.activeTurnId).toBe('');
    expect(store.turn(running.id).items).toHaveLength(2); expect(store.turn(running.id).items[1].text).toBe(answer().text);
  });

  test('a read started before a stream update cannot overwrite its changed fields', () => {
    const store = create(); store.dispatch(snapshotEvent(running)); const fence = store.readFence();
    store.dispatch(notificationEvent('item/agentMessage/delta', { turnId: running.id, itemId: 'native-answer', delta: ' More.' }));
    store.dispatch(snapshotEvent(running, fence));
    expect(store.turn(running.id).items[1].text).toBe(`${answer().text} More.`);
  });

  test('navigation and successful revert invalidate reads even for the same thread', () => {
    const store = create(), fence = store.readFence(); store.reset({ threadId: 'thread', profile: 'sample', provider: 'provider' });
    expect(store.dispatch(snapshotEvent(running, fence))).toBe(false); expect(store.turns()).toEqual([]);
    expect(store.dispatch(snapshotEvent(running, { threadId: 'foreign' }))).toBe(false);
  });

  test('duplicate snapshots are idempotent and identical deltas are legitimate text', () => {
    const store = create(); store.dispatch(snapshotEvent(running)); const before = store.turns();
    for (let i = 0; i < 4; i++) store.dispatch(snapshotEvent(running)); expect(store.turns()).toEqual(before);
    const delta = notificationEvent('item/agentMessage/delta', { turnId: running.id, itemId: 'native-answer', delta: ' ha' });
    store.dispatch(delta); store.dispatch(delta); expect(store.turn(running.id).items[1].text).toEndWith(' ha ha');
  });
});

describe('submission delivery', () => {
  test('confirmation before queue RPC response never regresses to queued', () => {
    const store = create(); store.dispatch({ ...submit, kind: 'queue' });
    store.dispatch(snapshotEvent(running));
    store.dispatch({ type: 'delivery', clientUserMessageId: 'client-one', status: 'queued', queuedSubmissionId: 'queue-one' });
    store.dispatch({ type: 'queue', submissions: [{ id: 'queue-one', clientUserMessageId: 'client-one', input: user().content }] });
    expect(store.state.submissions.get('client-one').status).toBe('accepted'); expect(store.nextQueued()).toBeNull(); expect(store.pending()).toEqual([]);
  });

  test('queue disappearance is awaiting confirmation and never silently deletes input', () => {
    const store = create(); store.dispatch({ ...submit, kind: 'queue' });
    store.dispatch({ type: 'queue', submissions: [{ id: 'queue-one', clientUserMessageId: 'client-one', input: user().content }] });
    store.dispatch({ type: 'queue', submissions: [] });
    expect(store.pending()[0].status).toBe('awaiting-confirmation'); expect(store.nextQueued()).toBeNull(); expect(store.state.entities.size).toBe(1);
  });

  test('transport uncertainty retains content, explicit rejection marks failure', () => {
    const store = create(); store.dispatch(submit);
    for (const status of ['awaiting-confirmation', 'failed']) {
      store.dispatch({ type: 'delivery', clientUserMessageId: 'client-one', status });
      expect(store.pending()[0].status).toBe(status); expect(store.pending()[0].input).toEqual(user().content);
    }
  });

  test('an accepted steer stays after earlier output and before future output', () => {
    const store = create(); store.dispatch(snapshotEvent({ ...running, items: [answer()] }));
    store.dispatch({ ...submit, kind: 'steer' }); store.dispatch({ type: 'accepted', clientUserMessageId: 'client-one', turnId: running.id });
    store.dispatch({ type: 'item', turnId: running.id, item: { ...answer('Later'), id: 'later' } });
    expect(store.turn(running.id).items.map(item => item.type)).toEqual(['agentMessage', 'userMessage', 'agentMessage']);
  });
});

test('fixed-seed schedules preserve every confirmed input and terminal state', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const store = create(); store.dispatch(submit);
    const events = seededSchedule([
      [snapshotEvent(running), snapshotEvent({ ...partial, status: 'completed' })],
      [historyEvent({ data: [previous] }), snapshotEvent(partial)],
      [{ type: 'accepted', clientUserMessageId: 'client-one', turnId: running.id }, { type: 'delivery', clientUserMessageId: 'client-one', status: 'queued' }],
    ], seed);
    for (const event of events) { store.dispatch(event); assertConversationInvariants(store) }
    expect(store.turn(running.id).status, `seed ${seed}`).toBe('completed');
    expect(store.turn(running.id).items.filter(item => item.type === 'userMessage')).toHaveLength(1);
  }
});

test('reasoning stays after preceding text and token counts belong to each group', () => {
  const store = create(), turnId = running.id;
  store.dispatch(snapshotEvent(partial)); store.dispatch({ type: 'progress', turnId });
  const reasoning = (id: string) => ({ type: 'item', turnId, item: { id, type: 'reasoning', summary: ['Example'], status: 'inProgress' } });
  const usage = (tokens: number) => ({ type: 'usage', turnId, tokenUsage: { last: { reasoningOutputTokens: tokens } } });
  store.dispatch(reasoning('r1')); store.dispatch(usage(17));
  store.dispatch({ type: 'item', turnId, item: answer() });
  store.dispatch(reasoning('r2')); store.dispatch(usage(29));
  const items = store.turn(turnId, true).items;
  expect(items.map(item => item.type)).toEqual(['reasoning', 'agentMessage', 'reasoning']);
  expect(items[0].reasoningTokens).toBe(17); expect(items[2].reasoningTokens).toBe(29);
  store.dispatch(snapshotEvent({ ...partial, status: 'completed' }));
  expect(store.turn(turnId, true).items[0].reasoningTokens).toBe(17);
});

test('native and rollout IDs bind only with verified scoped sequence evidence', () => {
  const store = create(); store.dispatch(snapshotEvent(running));
  const node = store.lookup(running.id, 'native-answer').key;
  store.dispatch(snapshotEvent({ ...running, items: [{ ...answer(), id: 'unrelated-id-format' }] }, { source: 'live' }));
  expect(store.lookup(running.id, 'unrelated-id-format').key).toBe(node);
  expect(store.turn(running.id).items.filter(item => item.type === 'agentMessage')).toHaveLength(1);
  const duplicate = { ...answer(), id: 'another-native-id' };
  store.dispatch({ type: 'item', turnId: running.id, item: duplicate, source: 'stream' });
  store.dispatch(snapshotEvent({ ...running, items: [{ ...answer(), id: 'ambiguous-rollout' }] }, { source: 'live' }));
  expect(store.state.turns.get(running.id).needsReconcile).toBe(true);
  expect(store.lookup(running.id, 'ambiguous-rollout').key).not.toBe(node);
});

test('start response binds an opening native item without text-based claiming', () => {
  const store = create(); store.dispatch(submit);
  const key = store.state.submissions.get('client-one').key;
  store.dispatch(snapshotEvent({ ...running, items: [{ ...user(), clientId: undefined }] }));
  store.dispatch({ type: 'accepted', clientUserMessageId: 'client-one', turnId: running.id });
  expect(store.lookup(running.id, 'native-user').key).toBe(key);
  expect(store.turn(running.id).items).toHaveLength(1); assertConversationInvariants(store);
});

test('late history cannot group earlier reasoning with a later live phase', () => {
  const store = create(), turnId = running.id;
  const old = { id: 'old-reasoning', type: 'reasoning', summary: ['Earlier'] }, latest = { id: 'new-reasoning', type: 'reasoning', summary: ['Later'] };
  store.dispatch(snapshotEvent({ id: turnId, status: 'inProgress', items: [answer(), latest] }));
  store.dispatch(historyEvent({ data: [{ id: turnId, items: [old, answer()] }] }));
  const items = store.turn(turnId, true).items;
  expect(items.map(item => item.type)).toEqual(['reasoning', 'agentMessage', 'reasoning']);
  expect(items[0].summary).toEqual(['Earlier']); expect(items[2].summary).toEqual(['Later']);
});

test('adjacent measurements and late usage never rewrite an earlier reasoning count', () => {
  const store = create(), turnId = running.id;
  const reasoning = (id: string) => ({ type: 'item', turnId, item: { id, type: 'reasoning', summary: [id] } });
  const usage = (tokens: number) => ({ type: 'usage', turnId, tokenUsage: { last: { reasoningOutputTokens: tokens } } });
  store.dispatch(snapshotEvent(partial)); store.dispatch(reasoning('one')); store.dispatch(usage(17)); store.dispatch(reasoning('two'));
  store.dispatch({ type: 'item', turnId, item: answer() }); store.dispatch(usage(29)); store.dispatch(usage(29));
  expect(store.turn(turnId, true).items.filter(item => item.type === 'reasoning').map(item => item.reasoningTokens)).toEqual([17, 29]);
});
