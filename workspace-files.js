import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FILE_PREVIEW_MAX_BYTES = 1024 * 1024;
const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

async function workspacePath(cwd, path, allowedRoots) {
  const root = await realpath(resolve(cwd));
  const roots = await Promise.all(allowedRoots.map(root => realpath(resolve(root)).catch(() => null)));
  if (!roots.some(boundary => boundary && inside(root, boundary))) throw new Error('Workspace is outside allowed roots');
  if (!(await stat(root)).isDirectory()) throw new Error('Workspace directory not found');
  if (typeof path !== 'string' || path.includes('\0')) throw new Error('Invalid file path');
  const candidate = resolve(root, path);
  if (!inside(candidate, root)) throw new Error('Path is outside the project');
  if ((await lstat(candidate)).isSymbolicLink()) throw new Error('Symbolic links are not supported');
  const canonical = await realpath(candidate);
  if (!inside(canonical, root)) throw new Error('Path is outside the project');
  return { root, path: canonical };
}

export async function listWorkspaceDirectory(cwd, path = '', { allowedRoots = [] } = {}) {
  const target = await workspacePath(cwd, path, allowedRoots);
  const entries = (await readdir(target.path, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() || entry.isFile())
    .map(entry => ({ name: entry.name, path: path ? `${path}/${entry.name}` : entry.name, kind: entry.isDirectory() ? 'folder' : 'file' }))
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { cwd: target.root, path, entries };
}

export async function readWorkspaceFile(cwd, path, { allowedRoots = [] } = {}) {
  const target = await workspacePath(cwd, path, allowedRoots);
  const file = await open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new Error('Not a regular file');
    const result = { name: basename(target.path), path, size: metadata.size, downloadUrl: `/api/files/download?path=${encodeURIComponent(pathToFileURL(target.path).href)}` };
    if (metadata.size > FILE_PREVIEW_MAX_BYTES) return { ...result, kind: 'tooLarge' };
    // Bound the read itself as well as the initial stat: files may grow while
    // an agent is writing them, and a small append should still preview.
    const buffer = Buffer.alloc(FILE_PREVIEW_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > FILE_PREVIEW_MAX_BYTES) return { ...result, kind: 'tooLarge' };
    const bytes = buffer.subarray(0, length);
    if (bytes.includes(0)) return { ...result, kind: 'binary' };
    try { return { ...result, kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) } }
    catch { return { ...result, kind: 'binary' } }
  } finally { await file.close() }
}
