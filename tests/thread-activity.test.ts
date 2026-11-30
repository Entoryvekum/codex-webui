import { expect, test } from 'bun:test';
import { createThreadActivityTracker, nativeThreadActivity } from '../thread-activity.js';

test('native activity distinguishes running, waiting and unloaded sessions', () => {
  expect(nativeThreadActivity({ type: 'idle' })).toBe('idle');
  expect(nativeThreadActivity({ type: 'active', activeFlags: [] })).toBe('running');
  expect(nativeThreadActivity({ type: 'active', activeFlags: ['waitingOnApproval'] })).toBe('waitingOnApproval');
  expect(nativeThreadActivity({ type: 'active', activeFlags: ['waitingOnUserInput'] })).toBe('waitingOnUserInput');
  expect(nativeThreadActivity({ type: 'systemError' })).toBe('unknown');
  expect(nativeThreadActivity({ type: 'notLoaded' })).toBeNull();
});

test('late reads cannot replace newer events or newer poll results', () => {
  const tracker = createThreadActivityTracker(), old = tracker.beginRead();
  tracker.update('a', 'running');
  tracker.apply([{ id: 'a', activity: 'idle' }], old);
  expect(tracker.get('a')).toBe('running');
  const newer = tracker.beginRead();
  tracker.apply([{ id: 'a', activity: 'waitingOnApproval' }, { id: 'b', activity: 'idle' }], newer);
  tracker.apply([{ id: 'a', activity: 'idle' }, { id: 'b', activity: 'running' }], old);
  expect(tracker.get('a')).toBe('waitingOnApproval');
  expect(tracker.get('b')).toBe('idle');
});

test('disconnect invalidates previous status and in-flight reads until reconfirmed', () => {
  const tracker = createThreadActivityTracker();
  tracker.update('a', 'running');
  const old = tracker.beginRead();
  tracker.disconnect();
  tracker.apply([{ id: 'a', activity: 'running' }], old);
  expect(tracker.get('a')).toBe('unknown');
  tracker.apply([{ id: 'a', status: { type: 'idle' } }], tracker.beginRead());
  expect(tracker.get('a')).toBe('idle');
  expect(tracker.get('a', false)).toBe('unknown');
  tracker.remove('a');expect(tracker.get('a')).toBe('unknown');
});

test('completion of a previous turn cannot stop a newer running turn', () => {
  const tracker = createThreadActivityTracker();
  tracker.startTurn('a', 'old');tracker.startTurn('a', 'new');
  tracker.update('a', 'waitingOnApproval');tracker.finishTurn('a', 'old');
  expect(tracker.get('a')).toBe('waitingOnApproval');
  tracker.finishTurn('a', 'new');expect(tracker.get('a')).toBe('idle');
});
