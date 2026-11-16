import { TERMINAL } from './events.js';

const clone = value => value === undefined ? undefined : typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
const populated = value => Array.isArray(value) ? value.some(part => typeof part !== 'object' || part.type !== 'text' || part.text) : value !== '' && value != null;

// Merge ordering constraints without deleting absent entries. A history page
// with no overlap precedes known turns; a newly observed live turn follows them.
export function mergeOrder(current, incoming, prepend = false) {
  const result = [...current];
  let previous = null;
  for (let i = 0; i < incoming.length; i++) {
    const key = incoming[i];
    if (result.includes(key)) { previous = key; continue }
    const following = incoming.slice(i + 1).find(next => result.includes(next));
    const index = following ? result.indexOf(following) : previous ? result.indexOf(previous) + 1 : prepend ? 0 : result.length;
    result.splice(index, 0, key); previous = key;
  }
  return result;
}

export function createConversationStore(initial = {}) {
  let generation = 0, serial = 0;
  const state = {
    context: null, revision: 0, turns: new Map(), order: [], entities: new Map(), aliases: new Map(),
    submissions: new Map(), clients: new Map(), queue: [], activeTurnId: '', approvals: new Map(), usage: null, retiredTurns: new Set(), history: { initialized: false, cursor: null },
  };
  const listeners = new Set();
  const nativeAlias = (turnId, id) => JSON.stringify([turnId, String(id)]);
  const lookup = (turnId, id) => state.entities.get(state.aliases.get(nativeAlias(turnId, id)));

  function reset(context = {}) {
    generation++;
    state.context = { ...context, generation };
    state.retiredTurns = new Set(context.retiredTurnIds || []);
    state.history = { initialized: false, cursor: null };
    state.revision = 0; state.order = []; state.queue = []; state.activeTurnId = ''; state.usage = null;
    for (const key of ['turns', 'entities', 'aliases', 'submissions', 'clients', 'approvals']) state[key].clear();
    return state.context;
  }
  function isCurrent(context) {
    return !context || context.generation === state.context?.generation && context.threadId === state.context?.threadId && context.profile === state.context?.profile && context.provider === state.context?.provider;
  }
  function ensureTurn(id) {
    let turn = state.turns.get(id);
    if (!turn) {
      turn = { id, key: `turn:${++serial}`, data: { id }, order: [], fields: new Map(), version: 0, groups: new Map(), itemGroups: new Map(), activeGroup: null, needsReconcile: false, unverifiedIds: new Set() };
      state.turns.set(id, turn); state.order.push(id);
    }
    return turn;
  }
  function mergeFields(target, incoming, fields, event) {
    let changed = false;
    for (const [field, value] of Object.entries(incoming)) {
      if (field === 'items' || value === undefined) continue;
      if (event.source === 'history' && field !== 'id' && populated(target[field])) continue;
      if (event.since !== undefined && (fields.get(field) || 0) > event.since && populated(target[field])) continue;
      if (field === 'status' && TERMINAL.has(target.status) && !TERMINAL.has(value)) continue;
      // Empty acknowledgments/partial reads never erase known message content.
      if (['text', 'content', 'summary', 'aggregatedOutput'].includes(field) && !populated(value) && populated(target[field])) continue;
      if (['text', 'aggregatedOutput'].includes(field) && typeof value === 'string' && typeof target[field] === 'string' && target[field].startsWith(value)) continue;
      if (JSON.stringify(target[field]) === JSON.stringify(value)) continue;
      target[field] = clone(value); fields.set(field, state.revision); changed = true;
    }
    return changed;
  }
  function groupItem(turn, entity, isNew) {
    const item = entity.data;
    if (item.type !== 'reasoning') {
      if (isNew && item.type !== 'userMessage') {
        const group = turn.groups.get(turn.activeGroup);
        if (group) { group.settled = true; turn.activeGroup = null }
      }
      return;
    }
    let group = turn.groups.get(turn.itemGroups.get(entity.key));
    if (!group) {
      group = turn.groups.get(turn.activeGroup);
      if (!group || group.settled) {
        group = { id: item.id, members: [], tokens: 0, settled: false };
        turn.groups.set(group.id, group);
      }
      group.members.push(entity.key); turn.itemGroups.set(entity.key, group.id);
      if (!group.settled) turn.activeGroup = group.id;
    }
    if (Number(item.reasoningTokens) > 0) { group.tokens = Number(item.reasoningTokens); group.settled = true; turn.activeGroup = null }
  }
  function accept(clientId, turnId, event = {}) {
    const record = state.submissions.get(String(clientId));
    if (!record) return null;
    record.status = 'accepted'; record.turnId = turnId || record.turnId; record.version = state.revision;
    state.queue = state.queue.filter(id => id !== record.clientUserMessageId);
    if (record.turnId) {
      const turn = ensureTurn(record.turnId), entity = state.entities.get(record.key);
      // A successful start RPC identifies this turn's opening user message even
      // when older native history omits clientId. This is a turn/role binding,
      // never a search for matching text elsewhere in the conversation.
      if (record.kind !== 'steer') {
        const opening = turn.order.map(key => state.entities.get(key)).find(candidate => candidate.data.type === 'userMessage' && candidate.key !== entity.key);
        if (opening && !opening.data.clientId) {
          for (const alias of opening.aliases) { state.aliases.set(alias, entity.key); entity.aliases.add(alias) }
          mergeFields(entity.data, opening.data, entity.fields, {});
          turn.order = turn.order.map(key => key === opening.key ? entity.key : key).filter((key, index, all) => all.indexOf(key) === index);
          state.entities.delete(opening.key);
        }
      }
      const previousTurn = state.turns.get(entity.turnId);
      if (previousTurn && previousTurn !== turn) previousTurn.order = previousTurn.order.filter(key => key !== entity.key);
      entity.turnId = record.turnId;
      if (!turn.order.includes(entity.key)) {
        if (record.kind === 'steer') turn.order.push(entity.key); else turn.order.unshift(entity.key);
      }
      turn.version = state.revision;
    }
    return record;
  }
  function upsert(turnId, item, event = {}) {
    if (!item?.id || !turnId) return null;
    const turn = ensureTurn(turnId), clientId = item.clientId || item.clientUserMessageId;
    let entity = lookup(turnId, item.id), submission = clientId && state.submissions.get(String(clientId));
    if (submission) entity = state.entities.get(submission.key);
    if (!entity && item.type === 'userMessage' && !clientId) {
      const opening = [...state.submissions.values()].find(record => record.turnId === turnId && record.status === 'accepted' && record.kind !== 'steer' && !state.entities.get(record.key).aliases.size);
      if (opening) entity = state.entities.get(opening.key);
    }
    // Different source IDs are not guessed from their spelling or text. The
    // controller may bind a verified native/rollout mapping explicitly.
    const isNew = !entity;
    if (!entity) {
      entity = { key: `item:${++serial}`, turnId, data: {}, fields: new Map(), version: 0, aliases: new Set(), sources: new Set() };
      state.entities.set(entity.key, entity);
    }
    entity.turnId = turnId;
    const alias = nativeAlias(turnId, item.id);
    state.aliases.set(alias, entity.key); entity.aliases.add(alias);
    (entity.sources ||= new Set()).add(event.source || 'poll');
    entity.uncertain = entity.sources.size === 1 && entity.sources.has('live') && turn.unverifiedIds.has(String(item.id));
    if (clientId) state.clients.set(String(clientId), entity.key);
    if (mergeFields(entity.data, item, entity.fields, event)) { entity.version = state.revision; turn.version = state.revision }
    if (!turn.order.includes(entity.key)) turn.order.push(entity.key);
    if (submission) accept(clientId, turnId, event);
    groupItem(turn, entity, isNew);
    return entity;
  }
  function mergeTurn(snapshot, event) {
    if (!snapshot?.id) return;
    const turn = ensureTurn(snapshot.id);
    if (event.source === 'poll' && event.coverage === 'full') turn.needsReconcile = false;
    if (mergeFields(turn.data, snapshot, turn.fields, event)) turn.version = state.revision;
    if (event.coverage !== 'notLoaded') {
      const before = [...turn.order];
      reconcileSourceIdentities(turn, snapshot.items || [], event);
      const keys = (snapshot.items || []).map(item => upsert(turn.id, item, event)?.key).filter(Boolean);
      turn.order = mergeOrder(before, keys, event.source === 'history');
    }
    if (turn.data.status === 'inProgress' && !TERMINAL.has(turn.data.status)) state.activeTurnId = turn.id;
    else if (state.activeTurnId === turn.id) state.activeTurnId = '';
    if (TERMINAL.has(turn.data.status)) {
      for (const key of turn.order) {
        const entity = state.entities.get(key);
        if (entity.data.status === 'inProgress') { entity.data.status = turn.data.status; entity.version = state.revision }
      }
      for (const group of turn.groups.values()) group.settled = true;
      turn.activeGroup = null;
    }
  }
  function reconcileSourceIdentities(turn, incoming, event) {
    if (!['live', 'poll', 'history'].includes(event.source)) return;
    const phase = item => item.phase || 'final_answer';
    const text = item => item.type === 'agentMessage' ? item.text || '' : [...(item.summary || []), ...(item.content || [])].filter(part => typeof part === 'string').join('\n');
    for (const type of ['agentMessage', 'reasoning']) {
      const known = turn.order.map(key => state.entities.get(key)).filter(entity => entity.data.type === type);
      const observed = incoming.filter(item => item.type === type);
      for (const [index, item] of observed.entries()) {
        if (lookup(turn.id, item.id)) continue;
        const candidate = known[index], value = text(item);
        if (!candidate || !value || phase(candidate.data) !== phase(item)) continue;
        const oppositeSource = event.source === 'live' ? [...(candidate.sources || [])].some(source => source !== 'live') : candidate.sources?.has('live');
        if (!oppositeSource) continue;
        const compatible = entity => phase(entity.data) === phase(item) && (text(entity.data).startsWith(value) || value.startsWith(text(entity.data))) && text(entity.data);
        // Verify same turn, role, phase, ordinal and unique nonempty content
        // correspondence across sources. Equal text alone is never an identity.
        if (compatible(candidate) && known.filter(compatible).length === 1 && observed.filter(other => phase(other) === phase(item) && text(other) === value).length === 1) {
          const alias = nativeAlias(turn.id, item.id); state.aliases.set(alias, candidate.key); candidate.aliases.add(alias);
        } else { turn.needsReconcile = true; if (event.source === 'live') turn.unverifiedIds.add(String(item.id)) }
      }
    }
  }
  function submit(event) {
    const clientId = String(event.clientUserMessageId);
    if (state.submissions.has(clientId)) return;
    const confirmed = state.entities.get(state.clients.get(clientId));
    const key = confirmed?.key || `submission:${clientId}`, record = { key, clientUserMessageId: clientId, input: clone(event.input), kind: event.kind || 'start', status: 'submitting', version: state.revision };
    state.submissions.set(clientId, record);
    if (!confirmed) state.entities.set(key, { key, turnId: null, data: { id: `local-${clientId}`, type: 'userMessage', clientId, content: clone(event.input) }, fields: new Map(), version: state.revision, aliases: new Set() });
    state.clients.set(clientId, key);
    state.queue.push(clientId);
    if (confirmed) accept(clientId, confirmed.turnId);
  }
  function reduce(event) {
    if (!event || !isCurrent(event.context) || event.threadId && event.threadId !== state.context?.threadId) return false;
    if (state.retiredTurns.has(event.turnId || event.turn?.id)) return false;
    state.revision++;
    switch (event.type) {
      case 'history': {
        const before = [...state.order];
        for (const turn of event.turns) mergeTurn(turn, event);
        state.order = mergeOrder(before, event.turns.map(turn => turn.id), true);
        if (event.page) state.history = { initialized: true, cursor: event.page.cursor };
        break;
      }
      case 'snapshot': mergeTurn(event.turn, event); break;
      case 'item': upsert(event.turnId, event.item, event); break;
      case 'delta': {
        const current = lookup(event.turnId, event.itemId)?.data || { id: event.itemId, type: event.itemType, status: 'inProgress' };
        const item = { ...current };
        if (event.field === 'summary' || event.field === 'content') {
          const parts = [...(current[event.field] || [])];
          while (parts.length <= event.index) parts.push('');
          parts[event.index] = (parts[event.index] || '') + event.delta; item[event.field] = parts;
        } else item[event.field] = (current[event.field] || '') + event.delta;
        upsert(event.turnId, item, event); break;
      }
      case 'terminalInput': {
        const entity = lookup(event.turnId, event.itemId);
        if (!entity) break;
        let buffer = entity.data.terminalInputBuffer || ''; const commands = [];
        for (const char of event.stdin) {
          if (char === '\r' || char === '\n') { if (buffer.trim()) commands.push({ type: 'unknown', command: buffer.trim() }); buffer = '' }
          else if (char === '\u0003') buffer = '';
          else if (char === '\b' || char === '\u007f') buffer = buffer.slice(0, -1);
          else buffer += char;
        }
        upsert(event.turnId, { ...entity.data, terminalInputBuffer: buffer, commandActions: [...(entity.data.commandActions || []), ...commands] }, event); break;
      }
      case 'submit': submit(event); break;
      case 'accepted': accept(event.clientUserMessageId, event.turnId, event); if (event.turn) mergeTurn(event.turn, event); break;
      case 'delivery': {
        const record = state.submissions.get(String(event.clientUserMessageId));
        if (record && record.status !== 'accepted') {
          Object.assign(record, { status: event.status, version: state.revision });
          if (event.queuedSubmissionId) record.queuedSubmissionId = event.queuedSubmissionId;
        }
        break;
      }
      case 'queue': {
        const listed = [];
        for (const submission of event.submissions) {
          const clientUserMessageId = String(submission.clientUserMessageId);
          if (!state.submissions.has(clientUserMessageId)) submit({ ...submission, clientUserMessageId, kind: 'queue' });
          const record = state.submissions.get(clientUserMessageId);
          record.queuedSubmissionId = submission.id;
          if (record.status !== 'accepted' && record.status !== 'starting' && !(event.since !== undefined && record.version > event.since)) record.status = 'queued';
          if (record.status !== 'accepted') listed.push(clientUserMessageId);
        }
        for (const id of state.queue) {
          const record = state.submissions.get(id);
          if (!listed.includes(id) && record.kind === 'queue' && record.status === 'queued' && !(event.since !== undefined && record.version > event.since)) record.status = 'awaiting-confirmation';
        }
        state.queue = mergeOrder(state.queue, listed);
        break;
      }
      case 'usage': {
        state.usage = clone(event.tokenUsage);
        const turn = state.turns.get(event.turnId);
        if (turn) {
          let group = turn.groups.get(turn.activeGroup);
          if (!group && Number(event.tokenUsage?.last?.reasoningOutputTokens) > 0) {
            const id = `reasoning-progress-${turn.id}`;
            const entity = upsert(turn.id, { id, type: 'reasoning', synthetic: true, summary: [], content: [] });
            group = turn.groups.get(turn.itemGroups.get(entity.key));
          }
          if (group) { group.tokens = Math.max(0, Number(event.tokenUsage?.last?.reasoningOutputTokens) || 0); group.settled = true; turn.activeGroup = null; turn.version = state.revision }
        }
        break;
      }
      case 'progress': {
        const turn = ensureTurn(event.turnId);
        if (!turn.activeGroup && !TERMINAL.has(turn.data.status)) {
          const id = `reasoning-progress-${turn.id}${turn.groups.size ? `-${state.revision}` : ''}`;
          upsert(turn.id, { id, type: 'reasoning', synthetic: true, status: 'inProgress', summary: [], content: [] });
        }
        break;
      }
      case 'restoreReasoning': {
        const turn = state.turns.get(event.turnId);
        if (!turn) break;
        for (const record of event.groups || []) {
          const entities = (record.members || [record.id]).map(id => lookup(turn.id, id)).filter(Boolean);
          if (!entities.length) continue;
          let group = turn.groups.get(turn.itemGroups.get(entities[0].key));
          if (!group) continue;
          // Stored token counts supplement history only. Never rewrite a newer
          // live group or collapse distinct groups observed in this generation.
          if (!group.tokens) group.tokens = Math.max(0, Number(record.tokens) || 0);
          if (TERMINAL.has(turn.data.status)) group.settled = true;
        }
        break;
      }
      case 'running': state.activeTurnId = event.turnId || ''; break;
      case 'approval': state.approvals.set(event.id, clone(event.request)); break;
      case 'resolved': state.approvals.delete(event.id); break;
      case 'interruptedByUser': { const turn = ensureTurn(event.turnId); turn.data.interruptionSource = 'user'; turn.version = state.revision; break }
      default: return false;
    }
    if (!event.silent) for (const listener of listeners) listener(event, state);
    return true;
  }
  function projectTurn(id, grouped = false) {
    const turn = state.turns.get(id);
    if (!turn) return null;
    const emitted = new Set(), items = [];
    for (const key of turn.order) {
      const entity = state.entities.get(key), groupId = turn.itemGroups.get(key), group = grouped && turn.groups.get(groupId);
      if (grouped && entity.uncertain) continue;
      if (group) {
        if (emitted.has(group.id)) continue;
        emitted.add(group.id);
        const members = group.members.map(member => state.entities.get(member)).filter(member => member && !member.uncertain).map(member => member.data);
        if (members.every(item => item.synthetic) && group.settled && !group.tokens) continue;
        items.push({ id: group.id, type: 'reasoning', reasoningGroup: true, synthetic: members.every(item => item.synthetic), status: group.settled ? 'completed' : 'inProgress', summary: members.flatMap(item => item.summary || []), content: members.flatMap(item => item.content || []), ...(group.tokens > 0 ? { reasoningTokens: group.tokens } : {}), _key: `reasoning:${turn.key}:${group.id}` });
      } else items.push({ ...entity.data, _key: entity.key });
    }
    return { ...turn.data, id, items };
  }
  reset(initial);
  return {
    state, reset, isCurrent, dispatch: reduce, lookup, ensureTurn,
    context: () => ({ ...state.context }),
    readFence: () => ({ context: { ...state.context }, since: state.revision }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    turn: projectTurn,
    turns: (grouped = false) => state.order.map(id => projectTurn(id, grouped)),
    reasoningRecords: id => [...(state.turns.get(id)?.groups.values() || [])].filter(group => group.settled).map(group => ({ id: group.id, members: group.members.map(key => state.entities.get(key)?.data.id), tokens: group.tokens, settled: true })),
    pending: () => state.queue.map(id => state.submissions.get(id)).filter(record => record && record.status !== 'accepted'),
    nextQueued: () => state.queue.map(id => state.submissions.get(id)).find(record => record?.kind === 'queue' && record.status === 'queued' && record.queuedSubmissionId) || null,
  };
}

export function assertConversationInvariants(store) {
  const { state } = store, seen = new Set();
  for (const id of state.order) {
    if (seen.has(id)) throw new Error('Duplicate turn identity'); seen.add(id);
    const turn = state.turns.get(id), entities = new Set();
    for (const key of turn.order) {
      if (entities.has(key) || state.entities.get(key)?.turnId !== id) throw new Error('Invalid item ownership');
      entities.add(key);
    }
  }
  if (new Set(state.queue).size !== state.queue.length) throw new Error('Duplicate queue identity');
  for (const record of state.submissions.values()) {
    if (!state.entities.has(record.key)) throw new Error('Lost local submission');
    if (record.status === 'accepted' && state.queue.includes(record.clientUserMessageId)) throw new Error('Accepted message still queued');
  }
  return true;
}
