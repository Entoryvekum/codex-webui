import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { camelCaseKey, camelCaseValue } from './rollout/values.js';
import { decodeCanonicalItem } from './rollout/native-items.js';
import { applyLegacyItem } from './rollout/legacy-items.js';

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
    turnModels: new Map(),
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

export function applyRolloutEvent(state, event) {
  if (!event || typeof event !== "object") return state;
  state.revision++;
  if (typeof event.timestamp === "string") state.lastEventAt = event.timestamp;
  const payload = event.payload || {};
  if (event.type === 'turn_context' && typeof payload.turn_id === 'string' && typeof payload.model === 'string') {
    state.turnModels.set(payload.turn_id, payload.model);
    if (state.turn?.id === payload.turn_id) state.turn.model = payload.model;
    return state;
  }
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
    if (!Number.isFinite(state.turn.startedAt) && Number.isFinite(Date.parse(event.timestamp)))
      state.turn.startedAt = Date.parse(event.timestamp) / 1000;
    return state;
  }
  if (!state.turn) return state;
  if (state.canonicalItems && event.type === 'event_msg' && payload.type === 'item_completed') {
    if (payload.turn_id === state.turn.id) upsertItem(state, decodeCanonicalItem(payload));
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
    const completion = terminalTurn(payload, state.turn.status);
    if (!Number.isFinite(completion.startedAt) && Number.isFinite(state.turn.startedAt)) completion.startedAt = state.turn.startedAt;
    if (!Number.isFinite(completion.completedAt) && Number.isFinite(Date.parse(event.timestamp)))
      completion.completedAt = Date.parse(event.timestamp) / 1000;
    if (state.turn.model) completion.model = state.turn.model;
    Object.assign(state.turn, completion);
    state.terminalTurns.set(state.turn.id, completion);
    return state;
  }
  if (event.type === "event_msg" && payload.type === "turn_aborted" && payload.turn_id === state.turn.id) {
    state.active = false;
    state.turn.status = "interrupted";
    if (Number.isFinite(payload.completed_at)) state.turn.completedAt = payload.completed_at;
    if (Number.isFinite(payload.duration_ms)) state.turn.durationMs = payload.duration_ms;
    for (const item of state.turn.items) if (item.status === "inProgress") { item.status = "interrupted"; state.itemVersions.set(item.id, state.revision) }
    state.activeCommandId = null;
    const completion = terminalTurn(payload, "interrupted");
    if (!Number.isFinite(completion.startedAt) && Number.isFinite(state.turn.startedAt)) completion.startedAt = state.turn.startedAt;
    if (!Number.isFinite(completion.completedAt) && Number.isFinite(Date.parse(event.timestamp)))
      completion.completedAt = Date.parse(event.timestamp) / 1000;
    if (state.turn.model) completion.model = state.turn.model;
    Object.assign(state.turn, completion);
    state.terminalTurns.set(state.turn.id, completion);
    return state;
  }
  // Paginated rollouts already contain the native UI timeline. Raw model calls
  // are a different representation: one wrapper can execute several commands
  // or patches, with unrelated IDs. Mixing them invents duplicate timeline rows.
  if (state.canonicalItems) return state;
  return applyLegacyItem(state, event, upsertItem);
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
    return { active: state.active, turnId: state.turn?.id || null, turnModels: Object.fromEntries(state.turnModels), terminalTurns: [...state.terminalTurns.values()].map(turn => structuredClone(turn)), contextUsage: structuredClone(state.contextUsage) };
  }

  clear() { this.#entries.clear(); }
}
