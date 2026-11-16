import { expect, test } from 'bun:test';
import { controlledRpc, fakeClock, interleavings, seededSchedule } from './helpers/conversation-scheduler';
import { partial, running } from './fixtures/conversation/inputs';

test('the harness controls timers and delayed RPC independently', async () => {
  const clock = fakeClock(), network = controlledRpc(), trace: string[] = [];
  const reply = network.rpc('history', {}).then(() => trace.push('history'));
  clock.setTimeout(() => trace.push('poll'), 800);
  clock.advance(800); expect(trace).toEqual(['poll']);
  network.calls[0].resolve({}); await reply; expect(trace).toEqual(['poll', 'history']);
});

test('schedules reorder independent sources while preserving each source order', () => {
  const streams = [['submit', 'accepted'], ['history', 'snapshot']];
  expect([...interleavings(streams)]).toHaveLength(6);
  for (const schedule of [...interleavings(streams), seededSchedule(streams, 42)]) {
    for (const stream of streams) expect(schedule.indexOf(stream[0])).toBeLessThan(schedule.indexOf(stream[1]));
  }
  expect(seededSchedule(streams, 42)).toEqual(seededSchedule(streams, 42));
});

test('live partial fixtures deliberately omit a confirmed input', () => {
  expect(running.items[0].type).toBe('userMessage');
  expect(partial.items).toEqual([]); // Absence is not a delete instruction.
});
