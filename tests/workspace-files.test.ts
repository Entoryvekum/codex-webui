import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_PREVIEW_MAX_BYTES, listWorkspaceDirectory, readWorkspaceFile } from '../workspace-files.js';

const root = mkdtempSync(join(tmpdir(), 'codex-webui-workspace-files-'));
const project = join(root, 'project'), sibling = join(root, 'project-sibling');
mkdirSync(project); mkdirSync(sibling); mkdirSync(join(project, 'src')); mkdirSync(join(project, '.config'));
writeFileSync(join(project, 'README.md'), '# Project\n'); writeFileSync(join(project, '.env'), 'EXAMPLE=value');
writeFileSync(join(project, 'src', '文件 100%20.js'), 'const literal = "<script>";\n');
writeFileSync(join(project, 'binary'), Buffer.from([0, 255, 1]));
writeFileSync(join(project, 'legacy.bin'), Buffer.from([255, 255]));
writeFileSync(join(project, 'large.txt'), Buffer.alloc(FILE_PREVIEW_MAX_BYTES + 1, 65));
writeFileSync(join(project, 'empty.txt'), ''); writeFileSync(join(sibling, 'secret.txt'), 'outside');
symlinkSync(sibling, join(project, 'outside')); symlinkSync(join(sibling, 'secret.txt'), join(project, 'link.txt'));
const options = { allowedRoots: [root] };
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('lists one project directory with folders first, including dotfiles, without symlinks or recursion', async () => {
  const result = await listWorkspaceDirectory(project, '', options);
  expect(result.entries.slice(0, 2).map(entry => entry.name)).toEqual(['.config', 'src']);
  expect(result.entries.map(entry => entry.name)).toContain('.env');
  expect(result.entries.some(entry => ['outside', 'link.txt'].includes(entry.name))).toBe(false);
  expect(result.entries.some(entry => entry.name === '文件 100%20.js')).toBe(false);
  const child = await listWorkspaceDirectory(project, 'src', options);
  expect(child.entries).toEqual([{ name: '文件 100%20.js', path: 'src/文件 100%20.js', kind: 'file' }]);
});

test('previews UTF-8 files and empty files without interpreting markup or double-decoding names', async () => {
  const result = await readWorkspaceFile(project, 'src/文件 100%20.js', options);
  expect(result).toMatchObject({ kind: 'text', text: 'const literal = "<script>";\n' });
  const download = new URL(result.downloadUrl, 'http://localhost');
  expect(download.pathname).toBe('/api/files/download');
  const { resolveLocalFile } = await import('../file-service.js');
  expect(resolveLocalFile(download.searchParams.get('path'), options).path).toBe(join(project, 'src', '文件 100%20.js'));
  expect(await readWorkspaceFile(project, 'empty.txt', options)).toMatchObject({ kind: 'text', text: '', size: 0 });
});

test('binary, non-UTF8 and oversized files keep a download link without returning text', async () => {
  for (const [path, kind] of [['binary', 'binary'], ['legacy.bin', 'binary'], ['large.txt', 'tooLarge']]) {
    const result = await readWorkspaceFile(project, path, options);
    expect(result.kind).toBe(kind); expect(result).not.toHaveProperty('text'); expect(result.downloadUrl).toStartWith('/api/files/download?');
  }
});

test('rejects traversal and symlink escapes even when the target is inside an allowed parent root', async () => {
  for (const path of ['../project-sibling', '../project-sibling/secret.txt', 'outside', 'outside/secret.txt', 'link.txt']) {
    await expect(readWorkspaceFile(project, path, options)).rejects.toThrow();
    await expect(listWorkspaceDirectory(project, path, options)).rejects.toThrow();
  }
  await expect(readWorkspaceFile(project, 'src', options)).rejects.toThrow('Not a regular file');
  await expect(listWorkspaceDirectory(project, '', { allowedRoots: [sibling] })).rejects.toThrow('outside allowed roots');
});
