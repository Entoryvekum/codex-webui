import { agentMessageText, renderAssistantMarkdown, renderItemImages } from '../rendering.js';
import { TERMINAL } from './events.js';

const activityTypes = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'subAgentActivity',
  'webSearch',
  'reasoning',
  'plan',
  'imageView',
]);
const textFromInput = (content) =>
  (content || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');

// The only owner of conversation node identities and placements. Presenters
// below paint content/actions; they never merge protocol facts back into data.
export function createConversationView({
  root,
  caches,
  cwd,
  userActions,
  assistantActions,
  createActivity,
  paintActivity,
  finishTurn,
  finishActivity = () => {},
  itemChanged = () => {},
  disposeItem = () => {},
  translate = (text) => text,
  requestFrame = (callback) => callback(),
  cancelFrame = () => {},
  onStreamPaint = () => {},
}) {
  const document = root.ownerDocument,
    containers = new Map(),
    nodes = new Map(),
    outputs = new Map(),
    fingerprints = new Map(),
    renderedBodies = new Map(),
    turnFingerprints = new Map(),
    groups = new Map();
  const pending = new Map(),
    activityParents = new Map(),
    activityBoxes = new Map();
  let frame = null;
  function cancelPending() {
    if (frame?.id !== undefined) cancelFrame(frame.id);
    frame = null;
    pending.clear();
  }
  function paintAgentBody(item, node) {
    const body = node.querySelector('.message-text'),
      text = agentMessageText(item, body.dataset.raw || '');
    const directory = cwd(item),
      images = renderItemImages(item, {
        cwd: directory,
        className: 'message-image-grid structured-message-images',
        excludeText: text,
      });
    const signature = JSON.stringify([text, directory, images]);
    if (renderedBodies.get(item._key) === signature) return;
    body.dataset.raw = text;
    body.innerHTML = renderAssistantMarkdown(text, { cwd: directory }) + images;
    renderedBodies.set(item._key, signature);
  }
  function flush() {
    const queued = [...pending.values()];
    cancelPending();
    let painted = false;
    for (const { store, context, turnId, itemId, key } of queued) {
      if (!store.isCurrent(context)) continue;
      const item = store.item(turnId, itemId, true),
        node = nodes.get(key);
      if (!item || item._key !== key || !node || !root.contains(node)) continue;
      if (item.type === 'agentMessage') paintAgentBody(item, node);
      else {
        const group = activityParents.get(key);
        if (!group?.contains(node)) continue;
        paintActivity(item, group, String(item.id));
        finishActivity(group);
      }
      fingerprints.set(key, JSON.stringify(item));
      painted = true;
    }
    if (painted) onStreamPaint();
  }
  function streamDelta(store, event, item = store.item(event.turnId, event.itemId, true)) {
    if (
      event.type !== 'delta' ||
      !item ||
      !['agentMessage', 'reasoning', 'commandExecution', 'fileChange'].includes(item.type)
    )
      return false;
    const node = nodes.get(item._key);
    if (
      !node ||
      !root.contains(node) ||
      (item.type !== 'agentMessage' && !activityParents.get(item._key)?.contains(node))
    )
      return false;
    pending.set(item._key, {
      store,
      context: store.context(),
      turnId: event.turnId,
      itemId: event.itemId,
      key: item._key,
    });
    if (!frame) {
      // The token also supports synchronous frame clocks used by embedders.
      const token = {};
      frame = token;
      token.id = requestFrame(() => {
        if (frame === token) flush();
      });
    }
    return true;
  }
  const place = (parent, ordered) => {
    let cursor = parent.firstElementChild;
    for (const node of ordered) {
      if (node === cursor) cursor = cursor.nextElementSibling;
      else parent.insertBefore(node, cursor);
    }
  };
  function container(key, turnId) {
    let section = containers.get(key);
    if (!section) {
      section = document.createElement('section');
      section.className = 'conversation-turn';
      section.dataset.conversationTurn = key;
      const inputs = document.createElement('div');
      inputs.className = 'turn-inputs';
      section.append(inputs);
      containers.set(key, section);
    }
    section.dataset.turnId = turnId;
    return section;
  }
  function timeline(section, turnId) {
    let node = caches.turns.get(turnId);
    if (!node) {
      node = document.createElement('article');
      node.className = 'turn assistant-turn native-turn-timeline';
      node.dataset.turnId = turnId;
      node.innerHTML =
        '<div class="assistant-body"><div class="turn-event-stream"></div></div><div class="turn-final-slot"></div><div class="turn-end-note" data-turn-end-note role="status" hidden></div><div class="worked-for-divider" data-worked-for-divider hidden><span hidden></span><div></div></div>';
      caches.turns.set(turnId, node);
      caches.dividers.set(turnId, node.querySelector('[data-worked-for-divider]'));
    }
    if (node.parentElement !== section) section.append(node);
    return node;
  }
  function userNode(item, turnId, pending = null) {
    let node = nodes.get(item._key);
    if (!node) {
      node = document.createElement('article');
      node.innerHTML = '<div class="user-message"></div>';
      nodes.set(item._key, node);
    }
    node.className = `turn user-turn${pending ? ' pending-user-turn' : ''}${node.classList.contains('editing') ? ' editing' : ''}`;
    node.dataset.turnId = turnId || 'optimistic';
    node.dataset.itemId = item.id;
    if (pending) {
      node.dataset.clientUserMessageId = pending.clientUserMessageId;
      node.dataset.delivery = pending.status;
      node.title = translate(
        pending.status === 'awaiting-confirmation'
          ? 'Awaiting confirmation'
          : pending.status === 'failed'
            ? 'Message not sent'
            : '',
      );
    } else {
      delete node.dataset.clientUserMessageId;
      delete node.dataset.delivery;
      node.removeAttribute('title');
    }
    const text = textFromInput(item.content),
      body = node.querySelector('.user-message');
    if (body.textContent !== text) body.textContent = text;
    if (String(item.id).startsWith('local-')) node.dataset.optimisticUser = 'true';
    else delete node.dataset.optimisticUser;
    caches.items.set(item.id, node);
    userActions(node, item, turnId || 'optimistic');
    return node;
  }
  function render(store) {
    // Structural/lifecycle reads paint the latest store immediately, including
    // any text waiting for a frame. Never let an old frame undo that snapshot.
    cancelPending();
    const wantedSections = [],
      used = new Set(),
      projected = store.turns(true);
    if (projected.length || store.pending().length) root.querySelector('#emptyState')?.remove();
    for (const turn of projected) {
      const model = store.state.turns.get(turn.id),
        section = container(model.key, turn.id),
        output = timeline(section, turn.id);
      wantedSections.push(section);
      const turnFingerprint = JSON.stringify(turn);
      for (const item of turn.items) used.add(item._key);
      // Unchanged polls don't repaint Markdown, tool rows, editors or selected
      // output. Check owned nodes so a detached subtree can still be reconciled.
      if (
        turnFingerprints.get(model.key) === turnFingerprint &&
        turn.items.every((item) => {
          if (
            item.type === 'contextCompaction' ||
            !['userMessage', 'agentMessage', 'imageGeneration', ...activityTypes].includes(
              item.type,
            )
          )
            return true;
          const node = nodes.get(item._key);
          return (
            node &&
            section.contains(node) &&
            (item.type !== 'userMessage' ||
              node.querySelector('.user-message')?.textContent === textFromInput(item.content))
          );
        })
      )
        continue;
      turnFingerprints.set(model.key, turnFingerprint);
      const inputRoot = section.querySelector('.turn-inputs'),
        streamRoot = output.querySelector('.turn-event-stream'),
        finalRoot = output.querySelector('.turn-final-slot');
      const inputs = [],
        stream = [],
        finals = [],
        groupRows = new Map(),
        dirtyGroups = new Set(),
        turnFinished = TERMINAL.has(turn.status);
      let hasOutput = false,
        activity = null;
      for (let index = 0; index < turn.items.length; index++) {
        const item = turn.items[index],
          key = item._key;
        used.add(key);
        const fingerprint = JSON.stringify(item),
          changed = fingerprints.get(key) !== fingerprint;
        let node = nodes.get(key);
        if (item.type === 'userMessage') {
          node = userNode(item, turn.id);
          (hasOutput ? stream : inputs).push(node);
          activity = null;
        } else if (item.type === 'agentMessage') {
          hasOutput = true;
          activity = null;
          if (!node) {
            node = document.createElement('div');
            node.innerHTML = '<div class="message-text"></div>';
            nodes.set(key, node);
          }
          const commentary = item.phase === 'commentary' || index < turn.items.length - 1;
          node.className = commentary
            ? 'assistant-response assistant-commentary'
            : 'assistant-response';
          node.toggleAttribute('data-local-conversation-commentary', commentary);
          node.toggleAttribute(
            'data-local-conversation-final-assistant',
            !commentary && turnFinished,
          );
          if (changed) paintAgentBody(item, node);
          // Providers may omit phase and complete a message before more tools
          // arrive. Its current position is not evidence that the turn ended.
          // Keep placement independent so confirmation preserves selected text.
          assistantActions(node, turn.id, commentary, turnFinished);
          caches.items.set(item.id, node);
          (commentary ? stream : finals).push(node);
        } else if (activityTypes.has(item.type)) {
          hasOutput = true;
          const standalone = item.type === 'reasoning' || item.type === 'imageView';
          if (!activity || standalone) {
            const groupKey = `${model.key}:${key}`;
            activity = groups.get(groupKey);
            if (!activity) {
              activity = createActivity(turn.id, item.id, standalone);
              groups.set(groupKey, activity);
            }
            if (!activityBoxes.has(activity))
              activityBoxes.set(activity, activity.querySelector('.activity-items'));
            groupRows.set(activity, []);
            stream.push(activity);
          }
          // Attach before painting: expansion keys and summaries use ownership.
          const box = activityBoxes.get(activity);
          if (activity.parentElement !== streamRoot) streamRoot.append(activity);
          if (node && node.parentElement !== box) {
            const previousGroup = activityParents.get(key);
            if (previousGroup) dirtyGroups.add(previousGroup);
            const pair = outputs.get(key) || node.nextElementSibling;
            box.append(node);
            if (pair) box.append(pair);
          }
          if (activityParents.get(key) !== activity) dirtyGroups.add(activity);
          if (changed || !node) {
            const painted = paintActivity(item, activity, String(item.id));
            if (painted?.nodeType === 1) {
              if (node && node !== painted) {
                disposeItem(node);
                node.remove();
                outputs.get(key)?.remove();
                outputs.delete(key);
              }
              node = painted;
            }
            dirtyGroups.add(activity);
          }
          if (!node || node.dataset.itemId !== String(item.id))
            node = [...activity.querySelectorAll('[data-item-id]')].find(
              (row) => row.dataset.itemId === String(item.id),
            );
          nodes.set(key, node);
          activityParents.set(key, activity);
          const out = outputs.get(key) || node.nextElementSibling;
          outputs.set(key, out);
          groupRows.get(activity).push(node, out);
          if (standalone) activity = null;
        } else if (item.type === 'imageGeneration') {
          hasOutput = true;
          activity = null;
          if (!node) {
            node = document.createElement('div');
            node.className = 'assistant-generated-image';
            nodes.set(key, node);
          }
          if (changed)
            node.innerHTML =
              renderItemImages(item, { cwd: cwd(item), className: 'generated-image-grid' }) ||
              `<div class="generated-image-pending ${item.status === 'inProgress' ? 'loading-shimmer' : ''}">${item.status === 'failed' ? 'Image generation failed' : 'Generating image'}</div>`;
          caches.items.set(item.id, node);
          stream.push(node);
        } else if (item.type === 'contextCompaction') {
          hasOutput = true;
          activity = null;
        }
        fingerprints.set(key, fingerprint);
        if (changed) itemChanged(item, turn.id);
      }
      place(inputRoot, inputs);
      place(streamRoot, stream);
      place(finalRoot, finals);
      for (const [group, ordered] of groupRows) {
        place(activityBoxes.get(group), ordered);
        if (dirtyGroups.has(group)) finishActivity(group);
      }
      for (const [parent, desired] of [
        [inputRoot, inputs],
        [streamRoot, stream],
        [finalRoot, finals],
      ])
        for (const child of [...parent.children]) if (!desired.includes(child)) child.remove();
      output.dataset.interruptionSource = turn.interruptionSource || '';
      finishTurn(turn, output);
    }
    const pending = [];
    for (const record of store.pending()) {
      const item = { ...store.state.entities.get(record.key).data, _key: record.key };
      used.add(item._key);
      const node = userNode(item, '', record);
      if (record.kind === 'start') {
        const section = container(`provisional:${record.key}`, 'optimistic');
        section.querySelector('.turn-inputs').append(node);
        wantedSections.push(section);
      } else pending.push(node);
    }
    let list = root.querySelector(':scope > .pending-message-list');
    if (pending.length && !list) {
      list = document.createElement('div');
      list.className = 'pending-message-list';
      root.append(list);
    }
    if (list) {
      place(list, pending);
      if (!pending.length) list.remove();
    }
    const host = root.querySelector(':scope > .approval-card-host');
    // Insert complete turns, keeping history controls and the independent bottom
    // queue/approval regions. Existing nodes only move when their order changes.
    let cursor =
      [...root.children].find((node) =>
        node.matches('.conversation-turn,.pending-message-list,.approval-card-host'),
      ) || null;
    for (const section of wantedSections) {
      if (section === cursor) cursor = cursor.nextElementSibling;
      else root.insertBefore(section, cursor);
    }
    for (const [key, section] of containers)
      if (!wantedSections.includes(section)) {
        section.remove();
        containers.delete(key);
        turnFingerprints.delete(key);
      }
    if (list?.isConnected && list.nextElementSibling !== host) root.insertBefore(list, host);
    if (host && root.lastElementChild !== host) root.append(host);
    for (const [key, node] of nodes)
      if (!used.has(key)) {
        if (node) {
          disposeItem(node);
          node.remove();
          for (const [id, cached] of caches.items) if (cached === node) caches.items.delete(id);
        }
        outputs.get(key)?.remove();
        outputs.delete(key);
        nodes.delete(key);
        fingerprints.delete(key);
        renderedBodies.delete(key);
        activityParents.delete(key);
      }
    for (const [key, group] of groups)
      if (!root.contains(group)) {
        const turnId = group.closest('[data-turn-id]')?.dataset.turnId;
        if (caches.activities?.get(turnId) === group) caches.activities.delete(turnId);
        groups.delete(key);
        activityBoxes.delete(group);
      }
    for (const [id, node] of caches.turns)
      if (!root.contains(node)) {
        caches.turns.delete(id);
        caches.dividers.delete(id);
      }
  }
  function reset() {
    cancelPending();
    for (const node of nodes.values()) if (node) disposeItem(node);
    containers.clear();
    nodes.clear();
    outputs.clear();
    fingerprints.clear();
    renderedBodies.clear();
    turnFingerprints.clear();
    groups.clear();
    activityParents.clear();
    activityBoxes.clear();
    caches.items.clear();
    caches.turns.clear();
    caches.dividers.clear();
    caches.activities?.clear();
  }
  const resources = () => ({
    nodes: nodes.size,
    activityGroups: groups.size,
    activityBoxes: activityBoxes.size,
    outputs: outputs.size,
    turnSnapshots: turnFingerprints.size,
    pendingPaints: pending.size,
  });
  return { render, streamDelta, flush, reset, resources };
}
