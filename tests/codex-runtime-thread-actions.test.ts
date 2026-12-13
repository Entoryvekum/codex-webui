import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRuntime } from "../codex-runtime.js";
import { ApprovalModelRouter } from "../approval-model-router.js";
import { SessionActivityReader } from "../session-activity-service.js";

function threadActionRuntime() {
  const runtime = new CodexRuntime("work", {
    defaultCwd: "/tmp",
    codexHome: "/tmp",
    defaultSessionsRoot: "/tmp/sessions",
    isShuttingDown: () => false,
    onChildExit: () => {},
  });
  const internal = runtime as any;
  internal.modelProvider = "bifrost";
  internal.threadProviders.set("own-thread", "bifrost");
  internal.threadProviders.set("other-thread", "openai");
  return runtime;
}

describe("Codex thread actions", () => {
  test('side-agent activity resolves unlisted children through provider-checked metadata only', async () => {
    const runtime = threadActionRuntime(), internal = runtime as any, calls: string[] = [];
    internal.request = async (method: string, params: any) => {
      expect(method).toBe('thread/read'); expect(params.includeTurns).toBe(false); calls.push(params.threadId);
      if (params.threadId === 'missing-child') throw new Error('Thread not found');
      return { thread: { id: params.threadId, modelProvider: params.threadId === 'foreign-child' ? 'openai' : 'bifrost', status: { type: params.threadId === 'idle-child' ? 'idle' : 'active', activeFlags: [] } } };
    };
    try {
      const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'host/thread/activity', params: { threadIds: ['idle-child', 'busy-child', 'foreign-child', 'missing-child'], resolveUnlisted: true } });
      expect(reply.type).toBe('rpc/result'); expect(reply.result.data).toEqual([
        { id: 'idle-child', activity: 'idle' }, { id: 'busy-child', activity: 'running' },
        { id: 'foreign-child', activity: 'unknown' }, { id: 'missing-child', activity: 'unknown' },
      ]);
      expect(calls).toEqual(['idle-child', 'busy-child', 'foreign-child', 'missing-child']);
      calls.length = 0;
      await runtime.dispatchBrowserMessage({ type: 'rpc', id: 2, method: 'host/thread/activity', params: { threadIds: ['idle-child', 'busy-child'], resolveUnlisted: true } });
      expect(calls).toEqual([]);
    } finally { runtime.dispose() }
  });

  test('unavailable ownership information does not prevent reading empty history', async () => {
    const runtime = threadActionRuntime(), internal = runtime as any;
    internal.threadPaths.set('own-thread', '/missing/rollout.jsonl'); internal.threadStatuses.set('own-thread', { type: 'notLoaded' });
    internal.safeThreadPath = () => { throw new Error('File unavailable') };
    internal.request = async () => ({ data: [], nextCursor: null });
    try {
      const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'thread/turns/list', params: { threadId: 'own-thread' } });
      expect(reply.type).toBe('rpc/result'); expect(reply.result.inputStatus).toEqual({ threadId: 'own-thread', locked: null });
    } finally { runtime.dispose() }
  });

  test('input stays locked for an idle external writer and every input mutation rechecks ownership', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'codex-input-owner-')), path = join(directory, 'rollout.jsonl'); writeFileSync(path, '');
    const runtime = threadActionRuntime(), internal = runtime as any, calls: string[] = [];
    let owners = new Map<string, number>(), complete = true, scans = 0;
    internal.threadPaths.set('own-thread', path); internal.safeThreadPath = () => path; internal.threadStatuses.set('own-thread', { type: 'notLoaded' });
    internal.sessionActivity = new SessionActivityReader({ now: () => 0, readOwners: async () => { scans++; return { owners, complete } } });
    internal.request = async (method: string) => {
      calls.push(method);
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/resume') return { thread: { id: 'own-thread', modelProvider: 'bifrost', path, status: { type: 'idle' } } };
      return {};
    };
    const read = () => runtime.dispatchBrowserMessage({ type: 'rpc', id: 4, method: 'thread/turns/list', params: { threadId: 'own-thread' } });
    try {
      expect((await read()).result.inputStatus).toEqual({ threadId: 'own-thread', locked: false });
      owners = new Map([[path, 1]]);
      const before = calls.length;
      for (const method of ['thread/resume', 'thread/revert', 'thread/queue/add', 'thread/queue/start', 'turn/start', 'turn/steer', 'turn/interrupt']) {
        const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 5, method, params: { threadId: 'own-thread' } });
        expect(reply.type).toBe('rpc/error'); expect(reply.code).toBe('thread_active_writer');
      }
      expect(calls).toHaveLength(before); expect(scans).toBe(8);
      expect((await read()).result.inputStatus.locked).toBe(true);
      owners = new Map(); // Resume must refresh the cached "locked" result too.
      const resumed = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 6, method: 'thread/resume', params: { threadId: 'own-thread', excludeTurns: true } });
      expect(resumed.type).toBe('rpc/result'); expect(resumed.result.inputStatus.locked).toBe(false);
      owners = new Map([[path, 1]]); complete = false;
      const localScans = scans;
      expect((await read()).result.inputStatus.locked).toBe(false); expect(scans).toBe(localScans);
      internal.threadStatuses.set('own-thread', { type: 'notLoaded' });
      await internal.sessionActivity.owners({ refresh: true }); expect((await read()).result.inputStatus.locked).toBe(true);
      owners = new Map(); await internal.sessionActivity.owners({ refresh: true });
      expect((await read()).result.inputStatus.locked).toBeNull();
    } finally { runtime.dispose(); rmSync(directory, { recursive: true, force: true }) }
  });

  test('only a verified live CLI owner corrects an unloaded runtime\'s inferred interruption', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'codex-external-turn-')), path = join(directory, 'rollout.jsonl');
    const at = Date.parse('2026-12-04T10:01:00Z');
    const line = (payload: any) => JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(), payload }) + '\n';
    writeFileSync(path, line({ type: 'task_started', turn_id: 'cli-turn' }));
    try {
      for (const method of ['thread/turns/list', 'thread/read']) {
        for (const scenario of ['running', 'no-owner', 'unknown-owner', 'reopened-old-log', 'loaded-idle', 'different-turn', 'explicit-completion', 'completed', 'failed', 'recorded-abort']) {
          const runtime = threadActionRuntime(), internal = runtime as any, calls: string[] = [];
          internal.threadPaths.set('own-thread', path); internal.safeThreadPath = () => path;
          internal.threadStatuses.set('own-thread', { type: scenario === 'loaded-idle' ? 'idle' : 'notLoaded' });
          const ownerAt = scenario === 'reopened-old-log' ? at + 60000 : at - 60000;
          internal.sessionActivity = new SessionActivityReader({ readOwners: async () => ({ owners: new Map(['no-owner', 'unknown-owner'].includes(scenario) ? [] : [[path, ownerAt]]), complete: scenario !== 'unknown-owner' }) });
          const status = ['completed', 'failed'].includes(scenario) ? scenario : 'interrupted';
          internal.request = async (requested: string) => {
            calls.push(requested);
            const turn = { id: scenario === 'different-turn' ? 'older-turn' : 'cli-turn', status, items: [], completedAt: scenario === 'explicit-completion' ? at / 1000 : null };
            return method === 'thread/read' ? { thread: { id: 'own-thread', modelProvider: 'bifrost', path, status: { type: scenario === 'loaded-idle' ? 'idle' : 'notLoaded' }, turns: [turn] } } : { data: [turn], nextCursor: null };
          };
          if (scenario === 'recorded-abort') writeFileSync(path, line({ type: 'task_started', turn_id: 'cli-turn' }) + line({ type: 'turn_aborted', turn_id: 'cli-turn' }));
          else writeFileSync(path, line({ type: 'task_started', turn_id: 'cli-turn' }));
          const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 3, method, params: { threadId: 'own-thread', includeTurns: true, itemsView: 'notLoaded' } });
          expect(reply.type).toBe('rpc/result');
          const turn = reply.result.thread?.turns[0] || reply.result.data[0];
          expect(turn.status).toBe(scenario === 'running' ? 'inProgress' : status);
          expect(calls).toEqual([method]);
          runtime.dispose();
        }
      }
    } finally { rmSync(directory, { recursive: true, force: true }) }
  });

  test('live change cursors are scoped by provider and passed to the incremental reader',async()=>{
    const directory=mkdtempSync(join(tmpdir(),'codex-live-cursor-runtime-')),path=join(directory,'rollout.jsonl');writeFileSync(path,'');
    const runtime=new CodexRuntime(null,{defaultCwd:directory,codexHome:directory,defaultSessionsRoot:directory,isShuttingDown:()=>false,onChildExit(){}}),internal=runtime as any,calls:any[]=[];
    internal.threadProviders.set('own-thread','openai');internal.threadProviders.set('foreign-thread','bifrost');internal.threadPaths.set('own-thread',path);
    internal.request=async()=>{throw new Error('No native/model requests expected')};
    internal.liveSessions.readChanges=(file:string,cursor:any)=>{calls.push({file,cursor});return {active:true,turn:{id:'turn',items:[]},incremental:true,cursor:{generation:'g',turnId:'turn',revision:10}}};
    try{
      const cursor={generation:'g',turnId:'turn',revision:9};
      const reply=await runtime.dispatchBrowserMessage({type:'rpc',id:1,method:'host/thread/live',params:{threadId:'own-thread',cursor}});
      expect(reply.type).toBe('rpc/result');expect(reply.result.cursor.revision).toBe(10);expect(calls).toEqual([{file:path,cursor}]);
      const foreign=await runtime.dispatchBrowserMessage({type:'rpc',id:2,method:'host/thread/live',params:{threadId:'foreign-thread',cursor}});
      expect(foreign.type).toBe('rpc/error');expect(calls).toHaveLength(1);
    }finally{runtime.dispose();rmSync(directory,{recursive:true,force:true})}
  });

  test("old or ambiguous edit requests never reach native revert", async () => {
    const runtime = threadActionRuntime(), calls: string[] = [];
    (runtime as any).request = async (method: string) => { calls.push(method); throw new Error('No native request expected') };
    for (const extra of [{}, { beforeUserMessageId: '' }, { beforeUserMessageId: 42 }]) {
      const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'thread/revert', params: { threadId: 'own-thread', beforeTurnId: 'turn', ...extra } });
      expect(reply.type).toBe('rpc/error');expect(reply.error).toContain('Reload the page');
    }
    expect(calls).toEqual([]);
  });

  test("edit validation rejects interjections, stale identities, missing history and active threads without reverting", async () => {
    for (const scenario of ['interjection', 'stale', 'missing', 'wrong-turn', 'output-first', 'active', 'unknown-status', 'read-failed']) {
      const runtime = threadActionRuntime(), calls: any[] = [];
      (runtime as any).request = async (method: string, params: any) => {
        calls.push({method,params});
        if (method === 'thread/read') return { thread: { id: 'own-thread', modelProvider: 'bifrost', status: { type: scenario === 'active' ? 'active' : scenario === 'unknown-status' ? 'unknown' : 'idle' } } };
        if (method === 'thread/items/list') {
          if (scenario === 'read-failed') throw new Error('History unavailable');
          return { data: scenario === 'missing' ? [] : [{ turnId: scenario === 'wrong-turn' ? 'another-turn' : 'turn', item: { id: scenario === 'stale' ? 'new-opening' : 'opening', type: scenario === 'output-first' ? 'agentMessage' : 'userMessage' } }] };
        }
        throw new Error('Destructive request must not be called');
      };
      const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'thread/revert', params: { threadId: 'own-thread', beforeTurnId: 'turn', beforeUserMessageId: scenario === 'interjection' ? 'steered-user' : 'opening' } });
      expect(reply.type, scenario).toBe('rpc/error');
      expect(calls.some(call => ['thread/revert','thread/resume','turn/start','turn/interrupt'].includes(call.method)), scenario).toBe(false);
      if (['active','unknown-status'].includes(scenario)) expect(calls.map(call => call.method)).toEqual(['thread/read']);
    }
  });

  test("editing an opening message verifies a bounded native page and forwards only native revert parameters", async () => {
    const runtime = threadActionRuntime(), calls: any[] = [];
    (runtime as any).request = async (method: string, params: any) => {
      calls.push({method,params});
      if (method === 'thread/read') return { thread: { id: 'own-thread', modelProvider: 'bifrost', status: { type: 'idle' } } };
      if (method === 'thread/items/list') return { data: [{ turnId: 'turn', item: { id: 'opening', type: 'userMessage', content: [{ type: 'text', text: 'Original question' }] } }], nextCursor: 'lots-more-items' };
      return {};
    };
    const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'thread/revert', params: { threadId: 'own-thread', beforeTurnId: 'turn', beforeUserMessageId: 'opening', ignored: true } });
    expect(reply.type).toBe('rpc/result');
    expect(calls).toEqual([
      { method: 'thread/read', params: { threadId: 'own-thread', includeTurns: false } },
      { method: 'thread/items/list', params: { threadId: 'own-thread', turnId: 'turn', limit: 1, sortDirection: 'asc' } },
      { method: 'thread/revert', params: { threadId: 'own-thread', beforeTurnId: 'turn' } },
    ]);
  });

  test("lists activity without opening, resuming, or reading conversation bodies", async () => {
    const runtime = threadActionRuntime(), internal = runtime as any, calls: string[] = [];
    internal.request = async (method: string, params: any) => {
      calls.push(method);expect(params.modelProviders).toEqual(['bifrost']);
      return { data: [
        { id: 'own-thread', modelProvider: 'bifrost', status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
        ...Array.from({ length: 200 }, (_, index) => ({ id: `idle-${index}`, modelProvider: 'bifrost', status: { type: 'idle' } })),
      ] };
    };
    const response = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'thread/list', params: { limit: 201 } });
    expect(response.type).toBe('rpc/result');expect(response.result.data[0].activity).toBe('waitingOnApproval');
    expect(response.result.data[200].activity).toBe('idle');expect(calls).toEqual(['thread/list']);
    calls.length = 0;
    internal.handleCodex({ method: 'thread/status/changed', params: { threadId: 'own-thread', status: { type: 'idle' } } });
    const overview = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 2, method: 'host/thread/activity', params: { threadIds: ['own-thread'] } });
    expect(overview.result).toEqual({ data: [{ id: 'own-thread', activity: 'idle' }] });expect(calls).toEqual([]);
  });

  test("activity batches reject foreign, unknown and oversized thread selections", async () => {
    const runtime = threadActionRuntime();
    (runtime as any).request = async () => { throw new Error('no native calls allowed') };
    for (const threadIds of [['other-thread'], ['unlisted-thread'], ['own-thread', 7], Array(201).fill('own-thread'), undefined]) {
      const reply = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 1, method: 'host/thread/activity', params: { threadIds } });
      expect(reply.type).toBe('rpc/error');expect(reply.error).toContain('Invalid activity thread ids');
    }
  });

  test("applies speed before queue start without requiring API approval metadata", async () => {
    const runtime=threadActionRuntime(),internal=runtime as any,calls:any[]=[];
    internal.request=async(method:string,params:any)=>{calls.push({method,params});return {turn:{id:'turn'}}};
    for(const serviceTier of ['fast',null]){
      calls.length=0;
      const result=await runtime.dispatchBrowserMessage({type:'rpc',id:1,method:'thread/queue/start',params:{threadId:'own-thread',queuedSubmissionId:'submission',serviceTier}});
      expect(result.type).toBe('rpc/result');
      expect(calls).toEqual([
        {method:'thread/settings/update',params:{threadId:'own-thread',serviceTier}},
        {method:'thread/queue/start',params:{threadId:'own-thread',queuedSubmissionId:'submission'}},
      ]);
    }
  });

  test("forwards a turn's speed selection unchanged and exposes the Fast feature gate", async () => {
    const runtime=threadActionRuntime(),internal=runtime as any,calls:any[]=[];
    internal.request=async(method:string,params:any)=>{calls.push({method,params});return method==='model/list'?{data:[]}:method==='config/read'?{config:{model_provider:'bifrost',features:{fast_mode:false}}}:{turn:{id:'turn'}}};
    await runtime.dispatchBrowserMessage({type:'rpc',id:1,method:'turn/start',params:{threadId:'own-thread',input:[],serviceTier:'fast'}});
    expect(calls[0].params.serviceTier).toBe('fast');
    internal.sendRaw=()=>{};await internal.initialize();
    const reply=await runtime.dispatchBrowserMessage({type:'rpc',id:2,method:'model/list',params:{}});
    expect(reply.result.fastModeEnabled).toBe(false);
  });

  test("strips approval routing metadata and treats an empty picker as human review", async () => {
    const router = new ApprovalModelRouter("https://gateway.invalid/v1", "http://localhost:8899");
    const runtime = new CodexRuntime("relay", { defaultCwd: "/tmp", codexHome: "/tmp", defaultSessionsRoot: "/tmp", isShuttingDown: () => false, onChildExit() {}, approvalModelRouter: router });
    const internal = runtime as any, calls: any[] = [];
    internal.threadProviders.set("own-thread", "openai");
    internal.request = async (method: string, params: any) => { calls.push({ method, params }); return { turn: { id: "turn" } }; };
    try {
      const start = (approvalModel: string | null) => runtime.dispatchBrowserMessage({ type: "rpc", id: 1, method: "turn/start", params: { threadId: "own-thread", approvalModel, approvalPolicy: "on-request", approvalsReviewer: "auto_review", input: [] } });
      expect((await start(null)).type).toBe("rpc/result");
      expect(calls[0].params).toEqual({ threadId: "own-thread", approvalPolicy: "on-request", approvalsReviewer: "user", input: [] });
      expect((await start("relay-a/codex-auto-review")).type).toBe("rpc/result");
      expect(calls[1].params.approvalsReviewer).toBe("auto_review");
      expect(calls[1].params).not.toHaveProperty("approvalModel");
      expect(router.get("own-thread")).toBe("relay-a/codex-auto-review");
    } finally { runtime.dispose(); }
  });

  test("applies the queue's reviewer settings before starting the next turn", async () => {
    const router = new ApprovalModelRouter("https://gateway.invalid/v1", "http://localhost:8899");
    const runtime = new CodexRuntime("relay", { defaultCwd: "/tmp", codexHome: "/tmp", defaultSessionsRoot: "/tmp", isShuttingDown: () => false, onChildExit() {}, approvalModelRouter: router });
    const internal = runtime as any, calls: any[] = [];
    internal.threadProviders.set("own-thread", "openai");
    internal.request = async (method: string, params: any) => { calls.push({ method, params }); return {}; };
    try {
      const response = await runtime.dispatchBrowserMessage({ type: "rpc", id: 1, method: "thread/queue/start", params: { threadId: "own-thread", queuedSubmissionId: "queued", approvalModel: null, approvalsReviewer: "user", approvalPolicy: "on-request", permissions: null } });
      expect(response.type).toBe("rpc/result");
      expect(calls).toEqual([
        { method: "thread/settings/update", params: { threadId: "own-thread", approvalsReviewer: "user", approvalPolicy: "on-request", permissions: null } },
        { method: "thread/queue/start", params: { threadId: "own-thread", queuedSubmissionId: "queued" } },
      ]);
    } finally { runtime.dispose(); }
  });

  test("rejects model routing on an unsupported runtime before sending anything", async () => {
    const runtime = threadActionRuntime();
    (runtime as any).request = async () => { throw new Error("request should not be sent"); };
    const response = await runtime.dispatchBrowserMessage({ type: "rpc", id: 1, method: "turn/start", params: { threadId: "own-thread", approvalModel: "reviewer" } });
    expect(response.type).toBe("rpc/error");
    expect(response.error).toContain("routing is unavailable");
  });

  test("passes validated rename and delete requests to app-server", async () => {
    const runtime = threadActionRuntime();
    const calls: Array<{ method: string; params: any }> = [];
    (runtime as any).request = async (method: string, params: any) => {
      calls.push({ method, params });
      return {};
    };

    expect(await runtime.dispatchBrowserMessage({ type: "rpc", id: 1, method: "thread/name/set", params: { threadId: "own-thread", name: "  Renamed chat  ", ignored: true } })).toMatchObject({ type: "rpc/result", id: 1 });
    expect(await runtime.dispatchBrowserMessage({ type: "rpc", id: 2, method: "thread/delete", params: { threadId: "own-thread" } })).toMatchObject({ type: "rpc/result", id: 2 });
    expect(calls).toEqual([
      { method: "thread/name/set", params: { threadId: "own-thread", name: "Renamed chat" } },
      { method: "thread/delete", params: { threadId: "own-thread" } },
    ]);
    expect((runtime as any).threadProviders.has("own-thread")).toBe(false);
  });

  test("rejects invalid names and threads owned by another provider", async () => {
    const runtime = threadActionRuntime();
    (runtime as any).request = async () => { throw new Error("request should not be sent"); };

    const emptyName = await runtime.dispatchBrowserMessage({ type: "rpc", id: 3, method: "thread/name/set", params: { threadId: "own-thread", name: "   " } });
    const crossProvider = await runtime.dispatchBrowserMessage({ type: "rpc", id: 4, method: "thread/delete", params: { threadId: "other-thread" } });
    expect(emptyName).toMatchObject({ type: "rpc/error", id: 3 });
    expect(emptyName.error).toContain("between 1 and 110 characters");
    expect(crossProvider).toMatchObject({ type: "rpc/error", id: 4 });
    expect(crossProvider.error).toContain("Thread not found");
  });

  test("replays an unanswered approval after the browser reconnects", async () => {
    const runtime = threadActionRuntime();
    const internal = runtime as any;
    const request = { id: 71, method: "item/commandExecution/requestApproval", params: { command: "pwd" } };
    internal.handleCodex(request);

    const replayed: any[] = [];
    runtime.replayPendingServerRequests(message => replayed.push(message));
    expect(replayed).toEqual([{ type: "codex/request", payload: request }]);

    const sent: any[] = [];
    internal.sendRaw = (message: any) => sent.push(message);
    expect(await runtime.dispatchBrowserMessage({ type: "codex/response", requestId: 71, result: { decision: "accept" } })).toEqual({ type: "ack" });
    expect(sent).toEqual([{ id: 71, result: { decision: "accept" } }]);
    const afterResponse: any[] = [];
    runtime.replayPendingServerRequests(message => afterResponse.push(message));
    expect(afterResponse).toEqual([]);

    internal.handleCodex({ ...request, id: 72 });
    internal.handleCodex({ method: "serverRequest/resolved", params: { threadId: "own-thread", requestId: 72 } });
    runtime.replayPendingServerRequests(message => afterResponse.push(message));
    expect(afterResponse).toEqual([]);
  });

  test("skips rollout scans for resume and read responses without turns", async () => {
    const runtime = threadActionRuntime();
    const internal = runtime as any;
    const path = "/tmp/sessions/large-rollout.jsonl";
    let scans = 0;
    internal.threadPaths.set("own-thread", path);
    internal.safeThreadPath = () => path;
    internal.liveSessions.readMetadata = () => { scans += 1; return { terminalTurns: [] }; };
    for (const turns of [undefined, []]) {
      internal.request = async () => ({ thread: { id: "own-thread", modelProvider: "bifrost", path, ...(turns ? { turns } : {}) } });
      for (const method of ["thread/resume", "thread/read"]) {
        const response = await runtime.dispatchBrowserMessage({ type: "rpc", id: 79, method, params: { threadId: "own-thread", ...(method === "thread/resume" ? { excludeTurns: true } : { includeTurns: false }) } });
        expect(response.type).toBe("rpc/result");
      }
    }
    internal.request = async () => ({ data: [], nextCursor: null });
    expect(await runtime.dispatchBrowserMessage({ type: "rpc", id: 79, method: "thread/turns/list", params: { threadId: "own-thread" } })).toMatchObject({ type: "rpc/result" });
    expect(scans).toBe(0);
  });

  test("restores terminal turn details already recorded in the Codex rollout", async () => {
    const sessionsRoot = mkdtempSync(join(tmpdir(), "codex-terminal-history-"));
    const path = join(sessionsRoot, "rollout.jsonl");
    const line = (payload: any) => JSON.stringify({ timestamp: "2026-09-09T12:00:00.000Z", type: "event_msg", payload }) + "\n";
    writeFileSync(path,
      line({ type: "task_started", turn_id: "failed-turn", started_at: 10 })
      + JSON.stringify({ type: 'turn_context', payload: { turn_id: 'failed-turn', model: 'historical-model-one' } }) + '\n'
      + line({ type: "task_complete", turn_id: "failed-turn", started_at: 10, completed_at: 13, duration_ms: 3000, error: { message: "Too many attempts.", codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } } } })
      + line({ type: "task_started", turn_id: "stopped-turn", started_at: 20 })
      + JSON.stringify({ type: 'turn_context', payload: { turn_id: 'stopped-turn', model: 'historical-model-two' } }) + '\n'
      + line({ type: "token_count", info: { last_token_usage: { total_tokens: 456, input_tokens: 400, output_tokens: 56 }, total_token_usage: { total_tokens: 9000 }, model_context_window: 1000 } })
      + line({ type: "turn_aborted", turn_id: "stopped-turn", started_at: 20, completed_at: 22, duration_ms: 2000, reason: "interrupted" }),
    );
    const runtime = new CodexRuntime("work", { defaultCwd: "/tmp", codexHome: "/tmp", defaultSessionsRoot: sessionsRoot, isShuttingDown: () => false, onChildExit: () => {} });
    const internal = runtime as any;
    internal.modelProvider = "bifrost";
    internal.request = async () => ({ thread: { id: "history-thread", modelProvider: "bifrost", path, turns: [{ id: "failed-turn", status: "completed", items: [] }, { id: "stopped-turn", items: [] }] } });
    try {
      const response = await runtime.dispatchBrowserMessage({ type: "rpc", id: 80, method: "thread/read", params: { threadId: "history-thread", includeTurns: true } });
      expect(response.result.thread.turns).toEqual([
        { id: "failed-turn", model: 'historical-model-one', status: "failed", items: [], durationMs: 3000, startedAt: 10, completedAt: 13, error: { message: "Too many attempts.", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } },
        { id: "stopped-turn", model: 'historical-model-two', items: [], status: "interrupted", durationMs: 2000, startedAt: 20, completedAt: 22 },
      ]);
      expect(response.result.contextUsage).toMatchObject({ tokenUsage: { last: { totalTokens: 456 }, total: { totalTokens: 9000 }, modelContextWindow: 1000 } });
      const live = await runtime.dispatchBrowserMessage({ type: 'rpc', id: 81, method: 'host/thread/live', params: { threadId: 'history-thread' } });
      expect(live.result).toMatchObject({ active: false, turn: null, contextUsage: { tokenUsage: { last: { totalTokens: 456 } } } });
    } finally { rmSync(sessionsRoot, { recursive: true, force: true }); }
  });
});
