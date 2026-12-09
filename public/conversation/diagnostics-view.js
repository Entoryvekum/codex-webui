export function mountConversationDiagnostics({ root, diagnostics }) {
  if (!root) return;
  const document = root.ownerDocument,
    row = document.createElement('div');
  row.className = 'settings-row';
  row.innerHTML =
    '<span><strong>Conversation diagnostics</strong><small>Recent event metadata only; no message content</small></span><button type="button" class="history-action" data-export-conversation-diagnostics>Export</button>';
  row.querySelector('button').onclick = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(diagnostics.export(), null, 2)], { type: 'application/json' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'conversation-diagnostics.json';
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      URL.revokeObjectURL(url);
    }
  };
  root.append(row);
}
