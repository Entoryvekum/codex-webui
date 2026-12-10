import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listTransferProfiles, ProfileTransferService } from '../profile-transfer-service.js';
import { CodexRuntime } from '../codex-runtime.js';

function config() {
  const root = mkdtempSync(join(tmpdir(), 'profile-copy-unit-'));
  writeFileSync(join(root, 'config.toml'), 'model_provider="openai"\nsecret="never-return-this"');
  writeFileSync(
    join(root, 'relay.config.toml'),
    'model_provider="relay-provider"\napi_key="private"',
  );
  writeFileSync(join(root, 'same.config.toml'), 'model="other-model"');
  writeFileSync(join(root, 'broken.config.toml'), 'not valid toml {');
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}
const params = {
  threadId: 'source-thread',
  targetProfile: 'relay',
  operationId: 'operation-123456789',
};

test('profile discovery returns only names and effective provider IDs', async () => {
  const f = config();
  try {
    expect(await listTransferProfiles(f.root)).toEqual([
      { profile: null, modelProvider: 'openai' },
      { profile: 'relay', modelProvider: 'relay-provider' },
      { profile: 'same', modelProvider: 'openai' },
    ]);
  } finally {
    f.dispose();
  }
});

test('complete copies are deduplicated and source is checked again after target startup', async () => {
  const f = config(),
    calls: any[] = [];
  let service: ProfileTransferService;
  const source = {
    readyForProfileCopy: async () => {
      calls.push('source-ready');
    },
    inspectProfileCopy: async () => {
      expect(service.isCopying(params.threadId)).toBe(true);
      calls.push('inspect');
      return { thread: { id: params.threadId, model: 'deleted-model' }, lastTurnId: 'last-turn' };
    },
  };
  const target = {
    readyForProfileCopy: async () => {
      calls.push('target-ready');
    },
    forkProfileCopy: async (snapshot) => {
      calls.push(snapshot);
      return { thread: { id: 'copy' }, model: 'deleted-model' };
    },
  };
  service = new ProfileTransferService({
    codexHome: f.root,
    runtime: (profile) => (profile ? target : source),
  });
  try {
    const results = await Promise.all([service.copy(null, params), service.copy(null, params)]);
    expect(results[0]).toEqual(results[1]);
    expect(calls).toEqual([
      'source-ready',
      'inspect',
      'target-ready',
      'inspect',
      { thread: { id: params.threadId, model: 'deleted-model' }, lastTurnId: 'last-turn' },
    ]);
    expect(service.isCopying(params.threadId)).toBe(false);
    await service.copy(null, params);
    expect(calls).toHaveLength(5);
  } finally {
    f.dispose();
  }
});

test('unknown fork outcomes are not retried and the source is never deleted or archived', async () => {
  const f = config();
  let forks = 0;
  const runtime = {
    readyForProfileCopy: async () => {},
    inspectProfileCopy: async () => ({}),
    forkProfileCopy: async () => {
      forks++;
      throw new Error('Native timeout');
    },
  };
  const service = new ProfileTransferService({ codexHome: f.root, runtime: () => runtime });
  try {
    await expect(service.copy(null, params)).rejects.toThrow('Native timeout');
    await expect(service.copy(null, params)).rejects.toThrow('Native timeout');
    expect(forks).toBe(1);
    expect(service.isCopying(params.threadId)).toBe(false);
  } finally {
    f.dispose();
  }
});

test('invalid or missing destinations cannot instantiate runtimes', async () => {
  const f = config();
  let reads = 0;
  const service = new ProfileTransferService({
    codexHome: f.root,
    runtime: () => {
      reads++;
      throw new Error('Unexpected runtime');
    },
  });
  try {
    for (const targetProfile of [null, '../secret', 'missing', undefined, 12])
      await expect(service.copy(null, { ...params, targetProfile })).rejects.toThrow();
    await expect(service.copy(null, { ...params, operationId: '' })).rejects.toThrow();
    expect(reads).toBe(0);
  } finally {
    f.dispose();
  }
});

test('a conversation becoming busy during target initialization is not forked', async () => {
  const f = config();
  let inspected = 0,
    forks = 0;
  const source = {
    readyForProfileCopy: async () => {},
    inspectProfileCopy: async () => {
      if (++inspected > 1) throw new Error('Running');
      return {};
    },
  };
  const target = {
    readyForProfileCopy: async () => {},
    forkProfileCopy: async () => {
      forks++;
    },
  };
  const service = new ProfileTransferService({
    codexHome: f.root,
    runtime: (profile) => (profile ? target : source),
  });
  try {
    await expect(service.copy(null, params)).rejects.toThrow('Running');
    expect(forks).toBe(0);
  } finally {
    f.dispose();
  }
});

function runtimeFixture() {
  const runtime = new CodexRuntime(null, {
    defaultCwd: '/tmp',
    codexHome: '/tmp',
    defaultSessionsRoot: '/tmp',
    isShuttingDown: () => false,
    onChildExit() {},
    isThreadCopying: () => true,
  });
  const internal = runtime as any,
    calls: any[] = [];
  let thread: any = {
    id: 'source',
    modelProvider: 'openai',
    model: 'retired-model',
    reasoningEffort: 'xhigh',
    name: 'Original',
    cwd: '/tmp/source-project',
    status: { type: 'idle' },
  };
  let queue: any = { data: [], nextCursor: null },
    last: any = { id: 'last', status: 'completed' };
  internal.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/read') return { thread };
    if (method === 'thread/queue/list') return queue;
    if (method === 'thread/turns/list') return { data: last ? [last] : [] };
    if (method === 'thread/fork')
      return {
        thread: { ...thread, id: 'copied', modelProvider: internal.modelProvider, name: null },
        model: params.model,
      };
    if (method === 'thread/name/set') return {};
    throw new Error('Unexpected request: ' + method);
  };
  return {
    runtime,
    internal,
    calls,
    setThread: (value) => {
      thread = { ...thread, ...value };
    },
    setQueue: (value) => {
      queue = value;
    },
    setLast: (value) => {
      last = value;
    },
  };
}

test('runtime requires an idle provider-owned source and freezes the latest settled turn', async () => {
  const f = runtimeFixture();
  try {
    const snapshot = await f.runtime.inspectProfileCopy('source');
    expect(snapshot.lastTurnId).toBe('last');
    expect(snapshot.thread.model).toBe('retired-model');
    expect(f.calls.map((c) => c.method)).toEqual([
      'thread/read',
      'thread/queue/list',
      'thread/turns/list',
    ]);
    f.setThread({ modelProvider: 'foreign' });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toThrow('Thread not found');
    f.setThread({ modelProvider: 'openai', status: { type: 'active' } });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toThrow('Only idle');
    f.setThread({ status: { type: 'idle' } });
    f.setQueue({ data: [{}], nextCursor: null });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toThrow('queued');
    f.setQueue({ data: [], nextCursor: null });
    f.setLast({ id: 'last', status: 'inProgress' });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toThrow('Only idle');
  } finally {
    f.runtime.dispose();
  }
});

test('native copy forces the destination provider, preserves an unlisted model, and defers goals', async () => {
  const f = runtimeFixture();
  try {
    const snapshot = await f.runtime.inspectProfileCopy('source');
    f.internal.modelProvider = 'relay';
    f.calls.length = 0;
    const result = await f.runtime.forkProfileCopy(snapshot);
    expect(result.thread.name).toBe('Original');
    expect(result.thread.id).toBe('copied');
    expect(f.calls).toEqual([
      {
        method: 'thread/fork',
        params: {
          threadId: 'source',
          modelProvider: 'relay',
          model: 'retired-model',
          cwd: '/tmp/source-project',
          lastTurnId: 'last',
          config: { model_reasoning_effort: 'xhigh' },
          excludeTurns: true,
          deferGoalContinuation: true,
        },
      },
      { method: 'thread/name/set', params: { threadId: 'copied', name: 'Original' } },
    ]);
  } finally {
    f.runtime.dispose();
  }
});

test('browser mutations are blocked while a source is being copied', async () => {
  const f = runtimeFixture();
  try {
    for (const method of [
      'turn/start',
      'thread/revert',
      'thread/resume',
      'thread/delete',
      'thread/name/set',
      'thread/queue/add',
    ]) {
      const reply = await f.runtime.dispatchBrowserMessage({
        type: 'rpc',
        id: 1,
        method,
        params: { threadId: 'source' },
      });
      expect(reply).toMatchObject({
        type: 'rpc/error',
        error: 'This chat is being copied. Try again when it finishes.',
      });
    }
    expect(f.calls).toEqual([]);
  } finally {
    f.runtime.dispose();
  }
});

test('external ownership, uncertain ownership and pending approval prevent copying before any fork', async () => {
  const f = runtimeFixture();
  try {
    f.setThread({ status: { type: 'notLoaded' } });
    f.internal.readThreadInputStatus = async () => ({ locked: true });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toMatchObject({
      code: 'thread_active_writer',
    });
    f.internal.readThreadInputStatus = async () => ({ locked: null });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toThrow('Could not verify');
    f.internal.readThreadInputStatus = async () => ({ locked: false });
    f.internal.pendingServerRequests.set(1, { params: { threadId: 'source' } });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toThrow('Only idle');
    expect(f.calls.map((call) => call.method)).toEqual([
      'thread/read',
      'thread/read',
      'thread/read',
    ]);
  } finally {
    f.runtime.dispose();
  }
});

test('a naming failure reports the existing copy without deleting it or failing the operation', async () => {
  const f = runtimeFixture();
  try {
    const snapshot = await f.runtime.inspectProfileCopy('source');
    const request = f.internal.request;
    f.internal.request = async (method, params) => {
      if (method === 'thread/name/set') throw new Error('Name unavailable');
      return request(method, params);
    };
    const result = await f.runtime.forkProfileCopy(snapshot);
    expect(result.thread.id).toBe('copied');
    expect(result.warning).toBe('Chat copied, but its name could not be preserved.');
    expect(f.calls.some((call) => ['thread/delete', 'thread/archive'].includes(call.method))).toBe(
      false,
    );
  } finally {
    f.runtime.dispose();
  }
});

test('an externally owned but verified idle source can be copied without resuming it', async () => {
  const f = runtimeFixture();
  try {
    f.setThread({ status: { type: 'notLoaded' } });
    f.internal.readThreadInputStatus = async () => ({ locked: true });
    f.internal.readThreadActivities = async () => ({ data: [{ id: 'source', activity: 'idle' }] });
    expect((await f.runtime.inspectProfileCopy('source')).lastTurnId).toBe('last');
    expect(f.calls.some((call) => call.method === 'thread/resume')).toBe(false);
    f.internal.readThreadActivities = async () => ({
      data: [{ id: 'source', activity: 'running' }],
    });
    await expect(f.runtime.inspectProfileCopy('source')).rejects.toMatchObject({
      code: 'thread_active_writer',
    });
  } finally {
    f.runtime.dispose();
  }
});
