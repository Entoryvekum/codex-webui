import { expect, test } from 'bun:test';
import { createTerminalConnection } from '../public/terminal-connection.js';
import { fakeClock } from './helpers/conversation-scheduler';

function fixture() {
  const clock = fakeClock(), sockets: any[] = [], opened: boolean[] = [], output: any[] = [], stopped: string[] = [], statuses: boolean[] = [];
  const state = { ws: null as any, reconnectTimer: null as any };
  let visible = true;
  const connection = createTerminalConnection({
    state, clock, isVisible: () => visible,
    createSocket() {
      const ws: any = { readyState: 0, close() { this.readyState = 3; this.onclose({ code: 1006 }) } };
      sockets.push(ws); return ws;
    },
    onOpen: ({ manual }) => opened.push(manual), onMessage: event => output.push(event.data),
    onStatus: connected => statuses.push(connected), onStopped: reason => stopped.push(reason),
  });
  return { state, clock, sockets, opened, output, stopped, statuses, connection,
    hide() { visible = false }, show() { visible = true },
    open(ws = sockets.at(-1)) { ws.readyState = 1; ws.onopen() },
    close(code: number, ws = sockets.at(-1)) { ws.readyState = 3; ws.onclose({ code }) },
  };
}

for (const code of [1000, 1011]) test(`terminal exit ${code} stops instead of looping, and explicit reopen retries once`, () => {
  const f = fixture(); f.connection.connect(); f.open();
  f.sockets[0].onmessage({ data: 'Startup error or final shell output' });
  f.close(code); f.clock.advance(60_000);
  expect(f.sockets).toHaveLength(1); expect(f.clock.pending).toBe(0); expect(f.state.ws).toBeNull();
  expect(f.output).toEqual(['Startup error or final shell output']); expect(f.stopped).toEqual([code === 1000 ? 'exited' : 'failed']);
  f.connection.connect(); f.open(); f.connection.connect();
  expect(f.sockets).toHaveLength(2); expect(f.opened).toEqual([true, true]);
});

test('network failures back off and stop after five retries even if each socket opens before failing', () => {
  const f = fixture(); f.connection.connect(); f.open();
  for (const delay of [1000, 2000, 4000, 8000, 15_000]) {
    const count = f.sockets.length; f.close(1006);
    f.clock.advance(delay - 1); expect(f.sockets).toHaveLength(count);
    f.clock.advance(1); expect(f.sockets).toHaveLength(count + 1); f.open();
  }
  f.close(1006); f.clock.advance(60_000);
  expect(f.sockets).toHaveLength(6); expect(f.stopped).toEqual(['disconnected']);
  expect(f.opened).toEqual([true, false, false, false, false, false]); // Automatic retries must not steal focus.
  f.connection.connect(); expect(f.sockets).toHaveLength(7);
});

test('a stable connection receives a fresh network retry budget', () => {
  const f = fixture(); f.connection.connect(); f.open(); f.close(1006); f.clock.advance(1000); f.open();
  f.clock.advance(10_000); f.close(1006); f.clock.advance(999); expect(f.sockets).toHaveLength(2);
  f.clock.advance(1); expect(f.sockets).toHaveLength(3);
});

test('hidden terminal views do not reconnect, including when hidden after scheduling a retry', () => {
  const f = fixture(); f.connection.connect(); f.open(); f.hide(); f.close(1006); f.clock.advance(60_000);
  expect(f.sockets).toHaveLength(1); expect(f.clock.pending).toBe(0);
  f.show(); f.connection.connect(); f.open(); f.close(1006); f.hide(); f.clock.advance(1000);
  expect(f.sockets).toHaveLength(2); expect(f.clock.pending).toBe(0);
});

test('manual reopen cancels the timer and stale sockets cannot modify or close the new connection', () => {
  const f = fixture(); f.connection.connect(); const old = f.sockets[0];
  f.open(); f.close(1006); f.connection.connect(); const current = f.sockets[1]; f.open();
  const statuses = [...f.statuses];
  old.onclose({ code: 1011 }); old.onopen(); old.onmessage({ data: 'Stale output' }); old.onerror();
  f.clock.advance(60_000);
  expect(f.sockets).toHaveLength(2); expect(f.state.ws).toBe(current); expect(f.output).toEqual([]);
  expect(f.statuses).toEqual(statuses); expect(f.stopped).toEqual([]);
});

test('socket construction errors stop cleanly without a timer', () => {
  let reason = '', connected: any;
  const clock = fakeClock(), state = { ws: null, reconnectTimer: null };
  const connection = createTerminalConnection({ state, clock, createSocket() { throw new Error('Blocked connection') }, isVisible: () => true,
    onStatus: value => connected = value, onStopped: value => reason = value });
  expect(() => connection.connect()).not.toThrow(); expect(reason).toBe('failed'); expect(connected).toBe(false); expect(clock.pending).toBe(0);
});

test('right and bottom terminal connections have independent retry budgets and output', () => {
  const right = fixture(), bottom = fixture(); right.connection.connect(); bottom.connection.connect(); right.open(); bottom.open();
  right.close(1011); bottom.sockets[0].onmessage({ data: 'Bottom shell remains alive' });
  right.clock.advance(60_000); bottom.clock.advance(60_000);
  expect(right.sockets).toHaveLength(1); expect(bottom.state.ws.readyState).toBe(1);
  expect(bottom.output).toEqual(['Bottom shell remains alive']); expect(bottom.stopped).toEqual([]);
});
