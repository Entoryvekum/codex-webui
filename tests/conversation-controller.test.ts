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

test('input ownership ignores older responses and responses from a previous context', async () => {
  const store = createConversationStore({ threadId: 'thread' }), network = controlledRpc(), observed: any[] = [];
  const controller = createConversationController({ store, rpc: network.rpc, onInputStatus: status => observed.push(status) });
  const first = controller.request('thread/turns/list', { threadId: 'thread' });
  const second = controller.request('thread/turns/list', { threadId: 'thread' });
  network.calls[1].resolve({ inputStatus: { threadId: 'thread', locked: true } }); await second;
  network.calls[0].resolve({ inputStatus: { threadId: 'thread', locked: false } }); await first;
  expect(observed).toEqual([{ threadId: 'thread', locked: true }]);
  const stale = controller.request('thread/turns/list', { threadId: 'thread' }); store.reset({ threadId: 'other' });
  network.calls[2].resolve({ inputStatus: { threadId: 'thread', locked: false } }); await expect(stale).rejects.toMatchObject({ staleConversation: true });
  expect(observed).toHaveLength(1);
});

test('live cursors advance only within their context; empty deltas avoid history redraws',async()=>{
  const {store,network,controller}=setup();
  const turn={id:'cursor-turn',status:'inProgress',items:[{id:'opening',type:'userMessage',content:[{type:'text',text:'Original input'}]},{id:'answer',type:'agentMessage',phase:'commentary',text:'First'}]};
  const cursor1={generation:'server-one',turnId:turn.id,revision:10},cursor2={...cursor1,revision:12};
  async function beginLatest(){
    const promise=controller.latest('thread');const call=network.calls.at(-1)!;expect(call.method).toBe('thread/turns/list');call.resolve({data:[{id:turn.id,status:'inProgress',itemsView:'notLoaded',items:[]}]});await flush();return {promise,live:network.calls.at(-1)!};
  }
  const first=await beginLatest();expect(first.live.params.cursor).toBeNull();first.live.resolve({active:true,turn,cursor:cursor1,incremental:false});await first.promise;
  const second=await beginLatest();expect(second.live.params.cursor).toEqual(cursor1);second.live.resolve({active:true,turn:{id:turn.id,status:'inProgress',items:[{id:'answer',type:'agentMessage',phase:'commentary',text:'First and latest'},{id:'next-answer',type:'agentMessage',phase:'commentary',text:'First and latest, a new message'}]},itemOrdinals:{answer:0,'next-answer':1},cursor:cursor2,incremental:true});await second.promise;
  expect(store.turn(turn.id).items.map((i:any)=>i.id)).toEqual(['opening','answer','next-answer']);expect(store.item(turn.id,'answer').text).toBe('First and latest');
  const third=await beginLatest(),revision=store.state.revision;expect(third.live.params.cursor).toEqual(cursor2);third.live.resolve({active:true,turn:{id:turn.id,status:'inProgress',items:[]},cursor:cursor2,incremental:true});await third.promise;expect(store.state.revision).toBe(revision);
  store.reset({threadId:'thread'});const reset=await beginLatest();expect(reset.live.params.cursor).toBeNull();reset.live.resolve({active:true,turn,cursor:cursor1,incremental:false});await reset.promise;expect(store.item(turn.id,'opening').content[0].text).toBe('Original input');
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

test('a started turn retains its requested model after later turns switch models',async()=>{
  const {store,network,controller}=setup();
  const first=controller.send({method:'turn/start',params:{threadId:'thread',model:'first-model',input:user().content},clientUserMessageId:'first'});
  network.calls[0].resolve({turn:{id:'first-turn',status:'inProgress',items:[]}});await first;
  controller.notify('turn/completed',{threadId:'thread',turn:{id:'first-turn',status:'completed',items:[]}});
  const second=controller.send({method:'turn/start',params:{threadId:'thread',model:'second-model',input:user().content},clientUserMessageId:'second'});
  network.calls[1].resolve({turn:{id:'second-turn',status:'inProgress',items:[]}});await second;
  expect(store.turn('first-turn').model).toBe('first-model');expect(store.turn('second-turn').model).toBe('second-model');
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

test('server-side RPC timeouts are unknown delivery and never automatically retried', async () => {
  const { store, network, controller } = setup();
  const pending = controller.send({ method: 'turn/start', params: { input: user().content }, clientUserMessageId: 'client-one' });
  network.calls[0].reject(Object.assign(new Error('Codex request timed out: turn/start'), { code: 'codex_error' }));
  await expect(pending).rejects.toThrow();
  expect(store.pending()[0].status).toBe('awaiting-confirmation'); expect(network.calls).toHaveLength(1);
});

test('a slow old poll does not block polling the newly selected conversation', async () => {
  const { store, network, controller } = setup();
  const old = controller.poll(); store.reset({ threadId: 'other' }); const current = controller.poll();
  expect(network.calls).toHaveLength(2);
  network.calls[1].resolve({ data: [] }); await current;
  network.calls[0].resolve({ data: [running] }); await old;
  expect(store.turns()).toEqual([]); controller.stopPolling();
});

test('ambiguous rollout identities trigger one bounded canonical read instead of text claiming', async () => {
  const { store, network, controller } = setup();
  const canonical = { ...running, items: [...running.items, { ...running.items[1], id: 'second-answer' }] };
  store.dispatch({ type: 'snapshot', turn: canonical, source: 'poll' });
  const pending = controller.latest('thread');
  network.calls[0].resolve({ data: [{ id: running.id, status: 'inProgress' }] }); await flush();
  network.calls[1].resolve({ active: true, turn: { ...running, items: [{ ...running.items[1], id: 'different-source-id' }] } }); await flush();
  expect(network.calls[2].method).toBe('thread/turns/list'); expect(network.calls[2].params.itemsView).toBe('full');
  network.calls[2].resolve({ data: [canonical] }); await pending;
  expect(store.turn(running.id, true).items.filter(item => item.type === 'agentMessage')).toHaveLength(2);
});

test('duplicate start notifications cannot invent another thinking phase after output', () => {
  const { store, controller } = setup();
  controller.notify('turn/started', { threadId: 'thread', turn: { ...running, items: [] } });
  controller.notify('item/completed', { threadId: 'thread', turnId: running.id, item: running.items[1] });
  const before = store.turn(running.id, true);
  controller.notify('turn/started', { threadId: 'thread', turn: { ...running, items: [] } });
  expect(store.turn(running.id, true)).toEqual(before);
});

test('context recovery shares an existing response and cannot prevent history loading if its presenter fails', async () => {
  const store = createConversationStore({ threadId: 'thread' }), network = controlledRpc(), observed: any[] = [];
  const controller = createConversationController({ store, rpc: network.rpc, onContextUsage(report, fence) { observed.push({ report, fence }); throw new Error('Optional view failed') } });
  const reading = controller.history({ threadId: 'thread' });
  network.calls[0].resolve({ data: [running], contextUsage: { tokenUsage: { last: { totalTokens: 1234 } } } });
  await reading;
  expect(network.calls).toHaveLength(1); expect(observed).toHaveLength(1); expect(store.turn(running.id)).not.toBeNull();
  expect(observed[0].fence.context.threadId).toBe('thread');
});
