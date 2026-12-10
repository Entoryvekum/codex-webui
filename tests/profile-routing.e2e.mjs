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

async function rpc(port, profile, method = 'model/list', params = { limit: 1 }) {
  const suffix = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  const response = await fetch(`http://127.0.0.1:${port}/api/rpc${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
  });
  const body = await response.json();
  if (!response.ok || body.type !== 'rpc/result') throw new Error(body.error || 'Profile RPC failed');
  return body.result;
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
const provider = config.match(/^model_provider\\s*=\\s*"([^"]+)"/m)?.[1] || 'openai';
if (!model) process.exit(8);
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (message.id == null) return;
  const result = message.method === 'initialize'
    ? { codexHome: process.env.CODEX_HOME }
    : message.method === 'config/read'
      ? { config: { model_provider: provider } }
    : message.method === 'model/list'
      ? { data: [{ model, isDefault: true }] }
      : message.method === 'thread/list'
        ? { data: message.params.modelProviders?.includes(provider) ? [{ id: 'thread-' + provider, modelProvider: provider }] : [] }
        : message.method === 'thread/read'
          ? { thread: { id: message.params.threadId, modelProvider: message.params.threadId.replace(/^thread-/, ''), model, status: { type: 'idle' } } }
        : message.method === 'thread/queue/list'
          ? { data: [], nextCursor: null }
        : message.method === 'thread/turns/list'
          ? { data: [{ id: 'last-turn', status: 'completed' }], nextCursor: null }
        : message.method === 'thread/fork'
          ? { thread: { id: 'copied-' + provider + '-' + message.id, modelProvider: provider, model: message.params.model }, model: message.params.model }
      : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
});
`);
chmodSync(fakeCodex, 0o755);
writeFileSync(join(fakeRoot, 'config.toml'), 'model = "model-default"\nmodel_provider = "openai"\n[shared]\nvalue = "base"\n');
writeFileSync(join(fakeRoot, 'work.config.toml'), 'model = "model-work"\nmodel_provider = "local"\n');
writeFileSync(join(fakeRoot, 'deep-review_2.config.toml'), 'model = "model-deep-review_2"\nmodel_provider = "bifrost"\n[shared]\nextra = "profile"\n');

const port = await freePort();
const server = Bun.spawn(['bun', 'server.ts'], {
  cwd: root,
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PATH: `${fakeRoot}:${process.env.PATH || ''}`, CODEX_HOME: fakeRoot },
  stdout: 'pipe',
  stderr: 'pipe',
});

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).json().then(body => body.codex));
  const [defaultModels, workModels, reviewModels] = await Promise.all([
    rpc(port, null),
    rpc(port, 'work'),
    rpc(port, 'deep-review_2'),
  ]);
  const defaultModel = defaultModels.data[0].model;
  const workModel = workModels.data[0].model;
  const reviewModel = reviewModels.data[0].model;
  const defaultAgain = (await rpc(port, null)).data[0].model;
  const [defaultThreads, workThreads, reviewThreads] = await Promise.all([
    rpc(port, null, 'thread/list', { limit: 10, modelProviders: [] }),
    rpc(port, 'work', 'thread/list', { limit: 10, modelProviders: ['openai'] }),
    rpc(port, 'deep-review_2', 'thread/list', { limit: 10 }),
  ]);
  let crossProviderError = '';
  try { await rpc(port, 'work', 'thread/read', { threadId: 'thread-openai', includeTurns: true }); }
  catch (error) { crossProviderError = String(error?.message || error); }
  const invalid = await fetch(`http://127.0.0.1:${port}/api/health?profile=../bad`);
  const invalidBody = await invalid.json();
  const missing = await fetch(`http://127.0.0.1:${port}/api/health?profile=missing`);
  const missingBody = await missing.json();
  const threadIds = [defaultThreads.data[0]?.id, workThreads.data[0]?.id, reviewThreads.data[0]?.id];
  const profiles = await fetch(`http://127.0.0.1:${port}/api/profiles`).then(response => response.json());
  const copy = async (profile, params) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/thread/copy-profile${profile ? '?profile=' + profile : ''}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
    });
    return { status: response.status, body: await response.json() };
  };
  const copyParams = { threadId: 'thread-openai', targetProfile: 'work', operationId: 'http-copy-operation-0001' };
  const copied = await copy(null, copyParams), repeated = await copy(null, copyParams);
  const foreign = await copy('work', { ...copyParams, targetProfile: null });
  const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/thread/copy-profile`);
  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/profiles`, { headers: { host: 'codex.example.com' } });
  if (profiles.data?.length !== 3 || copied.status !== 200 || copied.body.thread?.modelProvider !== 'local' || copied.body.model !== 'model-default' || copied.body.thread?.id !== repeated.body.thread?.id || foreign.status !== 400 || !/Thread not found/.test(foreign.body.error) || wrongMethod.status !== 405 || unauthorized.status !== 401) {
    throw new Error('Cross-profile HTTP boundary failed: ' + JSON.stringify({ profiles, copied, repeated, foreign, method: wrongMethod.status, auth: unauthorized.status }));
  }
  console.log('Cross-profile HTTP: copy, deduplication, source provider, methods and authentication passed.');
  console.log(JSON.stringify({ defaultModel, workModel, reviewModel, defaultAgain, threadIds, crossProviderError, invalidStatus: invalid.status, invalidError: invalidBody.error, missingStatus: missing.status, missingError: missingBody.error }, null, 2));
  if (defaultModel !== 'model-default' || defaultAgain !== 'model-default' || workModel !== 'model-work' || reviewModel !== 'model-deep-review_2' || JSON.stringify(threadIds) !== JSON.stringify(['thread-openai', 'thread-local', 'thread-bifrost']) || !/Thread not found/.test(crossProviderError) || invalid.status !== 400 || !/Invalid Codex profile/.test(invalidBody.error || '') || missing.status !== 404 || missingBody.error !== 'Codex profile not found: missing') process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  await Promise.race([server.exited, Bun.sleep(7000)]);
  if (server.exitCode == null) {
    server.kill('SIGKILL');
    await server.exited;
  }
  rmSync(fakeRoot, { recursive: true, force: true });
}
