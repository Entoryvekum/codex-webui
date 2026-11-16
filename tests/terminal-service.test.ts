import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTerminalSession, normalizeTerminalResize, resolveTerminalCwd } from '../terminal-service.js';

const fixture = mkdtempSync(join(tmpdir(), 'codex-webui-terminal-test-'));
const allowed = join(fixture, 'allowed'), project = join(allowed, 'project'), outside = join(fixture, 'outside');
mkdirSync(project, { recursive: true }); mkdirSync(outside);
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

describe('terminal service', () => {
  test('accepts bounded PTY sizes and rejects malformed resize messages', () => {
    expect(normalizeTerminalResize({ type: 'resize', cols: 120, rows: 32 })).toEqual({ cols: 120, rows: 32 });
    expect(normalizeTerminalResize({ type: 'resize', cols: 0, rows: 32 })).toBeNull();
    expect(normalizeTerminalResize({ type: 'resize', cols: 120, rows: 5000 })).toBeNull();
    expect(normalizeTerminalResize({ type: 'data', cols: 120, rows: 32 })).toBeNull();
  });

  test('keeps terminal cwd inside the same allowed browse roots', () => {
    const roots = [allowed];
    expect(resolveTerminalCwd(project, roots, allowed)).toBe(realpathSync(project));
    expect(resolveTerminalCwd(outside, roots, allowed)).toBe(realpathSync(allowed));
    expect(resolveTerminalCwd(null, roots, allowed)).toBe(realpathSync(allowed));
  });

  test('reports a missing PTY worker runtime without crashing the server', async () => {
    const previous = process.env.CODEX_WEBUI_NODE;
    process.env.CODEX_WEBUI_NODE = '/definitely/missing/codex-webui-node';
    try {
      const result = await new Promise(resolve => {
        const session = createTerminalSession({
          cwd: realpathSync(project),
          onData: () => {},
          onExit: event => { session.kill(); resolve(event); },
        });
      });
      expect(result.exitCode).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.CODEX_WEBUI_NODE;
      else process.env.CODEX_WEBUI_NODE = previous;
    }
  });
});
