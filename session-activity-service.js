import { open, readFile, readdir, readlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nativeThreadActivity } from './thread-activity.js';

const execFileAsync = promisify(execFile);
let clockTicks;
const processStartTicks = stat => Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
async function forEachLimited(items, operation) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, async () => {
    while (next < items.length) await operation(items[next++]);
  }));
}

// Only inspect Codex processes and their open rollout files. No signals, resume
// calls, full-history reads, or persistent status records are needed.
export async function readCodexSessionOwners(procRoot = '/proc') {
  const owners = new Map();
  try {
    clockTicks ||= execFileAsync('getconf', ['CLK_TCK'], { timeout: 2000 }).then(({ stdout }) => Number(stdout)).catch(() => null);
    const [ticks, system, processes] = await Promise.all([clockTicks, readFile(`${procRoot}/stat`, 'utf8'), readdir(procRoot)]);
    const bootTime = Number(system.match(/^btime (\d+)$/m)?.[1]) * 1000;
    if (!(ticks > 0) || !Number.isFinite(bootTime)) return { owners, complete: false };
    let complete = true;
    await forEachLimited(processes.filter(pid => /^\d+$/.test(pid)), async pid => {
      try {
        const directory = `${procRoot}/${pid}`;
        if (!(await readFile(`${directory}/comm`, 'utf8')).trim().startsWith('codex')) return;
        const stat = await readFile(`${directory}/stat`, 'utf8');
        if (['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0])) return;
        const startedAt = bootTime + processStartTicks(stat) / ticks * 1000;
        if (!Number.isFinite(startedAt)) { complete = false; return }
        const files = await readdir(`${directory}/fd`);
        await Promise.all(files.map(async fd => {
          try {
            const path = await readlink(`${directory}/fd/${fd}`);
            if (!path.includes('/sessions/') || !path.endsWith('.jsonl')) return;
            const info = await readFile(`${directory}/fdinfo/${fd}`, 'utf8');
            const flags = Number.parseInt(info.match(/^flags:\s+([0-7]+)$/m)?.[1], 8);
            if (!Number.isFinite(flags)) { complete = false; return }
            // A temporary reader opening history is not the session's owner.
            if ((flags & 3) !== 0) owners.set(path, Math.min(owners.get(path) ?? Infinity, startedAt));
          } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) complete = false }
        }));
      } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) complete = false }
    });
    return { owners, complete };
  } catch { return { owners, complete: false } }
}

function executionEvent(event) {
  const payload = event?.payload;
  if (!payload) return null;
  if (event.type === 'event_msg') {
    if (['task_complete', 'turn_aborted'].includes(payload.type)) return { activity: 'idle', at: Date.parse(event.timestamp) };
    if (['task_started', 'agent_message', 'agent_reasoning', 'exec_command_begin', 'exec_command_end', 'patch_apply_begin', 'patch_apply_end'].includes(payload.type)) return { activity: 'running', at: Date.parse(event.timestamp) };
  }
  if (event.type === 'response_item' && (payload.role === 'assistant' || ['reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(payload.type))) {
    if (payload.type === 'function_call' && ['request_user_input', 'functions.request_user_input'].includes(payload.name)) return { activity: 'waitingOnUserInput', at: Date.parse(event.timestamp) };
    return { activity: 'running', at: Date.parse(event.timestamp) };
  }
  return null;
}

export class SessionActivityReader {
  #cache = new Map();
  #owners = null;
  #ownersAt = 0;
  #ownersPending = null;

  constructor({ readOwners = readCodexSessionOwners, now = Date.now, maxTailBytes = 2 * 1024 * 1024 } = {}) {
    this.readOwners = readOwners; this.now = now; this.maxTailBytes = maxTailBytes;
  }

  async owners({ refresh = false } = {}) {
    if (!refresh && this.#owners && this.now() - this.#ownersAt < 1000) return this.#owners;
    if (!this.#ownersPending) this.#ownersPending = Promise.resolve().then(() => this.readOwners()).catch(() => ({ owners: new Map(), complete: false })).then(result => {
      this.#owners = result; this.#ownersAt = this.now(); return result;
    }).finally(() => { this.#ownersPending = null });
    return this.#ownersPending;
  }

  async readTail(path) {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat(), previous = this.#cache.get(path);
      const sameFile = previous?.ino === stat.ino && previous?.dev === stat.dev && stat.size >= previous.size;
      if (sameFile && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) return previous.event;
      let event = null;
      // Search backwards in bounded windows. Most reads use only 32 KiB, even
      // for multi-gigabyte histories; incomplete writes are retried next poll.
      for (let length = Math.min(stat.size, this.maxTailBytes, 32768); length > 0; length = Math.min(stat.size, this.maxTailBytes, length * 4)) {
        const start = stat.size - length, bytes = Buffer.allocUnsafe(length);
        const { bytesRead } = await file.read(bytes, 0, length, start);
        const lines = bytes.subarray(0, bytesRead).toString('utf8').split('\n');
        if (start) lines.shift();
        lines.pop();
        for (let index = lines.length - 1; index >= 0; index--) {
          try { event = executionEvent(JSON.parse(lines[index])); if (event) break } catch { /* Partial or unrelated record. */ }
        }
        if (event || length >= stat.size || length >= this.maxTailBytes) break;
      }
      this.#cache.delete(path);
      this.#cache.set(path, { ino: stat.ino, dev: stat.dev, size: stat.size, mtimeMs: stat.mtimeMs, event });
      if (this.#cache.size > 512) this.#cache.delete(this.#cache.keys().next().value);
      return event;
    } finally { await file.close() }
  }

  async read(threads) {
    const needsOwners = threads.some(thread => nativeThreadActivity(thread.status) === null && thread.path);
    const snapshot = needsOwners ? await this.owners() : { owners: new Map(), complete: false };
    return Promise.all(threads.map(async thread => {
      const native = nativeThreadActivity(thread.status);
      if (native) return { id: thread.id, activity: native };
      if (!thread.path) return { id: thread.id, activity: 'unknown' };
      const ownerStartedAt = snapshot.owners.get(thread.path);
      if (ownerStartedAt === undefined) return { id: thread.id, activity: snapshot.complete ? 'idle' : 'unknown' };
      try {
        const event = await this.readTail(thread.path);
        // Reopening a crashed session does not make its unfinished old turn run.
        let activity = 'unknown';
        if (event?.activity === 'idle') activity = 'idle';
        else if (event && Number.isFinite(event.at)) activity = event.at + 1000 < ownerStartedAt ? 'idle' : event.activity;
        return { id: thread.id, activity };
      } catch { return { id: thread.id, activity: 'unknown' } }
    }));
  }
}
