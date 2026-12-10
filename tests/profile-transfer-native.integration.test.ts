import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexRuntime } from '../codex-runtime.js';
import { prepareCodexProfileHome } from '../codex-profile-home.js';
import { ProfileTransferService } from '../profile-transfer-service.js';

// Real Codex, isolated history and two providers. Shell-only turns create native
// paginated history without inference. Every possible provider request hits this
// local tripwire; there are no account files, credentials or real conversations.
test('native cross-profile fork preserves every settled turn, the model and the source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-profile-copy-native-'));
  const home = join(root, 'home'),
    cwd = join(root, 'work');
  mkdirSync(home);
  mkdirSync(cwd);
  const otherCwd = join(root, 'target-work');
  mkdirSync(otherCwd);
  let requests = 0,
    stopping = false;
  const tripwire = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      requests++;
      return new Response('No inference allowed', { status: 503 });
    },
  });
  const baseURL = `http://127.0.0.1:${tripwire.port}/v1`;
  writeFileSync(
    join(home, 'config.toml'),
    `model="retired-model-id"
model_provider="alpha"
model_reasoning_effort="xhigh"
thread_unload_delay_secs=0
check_for_update_on_startup=false
[model_providers.alpha]
name="Offline alpha"
base_url="${baseURL}"
wire_api="responses"
`,
  );
  writeFileSync(
    join(home, 'relay.config.toml'),
    `model="different-profile-default"
model_provider="beta"
[model_providers.beta]
name="Offline beta"
base_url="${baseURL}"
wire_api="responses"
`,
  );
  const runtimes = new Map<string, CodexRuntime>();
  let transfers: ProfileTransferService;
  const runtime = (profile: string | null) => {
    const key = profile || '';
    if (!runtimes.has(key)) {
      const prepared = profile ? prepareCodexProfileHome(home, profile) : null;
      runtimes.set(
        key,
        new CodexRuntime(profile, {
          defaultCwd: profile ? otherCwd : cwd,
          codexHome: prepared?.path || home,
          defaultSessionsRoot: join(home, 'sessions'),
          isShuttingDown: () => stopping,
          onChildExit() {},
          isThreadCopying: (id) => transfers.isCopying(id),
        }),
      );
    }
    return runtimes.get(key)!;
  };
  transfers = new ProfileTransferService({ codexHome: home, runtime });
  const waitFor = async (check: () => Promise<boolean>) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await Bun.sleep(20);
    }
    throw new Error('Native copy fixture timed out');
  };
  try {
    const source = runtime(null);
    await source.readyForProfileCopy();
    const started = await source.request('thread/start', {
      cwd,
      model: 'retired-model-id',
      modelProvider: 'alpha',
      ephemeral: false,
    });
    const threadId = started.thread.id;
    await source.request('thread/name/set', { threadId, name: 'Offline copy source' });
    for (const marker of ['first-offline-turn', 'second-offline-turn']) {
      await source.request('thread/shellCommand', {
        threadId,
        command: `printf '${marker}\\n'`,
        timeoutMs: 2000,
      });
      await waitFor(async () => {
        const page = await source.request('thread/turns/list', {
          threadId,
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'full',
        });
        return (
          page.data?.[0]?.status === 'completed' && JSON.stringify(page.data[0]).includes(marker)
        );
      });
    }
    const history = (
      await source.request('thread/turns/list', {
        threadId,
        limit: 50,
        sortDirection: 'asc',
        itemsView: 'full',
      })
    ).data;
    expect(history).toHaveLength(2);
    const result = await transfers.copy(null, {
      threadId,
      targetProfile: 'relay',
      operationId: 'native-copy-operation-001',
    });
    expect(result.thread.id).not.toBe(threadId);
    expect(result.thread.modelProvider).toBe('beta');
    expect(result.model).toBe('retired-model-id');
    expect(result.thread.cwd).toBe(cwd);
    const target = runtime('relay');
    const copied = (
      await target.request('thread/turns/list', {
        threadId: result.thread.id,
        limit: 50,
        sortDirection: 'asc',
        itemsView: 'full',
      })
    ).data;
    expect(copied).toEqual(history);
    expect(
      (
        await source.request('thread/turns/list', {
          threadId,
          limit: 50,
          sortDirection: 'asc',
          itemsView: 'full',
        })
      ).data,
    ).toEqual(history);
    expect(
      (await source.request('thread/read', { threadId, includeTurns: false })).thread.modelProvider,
    ).toBe('alpha');
    await target.request('thread/unsubscribe', { threadId: result.thread.id });
    await waitFor(
      async () =>
        (await target.request('thread/read', { threadId: result.thread.id, includeTurns: false }))
          .thread.status.type === 'notLoaded',
    );
    const persisted = await target.request('thread/read', {
      threadId: result.thread.id,
      includeTurns: false,
    });
    expect(persisted.thread.modelProvider).toBe('beta');
    expect(persisted.thread.model).toBe('retired-model-id');
    expect(persisted.thread.reasoningEffort).toBe('xhigh');
    expect(persisted.thread.name).toBe('Offline copy source');
    // The base config has no beta definition. An unloaded beta source can still
    // be copied back into alpha without adding providers to the destination.
    const returned = await transfers.copy('relay', {
      threadId: result.thread.id,
      targetProfile: null,
      operationId: 'native-copy-operation-002',
    });
    expect(returned.thread.id).not.toBe(result.thread.id);
    expect(returned.thread.modelProvider).toBe('alpha');
    expect(returned.model).toBe('retired-model-id');
    expect(
      (
        await source.request('thread/turns/list', {
          threadId: returned.thread.id,
          limit: 50,
          sortDirection: 'asc',
          itemsView: 'full',
        })
      ).data,
    ).toEqual(history);
    expect(requests).toBe(0);
  } finally {
    stopping = true;
    for (const instance of runtimes.values()) instance.shutdown();
    const deadline = Date.now() + 3000;
    while ([...runtimes.values()].some((instance) => instance.hasProcess) && Date.now() < deadline)
      await Bun.sleep(20);
    for (const instance of runtimes.values())
      if (instance.hasProcess) instance.terminate('SIGKILL');
    tripwire.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
