import { fileURLToPath } from 'node:url';
import { contentText, contentChangeDiff, camelCaseKey, camelCaseValue } from './values.js';

// Native paginated records already own their identities and timeline positions.
export function decodeCanonicalItem(payload) {
  const source = payload.item;
  if (!source || typeof source.id !== 'string' || !source.id || typeof source.type !== 'string')
    return null;
  const type = source.type[0].toLowerCase() + source.type.slice(1);
  let item;
  if (type === 'userMessage') {
    item = {
      type,
      id: source.id,
      content: source.content || [],
      ...(source.client_id ? { clientId: source.client_id } : {}),
    };
  } else if (type === 'agentMessage') {
    item = {
      type,
      id: source.id,
      text: contentText(source.content),
      phase: source.phase || 'final_answer',
    };
  } else if (type === 'reasoning') {
    item = {
      type,
      id: source.id,
      summary: source.summary_text || [],
      content: source.raw_content || [],
    };
  } else if (type === 'commandExecution') {
    const argv = source.command;
    const command = Array.isArray(argv)
      ? argv.length === 3 && ['-c', '-lc'].includes(argv[1])
        ? argv[2]
        : argv.join(' ')
      : argv;
    let cwd = source.cwd;
    if (typeof cwd === 'string' && cwd.startsWith('file:')) {
      try {
        cwd = fileURLToPath(cwd);
      } catch {
        /* Retain a path that cannot be decoded. */
      }
    }
    const duration = source.duration;
    item = {
      type,
      id: source.id,
      command,
      cwd,
      processId: source.process_id,
      status: camelCaseKey(source.status || 'completed'),
      aggregatedOutput: source.aggregated_output || '',
      ...(source.exit_code == null ? {} : { exitCode: source.exit_code }),
      ...(duration && Number.isFinite(duration.secs) && Number.isFinite(duration.nanos)
        ? { durationMs: Math.floor(duration.secs * 1000 + duration.nanos / 1e6) }
        : {}),
    };
  } else if (type === 'fileChange') {
    const changes = Array.isArray(source.changes)
      ? source.changes
      : Object.entries(source.changes || {}).map(([path, change]) => ({
          path,
          kind: { type: change.type, move_path: change.move_path || null },
          diff: change.unified_diff || contentChangeDiff(change),
        }));
    item = { type, id: source.id, changes, status: camelCaseKey(source.status || 'completed') };
  } else {
    item = { ...camelCaseValue(source), type };
    if (typeof item.status === 'string') item.status = camelCaseKey(item.status);
  }
  if (Number.isFinite(payload.started_at_ms)) item.startedAtMs = payload.started_at_ms;
  if (Number.isFinite(payload.completed_at_ms)) item.completedAtMs = payload.completed_at_ms;
  return item;
}
