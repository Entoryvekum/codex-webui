import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createFilesPanel } from '../public/files-panel.js';
import { deferred } from './helpers/conversation-scheduler';

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() };
function fixture() {
  const dom = new JSDOM('<section></section>', { url: 'http://localhost' }), root = dom.window.document.querySelector('section')!;
  const requests: any[] = []; let cwd = '/tmp/current-project';
  const panel = createFilesPanel({ root, getCwd: () => cwd, fetch: (url, options) => {
    const request = { url: new URL(url, 'http://localhost'), options, ...deferred() }; requests.push(request); return request.promise;
  } });
  return { dom, root, requests, panel, workspace(path: string) { cwd = path; return panel.sync() }, click(selector: string) { root.querySelector<HTMLButtonElement>(selector)!.click() } };
}

test('opens the selected project immediately and browses folders without invoking a project picker', async () => {
  const f = fixture();
  try {
    const opened = f.panel.sync(); expect(f.requests[0].url.searchParams.get('cwd')).toBe('/tmp/current-project');
    f.requests[0].resolve(Response.json({ entries: [{ name: 'src', path: 'src', kind: 'folder' }] })); await opened;
    f.click('[data-path="src"]'); expect(f.requests[1].url.searchParams.get('path')).toBe('src');
    f.requests[1].resolve(Response.json({ entries: [{ name: 'main.js', path: 'src/main.js', kind: 'file' }] })); await flush();
    expect(f.root.textContent).toContain('main.js'); f.click('[aria-label="Parent folder"]');
    expect(f.requests[2].url.searchParams.get('path')).toBe('');
  } finally { f.dom.window.close() }
});

test('previews text safely and returns to the same directory without fetching again', async () => {
  const f = fixture();
  try {
    const opened = f.panel.sync(); f.requests[0].resolve(Response.json({ entries: [{ name: '<img>.txt', path: '<img>.txt', kind: 'file' }] })); await opened;
    f.click('.files-entry'); expect(f.requests[1].url.pathname).toBe('/api/files/read');
    f.requests[1].resolve(Response.json({ kind: 'text', text: '<script>do not execute</script>', downloadUrl: '/api/files/download?path=file' })); await flush();
    expect(f.root.querySelector('pre')!.textContent).toBe('<script>do not execute</script>'); expect(f.root.querySelector('script,img')).toBeNull();
    expect(f.root.querySelector('a[download]')!.getAttribute('href')).toContain('/api/files/download');
    f.click('[aria-label="Back to files"]'); expect(f.root.textContent).toContain('<img>.txt'); expect(f.requests).toHaveLength(2);
  } finally { f.dom.window.close() }
});

test('switching projects fences late file reads and clears the previous project immediately', async () => {
  const f = fixture();
  try {
    const opened = f.panel.sync(); f.requests[0].resolve(Response.json({ entries: [{ name: 'old.txt', path: 'old.txt', kind: 'file' }] })); await opened;
    f.click('.files-entry'); const switched = f.workspace('/tmp/other-project');
    f.requests[1].resolve(Response.json({ kind: 'text', text: 'STALE PRIVATE CONTENT', downloadUrl: '/' })); await flush();
    expect(f.root.textContent).not.toContain('STALE PRIVATE CONTENT'); expect(f.root.textContent).not.toContain('old.txt');
    f.requests[2].resolve(Response.json({ entries: [{ name: 'new.txt', path: 'new.txt', kind: 'file' }] })); await switched;
    expect(f.root.textContent).toContain('new.txt'); expect(f.requests[2].url.searchParams.get('cwd')).toBe('/tmp/other-project');
    await f.workspace(''); expect(f.root.textContent).toContain('No project selected'); expect(f.requests).toHaveLength(3);
  } finally { f.dom.window.close() }
});

test('shows retryable errors and download fallback for binary or large files', async () => {
  const f = fixture();
  try {
    const opened = f.panel.sync(); f.requests[0].resolve(new Response('Unavailable', { status: 400 })); await opened;
    expect(f.root.textContent).toContain('Project files unavailable'); f.click('.files-retry');
    f.requests[1].resolve(Response.json({ entries: [{ name: 'binary', path: 'binary', kind: 'file' }] })); await flush();
    for (const kind of ['binary', 'tooLarge']) {
      f.click('.files-entry'); f.requests.at(-1).resolve(Response.json({ kind, downloadUrl: '/api/files/download?path=file' })); await flush();
      expect(f.root.querySelector('pre')).toBeNull(); expect(f.root.querySelector('a[download]')).not.toBeNull();
      expect(f.root.textContent).toContain(kind === 'binary' ? 'Binary file cannot be previewed' : '1 MiB'); f.click('[aria-label="Back to files"]');
    }
  } finally { f.dom.window.close() }
});
