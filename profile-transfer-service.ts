import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeCodexConfig } from './codex-profile-home.js';
import { normalizeCodexProfile } from './profile-routing.js';

export async function listTransferProfiles(codexHome: string) {
  let base: any = {};
  try {
    base = Bun.TOML.parse(await readFile(join(codexHome, 'config.toml'), 'utf8'));
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
  }
  const data = [{ profile: null as string | null, modelProvider: base.model_provider || 'openai' }];
  const entries = await readdir(codexHome);
  for (const name of entries.sort()) {
    const match = name.match(/^([A-Za-z0-9_-]+)\.config\.toml$/);
    if (!match) continue;
    try {
      const overlay = Bun.TOML.parse(await readFile(join(codexHome, name), 'utf8'));
      const config: any = mergeCodexConfig(base, overlay);
      data.push({ profile: match[1], modelProvider: config.model_provider || 'openai' });
    } catch {
      /* Invalid profiles cannot be selected as a destination. */
    }
  }
  return data;
}

// Only native fork is used. Source history and credentials are never rewritten.
// Operation IDs deduplicate retries across HTTP/SSE/WS tabs in this server run;
// failures, including uncertain native delivery, are not automatically retried.
export class ProfileTransferService {
  private readonly operations = new Map<string, { at: number; promise: Promise<any> }>();
  private readonly copying = new Set<string>();
  constructor(
    private readonly options: {
      codexHome: string;
      runtime: (profile: string | null) => any;
      now?: () => number;
    },
  ) {}

  isCopying(threadId: string) {
    return this.copying.has(threadId);
  }

  async copy(sourceProfile: string | null, params: any) {
    const { threadId, operationId } = params || {};
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200)
      throw new Error('Invalid thread id');
    if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(operationId))
      throw new Error('Invalid copy operation id');
    if (params.targetProfile !== null && typeof params.targetProfile !== 'string')
      throw new Error('Invalid target profile');
    const targetProfile = normalizeCodexProfile(params.targetProfile);
    if (targetProfile === sourceProfile) throw new Error('Choose a different profile');
    const profiles = await listTransferProfiles(this.options.codexHome);
    if (!profiles.some((entry) => entry.profile === targetProfile))
      throw new Error('Target profile is unavailable');
    const now = (this.options.now || Date.now)();
    const key = JSON.stringify([sourceProfile, threadId, targetProfile, operationId]);
    const previous = this.operations.get(key);
    if (previous) return previous.promise;
    if (this.copying.has(threadId))
      throw new Error('This chat is being copied. Try again when it finishes.');
    // Keep unknown outcomes fenced, rather than evicting an in-flight mutation.
    for (const [id, entry] of this.operations)
      if (now - entry.at > 3600000) this.operations.delete(id);
    if (this.operations.size >= 512) throw new Error('Too many copy operations. Try again later.');
    this.copying.add(threadId);
    const promise = Promise.resolve()
      .then(async () => {
        const source = this.options.runtime(sourceProfile);
        await source.readyForProfileCopy();
        await source.inspectProfileCopy(threadId);
        const target = this.options.runtime(targetProfile);
        await target.readyForProfileCopy();
        // Target initialization can take time. Check again immediately before the
        // fork and freeze the last settled turn as the complete source boundary.
        const snapshot = await source.inspectProfileCopy(threadId);
        const result = await target.forkProfileCopy(snapshot);
        return {
          profile: targetProfile,
          thread: result.thread,
          model: result.model,
          warning: result.warning,
        };
      })
      .finally(() => this.copying.delete(threadId));
    this.operations.set(key, { at: now, promise });
    return promise;
  }
}
