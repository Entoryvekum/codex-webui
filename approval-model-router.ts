import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";

const MAX_REVIEW_BYTES = 16 * 1024 * 1024;
const HOP_HEADERS = ["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-authorization", "proxy-authenticate", "te", "trailer"];

export function normalizeApprovalModel(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 512 || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("Invalid approval model");
  }
  return value.trim();
}

function forwardingHeaders(headers: IncomingMessage["headers"]) {
  const result = { ...headers };
  for (const name of [...HOP_HEADERS, ...String(headers.connection || "").toLowerCase().split(/\s*,\s*/)]) delete result[name];
  return result;
}

function metadata(value: unknown): Record<string, any> {
  if (typeof value !== "string") return {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

/** An in-memory adapter for the native Guardian, scoped to one provider runtime.
 * Main requests and response streams pass through unchanged. Only authenticated
 * Guardian requests with an explicit parent-thread selection have their model
 * replaced. Credentials and transcripts are neither stored nor logged here.
 */
export class ApprovalModelRouter {
  readonly prefix = `/internal/codex-model/${randomBytes(32).toString("hex")}`;
  readonly upstream: URL;
  readonly baseURL: string;
  private readonly selections = new Map<string, string | null>();
  private readonly turns = new Map<string, string | null>();
  private readonly sockets = new Set<WebSocket>();
  private readonly wss = new WebSocketServer({ noServer: true });

  constructor(upstream: string, localOrigin: string) {
    this.upstream = new URL(upstream);
    if (!["http:", "https:"].includes(this.upstream.protocol) || this.upstream.username || this.upstream.password || this.upstream.hash) {
      throw new Error("Unsupported approval model provider URL");
    }
    // Preserve provider paths and query parameters, including Azure API versions.
    this.baseURL = `${localOrigin}${this.prefix}${this.upstream.pathname}${this.upstream.search}`;
  }

  matches(url: URL) { return url.pathname.startsWith(`${this.prefix}/`) || url.pathname === this.prefix; }
  get(threadId: string) { return this.selections.get(threadId) || null; }
  set(threadId: string, model: string | null) { this.selections.set(threadId, model); }
  forget(threadId: string) {
    this.selections.delete(threadId);
    for (const key of this.turns.keys()) if (key.startsWith(`${threadId}:`)) this.turns.delete(key);
  }

  private destination(url: URL) {
    if (!this.matches(url)) throw new Error("Unknown model route");
    const target = new URL(this.upstream.href);
    // Never resolve a client URL against the upstream: //host paths must not
    // change the fixed provider origin or receive its credentials.
    target.pathname = url.pathname.slice(this.prefix.length) || "/";
    target.search = url.search;
    return target;
  }

  private selection(headers: IncomingMessage["headers"], payload?: any) {
    const meta = metadata(payload?.client_metadata?.["x-codex-turn-metadata"] || headers["x-codex-turn-metadata"]);
    const guardian = headers["x-openai-subagent"] === "guardian" || payload?.client_metadata?.["x-openai-subagent"] === "guardian" || meta.subagent_kind === "guardian";
    const root = meta.session_id, turn = meta.root_turn_id;
    const key = typeof root === "string" && typeof turn === "string" ? `${root}:${turn}` : null;
    if (!guardian) {
      // Capture once when the main request starts. Retries, nested agents and
      // late reviews keep that turn's choice even after another turn starts.
      if (key && this.selections.has(root) && !this.turns.has(key)) {
        this.turns.set(key, this.get(root));
        if (this.turns.size > 4096) this.turns.delete(this.turns.keys().next().value!);
      }
      return null;
    }
    if (key && this.turns.has(key)) return this.turns.get(key) || null;
    const parent = headers["x-codex-parent-thread-id"] || payload?.client_metadata?.["x-codex-parent-thread-id"] || meta.parent_thread_id;
    if (key && (this.get(root) || (typeof parent === "string" && this.get(parent)))) throw new Error("Approval turn route is unavailable");
    return typeof parent === "string" ? this.get(parent) : null;
  }

  rewrite(payload: any, headers: IncomingMessage["headers"]) {
    const model = this.selection(headers, payload);
    if (!model) return payload;
    const request = payload?.type === "response.create" && payload.response ? payload.response : payload;
    if (!request || typeof request.model !== "string") throw new Error("Approval request has no model");
    const rewritten = { ...request, model };
    return request === payload ? rewritten : { ...payload, response: rewritten };
  }

  async forward(req: IncomingMessage, res: ServerResponse, url: URL) {
    let body: Buffer | undefined;
    try {
      if (req.method === "POST" && this.selection(req.headers)) {
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const chunk of req) {
          const buffer = Buffer.from(chunk); bytes += buffer.length;
          if (bytes > MAX_REVIEW_BYTES) throw new Error("Approval request is too large");
          chunks.push(buffer);
        }
        body = Buffer.from(JSON.stringify(this.rewrite(JSON.parse(Buffer.concat(chunks).toString("utf8")), req.headers)));
      }
      const target = this.destination(url), headers = forwardingHeaders(req.headers);
      if (body) { delete headers["content-encoding"]; headers["content-length"] = String(body.length); }
      const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method: req.method, headers }, response => {
        res.writeHead(response.statusCode || 502, forwardingHeaders(response.headers));
        response.on("error", () => res.destroy());
        response.pipe(res);
      });
      const fail = () => {
        if (res.headersSent) res.destroy();
        else { res.writeHead(502, { "content-type": "application/json" }); res.end('{"error":{"message":"Model provider connection failed"}}'); }
      };
      upstream.on("error", fail);
      req.on("aborted", () => upstream.destroy());
      req.on("error", () => upstream.destroy());
      res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
      if (body) upstream.end(body); else req.pipe(upstream);
    } catch {
      if (res.headersSent) res.destroy();
      else { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":{"message":"Invalid approval model request"}}'); }
    }
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    const target = this.destination(url);
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    const headers = forwardingHeaders(req.headers);
    for (const name of Object.keys(headers)) if (name.startsWith("sec-websocket-")) delete headers[name];
    const remote = new WebSocket(target, { headers, handshakeTimeout: 10_000 });
    this.sockets.add(remote);
    remote.once("close", () => this.sockets.delete(remote));
    remote.once("open", () => this.wss.handleUpgrade(req, socket, head, client => {
      this.sockets.add(client);
      // ws can receive a frame immediately after the upstream handshake.
      remote.on("message", (data, binary) => { if (client.readyState === WebSocket.OPEN) client.send(data, { binary }); });
      client.on("message", (data: RawData, binary) => {
        if (remote.readyState !== WebSocket.OPEN) return;
        try {
          const message = binary ? data : JSON.stringify(this.rewrite(JSON.parse(String(data)), req.headers));
          remote.send(message, { binary });
        } catch { client.close(1008, "Invalid approval model request"); remote.close(); }
      });
      client.on("error", () => remote.terminate());
      client.once("close", () => { this.sockets.delete(client); remote.close(); });
      remote.once("close", () => client.close());
      remote.on("error", () => client.close(1011, "Model provider connection failed"));
    }));
    remote.on("error", () => socket.destroy());
    socket.once("close", () => remote.terminate());
  }

  dispose() {
    this.selections.clear(); this.turns.clear();
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear(); this.wss.close();
  }
}

export function prepareApprovalModelRouter(codexHome: string, localOrigin: string, env = process.env) {
  let config: any;
  try { config = Bun.TOML.parse(readFileSync(join(codexHome, "config.toml"), "utf8")); }
  catch { config = {}; }
  const provider = config.model_provider || "openai", definition = config.model_providers?.[provider];
  let upstream: string, key: string;
  if (provider === "openai") {
    // A base-URL override must never change subscription authentication/routing.
    let apiKey = false;
    try {
      const auth = JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8"));
      if (auth.auth_mode === "chatgpt" || auth.tokens) return null;
      apiKey = auth.auth_mode === "apikey" || Boolean(auth.OPENAI_API_KEY);
    } catch { /* Credentials can live in the environment. */ }
    if (!apiKey) return null;
    upstream = config.openai_base_url || env.OPENAI_BASE_URL || "https://api.openai.com/v1";
    key = "openai_base_url";
  } else {
    if (!definition?.base_url || definition.requires_openai_auth === true || definition.aws) return null;
    upstream = definition.base_url;
    key = "model_providers";
  }
  const router = new ApprovalModelRouter(upstream, localOrigin);
  // Codex splits dotted override keys literally, so a quoted provider segment
  // becomes a different provider. An inline TOML table preserves opaque IDs.
  const value = provider === "openai" ? JSON.stringify(router.baseURL) : `{${JSON.stringify(provider)} = {base_url = ${JSON.stringify(router.baseURL)}}}`;
  return { router, args: ["-c", `${key}=${value}`] };
}
