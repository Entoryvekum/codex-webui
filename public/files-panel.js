// The file panel follows the active workspace and never changes its selection.
// Requests are fenced by generation so a slow read cannot leak into a new task.
export function createFilesPanel({ root, getCwd, fetch = globalThis.fetch, translate = text => text, icon = () => '' }) {
  const document = root.ownerDocument;
  let cwd = null, directory = '', selected = '', entries = [], preview = null, loading = false, error = '', generation = 0;
  const t = translate;
  function button(label, symbol, action) {
    const node = document.createElement('button'); node.type = 'button'; node.className = 'icon-button small';
    node.title = t(label); node.setAttribute('aria-label', t(label)); node.innerHTML = icon(symbol); node.onclick = action; return node;
  }
  function render() {
    root.replaceChildren();
    const toolbar = document.createElement('div'); toolbar.className = 'files-toolbar';
    const back = button(selected ? 'Back to files' : 'Parent folder', 'chevronLeft', () => {
      if (selected) { generation++; selected = ''; preview = null; loading = false; error = ''; render() }
      else void load(directory.split('/').slice(0, -1).join('/'));
    });
    back.disabled = !selected && !directory; toolbar.append(back);
    const location = document.createElement('div'); location.className = 'files-location';
    const name = document.createElement('strong'); name.textContent = selected || directory || cwd?.split('/').filter(Boolean).at(-1) || t('Files');
    const path = document.createElement('small'); path.textContent = cwd || ''; path.title = cwd || '';
    location.append(name, path); toolbar.append(location);
    const refresh = button('Refresh files', 'refreshCw', () => selected ? void read(selected) : void load(directory));
    refresh.disabled = loading || !cwd; toolbar.append(refresh); root.append(toolbar);
    const body = document.createElement('div'); body.className = 'files-body'; body.setAttribute('aria-busy', String(loading)); root.append(body);
    const message = text => { const node = document.createElement('div'); node.className = 'files-state'; node.textContent = t(text); body.append(node) };
    if (!cwd) { message('No project selected'); return }
    if (loading) { message(selected ? 'Loading file…' : 'Loading files…'); return }
    if (error) {
      message(error); const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'files-retry'; retry.textContent = t('Try again');
      retry.onclick = () => selected ? void read(selected) : void load(directory); body.append(retry); return;
    }
    if (selected && preview) {
      const tools = document.createElement('div'); tools.className = 'files-preview-tools';
      const readOnly = document.createElement('span'); readOnly.textContent = t('Read-only preview'); tools.append(readOnly);
      const download = document.createElement('a'); download.textContent = t('Download file'); download.href = preview.downloadUrl; download.setAttribute('download', ''); tools.append(download); body.append(tools);
      if (preview.kind === 'text') { const pre = document.createElement('pre'); pre.className = 'files-preview'; pre.textContent = preview.text; body.append(pre) }
      else message(preview.kind === 'tooLarge' ? 'File is too large to preview (1 MiB limit)' : 'Binary file cannot be previewed');
      return;
    }
    if (!entries.length) { message('This folder is empty'); return }
    const list = document.createElement('div'); list.className = 'files-list'; body.append(list);
    for (const entry of entries) {
      const row = document.createElement('button'); row.type = 'button'; row.className = 'files-entry'; row.dataset.path = entry.path;
      row.innerHTML = icon(entry.kind === 'folder' ? 'folderOpen' : 'file');
      const name = document.createElement('span'); name.textContent = entry.name; row.append(name); row.title = entry.name;
      row.onclick = () => entry.kind === 'folder' ? void load(entry.path) : void read(entry.path); list.append(row);
    }
  }
  async function request(kind, path) {
    const version = ++generation;
    loading = true; error = ''; render();
    try {
      const response = await fetch(`/api/files/${kind}?${new URLSearchParams({ cwd, path })}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('Project files unavailable');
      const data = await response.json();
      if (version !== generation) return;
      if (kind === 'list') entries = data.entries || []; else preview = data;
    } catch { if (version === generation) error = 'Project files unavailable' }
    finally { if (version === generation) { loading = false; render() } }
  }
  function load(path = '') { directory = path; selected = ''; preview = null; return request('list', path) }
  function read(path) { selected = path; preview = null; return request('read', path) }
  function sync() {
    const next = getCwd() || '';
    if (cwd === next) return;
    generation++; cwd = next; directory = ''; selected = ''; entries = []; preview = null; error = ''; loading = false;
    if (cwd) return load();
    render();
  }
  return { sync, render };
}
