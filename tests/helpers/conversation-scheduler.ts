// No sockets, real timers, or model processes. Each RPC settles only when the
// test explicitly releases it; independent events can be causally interleaved.
export function deferred<T = any>() {
  let resolve!: (value: T) => void, reject!: (reason: any) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no });
  return { promise, resolve, reject };
}

export function fakeClock() {
  let now = 0, serial = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimeout(run: () => void, delay = 0) { const id = ++serial; timers.set(id, { at: now + delay, run }); return id },
    clearTimeout(id: number) { timers.delete(id) },
    advance(ms: number) {
      const end = now + ms;
      for (let count = 0; ; count++) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        if (count > 10000) throw new Error('Timer loop');
        now = next[1].at; timers.delete(next[0]); next[1].run();
      }
      now = end;
    },
    get pending() { return timers.size },
  };
}

export function controlledRpc() {
  const calls: Array<{ method: string; params: any } & ReturnType<typeof deferred>> = [];
  return {
    calls,
    rpc(method: string, params: any) { const call = { method, params, ...deferred() }; calls.push(call); return call.promise },
  };
}

export function* interleavings<T>(streams: T[][], prefix: T[] = []): Generator<T[]> {
  if (streams.every(stream => !stream.length)) { yield prefix; return }
  for (let index = 0; index < streams.length; index++) {
    if (!streams[index].length) continue;
    const next = streams.map((stream, i) => i === index ? stream.slice(1) : stream);
    yield* interleavings(next, [...prefix, streams[index][0]]);
  }
}

export function seededSchedule<T>(streams: T[][], seed: number) {
  const pending = streams.map(stream => [...stream]), result: T[] = [];
  let random = seed >>> 0;
  while (pending.some(stream => stream.length)) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const available = pending.filter(stream => stream.length);
    result.push(available[random % available.length].shift()!);
  }
  return result;
}
