import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createConversationView } from '../public/conversation/view.js';
import { createConversationStore } from '../public/conversation/store.js';
import { snapshotEvent, historyEvent } from '../public/conversation/events.js';
import { running, previous, user } from './fixtures/conversation/inputs';
import { seededSchedule } from './helpers/conversation-scheduler';
import { assertConversationInvariants } from '../public/conversation/store.js';

function setup(overrides = {}) {
  const dom = new JSDOM('<main id="conversation"></main>'), root = dom.window.document.querySelector('main')!;
  const store = createConversationStore({ threadId: 'thread' }), caches = { items: new Map(), turns: new Map(), dividers: new Map() };
  const view = createConversationView({ root, caches, cwd: () => '', userActions() {}, assistantActions() {}, createActivity() { throw new Error('Unexpected activity') }, paintActivity() {}, finishTurn(turn, node) { node.querySelector('[data-worked-for-divider]').hidden = turn.status === 'inProgress' }, ...overrides });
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

test('completion and ID confirmation preserve the selected assistant text nodes', () => {
  const { dom, root, store, caches } = setup();
  try {
    store.dispatch(snapshotEvent(running));
    const body = caches.items.get('native-answer').querySelector('.message-text'), paragraph = body.firstChild, range = dom.window.document.createRange();
    range.selectNodeContents(body); dom.window.getSelection()!.addRange(range);
    store.dispatch(snapshotEvent({ ...running, status: 'completed', items: running.items.map(item => ({ ...item, status: 'completed' })) }));
    expect(body.firstChild).toBe(paragraph); expect(dom.window.getSelection()!.toString()).toContain('example answer');
  } finally { dom.window.close() }
});

test('a last assistant message is not final until the turn ends, without moving its body on completion', () => {
  const actions: any[] = [];
  const { dom, root, store, caches } = setup({ assistantActions(node, turnId, commentary, turnFinished) { actions.push({ turnId, commentary, turnFinished }) } });
  try {
    store.dispatch(snapshotEvent({ id: 'turn', status: 'inProgress', items: [{ id: 'response', type: 'agentMessage', status: 'completed', text: 'A phase-less message before more work.' }] }));
    const response = caches.items.get('response'), parent = response.parentElement, body = response.querySelector('.message-text');
    const range = dom.window.document.createRange(); range.selectNodeContents(body); dom.window.getSelection()!.addRange(range);
    const selection = dom.window.getSelection()!.toString();
    expect(root.querySelector('[data-local-conversation-final-assistant]')).toBeNull();
    expect(actions.at(-1)).toMatchObject({ commentary: false, turnFinished: false });
    store.dispatch(snapshotEvent({ id: 'turn', status: 'completed', items: [] }));
    expect(root.querySelector('[data-local-conversation-final-assistant]')).toBe(response);
    expect(actions.at(-1)).toMatchObject({ commentary: false, turnFinished: true });
    expect(response.parentElement).toBe(parent); expect(response.querySelector('.message-text')).toBe(body);
    expect(dom.window.getSelection()!.toString()).toBe(selection);
  } finally { dom.window.close() }
});

test('seeded input schedules keep DOM ownership consistent after every transition', () => {
  for (let seed = 1; seed <= 32; seed++) {
    const { dom, root, store } = setup();
    try {
      store.dispatch({ type: 'submit', clientUserMessageId: 'client-one', input: user().content, kind: 'start' });
      const schedule = seededSchedule([
        [snapshotEvent(running), snapshotEvent({ id: running.id, status: 'completed', items: [] })],
        [historyEvent({ data: [previous] }), snapshotEvent({ id: running.id, items: [] })],
        [{ type: 'accepted', clientUserMessageId: 'client-one', turnId: running.id }, { type: 'delivery', clientUserMessageId: 'client-one', status: 'queued' }],
      ], seed);
      for (const event of schedule) {
        store.dispatch(event); assertConversationInvariants(store);
        const sections = [...root.querySelectorAll(':scope > [data-conversation-turn]')].filter(node => node.getAttribute('data-turn-id') !== 'optimistic');
        expect(sections.map(node => node.getAttribute('data-turn-id')), `seed ${seed}`).toEqual(store.state.order);
        for (const turn of store.turns()) {
          const section = sections.find(node => node.getAttribute('data-turn-id') === turn.id)!;
          expect(section.querySelectorAll('.user-turn')).toHaveLength(turn.items.filter(item => item.type === 'userMessage').length);
          expect(section.querySelector('.native-turn-timeline')!.getAttribute('data-turn-id')).toBe(turn.id);
        }
      }
    } finally { dom.window.close() }
  }
});

test('overlapping tool history orders intact row/output pairs and retains expansion', () => {
  let document: Document;
  const setupResult = setup({
    createActivity() { const node = document.createElement('div'); node.innerHTML = '<div class="activity-items"></div>'; return node },
    paintActivity(item, group) {
      const row = document.createElement('div'), out = document.createElement('div'); row.dataset.itemId = item.id; row.className = 'activity-item'; out.className = 'activity-output'; out.textContent = item.command;
      group.querySelector('.activity-items').append(row, out);
    },
  });
  const { dom, root, store } = setupResult; document = dom.window.document;
  try {
    const tool = (id: string) => ({ id, type: 'commandExecution', command: `echo ${id}` });
    store.dispatch(snapshotEvent({ id: running.id, items: [tool('a'), tool('c')] }));
    const original = root.querySelector('[data-item-id="c"]')!; original.classList.add('expanded');
    const output = original.nextElementSibling;
    store.dispatch(historyEvent({ data: [{ id: running.id, items: [tool('a'), tool('b'), tool('c')] }] }));
    expect([...root.querySelector('.activity-items')!.children].map(node => node.getAttribute('data-item-id') || node.textContent)).toEqual(['a', 'echo a', 'b', 'echo b', 'c', 'echo c']);
    expect(root.querySelector('[data-item-id="c"]')).toBe(original); expect(original.nextElementSibling).toBe(output); expect(original.classList.contains('expanded')).toBe(true);
  } finally { dom.window.close() }
});

function streamingFixture(overrides = {}) {
  const dom = new JSDOM('<main id="conversation"></main>'), root = dom.window.document.querySelector('main')!;
  const store = createConversationStore({ threadId: 'thread' }), caches = { items: new Map(), turns: new Map(), dividers: new Map() };
  let serial = 0;
  const activityRows = new WeakMap<Element, Map<string, Element>>();
  const frames = new Map<number, () => void>(), paints: string[] = [], summaries: Element[] = [], userActions: string[] = [];
  const view = createConversationView({
    root, caches, cwd: () => '', userActions(node, item) { userActions.push(item.id) }, assistantActions() {},
    requestFrame(run) { const id = ++serial; frames.set(id, run); return id }, cancelFrame(id) { frames.delete(id) },
    createActivity() { const node = dom.window.document.createElement('div'); node.innerHTML = '<div class="activity-items"></div>'; return node },
    paintActivity(item, group) {
      paints.push(item.id);
      const box = group.firstElementChild;
      if (!activityRows.has(group)) activityRows.set(group, new Map());
      const rows = activityRows.get(group)!;
      let row = rows.get(item.id);
      if (!row) { row = dom.window.document.createElement('div'); row.setAttribute('data-item-id', item.id); box.append(row, dom.window.document.createElement('pre')); rows.set(item.id, row) }
      row.nextElementSibling.textContent = item.aggregatedOutput || [...(item.summary || []), ...(item.content || [])].join('');
      return row;
    },
    finishActivity(group) { summaries.push(group) },
    finishTurn(turn, node) { node.querySelector('[data-worked-for-divider]').hidden = turn.status === 'inProgress' },
    ...overrides,
  });
  store.subscribe(event => { if (!view.streamDelta(store, event)) view.render(store) });
  const delta = (itemId: string, text: string, itemType = 'agentMessage', field = 'text') => store.dispatch({ type: 'delta', source: 'stream', turnId: 'turn', itemId, itemType, field, index: 0, delta: text });
  const snapshot = (items: any[], status = 'inProgress') => store.dispatch(snapshotEvent({ id: 'turn', status, items }));
  const flush = () => { for (const run of [...frames.values()]) run() };
  return { dom, root, store, view, caches, frames, paints, summaries, userActions, delta, snapshot, flush };
}

test('a burst of body deltas paints one frame without scanning 1200 earlier tools or projecting history', () => {
  const f = streamingFixture();
  try {
    f.snapshot([
      { id: 'opening', type: 'userMessage', content: [{ type: 'text', text: 'Original input' }] },
      ...Array.from({ length: 1200 }, (_, index) => ({ id: `tool-${index}`, type: 'commandExecution', status: 'completed', aggregatedOutput: 'old output' })),
      { id: 'response', type: 'agentMessage', text: '' },
    ]);
    const bubble = f.caches.items.get('opening'), oldTool = f.root.querySelector('[data-item-id="tool-0"]'), body = f.caches.items.get('response').querySelector('.message-text');
    const entity = f.store.lookup('turn', 'tool-0')!; let oldReads = 0;
    Object.defineProperty(entity.data, 'aggregatedOutput', { get() { oldReads++; return 'old output' }, enumerable: true });
    f.store.turns = () => { throw new Error('Streaming must not project entire history') };
    f.paints.length = 0; f.summaries.length = 0; f.userActions.length = 0;
    for (let index = 0; index < 80; index++) f.delta('response', '字');
    expect(f.frames.size).toBe(1);expect(body.textContent).toBe('');
    expect(f.store.item('turn', 'response')!.text).toBe('字'.repeat(80));
    f.flush();
    expect(body.dataset.raw).toBe('字'.repeat(80));expect(f.frames.size).toBe(0);expect(oldReads).toBe(0);
    expect(f.paints).toEqual([]);expect(f.summaries).toEqual([]);expect(f.userActions).toEqual([]);
    expect(f.caches.items.get('opening')).toBe(bubble);expect(bubble.isConnected).toBe(true);expect(f.root.querySelector('[data-item-id="tool-0"]')).toBe(oldTool);
  } finally { f.view.reset(); f.dom.window.close() }
});

test('tool output deltas repaint only that tool and its summary once per frame', () => {
  const f = streamingFixture();
  try {
    f.snapshot([{ id: 'tool', type: 'commandExecution', status: 'inProgress', aggregatedOutput: '' }]);
    const row = f.root.querySelector('[data-item-id="tool"]')!;row.classList.add('expanded');
    f.paints.length = 0;f.summaries.length = 0;
    f.delta('tool', 'line 1\n', 'commandExecution', 'aggregatedOutput');f.delta('tool', 'line 2', 'commandExecution', 'aggregatedOutput');
    expect(f.paints).toEqual([]);f.flush();
    expect(f.paints).toEqual(['tool']);expect(f.summaries).toHaveLength(1);expect(row.nextElementSibling.textContent).toBe('line 1\nline 2');expect(row.classList.contains('expanded')).toBe(true);
  } finally { f.view.reset();f.dom.window.close() }
});

test('reasoning deltas in one group merge into one paint without losing separate members', () => {
  const f = streamingFixture();
  try {
    f.snapshot([{ id: 'r1', type: 'reasoning', content: ['one'], summary: [] }, { id: 'r2', type: 'reasoning', content: ['two'], summary: [] }]);
    f.paints.length = 0;
    f.delta('r1', 'A', 'reasoning', 'content');f.delta('r2', 'B', 'reasoning', 'content');
    expect(f.frames.size).toBe(1);f.flush();
    expect(f.paints).toEqual(['r1']);expect(f.root.querySelector('[data-item-id="r1"]')!.nextElementSibling!.textContent).toBe('oneAtwoB');
    expect(f.store.item('turn', 'r2', true)!.content).toEqual(['oneA', 'twoB']);
  } finally { f.view.reset();f.dom.window.close() }
});

test('completion immediately paints buffered final text and stale frames cannot undo it', () => {
  const f = streamingFixture();
  try {
    f.snapshot([{ id: 'response', type: 'agentMessage', text: 'First' }]);
    f.delta('response', ' and last');const stale = [...f.frames.values()][0];
    f.snapshot([], 'completed');
    expect(f.root.querySelector('.message-text')!.getAttribute('data-raw')).toBe('First and last');
    expect(f.root.querySelector('[data-worked-for-divider]')!.hidden).toBe(false);expect(f.frames.size).toBe(0);
    stale();expect(f.root.querySelector('.message-text')!.getAttribute('data-raw')).toBe('First and last');
  } finally { f.view.reset();f.dom.window.close() }
});

test('navigation cancels buffered paints even when the next conversation reuses IDs', () => {
  const f = streamingFixture();
  try {
    f.snapshot([{ id: 'response', type: 'agentMessage', text: 'Old' }]);f.delta('response', ' pending');
    const stale = [...f.frames.values()][0];f.view.reset();f.root.replaceChildren();f.store.reset({ threadId: 'other' });
    f.snapshot([{ id: 'response', type: 'agentMessage', text: 'New conversation' }]);stale();
    expect(f.root.querySelector('.message-text')!.getAttribute('data-raw')).toBe('New conversation');expect(f.frames.size).toBe(0);
  } finally { f.view.reset();f.dom.window.close() }
});

test('a late history page flushes current text through structural reconciliation and preserves older selection', () => {
  const f = streamingFixture();
  try {
    f.snapshot([{ id: 'response', type: 'agentMessage', text: 'Current' }]);f.delta('response', ' live');
    f.store.dispatch(historyEvent({ data: [{...previous,items:[...previous.items,{id:'old-selected-answer',type:'agentMessage',text:'Keep this older selection'}]}] }));
    expect(f.caches.items.get('response').querySelector('.message-text').dataset.raw).toBe('Current live');expect(f.frames.size).toBe(0);
    const oldBody = f.caches.items.get('old-selected-answer').querySelector('.message-text'), range = f.dom.window.document.createRange();
    range.selectNodeContents(oldBody);f.dom.window.getSelection()!.addRange(range);const selection = f.dom.window.getSelection()!.toString();
    f.delta('response', ' after page');f.flush();
    expect(f.dom.window.getSelection()!.toString()).toBe(selection);expect(oldBody.isConnected).toBe(true);
  } finally { f.view.reset();f.dom.window.close() }
});

test('replaced contexts release removed activities, aliases and detached group caches', () => {
  let released = 0;
  const f = streamingFixture({disposeItem(node) { if (node.hasAttribute('data-item-id')) released++ }});
  try {
    for (let generation = 0; generation < 40; generation++) {
      f.store.reset({threadId:'thread'});
      f.snapshot([{id:`response-${generation}`,type:'agentMessage',text:'Small response'},{id:`tool-${generation}`,type:'commandExecution',status:'inProgress',aggregatedOutput:'small output'}]);
      expect(f.view.resources()).toEqual({nodes:2,activityGroups:1,activityBoxes:1,outputs:1,turnSnapshots:1,pendingPaints:0});
      expect(f.caches.items.size).toBe(1);expect(f.caches.turns.size).toBe(1);
    }
    expect(released).toBe(39);
    f.view.reset();expect(released).toBe(40);expect(f.caches.items.size).toBe(0);expect(f.caches.turns.size).toBe(0);
    expect(Object.values(f.view.resources()).every(value=>value===0)).toBe(true);
  } finally { f.view.reset();f.dom.window.close() }
});
