import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { ApprovalModelRouter, prepareApprovalModelRouter } from "../approval-model-router.js";

// Local fixtures only: no real account, provider, or inference requests.
const routers: ApprovalModelRouter[] = [], seen: any[] = [];
const wss = new WebSocketServer({ noServer: true });
let upstream: Server, proxy: Server, origin: string, router: ApprovalModelRouter;
const mainHeaders = (thread: string, turn: string) => ({ "x-codex-turn-metadata": JSON.stringify({ session_id: thread, root_turn_id: turn }) });
const reviewHeaders = (thread: string, turn: string) => ({ ...mainHeaders(thread, turn), "x-openai-subagent": "guardian", "x-codex-parent-thread-id": thread });
const listen = async (server: Server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as any).port}`; };

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
    seen.push({ url: req.url, headers: req.headers, raw, body });
    if (req.url?.startsWith("/native/")) {
      if (req.headers["x-openai-subagent"] === "guardian") { res.writeHead(400); res.end('{"error":{"message":"Offline fixture stops before execution"}}'); return; }
      const names = body.tools?.map((tool: any) => tool.name) || [];
      const name = ["shell_command", "exec_command", "shell"].find(name => names.includes(name));
      if (!name) { res.writeHead(400); res.end("No fixture command tool"); return; }
      const args: any = { sandbox_permissions: "require_escalated", justification: "Offline routing fixture" };
      args[name === "exec_command" ? "cmd" : "command"] = name === "shell" ? ["printf", "fixture"] : "printf fixture";
      const item = { id: "fc_fixture", type: "function_call", call_id: "fixture", name, arguments: JSON.stringify(args) };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [type, value] of [
        ["response.created", { response: { id: "resp_fixture", status: "in_progress", output: [] } }],
        ["response.output_item.done", { output_index: 0, item }],
        ["response.completed", { response: { id: "resp_fixture", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
      ] as const) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
      res.end(); return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n"); setImmediate(() => res.end("data: last\n\n"));
  });
  upstream.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, client => {
    client.on("message", (data, binary) => client.send(data, { binary }));
  }));
  const target = await listen(upstream);
  proxy = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost"), selected = routers.find(item => item.matches(url));
    if (selected) await selected.forward(req, res, url); else { res.writeHead(404); res.end(); }
  });
  proxy.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://localhost"), selected = routers.find(item => item.matches(url));
    if (selected) selected.upgrade(req, socket, head, url); else socket.destroy();
  });
  origin = await listen(proxy);
  router = new ApprovalModelRouter(target + "/v1", origin); routers.push(router);
});

afterAll(async () => {
  for (const item of routers) item.dispose();
  wss.close();
  upstream?.closeAllConnections(); proxy?.closeAllConnections();
  await Promise.all([upstream && new Promise(resolve => upstream.close(resolve)), proxy && new Promise(resolve => proxy.close(resolve))]);
});

test("HTTP streams main requests unchanged and rewrites only the selected review", async () => {
  router.set("a", "relay-a/codex-auto-review");
  const raw = '{ "model": "main-model", "input": ["fixture input"] }';
  const response = await fetch(router.baseURL + "/responses?api-version=fixture", { method: "POST", headers: { ...mainHeaders("a", "one"), authorization: "Bearer fixture" }, body: raw });
  expect(await response.text()).toBe("data: first\n\ndata: last\n\n");
  expect(seen.at(-1).raw).toBe(raw); expect(seen.at(-1).url).toBe("/v1/responses?api-version=fixture");
  expect(seen.at(-1).headers.authorization).toBe("Bearer fixture");
  const review = await fetch(router.baseURL + "/responses", { method: "POST", headers: reviewHeaders("a", "one"), body: JSON.stringify({ model: "codex-auto-review", input: ["fixture review"] }) });
  await review.text(); expect(seen.at(-1).body).toEqual({ model: "relay-a/codex-auto-review", input: ["fixture review"] });
  const count = seen.length;
  const invalid = await fetch(router.baseURL + "/responses", { method: "POST", headers: reviewHeaders("a", "one"), body: "invalid JSON" });
  expect(invalid.status).toBe(400); expect(seen).toHaveLength(count);
  expect((await fetch(origin + "/internal/codex-model/wrong/v1/responses")).status).toBe(404);
});

test("WebSocket review messages use the same turn snapshot and binary frames pass through", async () => {
  router.set("ws", "ws-reviewer"); router.rewrite({ model: "main" }, mainHeaders("ws", "one"));
  const client = new WebSocket(router.baseURL.replace(/^http/, "ws") + "/responses", { headers: reviewHeaders("ws", "one") });
  try {
    await once(client, "open");
    const response = once(client, "message");
    client.send(JSON.stringify({ type: "response.create", model: "codex-auto-review", input: [] }));
    expect(JSON.parse(String((await response)[0])).model).toBe("ws-reviewer");
    const binary = once(client, "message"); client.send(Buffer.from([1, 2, 3]));
    const [data, isBinary] = await binary; expect(isBinary).toBe(true); expect(Buffer.from(data)).toEqual(Buffer.from([1, 2, 3]));
  } finally { client.terminate(); }
}, 10000);

test("native Codex Guardian reaches the selected model through the local adapter", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-approval-native-")), home = join(root, "home"), cwd = join(root, "work");
  mkdirSync(home); mkdirSync(cwd);
  const address = upstream.address() as any;
  writeFileSync(join(home, "config.toml"), `model = "gpt-5.5"\nmodel_provider = "fixture"\napproval_policy = "on-request"\napprovals_reviewer = "auto_review"\nsandbox_mode = "workspace-write"\ncheck_for_update_on_startup = false\n[model_providers.fixture]\nname = "Offline fixture"\nbase_url = "http://127.0.0.1:${address.port}/native/v1"\nenv_key = "FIXTURE_API_KEY"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
  const prepared = prepareApprovalModelRouter(home, origin, {})!; routers.push(prepared.router);
  const env: any = { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: home, FIXTURE_API_KEY: "fixture-not-a-real-key", RUST_LOG: "off" };
  const child = spawn("codex", ["app-server", "--stdio", ...prepared.args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (message: any) => void>(); let id = 0, buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8"); child.stderr.on("data", text => { stderr = (stderr + text).slice(-2000); });
  child.stdout.on("data", text => {
    buffer += text;
    for (;;) { const end = buffer.indexOf("\n"); if (end < 0) break; const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); try { const message = JSON.parse(line); pending.get(message.id)?.(message); } catch {} }
  });
  const send = (message: any) => child.stdin.write(JSON.stringify(message) + "\n");
  const rpc = (method: string, params: any) => new Promise<any>((resolve, reject) => {
    const requestId = ++id, timer = setTimeout(() => reject(new Error(`Fixture timeout: ${method}; ${stderr}`)), 5000);
    pending.set(requestId, message => { clearTimeout(timer); pending.delete(requestId); message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result); });
    send({ id: requestId, method, params });
  });
  try {
    await rpc("initialize", { clientInfo: { name: "offline-fixture", version: "1" }, capabilities: { experimentalApi: true } }); send({ method: "initialized" });
    const started = await rpc("thread/start", { cwd, model: "gpt-5.5", approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write", ephemeral: true });
    prepared.router.set(started.thread.id, "relay-fixture/codex-auto-review");
    await rpc("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "Offline approval routing fixture." }] });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !seen.some(item => item.url.startsWith("/native/") && item.body.model === "relay-fixture/codex-auto-review")) await new Promise(resolve => setTimeout(resolve, 10));
    expect(seen.some(item => item.url === "/native/v1/responses" && item.body.model === "gpt-5.5")).toBe(true);
    expect(seen.some(item => item.url === "/native/v1/responses" && item.body.model === "relay-fixture/codex-auto-review")).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit"); child.kill();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000); await exit; clearTimeout(timeout);
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
