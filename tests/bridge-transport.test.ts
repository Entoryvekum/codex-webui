import { expect, test } from 'bun:test';
import { createBridgeTransport } from '../public/bridge.js';
import { fakeClock } from './helpers/conversation-scheduler';

function setup() {
  const sent: any[] = [],
    fetched: any[] = [],
    statuses: any[] = [],
    connected: any[] = [],
    clock = fakeClock();
  const state: any = {
    pending: new Map(),
    rpcId: 1,
    transport: 'connecting',
    connected: false,
    everConnected: false,
    recovering: false,
  };
  let socket: any,
    events: any,
    syncReply = false,
    cleared = 0;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage: any;
    onerror: any;
    onclose: any;
    onopen: any;
    constructor(public url: string) {
      socket = this;
    }
    send(text: string) {
      const value = JSON.parse(text);
      sent.push(value);
      if (syncReply) this.emit({ type: 'rpc/result', id: value.id, result: { fast: true } });
    }
    emit(value: any) {
      this.onmessage?.({ data: JSON.stringify(value) });
    }
    close() {
      this.readyState = 3;
    }
  }
  class Events {
    onmessage: any;
    onerror: any;
    constructor(public url: string) {
      events = this;
    }
    close() {}
  }
  const bridge = createBridgeTransport({
    state,
    clock,
    profilePath: (path) => path + '?profile=bifrost',
    location: { protocol: 'http:', host: 'localhost:3072' },
    WebSocket: Socket,
    EventSource: Events,
    fetch: async (url, options) => {
      fetched.push({ url, body: JSON.parse(options.body) });
      return Response.json({ type: 'rpc/result', result: { read: true } });
    },
    effects: {
      status: (...args) => statuses.push(args),
      disconnected() {},
      clearRequests: () => cleared++,
      connected: (value) => connected.push(value),
      message() {},
    },
  });
  bridge.connect();
  return {
    bridge,
    state,
    clock,
    sent,
    fetched,
    statuses,
    connected,
    get socket() {
      return socket;
    },
    get events() {
      return events;
    },
    syncReply: () => (syncReply = true),
    cleared: () => cleared,
  };
}

test('fallback rejects unknown mutation delivery without replaying the request over SSE', async () => {
  const t = setup(),
    pending = t.bridge.rpc('turn/start', { threadId: 'thread' });
  t.socket.onerror();
  await expect(pending).rejects.toMatchObject({ silentTransportSwitch: true });
  expect(t.sent).toHaveLength(1);
  expect(t.fetched).toEqual([]);
  expect(t.state.transport).toBe('sse');
  expect(t.events.url).toContain('profile=bifrost');
  expect(await t.bridge.rpc('thread/read', { threadId: 'thread' })).toEqual({ read: true });
  expect(t.fetched).toHaveLength(1);
  expect(t.fetched[0].body.method).toBe('thread/read');
  t.bridge.dispose();
});

test('a fast response cannot arrive before the pending request is registered', async () => {
  const t = setup();
  t.syncReply();
  expect(await t.bridge.rpc('thread/read', {})).toEqual({ fast: true });
  expect(t.state.pending.size).toBe(0);
  t.bridge.dispose();
});

test('RPC error codes survive transport routing for ownership and missing-runtime checks', async () => {
  const t = setup(),
    pending = t.bridge.rpc('turn/start', {});
  t.socket.emit({
    type: 'rpc/error',
    id: t.sent[0].id,
    error: 'Writer owns the thread',
    code: 'thread_active_writer',
  });
  await expect(pending).rejects.toMatchObject({ code: 'thread_active_writer' });
  t.bridge.dispose();
});

test('reconnection reloads once and clears pending approval replay at the correct boundary', () => {
  const t = setup();
  t.socket.emit({ type: 'bridge/status', status: 'connected' });
  t.socket.emit({ type: 'bridge/status', status: 'connected' });
  expect(t.connected).toEqual([{ restored: false }]);
  expect(t.cleared()).toBe(1);
  t.socket.emit({ type: 'bridge/status', status: 'disconnected' });
  t.socket.emit({ type: 'bridge/status', status: 'connected' });
  expect(t.connected).toEqual([{ restored: false }, { restored: true }]);
  expect(t.cleared()).toBe(2);
  expect(t.state.recovering).toBe(false);
  t.bridge.dispose();
});

test('disposing the connection rejects pending work and prevents stale fallback callbacks', async () => {
  const t = setup(),
    fail = t.socket.onerror,
    pending = t.bridge.rpc('thread/read', {});
  t.bridge.dispose();
  await expect(pending).rejects.toMatchObject({ silentTransportSwitch: true });
  fail();
  t.clock.advance(6000);
  expect(t.events).toBeUndefined();
  expect(t.state.ws).toBeNull();
  expect(t.state.pending.size).toBe(0);
});
