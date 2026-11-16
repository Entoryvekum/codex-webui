import { expect, test } from 'bun:test';
import { createConversationDiagnostics } from '../public/conversation/diagnostics.js';
import { createConversationStore } from '../public/conversation/store.js';

test('diagnostics whitelist metadata and pseudonymize identities', () => {
  const diagnostics = createConversationDiagnostics({ salt: 'fixed-test' });
  diagnostics.record({ type: 'delta', source: 'stream', itemId: '/private/file', delta: 'secret body', apiKey: 'secret-key', error: { message: 'private failure' }, profile: 'private-profile' }, { context: { generation: 1, threadId: 'private-thread' }, revision: 2, order: [], queue: [] });
  const output = JSON.stringify(diagnostics.export());
  for (const privateValue of ['secret body', 'secret-key', '/private/file', 'private failure', 'private-profile', 'private-thread']) expect(output).not.toContain(privateValue);
  expect(diagnostics.export().entries[0]).toMatchObject({ event: 'delta', source: 'stream', generation: 1, revision: 2 });
});

test('diagnostics bound entry count and bytes without an unbounded ID map', () => {
  const diagnostics = createConversationDiagnostics({ maxEntries: 4, maxBytes: 700, salt: 'test' });
  for (let i = 0; i < 1000; i++) diagnostics.record({ type: 'snapshot', turn: { id: `turn-${i}`, status: 'inProgress' }, text: 'x'.repeat(10000) }, { context: {}, revision: i, order: [], queue: [] });
  expect(diagnostics.export().entries.length).toBeLessThanOrEqual(4); expect(diagnostics.bytes).toBeLessThanOrEqual(700);
  expect(diagnostics.export().entries.at(-1).seq).toBe(1000);
  diagnostics.clear(); expect(diagnostics.bytes).toBe(0); expect(diagnostics.export().entries).toEqual([]);
});

test('the store records rejected generations without leaking their payloads', () => {
  const diagnostics = createConversationDiagnostics({ salt: 'test' });
  const store = createConversationStore({ threadId: 'first' }, { diagnostics }), fence = store.readFence();
  store.reset({ threadId: 'second' });
  store.dispatch({ type: 'snapshot', turn: { id: 'old', items: [{ text: 'Private payload' }] }, ...fence });
  expect(diagnostics.export().entries[0].reason).toBe('stale-context');
  expect(JSON.stringify(diagnostics.export())).not.toContain('Private payload');
});
