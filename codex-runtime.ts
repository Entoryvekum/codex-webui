import { relative, resolve } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ServerResponse } from "node:http";
import { WebSocket } from "ws";
import { codexAppServerArgs } from "./profile-routing.js";
import { ReviewDiffStore } from "./review-state.js";
import { unifiedDiffFromFileChanges } from "./public/codex-surfaces.js";
import { createBridgeError, rpcErrorPayload, THREAD_ACTIVE_WRITER, THREAD_INPUT_LOCKED_MESSAGE } from "./public/bridge-errors.js";
import { resolveSafeRegularFile, isAllowedBrowserRpcMethod } from "./server-security.js";
import { LiveSessionStore } from "./live-session-service.js";
import { SessionActivityReader } from "./session-activity-service.js";
import { createAccountIdentityLoader, resolveAccountIdentity, type AccountIdentity } from "./profile-service.js";
import { normalizeApprovalModel, type ApprovalModelRouter } from "./approval-model-router.js";
import { isTurnOpeningMessage, UNSAFE_MESSAGE_EDIT } from "./public/conversation/edit-policy.js";

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
};

const THREAD_INPUT_METHODS = new Set(['thread/resume', 'thread/revert', 'thread/queue/add', 'thread/queue/start', 'turn/start', 'turn/steer', 'turn/interrupt']);

type CodexRuntimeOptions = {
  defaultCwd: string;
  codexHome: string;
  defaultSessionsRoot: string;
  isShuttingDown: () => boolean;
  onChildExit: () => void;
  cleanup?: () => void;
  approvalModelRouter?: ApprovalModelRouter;
  codexArgs?: string[];
  isThreadCopying?: (threadId: string) => boolean;
};

export class CodexRuntime {
  readonly clients = new Set<WebSocket>();
  readonly sseClients = new Set<ServerResponse>();
  readonly reviewDiffs = new ReviewDiffStore();
  readonly accountLoader: { get: (refresh?: boolean) => Promise<AccountIdentity>; invalidate: () => void };
  connected = false;

  private readonly pending = new Map<number, PendingRequest>();
  private readonly pendingServerRequests = new Map<number, any>();
  private readonly liveSessions = new LiveSessionStore();
  private readonly threadPaths = new Map<string, string>();
  private readonly threadProviders = new Map<string, string>();
  private readonly threadStatuses = new Map<string, any>();
  private readonly sessionActivity = new SessionActivityReader();
  private codexSessionsRoot: string;
  private modelProvider = "openai";
  private fastModeEnabled = true;
  private seq = 1;
  private codex: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private initializing: Promise<void> | null = null;

  constructor(readonly profile: string | null, private readonly options: CodexRuntimeOptions) {
    this.codexSessionsRoot = options.defaultSessionsRoot;
    this.accountLoader = createAccountIdentityLoader(async (refresh) => {
      const account = await this.request("account/read", { refreshToken: refresh });
      return resolveAccountIdentity(account);
    });
  }

  get hasProcess() {
    return Boolean(this.codex && this.codex.exitCode === null);
  }

  get approvalModelRouting() { return Boolean(this.options.approvalModelRouter); }

  start() {
    if (this.options.isShuttingDown() || this.hasProcess) return;
    const child = spawn("codex", [...codexAppServerArgs(), ...(this.options.codexArgs || [])], {
      cwd: this.options.defaultCwd,
      env: { ...process.env, CODEX_HOME: this.options.codexHome },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.codex = child;
    this.connected = false;
    this.stdoutBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      this.stdoutBuffer += chunk;
      for (;;) {
        const pos = this.stdoutBuffer.indexOf("\n");
        if (pos < 0) break;
        const line = this.stdoutBuffer.slice(0, pos).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(pos + 1);
        if (!line) continue;
        try { this.handleCodex(JSON.parse(line)); }
        catch (error) { console.error(`${this.logPrefix()} invalid app-server JSON:`, line, error); }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", data => console.error(`${this.logPrefix()} app-server:`, String(data).trimEnd()));
    child.on("error", error => console.error(`${this.logPrefix()} failed to start:`, error));
    child.on("exit", (code, signal) => {
      this.connected = false;
      this.accountLoader.invalidate();
      this.reviewDiffs.clear();
      this.broadcast({ type: "bridge/status", status: "disconnected", code, signal, profile: this.profile });
      for (const item of this.pending.values()) item.reject(new Error("Codex app-server exited"));
      this.pending.clear();
      this.pendingServerRequests.clear();
      this.threadStatuses.clear();
      if (this.codex === child) this.codex = null;
      if (this.options.isShuttingDown()) {
        this.dispose();
        this.options.onChildExit();
      }
      else this.restartTimer = setTimeout(() => this.start(), 1000);
    });
    this.initializing = this.initialize();
    this.initializing.catch(error => {
      console.error(`${this.logPrefix()} initialize failed`, error);
      this.terminate();
    });
  }

  terminate(signal: NodeJS.Signals = "SIGTERM") {
    const child = this.codex;
    if (!child || child.exitCode !== null) return;
    if (process.platform !== "win32" && child.pid) {
      try { process.kill(-child.pid, signal); return; }
      catch { /* Fall back to terminating the wrapper process. */ }
    }
    child.kill(signal);
  }

  shutdown() {
    this.connected = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    for (const item of this.pending.values()) item.reject(new Error("Codex WebUI is shutting down"));
    this.pending.clear();
    this.pendingServerRequests.clear();
    for (const client of this.clients) client.terminate();
    this.clients.clear();
    for (const client of this.sseClients) client.end();
    this.sseClients.clear();
    const hadProcess = this.hasProcess;
    this.terminate();
    if (!hadProcess) this.dispose();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.options.approvalModelRouter?.dispose();
    this.options.cleanup?.();
  }

  sendRaw(message: any) {
    if (this.options.isShuttingDown()) throw new Error("Codex WebUI is shutting down");
    this.start();
    this.codex!.stdin.write(JSON.stringify(message) + "\n");
  }

  request(method: string, params: any = {}) {
    const id = this.seq++;
    return new Promise<any>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex request timed out: ${method}`));
      }, method === "thread/read" && params.includeTurns === true ? 90_000 : 60_000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolvePromise(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try { this.sendRaw({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  broadcast(data: any) {
    const text = JSON.stringify(data);
    for (const client of this.clients) if (client.readyState === WebSocket.OPEN) client.send(text);
    for (const client of this.sseClients) if (!client.writableEnded) client.write(`data: ${text}\n\n`);
  }

  replayPendingServerRequests(send: (message: any) => void) {
    for (const request of this.pendingServerRequests.values()) send({ type: "codex/request", payload: request });
  }

  async dispatchBrowserMessage(message: any) {
    const id = message?.id;
    if (message?.type === "rpc") {
      try {
        if (!isAllowedBrowserRpcMethod(message.method)) throw new Error("RPC method is not available to browser clients");
        const method = message.method;
        let params = message.params || {};
        if (this.options.isThreadCopying?.(params.threadId) &&
          (THREAD_INPUT_METHODS.has(method) || ['thread/fork', 'thread/name/set', 'thread/delete'].includes(method))) {
          throw new Error('This chat is being copied. Try again when it finishes.');
        }
        const hasApprovalModel = Object.hasOwn(params, "approvalModel");
        const approvalModel = hasApprovalModel ? normalizeApprovalModel(params.approvalModel) : null;
        if (hasApprovalModel) {
          if (!["thread/start", "thread/resume", "turn/start", "thread/queue/start"].includes(method)) throw new Error("Approval model is not supported for this request");
          if (approvalModel && !this.options.approvalModelRouter) throw new Error("Approval model routing is unavailable for this provider");
          const { approvalModel: _model, ...nativeParams } = params;
          params = nativeParams;
          // An empty picker explicitly means human review, including clients
          // that accidentally keep the auto_review reviewer on their request.
          if (!approvalModel && params.approvalsReviewer === "auto_review") params.approvalsReviewer = "user";
        }
        if (method === "thread/list") params = { ...params, modelProviders: [this.modelProvider] };
        if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") params = { ...params, modelProvider: this.modelProvider };
        if (["thread/resume", "thread/fork", "thread/revert", "thread/name/set", "thread/delete", "thread/queue/add", "thread/queue/list", "thread/queue/start", "thread/turns/list", "turn/start", "turn/steer", "turn/interrupt", "host/thread/live"].includes(method)) {
          await this.assertThreadProvider(params.threadId);
        }
        if (THREAD_INPUT_METHODS.has(method) && (await this.readThreadInputStatus(params.threadId, true)).locked) {
          throw createBridgeError(THREAD_INPUT_LOCKED_MESSAGE, THREAD_ACTIVE_WRITER);
        }
        if (method === "thread/revert") params = await this.validateMessageEdit(params);
        if (method === "thread/name/set") {
          const name = typeof params.name === "string" ? params.name.trim() : "";
          if (!name || name.length > 110) throw new Error("Thread name must be between 1 and 110 characters");
          params = { threadId: params.threadId, name };
        }
        if (method === "thread/queue/start" && (hasApprovalModel || Object.hasOwn(params, "serviceTier"))) {
          params = {...params};
          const settings: any = { threadId: params.threadId };
          for (const key of ["approvalPolicy", "approvalsReviewer", "sandboxPolicy", "permissions", "serviceTier"]) {
            if (Object.hasOwn(params, key)) { settings[key] = params[key]; delete params[key]; }
          }
          if (Object.keys(settings).length > 1) await this.request("thread/settings/update", settings);
        }
        if (method === "turn/start" || method === "thread/queue/start") {
          this.options.approvalModelRouter?.set(params.threadId, approvalModel);
        }
        const result = method === "host/thread/activity"
          ? await this.readThreadActivities(params.threadIds, params.resolveUnlisted === true)
          : message.method === "host/thread/live"
          ? await this.readLiveThread(params.threadId, params.cursor)
          : await this.request(message.method, params);
        if (method === "thread/delete") {
          this.options.approvalModelRouter?.forget(params.threadId);
          this.threadPaths.delete(params.threadId);
          this.threadProviders.delete(params.threadId);
          this.threadStatuses.delete(params.threadId);
        }
        if (["thread/list", "thread/read", "thread/start", "thread/resume", "thread/fork", "thread/revert"].includes(method)) this.assertResultProvider(result);
        this.recordThreadPathsFromRpc(result);
        if (method === "thread/list" && Array.isArray(result.data)) {
          for (let start = 0; start < result.data.length; start += 200) {
            const page = result.data.slice(start, start + 200);
            const overview = await this.readThreadActivities(page.map((thread: any) => thread.id));
            const activities = new Map(overview.data.map((entry: any) => [entry.id, entry.activity]));
            for (const thread of page) thread.activity = activities.get(thread.id) || 'unknown';
          }
        }
        if (["thread/read", "thread/resume", "thread/turns/list"].includes(method)) await this.restoreRolloutMetadata(params, result);
        if (["thread/read", "thread/resume", "thread/turns/list", "thread/revert"].includes(method)) result.inputStatus = await this.readThreadInputStatus(result?.thread?.id || params.threadId);
        this.recordReviewDiffsFromRpc(message.method, params, result);
        return { type: "rpc/result", id, result: method === "model/list" ? {...result, fastModeEnabled: this.fastModeEnabled} : result };
      } catch (error) {
        return rpcErrorPayload(id, error);
      }
    }
    if (message?.type === "codex/response") {
      if (!Number.isSafeInteger(message.requestId)) throw new Error("Invalid Codex request id");
      if (!this.pendingServerRequests.has(message.requestId)) throw new Error("Codex request is no longer pending");
      this.sendRaw({ id: message.requestId, result: message.result });
      this.pendingServerRequests.delete(message.requestId);
      return { type: "ack" };
    }
    if (message?.type === "codex/error") {
      if (!Number.isSafeInteger(message.requestId)) throw new Error("Invalid Codex request id");
      if (!this.pendingServerRequests.has(message.requestId)) throw new Error("Codex request is no longer pending");
      this.sendRaw({ id: message.requestId, error: message.error });
      this.pendingServerRequests.delete(message.requestId);
      return { type: "ack" };
    }
    if (message?.type === "ping") return { type: "pong" };
    throw new Error("Unsupported browser bridge message");
  }

  async handleClient(client: WebSocket, message: any) {
    try { client.send(JSON.stringify(await this.dispatchBrowserMessage(message))); }
    catch (error) { client.send(JSON.stringify(rpcErrorPayload(message?.id, error))); }
  }

  async readyForProfileCopy() {
    this.start();
    await this.initializing;
    if (!this.connected) throw new Error("Codex is not connected");
  }

  async inspectProfileCopy(threadId: string) {
    const metadata = await this.request("thread/read", { threadId, includeTurns: false });
    this.assertResultProvider(metadata);
    const thread = metadata.thread;
    if (thread?.id !== threadId || !["idle", "notLoaded"].includes(thread.status?.type)) {
      throw new Error("Only idle chats can be copied to another profile.");
    }
    this.recordThreadPathsFromRpc(metadata);
    const ownership = await this.readThreadInputStatus(threadId, true);
    if (ownership.locked === true) {
      // Copying is read-only for the source. An idle CLI may keep its writer
      // open; require verified execution activity rather than taking ownership.
      const activity = await this.readThreadActivities([threadId]);
      if (activity.data[0]?.activity !== 'idle')
        throw createBridgeError(THREAD_INPUT_LOCKED_MESSAGE, THREAD_ACTIVE_WRITER);
    } else if (ownership.locked !== false)
      throw new Error("Could not verify that this chat is idle. Try again.");
    if (
      [...this.pendingServerRequests.values()].some(
        (request) => request.params?.threadId === threadId,
      )
    ) {
      throw new Error("Only idle chats can be copied to another profile.");
    }
    const queue = await this.request("thread/queue/list", { threadId, limit: 1 });
    if (!Array.isArray(queue.data) || queue.data.length || queue.nextCursor) {
      throw new Error("Send or remove queued messages before copying this chat.");
    }
    const page = await this.request("thread/turns/list", {
      threadId,
      limit: 1,
      sortDirection: "desc",
    });
    const last = page.data?.[0];
    if (
      !Array.isArray(page.data) ||
      (last && (!last.id || !["completed", "failed", "interrupted"].includes(last.status)))
    ) {
      throw new Error("Only idle chats can be copied to another profile.");
    }
    if (typeof thread.model !== "string" || !thread.model)
      throw new Error("Could not determine the model used by this chat.");
    return { thread, lastTurnId: last?.id };
  }

  async forkProfileCopy(source: { thread: any; lastTurnId?: string }) {
    const result = await this.request("thread/fork", {
      threadId: source.thread.id,
      modelProvider: this.modelProvider,
      model: source.thread.model,
      ...(source.thread.cwd ? { cwd: source.thread.cwd } : {}),
      ...(source.lastTurnId ? { lastTurnId: source.lastTurnId } : {}),
      ...(source.thread.reasoningEffort
        ? { config: { model_reasoning_effort: source.thread.reasoningEffort } }
        : {}),
      excludeTurns: true,
      deferGoalContinuation: true,
    });
    this.assertResultProvider(result);
    if (!result.thread?.id || result.thread.id === source.thread.id)
      throw new Error("Codex did not create a separate chat copy.");
    if (result.model !== source.thread.model)
      throw new Error("Codex did not preserve the original model ID.");
    this.recordThreadPathsFromRpc(result);
    if (source.thread.name && result.thread.name !== source.thread.name) {
      try {
        await this.request("thread/name/set", {
          threadId: result.thread.id,
          name: source.thread.name,
        });
        result.thread.name = source.thread.name;
      } catch {
        result.warning = "Chat copied, but its name could not be preserved.";
      }
    }
    return result;
  }

  private async validateMessageEdit(params: any) {
    const { threadId, beforeTurnId, beforeUserMessageId } = params;
    // Old tabs only identify a turn, which cannot distinguish its opening
    // input from an interjection. Never pass that ambiguous revert through.
    if (typeof beforeTurnId !== "string" || !beforeTurnId || typeof beforeUserMessageId !== "string" || !beforeUserMessageId) {
      throw new Error("Reload the page before editing this message.");
    }
    const metadata = await this.request("thread/read", { threadId, includeTurns: false });
    this.assertResultProvider(metadata);
    if (!["idle", "notLoaded"].includes(metadata.thread?.status?.type)) {
      throw new Error("Cannot edit messages while this conversation is running.");
    }
    // Ask native history for just the first item in the exact visible turn;
    // this stays bounded even for very long conversations and stale pages.
    const page = await this.request("thread/items/list", { threadId, turnId: beforeTurnId, limit: 1, sortDirection: "asc" });
    const first = page.data?.[0];
    if (first?.turnId !== beforeTurnId || !isTurnOpeningMessage({ items: [first?.item] }, beforeUserMessageId)) {
      throw new Error(UNSAFE_MESSAGE_EDIT);
    }
    return { threadId, beforeTurnId };
  }

  private logPrefix() {
    return this.profile ? `[codex-webui:${this.profile}]` : "[codex-webui]";
  }

  private async initialize() {
    const result = await this.request("initialize", {
      clientInfo: { name: "codex-webui", title: "Codex WebUI", version: "0.2.0" },
      capabilities: { experimentalApi: true },
    });
    this.sendRaw({ method: "initialized", params: {} });
    if (typeof result?.codexHome === "string") this.codexSessionsRoot = resolve(result.codexHome, "sessions");
    const config = await this.request("config/read", { includeLayers: false, cwd: this.options.defaultCwd });
    this.fastModeEnabled = config?.config?.features?.fast_mode !== false;
    if (typeof config?.config?.model_provider === "string" && config.config.model_provider) this.modelProvider = config.config.model_provider;
    this.connected = true;
    this.broadcast({ type: "bridge/status", status: "connected", info: result, profile: this.profile });
  }

  private handleCodex(message: any) {
    if (message.id !== undefined && ("result" in message || "error" in message)) {
      const item = this.pending.get(Number(message.id));
      if (item) {
        this.pending.delete(Number(message.id));
        if (message.error) item.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else item.resolve(message.result);
        return;
      }
    }
    if (message.id !== undefined && message.method) {
      this.pendingServerRequests.set(Number(message.id), message);
      this.broadcast({ type: "codex/request", payload: message });
      return;
    }
    if (!message.method) return;
    if (message.method === "account/updated") this.accountLoader.invalidate();
    if (message.method === "serverRequest/resolved") this.pendingServerRequests.delete(Number(message.params?.requestId));
    if (message.method === "thread/status/changed") this.threadStatuses.set(message.params?.threadId, message.params?.status);
    if (message.method === "thread/deleted" && typeof message.params?.threadId === "string") {
      this.threadPaths.delete(message.params.threadId);
      this.threadProviders.delete(message.params.threadId);
      this.threadStatuses.delete(message.params.threadId);
    }
    if (message.method === "turn/diff/updated") this.reviewDiffs.record(message.params || {});
    if (message.method === "item/fileChange/patchUpdated") this.recordFileChangeDiff(message.params || {});
    if (message.method === "item/completed" && message.params?.item?.type === "fileChange") {
      this.recordFileChangeDiff({ ...message.params, changes: message.params.item.changes });
    }
    this.broadcast({ type: "codex/notification", payload: message });
  }

  private recordFileChangeDiff({ threadId, turnId, changes }: any) {
    const diff = unifiedDiffFromFileChanges(Array.isArray(changes) ? changes : []);
    if (diff) this.reviewDiffs.record({ threadId, turnId, diff });
  }

  private recordReviewDiffsFromRpc(method: string, params: any, result: any) {
    if (!["thread/read", "thread/resume", "thread/turns/list"].includes(method)) return;
    const threadId = result?.thread?.id || params?.threadId;
    const turns = result?.thread?.turns || result?.data || [];
    if (typeof threadId !== "string" || !Array.isArray(turns)) return;
    for (const turn of turns) {
      const changes = (turn?.items || []).flatMap((item: any) => item?.type === "fileChange" && Array.isArray(item.changes) ? item.changes : []);
      const diff = unifiedDiffFromFileChanges(changes);
      if (typeof turn?.id === "string" && diff) this.reviewDiffs.record({ threadId, turnId: turn.id, diff });
    }
  }

  private recordThreadPathsFromRpc(result: any) {
    const threads = [result?.thread, ...(Array.isArray(result?.data) ? result.data : [])].filter(Boolean);
    for (const thread of threads) {
      if (typeof thread?.id === "string" && typeof thread?.path === "string") this.threadPaths.set(thread.id, thread.path);
      if (typeof thread?.id === "string" && typeof thread?.modelProvider === "string") this.threadProviders.set(thread.id, thread.modelProvider);
      if (typeof thread?.id === "string" && thread.status) this.threadStatuses.set(thread.id, thread.status);
    }
  }

  private assertResultProvider(result: any) {
    const threads = [result?.thread, ...(Array.isArray(result?.data) ? result.data : [])].filter(Boolean);
    if (threads.some(thread => thread?.modelProvider !== this.modelProvider)) throw new Error("Thread not found");
  }

  private async assertThreadProvider(threadId: unknown) {
    if (typeof threadId !== "string" || !threadId) throw new Error("Invalid thread id");
    const known = this.threadProviders.get(threadId);
    if (known) {
      if (known !== this.modelProvider) throw new Error("Thread not found");
      return;
    }
    const result = await this.request("thread/read", { threadId, includeTurns: false });
    this.assertResultProvider(result);
    this.recordThreadPathsFromRpc(result);
  }

  private async readLiveThread(threadId: unknown, cursor?: any) {
    if (typeof threadId !== "string" || !threadId) throw new Error("Invalid thread id");
    let path = this.threadPaths.get(threadId);
    if (!path) {
      const result = await this.request("thread/read", { threadId, includeTurns: false });
      this.recordThreadPathsFromRpc(result);
      path = this.threadPaths.get(threadId);
    }
    if (!path) return { active: false, turn: null, lastEventAt: null };
    const safePath = this.safeThreadPath(path);
    if (!safePath) throw new Error("Thread rollout is outside the Codex sessions directory");
    if (cursor !== undefined) return this.liveSessions.readChanges(safePath, cursor);
    const { active, turn, lastEventAt, contextUsage } = this.liveSessions.read(safePath);
    return { active, turn, lastEventAt, contextUsage };
  }

  private async readThreadActivities(threadIds: unknown, resolveUnlisted = false) {
    if (!Array.isArray(threadIds) || threadIds.length > 200 || threadIds.some(id => typeof id !== 'string' || !id || !resolveUnlisted && this.threadProviders.get(id) !== this.modelProvider)) throw new Error('Invalid activity thread ids');
    if (resolveUnlisted) {
      // Side agents need not appear in the sidebar's paginated thread list.
      // Resolve metadata only; never resume them or read their conversation.
      for (const id of new Set(threadIds)) {
        if (this.threadProviders.has(id)) continue;
        try { await this.assertThreadProvider(id) } catch { /* Missing/foreign children stay unknown. */ }
      }
    }
    const threads = [...new Set(threadIds)].map(id => {
      let path: string | null = null;
      const scoped = this.threadProviders.get(id) === this.modelProvider;
      try { const known = scoped && this.threadPaths.get(id); if (known) path = this.safeThreadPath(known) } catch { /* Show an unknown status for an inaccessible rollout. */ }
      return { id, path, status: scoped ? this.threadStatuses.get(id) : undefined };
    });
    return { data: await this.sessionActivity.read(threads) };
  }

  private async readThreadInputStatus(threadId: string, refresh = false) {
    const status = this.threadStatuses.get(threadId)?.type;
    // A loaded thread belongs to this runtime. For an unloaded one, the writer
    // may be an idle CLI: ownership, not current execution activity, locks input.
    if (['active', 'idle'].includes(status)) return { threadId, locked: false };
    const known = this.threadPaths.get(threadId);
    if (status !== 'notLoaded' || !known) return { threadId, locked: null };
    let path: string | null;
    try { path = this.safeThreadPath(known) }
    catch { return { threadId, locked: null } }
    if (!path) return { threadId, locked: null };
    const snapshot = await this.sessionActivity.owners({ refresh });
    return { threadId, locked: snapshot.owners.has(path) ? true : snapshot.complete ? false : null };
  }

  private safeThreadPath(path: string) {
    const child = relative(this.codexSessionsRoot, resolve(path));
    return child && !child.startsWith("..") ? resolveSafeRegularFile(this.codexSessionsRoot, child) : null;
  }

  private async restoreRolloutMetadata(params: any, result: any) {
    const threadId = result?.thread?.id || params?.threadId;
    const turns = result?.thread?.turns || result?.data || [];
    const path = typeof threadId === "string" ? this.threadPaths.get(threadId) : null;
    if (!path || !Array.isArray(turns) || !turns.length) return;
    const safePath = this.safeThreadPath(path);
    if (!safePath) return;
    const live = this.liveSessions.readMetadata(safePath);
    result.contextUsage = live.contextUsage;
    const completions = new Map(live.terminalTurns.map((turn: any) => [turn.id, turn]));
    for (const turn of turns) {
      const completion = completions.get(turn?.id);
      if (completion) Object.assign(turn, completion);
      if (live.turnModels?.[turn?.id]) turn.model = live.turnModels[turn.id];
    }
    // An unloaded app-server can infer "interrupted" for another CLI's live
    // turn. Correct only that projection, with both matching rollout identity
    // and current process ownership. An old unfinished log alone is not proof.
    if (!live.active || this.threadStatuses.get(threadId)?.type !== 'notLoaded' || completions.has(live.turnId)) return;
    const candidate = turns.find(turn => turn?.id === live.turnId && turn.status === 'interrupted' && turn.completedAt == null && !turn.error && !turn.failure);
    if (!candidate) return;
    const [activity] = await this.sessionActivity.read([{ id: threadId, path: safePath, status: { type: 'notLoaded' } }]);
    if (['running', 'waitingOnApproval', 'waitingOnUserInput'].includes(activity?.activity)) candidate.status = 'inProgress';
  }
}
