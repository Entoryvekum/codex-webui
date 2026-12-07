import { expect, test } from 'bun:test';
import { controlledRpc, fakeClock, interleavings, seededSchedule } from './helpers/conversation-scheduler';
import { partial, running } from './fixtures/conversation/inputs';
import { parseRollout } from '../live-session-service.js';
import { createConversationStore, assertConversationInvariants } from '../public/conversation/store.js';
import { historyEvent, snapshotEvent } from '../public/conversation/events.js';

test('paginated live replay and native history merge into one timeline in either arrival order', () => {
  const native = { id: 'turn', status: 'inProgress', items: [
    { type: 'userMessage', id: 'opening', content: [{ type: 'text', text: 'Begin the example.' }] },
    { type: 'agentMessage', id: 'reply', text: 'Beginning.', phase: 'commentary' },
    { type: 'commandExecution', id: 'exec-one', command: 'echo one', status: 'completed', aggregatedOutput: 'one' },
    { type: 'commandExecution', id: 'exec-two', command: 'echo two', status: 'completed', aggregatedOutput: 'two' },
    { type: 'reasoning', id: 'thinking', summary: [], content: [] },
    { type: 'userMessage', id: 'follow-up', content: [{ type: 'text', text: 'Keep the change local.' }] },
  ] };
  const record = (type: string, payload: any) => JSON.stringify({ type, payload });
  const canonical = (item: any) => record('event_msg', { type: 'item_completed', turn_id: 'turn', item });
  const live = parseRollout([
    record('session_meta', { history_mode: 'paginated' }), record('event_msg', { type: 'task_started', turn_id: 'turn' }),
    canonical({ type: 'UserMessage', id: 'opening', content: native.items[0].content }),
    canonical({ type: 'AgentMessage', id: 'reply', content: [{ type: 'Text', text: 'Beginning.' }], phase: 'commentary' }),
    record('response_item', { type: 'custom_tool_call', id: 'model-wrapper', call_id: 'wrapper-call', input: 'const r=await tools.exec_command({cmd:"echo one"});text(r);' }),
    canonical({ type: 'CommandExecution', id: 'exec-one', command: ['echo', 'one'], status: 'completed', aggregated_output: 'one' }),
    canonical({ type: 'CommandExecution', id: 'exec-two', command: ['echo', 'two'], status: 'completed', aggregated_output: 'two' }),
    canonical({ type: 'Reasoning', id: 'thinking', summary_text: [], raw_content: [] }),
    canonical({ type: 'UserMessage', id: 'follow-up', content: native.items[5].content }),
  ].join('\n')).turn;
  for (const events of [[historyEvent({ data: [native] }), snapshotEvent(live, { source: 'live' })], [snapshotEvent(live, { source: 'live' }), historyEvent({ data: [native] })]]) {
    const store = createConversationStore({ threadId: 'thread' });
    for (const event of events) store.dispatch(event);
    expect(store.turn('turn').items.map((item: any) => item.id)).toEqual(native.items.map(item => item.id));
    expect(store.turn('turn').items.filter((item: any) => item.type === 'commandExecution')).toHaveLength(2);
    expect(store.turn('turn').items.at(-1).content[0].text).toBe('Keep the change local.');
    assertConversationInvariants(store);
  }
});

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
