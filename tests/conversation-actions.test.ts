import { expect, test } from 'bun:test';
import { createConversationActions } from '../public/conversation/actions.js';
import { createConversationController } from '../public/conversation/controller.js';
import { createConversationStore } from '../public/conversation/store.js';

function setup(handle: (method: string, params: any) => any = () => ({})) {
  const store = createConversationStore({ threadId: 'thread' }),
    state = { active: { id: 'thread', turns: [], canAcceptDirectInput: true } };
  const calls: any[] = [],
    effects: string[] = [],
    copies = new Map();
  let locked = false;
  const rpc = async (method: string, params: any) => {
    calls.push({ method, params });
    return handle(method, params);
  };
  const journal = {
    async persist(context, record) {
      copies.set(record.clientUserMessageId, record);
      return true;
    },
    remove(context, id) {
      copies.delete(id);
    },
    lastError: () => null,
  };
  const controller = createConversationController({ store, rpc });
  const actions = createConversationActions({
    state,
    store,
    controller,
    rpc,
    journal,
    models: { beginRead: () => 1, observe() {} },
    inputLocked: () => locked,
    ensureContext() {},
    queuePolicy: () => ({}),
    effects: {
      threadChanged: () => effects.push('changed'),
      error: () => effects.push('error'),
      sync: () => effects.push('sync'),
    },
    switchError: () => Object.assign(new Error('Changed'), { silentTransportSwitch: true }),
  });
  const edit = (overrides = {}) =>
    actions.edit({
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'user',
      text: 'A corrected input.',
      clientUserMessageId: 'client',
      isCurrent: () => state.active.id === 'thread',
      assertEditable() {
        if (state.active.id !== 'thread')
          throw Object.assign(new Error('Changed'), { silentTransportSwitch: true });
      },
      onReverted() {},
      startReplacement: async () => ({ status: 'accepted' }),
      ...overrides,
    });
  return {
    actions,
    state,
    store,
    journal,
    controller,
    calls,
    copies,
    effects,
    edit,
    lock: () => (locked = true),
  };
}

test('editing cannot reach any native mutation if the recovery commit fails', async () => {
  const t = setup();
  t.journal.persist = async () => false;
  await expect(t.edit()).rejects.toThrow('Could not save');
  expect(t.calls).toEqual([]);
  expect(t.actions.operation()?.phase).toBe('failed');
});

test('edit owns backup, revert, branch application and replacement ordering', async () => {
  const order: string[] = [],
    t = setup((method) => {
      order.push(method);
      return { thread: { id: 'thread' } };
    });
  t.journal.persist = async (context, record) => {
    order.push('backup-committed');
    t.copies.set(record.clientUserMessageId, record);
    return true;
  };
  await t.edit({
    onReverted() {
      order.push('branch-applied');
      t.store.reset({ threadId: 'thread' });
    },
    async startReplacement(id) {
      order.push('replacement');
      expect(id).toBe('client');
      return { status: 'accepted' };
    },
  });
  expect(order).toEqual(['backup-committed', 'thread/revert', 'branch-applied', 'replacement']);
  expect(t.actions.operation()).toMatchObject({ reverted: true, phase: 'accepted' });
  expect(t.copies.get('client').turnId).toBeUndefined();
});

test('unknown revert delivery keeps the copy and never retries or sends replacement input', async () => {
  const t = setup(() => {
    throw new Error('Codex request timed out: thread/revert');
  });
  await expect(t.edit()).rejects.toThrow('timed out');
  expect(t.calls.map((c) => c.method)).toEqual(['thread/revert']);
  expect(t.copies.has('client')).toBe(true);
  expect(t.actions.operation()?.phase).toBe('awaiting-confirmation');
});

test('a definite missing runtime resumes once without history, then rechecks edit safety', async () => {
  let attempts = 0;
  const t = setup((method) => {
    if (method === 'thread/revert' && attempts++ === 0)
      throw Object.assign(new Error('thread not found'), { code: 'thread_not_found' });
    return { thread: { id: 'thread', canAcceptDirectInput: true, turns: [] } };
  });
  let checks = 0;
  await t.edit({
    assertEditable() {
      checks++;
    },
  });
  expect(t.calls.map((c) => c.method)).toEqual(['thread/revert', 'thread/resume', 'thread/revert']);
  expect(t.calls[1].params).toEqual({ threadId: 'thread', excludeTurns: true });
  expect(checks).toBe(3);
});

test('switching during backup cannot revert either conversation and keeps the old draft', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve)),
    t = setup();
  t.journal.persist = async (context, record) => {
    t.copies.set(record.clientUserMessageId, record);
    await gate;
    return true;
  };
  const editing = t.edit();
  t.state.active.id = 'other';
  t.store.reset({ threadId: 'other' });
  release();
  await expect(editing).rejects.toThrow('Changed');
  expect(t.calls).toEqual([]);
  expect(t.copies.has('client')).toBe(true);
});

test('an acknowledged revert keeps recovery even if applying the branch fails', async () => {
  const t = setup();
  await expect(
    t.edit({
      onReverted() {
        throw new Error('View unavailable');
      },
    }),
  ).rejects.toThrow('View unavailable');
  expect(t.actions.operation()?.reverted).toBe(true);
  expect(t.copies.has('client')).toBe(true);
  expect(t.calls.map((c) => c.method)).toEqual(['thread/revert']);
});

test('the mutation owner rejects input locked by another writer before RPC', async () => {
  const t = setup();
  t.lock();
  await expect(
    t.actions.send({ threadId: 'thread', input: [], clientUserMessageId: 'client' }),
  ).rejects.toMatchObject({ code: 'thread_active_writer' });
  expect(t.calls).toEqual([]);
});

test('only a definite missing runtime retries steering, preserving input identity', async () => {
  let attempts = 0;
  const t = setup((method) => {
    if (method === 'turn/steer' && attempts++ === 0)
      throw Object.assign(new Error('thread not found'), { code: 'thread_not_found' });
    if (method === 'thread/resume') return { thread: { id: 'thread', canAcceptDirectInput: true } };
    return { turnId: 'running' };
  });
  await t.actions.send({
    threadId: 'thread',
    turnId: 'running',
    input: [{ type: 'text', text: 'Continue.' }],
    clientUserMessageId: 'stable-id',
    immediate: true,
  });
  expect(t.calls.map((c) => c.method)).toEqual(['turn/steer', 'thread/resume', 'turn/steer']);
  expect(t.calls[2].params).toEqual(t.calls[0].params);
});

test('forking an idle locked source never resumes it or starts goal continuation', async () => {
  const t = setup();
  t.lock();
  await t.actions.fork('thread', 'last-turn');
  expect(t.calls).toEqual([
    {
      method: 'thread/fork',
      params: {
        threadId: 'thread',
        lastTurnId: 'last-turn',
        excludeTurns: true,
        deferGoalContinuation: true,
      },
    },
  ]);
  t.store.dispatch({ type: 'running', turnId: 'running' });
  expect(() => t.actions.fork('thread', 'last-turn')).toThrow('running');
  expect(t.calls).toHaveLength(1);
});

test('concurrent queue reconciliation starts one input once', async () => {
  let release!: (value: any) => void;
  const gate = new Promise((resolve) => (release = resolve));
  const t = setup((method) =>
    method === 'thread/queue/start' ? gate : { data: [], nextCursor: null },
  );
  t.store.dispatch({
    type: 'submit',
    clientUserMessageId: 'queued',
    input: [{ type: 'text', text: 'Next.' }],
    kind: 'queue',
  });
  t.store.dispatch({
    type: 'delivery',
    clientUserMessageId: 'queued',
    status: 'queued',
    queuedSubmissionId: 'queue-id',
  });
  const first = t.actions.startQueued();
  await t.actions.startQueued();
  expect(t.calls.filter((c) => c.method === 'thread/queue/start')).toHaveLength(1);
  release({ turn: { id: 'native-turn', status: 'inProgress', items: [] } });
  await first;
  expect(t.store.state.submissions.get('queued')?.status).toBe('accepted');
});
