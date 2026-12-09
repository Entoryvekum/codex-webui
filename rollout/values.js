export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => part?.text || part?.input_text || part?.output_text || '')
    .filter(Boolean)
    .join('\n');
}

export function contentChangeDiff(change) {
  if (!change || !['add', 'delete'].includes(change.type) || typeof change.content !== 'string')
    return '';
  const lines = change.content.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) return '';
  const count = lines.length;
  const added = change.type === 'add';
  const header = added ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`;
  const prefix = added ? '+' : '-';
  return `${header}\n${lines.map((line) => prefix + line).join('\n')}\n`;
}

export function camelCaseKey(key) {
  return String(key).replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

export function camelCaseValue(value) {
  if (Array.isArray(value)) return value.map(camelCaseValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== '__proto__')
      .map(([key, item]) => [camelCaseKey(key), camelCaseValue(item)]),
  );
}
