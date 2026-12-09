import { createBridgeError } from './bridge-errors.js';

export function transportSwitchError() {
  return Object.assign(new Error('Bridge transport changed'), { silentTransportSwitch: true });
}

// Owns connection state and RPC promises. Falling back changes the transport;
// it rejects pending requests instead of replaying mutations with unknown delivery.
export function createBridgeTransport({
  state,
  profilePath,
  effects,
  location = globalThis.location,
  WebSocket = globalThis.WebSocket,
  EventSource = globalThis.EventSource,
  fetch = (...args) => globalThis.fetch(...args),
  clock = globalThis,
  connectTimeoutMs = 5000,
}) {
  let replayingRequests = true,
    disposed = false;
  function clearFallbackTimer() {
    clock.clearTimeout(state.wsFallbackTimer);
    state.wsFallbackTimer = null;
  }
  function rejectPending() {
    for (const request of state.pending.values()) request.reject(transportSwitchError());
    state.pending.clear();
  }
  function markLost() {
    state.connected = false;
    if (state.everConnected) state.recovering = true;
    effects.disconnected();
    effects.status(
      'connecting',
      state.recovering ? 'Reconnecting to Codex…' : 'Connecting to Codex',
    );
  }
  function receive(message) {
    if (message.type === 'bridge/status') {
      if (replayingRequests || message.status === 'disconnected') {
        effects.clearRequests();
        replayingRequests = false;
      }
      if (message.status === 'connected') {
        const load = !state.connected,
          restored = load && state.everConnected;
        state.connected = true;
        state.everConnected = true;
        state.recovering = false;
        effects.status('connected', 'Codex connected');
        if (load) effects.connected({ restored });
      } else markLost();
      return;
    }
    if (message.type === 'rpc/result' || message.type === 'rpc/error') {
      const request = state.pending.get(message.id);
      if (!request) return;
      state.pending.delete(message.id);
      if (message.type === 'rpc/result') request.resolve(message.result);
      else request.reject(createBridgeError(message.error, message.code));
      return;
    }
    effects.message(message);
  }
  async function post(path, payload) {
    try {
      const response = await fetch(profilePath(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok)
        throw createBridgeError(data.error || 'Codex bridge request failed', data.code);
      return data;
    } catch (error) {
      if (error instanceof TypeError) markLost();
      throw error;
    }
  }
  function connectSse() {
    if (disposed || state.events) return;
    state.transport = 'sse';
    replayingRequests = true;
    markLost();
    const events = new EventSource(profilePath('/api/events'));
    state.events = events;
    events.onmessage = (event) => {
      if (state.events !== events) return;
      try {
        receive(JSON.parse(event.data));
      } catch {}
    };
    events.onerror = () => {
      if (state.events === events) {
        replayingRequests = true;
        markLost();
      }
    };
  }
  function fallback(ws) {
    if (disposed || state.transport === 'sse' || (ws && state.ws !== ws)) return;
    clearFallbackTimer();
    rejectPending();
    markLost();
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {}
    }
    state.ws = null;
    connectSse();
  }
  function connect() {
    if (disposed || state.transport === 'sse' || state.ws) return;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${protocol}//${location.host}${profilePath('/ws')}`);
    } catch {
      fallback();
      return;
    }
    state.transport = 'ws';
    state.ws = ws;
    replayingRequests = true;
    const fail = () => fallback(ws);
    state.wsFallbackTimer = clock.setTimeout(fail, connectTimeoutMs);
    ws.onopen = () => {
      if (state.ws === ws) effects.status('connecting', 'Connecting to Codex');
    };
    ws.onmessage = (event) => {
      if (state.ws !== ws) return;
      try {
        const message = JSON.parse(event.data);
        clearFallbackTimer();
        receive(message);
      } catch {
        fail();
      }
    };
    ws.onerror = ws.onclose = fail;
  }
  async function rpc(method, params = {}) {
    const id = state.rpcId++;
    if (disposed) throw transportSwitchError();
    if (state.transport === 'sse') {
      const message = await post('/api/rpc', { id, method, params });
      if (disposed) throw transportSwitchError();
      if (message.type !== 'rpc/result')
        throw createBridgeError(message.error || 'Codex bridge request failed', message.code);
      return message.result;
    }
    if (state.ws?.readyState !== WebSocket.OPEN) throw transportSwitchError();
    return new Promise((resolve, reject) => {
      state.pending.set(id, { resolve, reject });
      try {
        state.ws.send(JSON.stringify({ type: 'rpc', id, method, params }));
      } catch {
        state.pending.delete(id);
        fallback(state.ws);
        reject(transportSwitchError());
      }
    });
  }
  async function respond(requestId, result, error) {
    if (disposed) throw transportSwitchError();
    if (state.transport === 'sse') {
      const message = await post('/api/codex/respond', { requestId, result, error });
      if (disposed) throw transportSwitchError();
      if (message.type !== 'ack')
        throw createBridgeError(message.error || 'Codex bridge request failed', message.code);
      return message;
    }
    if (state.ws?.readyState !== WebSocket.OPEN) throw transportSwitchError();
    try {
      state.ws.send(
        JSON.stringify(
          error
            ? { type: 'codex/error', requestId, error }
            : { type: 'codex/response', requestId, result },
        ),
      );
    } catch {
      fallback(state.ws);
      throw transportSwitchError();
    }
  }
  return {
    connect,
    rpc,
    respond,
    dispose() {
      disposed = true;
      clearFallbackTimer();
      rejectPending();
      state.connected = false;
      if (state.ws) {
        state.ws.onopen = state.ws.onmessage = state.ws.onerror = state.ws.onclose = null;
        state.ws.close();
        state.ws = null;
      }
      if (state.events) {
        state.events.onmessage = state.events.onerror = null;
        state.events.close();
        state.events = null;
      }
    },
  };
}
