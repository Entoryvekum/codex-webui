import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRuntime } from "../codex-runtime.js";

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
    internal.liveSessions.read = () => { scans += 1; return { terminalTurns: [] }; };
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
      + line({ type: "task_complete", turn_id: "failed-turn", started_at: 10, completed_at: 13, duration_ms: 3000, error: { message: "Too many attempts.", codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } } } })
      + line({ type: "task_started", turn_id: "stopped-turn", started_at: 20 })
      + line({ type: "turn_aborted", turn_id: "stopped-turn", started_at: 20, completed_at: 22, duration_ms: 2000, reason: "interrupted" }),
    );
    const runtime = new CodexRuntime("work", { defaultCwd: "/tmp", codexHome: "/tmp", defaultSessionsRoot: sessionsRoot, isShuttingDown: () => false, onChildExit: () => {} });
    const internal = runtime as any;
    internal.modelProvider = "bifrost";
    internal.request = async () => ({ thread: { id: "history-thread", modelProvider: "bifrost", path, turns: [{ id: "failed-turn", status: "completed", items: [] }, { id: "stopped-turn", items: [] }] } });
    try {
      const response = await runtime.dispatchBrowserMessage({ type: "rpc", id: 80, method: "thread/read", params: { threadId: "history-thread", includeTurns: true } });
      expect(response.result.thread.turns).toEqual([
        { id: "failed-turn", status: "failed", items: [], durationMs: 3000, startedAt: 10, completedAt: 13, error: { message: "Too many attempts.", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } },
        { id: "stopped-turn", items: [], status: "interrupted", durationMs: 2000, startedAt: 20, completedAt: 22 },
      ]);
    } finally { rmSync(sessionsRoot, { recursive: true, force: true }); }
  });
});
