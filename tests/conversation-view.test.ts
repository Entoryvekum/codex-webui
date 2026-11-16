import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createConversationView } from '../public/conversation/view.js';
import { createConversationStore } from '../public/conversation/store.js';
import { snapshotEvent, historyEvent } from '../public/conversation/events.js';
import { running, previous, user } from './fixtures/conversation/inputs';

function setup() {
  const dom = new JSDOM('<main id="conversation"></main>'), root = dom.window.document.querySelector('main')!;
  const store = createConversationStore({ threadId: 'thread' }), caches = { items: new Map(), turns: new Map(), dividers: new Map() };
  const view = createConversationView({ root, caches, cwd: () => '', userActions() {}, assistantActions() {}, createActivity() { throw new Error('Unexpected activity') }, paintActivity() {}, finishTurn(turn, node) { node.querySelector('[data-worked-for-divider]').hidden = turn.status === 'inProgress' } });
  store.subscribe(() => view.render(store));
  return { dom, root, store, caches };
}

test('history inserts complete turn containers while preserving selected live text', () => {
  const { dom, root, store, caches } = setup();
  try {
    store.dispatch(snapshotEvent(running));
    const bubble = caches.items.get('native-user'), body = caches.items.get('native-answer').querySelector('.message-text'), range = dom.window.document.createRange();
    range.selectNodeContents(body); dom.window.getSelection()!.addRange(range);
    store.dispatch(historyEvent({ data: [previous] }));
    expect([...root.children].map(node => node.getAttribute('data-turn-id'))).toEqual([previous.id, running.id]);
    expect(bubble.closest('[data-conversation-turn]')).toBe(body.closest('[data-conversation-turn]'));
    expect(caches.items.get('native-user')).toBe(bubble); expect(dom.window.getSelection()!.toString()).toContain('example answer');
  } finally { dom.window.close() }
});

test('queue acknowledgment moves the same bubble into its turn and future output follows it', () => {
  const { dom, root, store, caches } = setup();
  try {
    store.dispatch(snapshotEvent(running));
    store.dispatch({ type: 'submit', clientUserMessageId: 'steer-client', kind: 'steer', input: user().content });
    const bubble = root.querySelector('.pending-user-turn'); expect(bubble).not.toBeNull();
    store.dispatch({ type: 'accepted', clientUserMessageId: 'steer-client', turnId: running.id });
    store.dispatch({ type: 'item', turnId: running.id, item: { id: 'after', type: 'agentMessage', text: 'After steering' } });
    expect(bubble!.classList.contains('pending-user-turn')).toBe(false);
    expect(bubble!.parentElement!.classList.contains('turn-event-stream')).toBe(true);
    expect(bubble!.compareDocumentPosition(caches.items.get('after')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally { dom.window.close() }
});

test('native confirmation keeps the local node, duplicate snapshots add nothing', () => {
  const { dom, root, store, caches } = setup();
  try {
    store.dispatch({ type: 'submit', clientUserMessageId: 'client-one', kind: 'start', input: user().content });
    const bubble = root.querySelector('.user-turn'); store.dispatch(snapshotEvent(running));
    for (let i = 0; i < 3; i++) store.dispatch(snapshotEvent(running));
    expect(caches.items.get('native-user')).toBe(bubble); expect(root.querySelectorAll('.user-turn')).toHaveLength(1);
    expect(root.querySelectorAll('[data-conversation-turn]')).toHaveLength(1);
  } finally { dom.window.close() }
});

test('terminal divider remains present through partial snapshots', () => {
  const { dom, root, store } = setup();
  try {
    store.dispatch(snapshotEvent({ ...running, status: 'interrupted' }));
    store.dispatch(snapshotEvent({ id: running.id, status: 'inProgress', items: [] }));
    expect((root.querySelector('[data-worked-for-divider]') as HTMLElement).hidden).toBe(false);
  } finally { dom.window.close() }
});
