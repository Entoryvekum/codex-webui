import { expect, test } from 'bun:test';
import { createModelSettings } from '../public/model-settings.js';

function fixture() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
  return { values, storage, settings: createModelSettings(storage) };
}

test('legacy global choices seed only the new-chat draft, never existing conversations', () => {
  const { values, settings } = fixture();
  values.set('codex-webui-model', 'global-model');values.set('codex-webui-effort:global-model', 'low');
  expect(settings.current(null)).toEqual({ model: 'global-model', effort: 'low' });
  expect(settings.current({ id: 'old', model: 'actual-model', reasoningEffort: 'xhigh' })).toEqual({ model: 'actual-model', effort: 'xhigh' });
  expect(settings.current({ id: 'unknown' })).toEqual({});
});

test('drafts and each conversation retain independent pending choices across refresh', () => {
  const { storage, settings } = fixture();
  const a = { id: 'a', model: 'model-a', reasoningEffort: 'high' }, b = { id: 'b', model: 'model-a', reasoningEffort: 'low' };
  settings.choose(null, { model: 'draft-model', effort: 'medium' });
  settings.choose('b', { model: 'model-b', effort: 'xhigh' });
  expect(settings.current(a)).toEqual({ model: 'model-a', effort: 'high' });
  expect(settings.current(b)).toEqual({ model: 'model-b', effort: 'xhigh' });
  const refreshed = createModelSettings(storage);
  expect(refreshed.current(b)).toEqual(settings.current(b));
  expect(refreshed.current(null)).toEqual(settings.current(null));
});

test('confirmed choices release overrides so later CLI changes can be shown', () => {
  const { settings } = fixture(), thread = { id: 'a', model: 'old' };
  settings.remember(thread);settings.choose('a', { model: 'new', effort: 'high' });
  settings.confirm('a', { model: 'new', effort: 'high' }, settings.pending('a'));
  expect(settings.pending('a')).toEqual({});
  settings.observe({ id: 'a', model: 'cli-model', reasoningEffort: 'low' });
  expect(settings.current(thread)).toEqual({ model: 'cli-model', effort: 'low' });
});

test('late read responses and acknowledgments preserve newer native settings and unsent picks', () => {
  const { settings } = fixture(), thread = { id: 'a', model: 'old' };
  settings.remember(thread);const oldRead = settings.beginRead();
  settings.choose('a', { model: 'sent', effort: 'high' });const sent = settings.pending('a');
  settings.choose('a', { model: 'next', effort: 'low' });
  settings.confirm('a', { model: 'sent', effort: 'high' }, sent);
  settings.observe({ id: 'a', model: 'old', reasoningEffort: 'medium' }, oldRead);
  expect(settings.current(thread)).toEqual({ model: 'next', effort: 'low' });
  settings.remove('a');settings.observe({ id: 'a', model: 'sent', reasoningEffort: 'high' });
  expect(settings.current(thread)).toEqual({ model: 'sent', effort: 'high' });
});

test('a different model does not inherit another models native effort', () => {
  const { settings } = fixture(), thread = { id: 'a', model: 'old', reasoningEffort: 'xhigh' };
  settings.remember(thread);settings.choose('a', { model: 'new' });
  expect(settings.current(thread)).toEqual({ model: 'new' });
});

test('a delayed acknowledgment cannot overwrite a newer native settings notification', () => {
  const { settings } = fixture(), thread = { id: 'a', model: 'initial' };
  settings.remember(thread);settings.choose('a', { model: 'sent', effort: 'high' });
  const pending = settings.pending('a'), version = settings.beginRead();
  settings.observe({ id: 'a', model: 'newer-native', reasoningEffort: 'xhigh' });
  settings.confirm('a', { model: 'sent', effort: 'high' }, pending, version);
  expect(settings.current(thread)).toEqual({ model: 'newer-native', effort: 'xhigh' });
});
