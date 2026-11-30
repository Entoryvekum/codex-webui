import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTerminalSession } from '../terminal-service.js';

// Explicit native check: no server, browser, user shell startup or model calls.
// Kept outside test:unit because it requires a built node-pty installation.
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'codex-webui-native-terminal-')));
const shell = join(fixture, 'test-shell');
writeFileSync(shell, '#!/bin/sh\nunset ENV BASH_ENV\nexec /bin/sh -i\n'); chmodSync(shell, 0o755);
afterAll(() => rmSync(fixture, { recursive: true, force: true }));
const waitFor = async (condition: () => boolean) => {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Native terminal output timed out');
    await Bun.sleep(10);
  }
};

test('native worker supports TTY input/output, cwd, resize, Ctrl+C and normal exit', async () => {
  let output = '', exit: any = null;
  const previousShell = process.env.SHELL;
  let session: ReturnType<typeof createTerminalSession>;
  try {
    process.env.SHELL = shell;
    session = createTerminalSession({ cwd: fixture, onData: data => output += data, onExit: event => exit = event });
  } finally {
    if (previousShell === undefined) delete process.env.SHELL; else process.env.SHELL = previousShell;
  }
  try {
    session.write("printf '\\033[31mNATIVE_ANSI\\033[0m\\n'; pwd; test -t 0 && printf 'NATIVE_TTY\\n'\n");
    await waitFor(() => /\r?\nNATIVE_TTY\r?\n/.test(output) || exit !== null);
    expect(exit, output).toBeNull(); expect(output).toContain('\x1b[31mNATIVE_ANSI\x1b[0m'); expect(output).toContain(fixture);
    session.resize(132, 41);
    // IPC resize and stdin are separate channels. Poll the shell until the
    // actual kernel TTY size reflects the resize rather than racing delivery.
    for (let attempt = 0; attempt < 20 && !/\r?\n41 132\r?\n/.test(output); attempt++) {
      session.write('stty size\n'); await Bun.sleep(20);
    }
    expect(output).toMatch(/\r?\n41 132\r?\n/);
    session.write("printf '\\nBEFORE_SLEEP\\n'; sleep 30\n");
    await waitFor(() => /\r?\nBEFORE_SLEEP\r?\n/.test(output));
    session.write('\x03'); session.write("printf '\\nAFTER_INTERRUPT\\n'\n");
    await waitFor(() => /\r?\nAFTER_INTERRUPT\r?\n/.test(output));
    session.write('exit 0\n'); await waitFor(() => exit !== null);
    expect(exit.exitCode).toBe(0); expect(exit.error).toBeNull();
  } finally { session.kill() }
}, 15_000);
