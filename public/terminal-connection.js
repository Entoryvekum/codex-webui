// A terminal socket owns a shell process. Reconnecting after a normal exit or
// startup failure would repeatedly launch shells and flood the scrollback.
export function createTerminalConnection({ state, createSocket, isVisible, onOpen, onMessage, onStatus, onStopped, clock = globalThis }) {
  const now = () => typeof clock.now === 'function' ? clock.now() : Date.now();
  let attempts = 0;
  function connect(manual = true) {
    if (state.ws && [0, 1].includes(state.ws.readyState)) return;
    clock.clearTimeout(state.reconnectTimer); state.reconnectTimer = null;
    if (manual) attempts = 0;
    let ws;
    try { ws = createSocket() }
    catch { onStatus(false); onStopped('failed'); return }
    state.ws = ws; ws.binaryType = 'arraybuffer';
    onStatus(false);
    let openedAt = null;
    ws.onopen = () => {
      if (state.ws !== ws) return;
      openedAt = now(); onStatus(true); onOpen({ manual });
    };
    ws.onmessage = event => { if (state.ws === ws) onMessage(event, ws) };
    ws.onerror = () => { if (state.ws === ws) ws.close() };
    ws.onclose = event => {
      if (state.ws !== ws) return;
      state.ws = null; onStatus(false);
      if (event.code === 1000 || event.code === 1011) { onStopped(event.code === 1000 ? 'exited' : 'failed'); return }
      // Give a stable connection a fresh retry budget, but not one that opens
      // and immediately fails. Transient failures use a bounded backoff.
      if (openedAt !== null && now() - openedAt >= 10_000) attempts = 0;
      if (!isVisible()) return;
      if (attempts >= 5) { onStopped('disconnected'); return }
      const delay = Math.min(1000 * 2 ** attempts++, 15_000);
      state.reconnectTimer = clock.setTimeout(() => {
        state.reconnectTimer = null;
        if (isVisible()) connect(false);
      }, delay);
    };
  }
  return { connect };
}
