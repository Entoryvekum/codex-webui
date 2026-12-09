import { contentText, contentChangeDiff } from './values.js';

// Compatibility adapter for nonpaginated logs; never used for native timelines.
function quotedProperty(source, name) {
  const match = String(source || '').match(
    new RegExp(`(?:^|[,\\s{])${name}\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`),
  );
  if (!match) return '';
  try {
    return JSON.parse(match[1]);
  } catch {
    return '';
  }
}

function commandFromToolInput(input) {
  if (!String(input || '').includes('tools.exec_command')) return '';
  return quotedProperty(input, 'cmd');
}

function outputDetails(raw) {
  const text = contentText(raw);
  const marker = text.lastIndexOf('\nOutput:\n');
  let output = marker >= 0 ? text.slice(marker + 9) : '';
  let exitCode = null;
  const lines = output.trimEnd().split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.output === 'string') output = parsed.output;
      if (Number.isInteger(parsed.exit_code)) exitCode = parsed.exit_code;
      break;
    } catch {
      /* The visible output can contain non-JSON lines. */
    }
  }
  const running = /Script running with (?:cell|session) ID/i.test(text);
  const failed = /Script (?:failed|error)/i.test(text) || (exitCode !== null && exitCode !== 0);
  return { output, exitCode, running, failed };
}

function messageItem(payload) {
  if (payload?.type !== 'message' || payload.role !== 'assistant') return null;
  const text = contentText(payload.content);
  if (!text) return null;
  return {
    id: payload.id || `host-message-${Date.now()}`,
    type: 'agentMessage',
    text,
    phase: payload.phase || 'final_answer',
  };
}

function reasoningItem(payload) {
  if (payload?.type !== 'reasoning') return null;
  const summary = contentText(payload.summary);
  if (!summary) return null;
  return {
    id: payload.id || `host-reasoning-${Date.now()}`,
    type: 'reasoning',
    summary: [summary],
    status: 'completed',
  };
}

function finishActiveCommand(state, raw) {
  if (!state.turn || !state.activeCommandId) return;
  const index = state.itemIndex.get(state.activeCommandId);
  if (index === undefined) return;
  const current = state.turn.items[index];
  const details = outputDetails(raw);
  state.turn.items[index] = {
    ...current,
    status: details.running ? 'inProgress' : details.failed ? 'failed' : 'completed',
    aggregatedOutput: details.output || current.aggregatedOutput || '',
    ...(details.exitCode === null ? {} : { exitCode: details.exitCode }),
  };
  state.itemVersions.set(current.id, state.revision);
  if (!details.running) state.activeCommandId = null;
}

export function applyLegacyItem(state, event, upsertItem) {
  const payload = event.payload || {};
  if (
    event.type === 'event_msg' &&
    payload.type === 'item_completed' &&
    payload.item?.type === 'UserMessage'
  ) {
    if (payload.turn_id !== state.turn.id) return state;
    const item = payload.item;
    if (typeof item.id === 'string' && item.id && Array.isArray(item.content)) {
      // Keep the native ID so live snapshots and paginated history share one bubble.
      upsertItem(state, {
        id: item.id,
        type: 'userMessage',
        ...(typeof item.client_id === 'string' ? { clientId: item.client_id } : {}),
        content: item.content,
        status: 'completed',
      });
    }
    return state;
  }
  if (event.type === 'event_msg' && payload.type === 'user_message') {
    state.userSequence += 1;
    const text = String(payload.message || '').trim();
    // thread/read already owns the opening prompt; rollout is needed for later CLI steering messages.
    if (state.userSequence > 1 && text) {
      upsertItem(state, {
        id: `host-user-${state.turn.id}-${state.userSequence}`,
        type: 'userMessage',
        content: [{ type: 'text', text }],
        status: 'completed',
      });
    }
    return state;
  }
  if (event.type === 'event_msg' && payload.type === 'patch_apply_end') {
    if (payload.turn_id && payload.turn_id !== state.turn.id) return state;
    const changes = Object.entries(payload.changes || {}).map(([path, change]) => ({
      path,
      kind: { type: change?.type || 'update', move_path: change?.move_path || null },
      diff: change?.unified_diff || contentChangeDiff(change),
    }));
    if (changes.length) {
      state.patchSequence += 1;
      upsertItem(state, {
        id: `host-patch-${state.turn.id}-${state.patchSequence}`,
        type: 'fileChange',
        status: payload.success === false ? 'failed' : payload.status || 'completed',
        changes,
        aggregatedOutput: payload.stderr || payload.stdout || '',
      });
    }
    return state;
  }
  if (event.type !== 'response_item') return state;
  const message = messageItem(payload);
  if (message) {
    upsertItem(state, message);
    return state;
  }
  const reasoning = reasoningItem(payload);
  if (reasoning) {
    upsertItem(state, reasoning);
    return state;
  }
  if (payload.type === 'custom_tool_call') {
    const command = commandFromToolInput(payload.input);
    if (command) {
      const id = payload.id || payload.call_id;
      upsertItem(state, {
        id,
        type: 'commandExecution',
        command,
        status: 'inProgress',
        aggregatedOutput: '',
      });
      if (payload.call_id) state.commandCalls.set(payload.call_id, id);
      state.activeCommandId = id;
    }
    return state;
  }
  if (payload.type === 'custom_tool_call_output') {
    const commandId = state.commandCalls.get(payload.call_id);
    if (commandId) state.activeCommandId = commandId;
    finishActiveCommand(state, payload.output);
    return state;
  }
  if (payload.type === 'function_call_output') finishActiveCommand(state, payload.output);
  return state;
}
