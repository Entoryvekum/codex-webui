export function turnDurationMs(turn = {}) {
  if (Number.isFinite(turn.durationMs) && turn.durationMs >= 0) return turn.durationMs;
  if (Number.isFinite(turn.startedAt) && Number.isFinite(turn.completedAt))
    return Math.max(0, (turn.completedAt - turn.startedAt) * 1000);
  if (Number.isFinite(turn.startedAtMs) && Number.isFinite(turn.completedAtMs))
    return Math.max(0, turn.completedAtMs - turn.startedAtMs);
}

export function formatWorkedDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;
  const seconds = Math.floor(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60),
    rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

export function completionDate(turn = {}) {
  const ms = Number.isFinite(turn.completedAtMs)
    ? turn.completedAtMs
    : Number.isFinite(turn.completedAt)
      ? turn.completedAt * 1000
      : NaN;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date : null;
}

// Compare calendar dates in the browser's timezone, not elapsed 24-hour periods.
export function formatCompletionTime(date, now = new Date(), locale = 'en') {
  if (!date) return '';
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate())
    return time;
  const monthDay = locale.startsWith('zh')
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getMonth() + 1}/${date.getDate()}`;
  const year = sameYear ? '' : `${date.getFullYear()}${locale.startsWith('zh') ? '年' : '/'}`;
  return `${year}${monthDay} ${time}`;
}
