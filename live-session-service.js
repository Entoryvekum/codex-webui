import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => part?.text || part?.input_text || part?.output_text || "").filter(Boolean).join("\n");
}

function quotedProperty(source, name) {
  const match = String(source || "").match(new RegExp(`(?:^|[,\\s{])${name}\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`));
  if (!match) return "";
  try { return JSON.parse(match[1]); }
  catch { return ""; }
}

function commandFromToolInput(input) {
  if (!String(input || "").includes("tools.exec_command")) return "";
  return quotedProperty(input, "cmd");
}

function contentChangeDiff(change) {
  if (!change || !["add", "delete"].includes(change.type) || typeof change.content !== "string") return "";
  const lines = change.content.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) return "";
  const count = lines.length;
  const added = change.type === "add";
  const header = added ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`;
  const prefix = added ? "+" : "-";
  return `${header}\n${lines.map(line => prefix + line).join("\n")}\n`;
}

function outputDetails(raw) {
  const text = contentText(raw);
  const marker = text.lastIndexOf("\nOutput:\n");
  let output = marker >= 0 ? text.slice(marker + 9) : "";
  let exitCode = null;
  const lines = output.trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.output === "string") output = parsed.output;
      if (Number.isInteger(parsed.exit_code)) exitCode = parsed.exit_code;
      break;
    } catch { /* The visible output can contain non-JSON lines. */ }
  }
  const running = /Script running with (?:cell|session) ID/i.test(text);
  const failed = /Script (?:failed|error)/i.test(text) || (exitCode !== null && exitCode !== 0);
  return { output, exitCode, running, failed };
}

function messageItem(payload) {
  if (payload?.type !== "message" || payload.role !== "assistant") return null;
  const text = contentText(payload.content);
  if (!text) return null;
  return { id: payload.id || `host-message-${Date.now()}`, type: "agentMessage", text, phase: payload.phase || "final_answer" };
}

function reasoningItem(payload) {
  if (payload?.type !== "reasoning") return null;
  const summary = contentText(payload.summary);
  if (!summary) return null;
  return { id: payload.id || `host-reasoning-${Date.now()}`, type: "reasoning", summary: [summary], status: "completed" };
}

function camelCaseKey(key) {
  return String(key).replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function camelCaseValue(value) {
  if (Array.isArray(value)) return value.map(camelCaseValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "__proto__").map(([key, item]) => [camelCaseKey(key), camelCaseValue(item)]));
}

function canonicalItem(payload) {
  const source = payload.item;
  if (!source || typeof source.id !== 'string' || !source.id || typeof source.type !== 'string') return null;
  const type = source.type[0].toLowerCase() + source.type.slice(1);
  let item;
  if (type === 'userMessage') {
    item = { type, id: source.id, content: source.content || [], ...(source.client_id ? { clientId: source.client_id } : {}) };
  } else if (type === 'agentMessage') {
    item = { type, id: source.id, text: contentText(source.content), phase: source.phase || 'final_answer' };
  } else if (type === 'reasoning') {
    item = { type, id: source.id, summary: source.summary_text || [], content: source.raw_content || [] };
  } else if (type === 'commandExecution') {
    const argv = source.command;
    const command = Array.isArray(argv) ? argv.length === 3 && ['-c', '-lc'].includes(argv[1]) ? argv[2] : argv.join(' ') : argv;
    let cwd = source.cwd;
    if (typeof cwd === 'string' && cwd.startsWith('file:')) { try { cwd = fileURLToPath(cwd) } catch { /* Retain a path that cannot be decoded. */ } }
    const duration = source.duration;
    item = {
      type, id: source.id, command, cwd, processId: source.process_id,
      status: camelCaseKey(source.status || 'completed'), aggregatedOutput: source.aggregated_output || '',
      ...(source.exit_code == null ? {} : { exitCode: source.exit_code }),
      ...(duration && Number.isFinite(duration.secs) && Number.isFinite(duration.nanos) ? { durationMs: Math.floor(duration.secs * 1000 + duration.nanos / 1e6) } : {}),
    };
  } else if (type === 'fileChange') {
    const changes = Array.isArray(source.changes) ? source.changes : Object.entries(source.changes || {}).map(([path, change]) => ({
      path, kind: { type: change.type, move_path: change.move_path || null }, diff: change.unified_diff || contentChangeDiff(change),
    }));
    item = { type, id: source.id, changes, status: camelCaseKey(source.status || 'completed') };
  } else {
    item = { ...camelCaseValue(source), type };
    if (typeof item.status === 'string') item.status = camelCaseKey(item.status);
  }
  if (Number.isFinite(payload.started_at_ms)) item.startedAtMs = payload.started_at_ms;
  if (Number.isFinite(payload.completed_at_ms)) item.completedAtMs = payload.completed_at_ms;
  return item;
}

function rolloutError(error) {
  if (!error) return null;
  if (typeof error === "string") return { message: error };
  return {
    message: String(error.message || "Codex request failed"),
    ...(error.additional_details ? { additionalDetails: String(error.additional_details) } : {}),
    ...(error.codex_error_info ? { codexErrorInfo: typeof error.codex_error_info === "string" ? camelCaseKey(error.codex_error_info) : camelCaseValue(error.codex_error_info) } : {}),
  };
}

function terminalTurn(payload, status) {
  return {
    id: payload.turn_id,
    status,
    ...(Number.isFinite(payload.duration_ms) ? { durationMs: payload.duration_ms } : {}),
    ...(Number.isFinite(payload.started_at) ? { startedAt: payload.started_at } : {}),
    ...(Number.isFinite(payload.completed_at) ? { completedAt: payload.completed_at } : {}),
    ...(payload.error ? { error: rolloutError(payload.error) } : {}),
  };
}

function newState() {
  return {
    active: false,
    canonicalItems: false,
    turn: null,
    itemIndex: new Map(),
    commandCalls: new Map(),
    activeCommandId: null,
    userSequence: 0,
    patchSequence: 0,
    lastEventAt: null,
    terminalTurns: new Map(),
    contextUsage: { tokenUsage: null, updatedAt: null, awaitingUsageAfterCompaction: false },
    generation: randomUUID(), revision: 0, itemVersions: new Map(),
  };
}

function upsertItem(state, item) {
  if (!state.turn || !item?.id) return;
  const index = state.itemIndex.get(item.id);
  if (index === undefined) {
    state.itemIndex.set(item.id, state.turn.items.length);
    state.turn.items.push(item);
  } else state.turn.items[index] = { ...state.turn.items[index], ...item };
  state.itemVersions.set(item.id, state.revision);
}

function finishActiveCommand(state, raw) {
  if (!state.turn || !state.activeCommandId) return;
  const index = state.itemIndex.get(state.activeCommandId);
  if (index === undefined) return;
  const current = state.turn.items[index];
  const details = outputDetails(raw);
  state.turn.items[index] = {
    ...current,
    status: details.running ? "inProgress" : details.failed ? "failed" : "completed",
    aggregatedOutput: details.output || current.aggregatedOutput || "",
    ...(details.exitCode === null ? {} : { exitCode: details.exitCode }),
  };
  state.itemVersions.set(current.id, state.revision);
  if (!details.running) state.activeCommandId = null;
}

export function applyRolloutEvent(state, event) {
  if (!event || typeof event !== "object") return state;
  state.revision++;
  if (typeof event.timestamp === "string") state.lastEventAt = event.timestamp;
  const payload = event.payload || {};
  if (event.type === 'session_meta') {
    state.canonicalItems = payload.history_mode === 'paginated';
    return state;
  }
  if (event.type === "compacted" || event.type === "event_msg" && payload.type === "item_completed" && payload.item?.type === "ContextCompaction") {
    state.contextUsage.awaitingUsageAfterCompaction = true;
  }
  if (event.type === "event_msg" && payload.type === "token_count" && Number.isFinite(payload.info?.last_token_usage?.total_tokens) && payload.info.last_token_usage.total_tokens >= 0) {
    const info = payload.info;
    state.contextUsage = {
      tokenUsage: { last: camelCaseValue(info.last_token_usage), total: camelCaseValue(info.total_token_usage || {}), modelContextWindow: info.model_context_window ?? null },
      updatedAt: event.timestamp || null,
      awaitingUsageAfterCompaction: false,
    };
  }
  if (event.type === "event_msg" && payload.type === "task_started") {
    state.active = true;
    state.generation = randomUUID(); state.itemVersions.clear();
    state.terminalTurns.delete(payload.turn_id);
    state.itemIndex.clear();
    state.commandCalls.clear();
    state.activeCommandId = null;
    state.userSequence = 0;
    state.patchSequence = 0;
    state.turn = {
      id: payload.turn_id,
      status: "inProgress",
      itemsView: "full",
      items: [],
      ...(Number.isFinite(payload.started_at) ? { startedAt: payload.started_at } : {}),
    };
    return state;
  }
  if (!state.turn) return state;
  if (state.canonicalItems && event.type === 'event_msg' && payload.type === 'item_completed') {
    if (payload.turn_id === state.turn.id) upsertItem(state, canonicalItem(payload));
    return state;
  }
  if (event.type === "event_msg" && payload.type === "item_completed" && payload.item?.type === "UserMessage") {
    if (payload.turn_id !== state.turn.id) return state;
    const item = payload.item;
    if (typeof item.id === "string" && item.id && Array.isArray(item.content)) {
      // Keep the native ID so live snapshots and paginated history share one bubble.
      upsertItem(state, {
        id: item.id,
        type: "userMessage",
        ...(typeof item.client_id === "string" ? { clientId: item.client_id } : {}),
        content: item.content,
        status: "completed",
      });
    }
    return state;
  }
  if (event.type === "event_msg" && payload.type === "task_complete" && payload.turn_id === state.turn.id) {
    state.active = false;
    state.turn.status = payload.error ? "failed" : "completed";
    if (Number.isFinite(payload.completed_at)) state.turn.completedAt = payload.completed_at;
    if (Number.isFinite(payload.duration_ms)) state.turn.durationMs = payload.duration_ms;
    if (payload.error) state.turn.error = rolloutError(payload.error);
    for (const item of state.turn.items) if (item.status === "inProgress") { item.status = state.turn.status; state.itemVersions.set(item.id, state.revision) }
    state.activeCommandId = null;
    state.terminalTurns.set(state.turn.id, terminalTurn(payload, state.turn.status));
    return state;
  }
  if (event.type === "event_msg" && payload.type === "turn_aborted" && payload.turn_id === state.turn.id) {
    state.active = false;
    state.turn.status = "interrupted";
    if (Number.isFinite(payload.completed_at)) state.turn.completedAt = payload.completed_at;
    if (Number.isFinite(payload.duration_ms)) state.turn.durationMs = payload.duration_ms;
    for (const item of state.turn.items) if (item.status === "inProgress") { item.status = "interrupted"; state.itemVersions.set(item.id, state.revision) }
    state.activeCommandId = null;
    state.terminalTurns.set(state.turn.id, terminalTurn(payload, "interrupted"));
    return state;
  }
  // Paginated rollouts already contain the native UI timeline. Raw model calls
  // are a different representation: one wrapper can execute several commands
  // or patches, with unrelated IDs. Mixing them invents duplicate timeline rows.
  if (state.canonicalItems) return state;
  if (event.type === "event_msg" && payload.type === "user_message") {
    state.userSequence += 1;
    const text = String(payload.message || "").trim();
    // thread/read already owns the opening prompt; rollout is needed for later CLI steering messages.
    if (state.userSequence > 1 && text) {
      upsertItem(state, {
        id: `host-user-${state.turn.id}-${state.userSequence}`,
        type: "userMessage",
        content: [{ type: "text", text }],
        status: "completed",
      });
    }
    return state;
  }
  if (event.type === "event_msg" && payload.type === "patch_apply_end") {
    if (payload.turn_id && payload.turn_id !== state.turn.id) return state;
    const changes = Object.entries(payload.changes || {}).map(([path, change]) => ({
      path,
      kind: { type: change?.type || "update", move_path: change?.move_path || null },
      diff: change?.unified_diff || contentChangeDiff(change),
    }));
    if (changes.length) {
      state.patchSequence += 1;
      upsertItem(state, {
        id: `host-patch-${state.turn.id}-${state.patchSequence}`,
        type: "fileChange",
        status: payload.success === false ? "failed" : payload.status || "completed",
        changes,
        aggregatedOutput: payload.stderr || payload.stdout || "",
      });
    }
    return state;
  }
  if (event.type !== "response_item") return state;
  const message = messageItem(payload);
  if (message) { upsertItem(state, message); return state; }
  const reasoning = reasoningItem(payload);
  if (reasoning) { upsertItem(state, reasoning); return state; }
  if (payload.type === "custom_tool_call") {
    const command = commandFromToolInput(payload.input);
    if (command) {
      const id = payload.id || payload.call_id;
      upsertItem(state, { id, type: "commandExecution", command, status: "inProgress", aggregatedOutput: "" });
      if (payload.call_id) state.commandCalls.set(payload.call_id, id);
      state.activeCommandId = id;
    }
    return state;
  }
  if (payload.type === "custom_tool_call_output") {
    const commandId = state.commandCalls.get(payload.call_id);
    if (commandId) state.activeCommandId = commandId;
    finishActiveCommand(state, payload.output);
    return state;
  }
  if (payload.type === "function_call_output") finishActiveCommand(state, payload.output);
  return state;
}

export function parseRollout(text) {
  const state = newState();
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    try { applyRolloutEvent(state, JSON.parse(line)); }
    catch { /* A partially-written final line is retried on the next read. */ }
  }
  return state;
}

export class LiveSessionStore {
  #entries = new Map();
  #maxEntries;

  constructor({ maxEntries = 16 } = {}) {
    this.#maxEntries = Number.isSafeInteger(maxEntries) ? Math.max(1, maxEntries) : 16;
  }

  #readEntry(path) {
    let entry = this.#entries.get(path);
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd), size = stat.size;
      if (!entry || size < entry.offset || stat.ino !== entry.inode || stat.dev !== entry.device) entry = { offset: 0, remainder: "", inode: stat.ino, device: stat.dev, state: newState() };
      if (size > entry.offset) {
        const bytes = Buffer.allocUnsafe(size - entry.offset);
        readSync(fd, bytes, 0, bytes.length, entry.offset);
        entry.offset = size;
        const lines = (entry.remainder + bytes.toString("utf8")).split("\n");
        entry.remainder = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try { applyRolloutEvent(entry.state, JSON.parse(line)); }
          catch { /* Ignore malformed historical records. */ }
        }
      }
      this.#entries.delete(path); this.#entries.set(path, entry);
      while (this.#entries.size > this.#maxEntries) this.#entries.delete(this.#entries.keys().next().value);
      return entry;
    } finally { closeSync(fd); }
  }

  read(path) {
    const { state } = this.#readEntry(path);
    return {
      active: state.active, lastEventAt: state.lastEventAt,
      turn: state.active && state.turn ? structuredClone(state.turn) : null,
      terminalTurns: [...state.terminalTurns.values()].map(turn => structuredClone(turn)),
      contextUsage: structuredClone(state.contextUsage),
    };
  }

  readChanges(path, cursor) {
    const { state } = this.#readEntry(path);
    const incremental = cursor?.generation === state.generation && cursor.turnId === state.turn?.id
      && Number.isSafeInteger(cursor.revision) && cursor.revision >= 0 && cursor.revision <= state.revision;
    let turn = null;
    const itemOrdinals = Object.create(null);
    if (state.active && state.turn) {
      const items = [], positions = new Map();
      for (const item of state.turn.items) {
        const ordinal = positions.get(item.type) || 0; positions.set(item.type, ordinal + 1);
        if (incremental && !(state.itemVersions.get(item.id) > cursor.revision)) continue;
        items.push(item);
        if (item.type === 'agentMessage' || item.type === 'reasoning') itemOrdinals[item.id] = ordinal;
      }
      turn = structuredClone({ ...state.turn, items });
      if (incremental) delete turn.itemsView;
    }
    return {
      active: state.active, turn, lastEventAt: state.lastEventAt, contextUsage: structuredClone(state.contextUsage),
      incremental, itemOrdinals, cursor: { generation: state.generation, turnId: state.turn?.id || null, revision: state.revision },
    };
  }

  readMetadata(path) {
    const { state } = this.#readEntry(path);
    return { active: state.active, turnId: state.turn?.id || null, terminalTurns: [...state.terminalTurns.values()].map(turn => structuredClone(turn)), contextUsage: structuredClone(state.contextUsage) };
  }

  clear() { this.#entries.clear(); }
}
