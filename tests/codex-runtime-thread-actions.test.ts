import { describe, expect, test } from "bun:test";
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
});
