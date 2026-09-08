import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = new URL('..', import.meta.url).pathname;

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Could not allocate a test port'));
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitFor(check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { if (await check()) return; } catch {}
    await Bun.sleep(40);
  }
  throw new Error('Timed out waiting for profile test server');
}

async function rpc(port, profile) {
  const suffix = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  const response = await fetch(`http://127.0.0.1:${port}/api/rpc${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method: 'model/list', params: { limit: 1 } }),
  });
  const body = await response.json();
  if (!response.ok || body.type !== 'rpc/result') throw new Error(body.error || 'Profile RPC failed');
  return body.result.data[0].model;
}

const fakeRoot = mkdtempSync(join(tmpdir(), 'codex-webui-profile-'));
const fakeCodex = join(fakeRoot, 'codex');
writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
const expected = ['app-server', '--stdio'];
if (JSON.stringify(args) !== JSON.stringify(expected)) process.exit(9);
const config = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
const model = config.match(/^model\\s*=\\s*"([^"]+)"/m)?.[1];
if (!model) process.exit(8);
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (message.id == null) return;
  const result = message.method === 'initialize'
    ? { codexHome: process.env.CODEX_HOME }
    : message.method === 'model/list'
      ? { data: [{ model, isDefault: true }] }
      : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
});
`);
chmodSync(fakeCodex, 0o755);
writeFileSync(join(fakeRoot, 'config.toml'), 'model = "model-default"\n[shared]\nvalue = "base"\n');
writeFileSync(join(fakeRoot, 'work.config.toml'), 'model = "model-work"\n');
writeFileSync(join(fakeRoot, 'deep-review_2.config.toml'), 'model = "model-deep-review_2"\n[shared]\nextra = "profile"\n');

const port = await freePort();
const server = Bun.spawn(['bun', 'server.ts'], {
  cwd: root,
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PATH: `${fakeRoot}:${process.env.PATH || ''}`, CODEX_HOME: fakeRoot },
  stdout: 'pipe',
  stderr: 'pipe',
});

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).json().then(body => body.codex));
  const [defaultModel, workModel, reviewModel] = await Promise.all([
    rpc(port, null),
    rpc(port, 'work'),
    rpc(port, 'deep-review_2'),
  ]);
  const defaultAgain = await rpc(port, null);
  const invalid = await fetch(`http://127.0.0.1:${port}/api/health?profile=../bad`);
  const invalidBody = await invalid.json();
  const missing = await fetch(`http://127.0.0.1:${port}/api/health?profile=missing`);
  const missingBody = await missing.json();
  console.log(JSON.stringify({ defaultModel, workModel, reviewModel, defaultAgain, invalidStatus: invalid.status, invalidError: invalidBody.error, missingStatus: missing.status, missingError: missingBody.error }, null, 2));
  if (defaultModel !== 'model-default' || defaultAgain !== 'model-default' || workModel !== 'model-work' || reviewModel !== 'model-deep-review_2' || invalid.status !== 400 || !/Invalid Codex profile/.test(invalidBody.error || '') || missing.status !== 404 || missingBody.error !== 'Codex profile not found: missing') process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  await Promise.race([server.exited, Bun.sleep(7000)]);
  if (server.exitCode == null) {
    server.kill('SIGKILL');
    await server.exited;
  }
  rmSync(fakeRoot, { recursive: true, force: true });
}
