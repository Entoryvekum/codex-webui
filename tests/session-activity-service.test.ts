import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCodexSessionOwners, SessionActivityReader } from '../session-activity-service.js';

const startedAt = Date.parse('2026-11-30T10:00:00Z');
const line = (type: string, payload: any, timestamp = '2026-11-30T10:01:00Z') => JSON.stringify({ type, payload, timestamp }) + '\n';
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-session-activity-')), path = join(root, 'rollout.jsonl');
  let owners = new Map([[path, startedAt]]), complete = true, now = 0;
  const reader = new SessionActivityReader({ readOwners: async () => ({ owners, complete }), now: () => now });
  return { root, path, reader,
    async activity() { return (await reader.read([{ id: 'cli', path, status: { type: 'notLoaded' } }]))[0].activity },
    snapshot(next: Map<string, number>, known = true) { owners = next; complete = known; now += 2000 },
    cleanup() { rmSync(root, { recursive: true, force: true }) },
  };
}

test('native running and waiting states require no process scan or history reads', async () => {
  const reader = new SessionActivityReader({ readOwners: async () => { throw new Error('must not scan') } });
  expect(await reader.read([
    { id: 'run', status: { type: 'active', activeFlags: [] } },
    { id: 'approval', status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
    { id: 'idle', status: { type: 'idle' } },
  ])).toEqual([{ id: 'run', activity: 'running' }, { id: 'approval', activity: 'waitingOnApproval' }, { id: 'idle', activity: 'idle' }]);
});

test('CLI activity survives long pauses and ignores partially written completion records', async () => {
  const f = fixture();
  try {
    writeFileSync(f.path, line('event_msg', { type: 'task_started' }));
    expect(await f.activity()).toBe('running');
    f.snapshot(new Map([[f.path, startedAt]]));
    const completed = line('event_msg', { type: 'task_complete' }, '2026-11-30T11:00:00Z');
    appendFileSync(f.path, completed.slice(0, -2));
    expect(await f.activity()).toBe('running');
    appendFileSync(f.path, completed.slice(-2));
    expect(await f.activity()).toBe('idle');
    appendFileSync(f.path, line('event_msg', { type: 'task_started' }));
    appendFileSync(f.path, line('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'ask' }));
    expect(await f.activity()).toBe('waitingOnUserInput');
    appendFileSync(f.path, line('response_item', { type: 'function_call_output', call_id: 'ask' }));
    expect(await f.activity()).toBe('running');
  } finally { f.cleanup() }
});

test('process exit and reopening an unfinished old rollout do not look like running work', async () => {
  const f = fixture();
  try {
    writeFileSync(f.path, line('event_msg', { type: 'task_started' }));
    expect(await f.activity()).toBe('running');
    f.snapshot(new Map());expect(await f.activity()).toBe('idle');
    f.snapshot(new Map([[f.path, startedAt + 120000]]));expect(await f.activity()).toBe('idle');
    appendFileSync(f.path, line('event_msg', { type: 'task_started' }, '2026-11-30T10:03:00Z'));
    expect(await f.activity()).toBe('running');
  } finally { f.cleanup() }
});

test('unavailable process information or inaccessible logs produce unknown status', async () => {
  const f = fixture();
  try {
    f.snapshot(new Map(), false);expect(await f.activity()).toBe('unknown');
    f.snapshot(new Map([[f.path, startedAt]]));expect(await f.activity()).toBe('unknown');
    writeFileSync(f.path, 'partial');expect(await f.activity()).toBe('unknown');
  } finally { f.cleanup() }
});

test('large histories use recent execution evidence and a truncated log drops its old state', async () => {
  const f = fixture();
  try {
    writeFileSync(f.path, 'x'.repeat(4 * 1024 * 1024) + '\n' + line('response_item', { type: 'reasoning', summary: [] }));
    expect(await f.activity()).toBe('running');
    appendFileSync(f.path, 'x'.repeat(3 * 1024 * 1024) + '\n');
    expect(await f.activity()).toBe('unknown');
    writeFileSync(f.path, line('event_msg', { type: 'turn_aborted' }));
    expect(await f.activity()).toBe('idle');
    writeFileSync(f.path, 'partial');expect(await f.activity()).toBe('unknown');
  } finally { f.cleanup() }
});

test('Linux process detection handles spaces in process names and reads only Codex rollout descriptors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-activity-proc-'));
  try {
    writeFileSync(join(root, 'stat'), 'btime 1000\n');
    for (const [pid, comm] of [['12', 'codex'], ['13', 'editor']]) {
      mkdirSync(join(root, pid, 'fd'), { recursive: true });
      mkdirSync(join(root, pid, 'fdinfo'));
      writeFileSync(join(root, pid, 'comm'), comm + '\n');
      const fields = Array(20).fill('0');fields[0] = 'S';fields[19] = '100';
      writeFileSync(join(root, pid, 'stat'), `${pid} (a name with spaces) ${fields.join(' ')}`);
      symlinkSync('/home/user/sessions/rollout.jsonl', join(root, pid, 'fd', '4'));
      writeFileSync(join(root, pid, 'fdinfo', '4'), 'flags:\t0102001\n');
    }
    symlinkSync('/home/user/sessions/reading.jsonl', join(root, '12', 'fd', '5'));
    writeFileSync(join(root, '12', 'fdinfo', '5'), 'flags:\t0100000\n');
    const snapshot = await readCodexSessionOwners(root);
    expect(snapshot.complete).toBe(true);expect(snapshot.owners.size).toBe(1);
    expect(snapshot.owners.get('/home/user/sessions/rollout.jsonl')).toBeGreaterThan(1000000);
    expect((await readCodexSessionOwners(join(root, 'missing'))).complete).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }) }
});
