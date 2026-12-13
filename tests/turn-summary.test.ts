import { expect, test } from 'bun:test';
import {
  completionDate,
  formatCompletionTime,
  formatWorkedDuration,
  turnDurationMs,
} from '../public/conversation/turn-summary.js';

test('elapsed time includes zero, short and exactly one-minute turns', () => {
  expect([0, 900, 4000, 60000, 64000].map(formatWorkedDuration)).toEqual([
    '0s',
    '0s',
    '4s',
    '1m',
    '1m 4s',
  ]);
  expect(formatWorkedDuration(undefined)).toBeNull();
  expect(turnDurationMs({ startedAt: 100, completedAt: 104 })).toBe(4000);
  expect(turnDurationMs({ startedAtMs: 1000, completedAtMs: 1500 })).toBe(500);
});

test('completion date uses local calendar days and includes the year only when needed', () => {
  const now = new Date(2026, 11, 13, 9, 0);
  expect(formatCompletionTime(new Date(2026, 11, 13, 3, 4), now, 'zh-CN')).toBe('03:04');
  expect(formatCompletionTime(new Date(2026, 11, 12, 23, 59), now, 'zh-CN')).toBe('12月12日 23:59');
  expect(formatCompletionTime(new Date(2025, 11, 13, 3, 4), now, 'zh-CN')).toBe(
    '2025年12月13日 03:04',
  );
  expect(formatCompletionTime(new Date(2025, 11, 13, 3, 4), now, 'en')).toBe('2025/12/13 03:04');
  expect(completionDate({ completedAt: 100 })?.getTime()).toBe(100000);
  expect(completionDate({})).toBeNull();
});
