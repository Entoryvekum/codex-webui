import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { contextUsageValue, createContextUsageView } from '../public/context-usage.js';

const usage = { last: { totalTokens: 32000, inputTokens: 30000, cachedInputTokens: 20000, outputTokens: 2000, reasoningOutputTokens: 800 }, total: { totalTokens: 9000000 }, modelContextWindow: 128000 };

test('context uses the last reported tokens rather than accumulated usage or double-counted subsets', () => {
  expect(contextUsageValue(usage)).toEqual({ usedTokens: 32000, contextWindow: 128000, percent: 25, remainingTokens: 96000, input: 30000, cached: 20000, output: 2000, reasoning: 800 });
  expect(contextUsageValue({ ...usage, last: { totalTokens: 10000 } }).usedTokens).toBe(10000);
});
test('missing values stay unknown while reported zero and over-window counts stay accurate', () => {
  expect(contextUsageValue({ last: { totalTokens: null }, modelContextWindow: null })).toMatchObject({ usedTokens: null, contextWindow: null, percent: null });
  expect(contextUsageValue({ last: { totalTokens: 0 }, modelContextWindow: 1000 })).toMatchObject({ usedTokens: 0, percent: 0 });
  expect(contextUsageValue({ last: { totalTokens: 2000 }, modelContextWindow: 1000 })).toMatchObject({ usedTokens: 2000, percent: 200, remainingTokens: 0 });
  for (const invalid of [-1, Infinity, NaN, '200']) expect(contextUsageValue({ last: { totalTokens: invalid } }).usedTokens).toBeNull();
});
test('the visible meter opens details with keyboard access and distinguishes unknown and pre-compaction reports', () => {
  const dom = new JSDOM('<div id="context"></div><input>'), root = dom.window.document.querySelector('#context')!;
  try {
    const view = createContextUsageView({ root });
    expect(root.querySelector('button')!.textContent).toContain('— / —');
    view.render({ tokenUsage: usage });
    const trigger = root.querySelector('button')!, panel = root.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(trigger.textContent).toContain('32k / 128k · 25%'); trigger.click(); expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain('32,000'); expect(panel.textContent).toContain('20,000');
    view.render({ tokenUsage: usage, awaitingUsageAfterCompaction: true }); expect(panel.hidden).toBe(false);
    expect(panel.querySelector('strong')!.textContent).toBe('Last report before compaction');
    panel.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel.hidden).toBe(true); expect(dom.window.document.activeElement).toBe(trigger);
    view.render({ tokenUsage: { last: { totalTokens: 1500 }, modelContextWindow: 1000 } });
    expect(trigger.textContent).toContain('150%'); expect(root.querySelector('[role="meter"]')!.getAttribute('aria-valuenow')).toBe('100');
    trigger.click(); dom.window.document.querySelector('input')!.click(); expect(panel.hidden).toBe(true);
  } finally { dom.window.close() }
});
