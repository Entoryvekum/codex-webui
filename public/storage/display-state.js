import { profileStorageKey } from '../../profile-routing.js';

export function displayKey(name) {
  const suffix = name.match(/^(.*):profile:([A-Za-z0-9_-]+)$/);
  const profile = suffix ? suffix[2] : null,
    key = suffix ? suffix[1] : name;
  const match = key.match(
    /^codex-webui-(reasoning-tokens|activity-item|activity-group):([^:]+):.+$/,
  );
  if (!match) return null;
  return {
    key: name,
    scope: JSON.stringify([profile, match[2]]),
    profile,
    threadId: match[2],
    kind: match[1] === 'reasoning-tokens' ? 'reasoning' : 'expansion',
  };
}

export function createDisplayStorage({
  storage,
  database,
  profile = null,
  maxThreads = 4,
  maxExpansions = 1000,
  fallbackBudget = 256 * 1024,
  onError = () => {},
}) {
  const local = () => (typeof storage === 'function' ? storage() : storage);
  const scopes = new Map(),
    retired = new Set(),
    expansions = new Map(),
    signatures = new Map(),
    versions = new Map(),
    unsaved = new Set();
  let tail = Promise.resolve(),
    initialization = null,
    failed = false,
    revision = 0;
  function report(error) {
    if (!failed) {
      failed = true;
      onError(error);
    }
  }
  function enqueue(operation) {
    tail = tail
      .then(operation)
      .then(() => true)
      .catch((error) => {
        report(error);
        return false;
      });
    return tail;
  }
  function cache(info, raw) {
    let values = scopes.get(info.scope);
    if (!values) {
      values = new Map();
      scopes.set(info.scope, values);
    }
    values.set(info.key, raw);
  }
  function touch(scope) {
    const values = scopes.get(scope);
    scopes.delete(scope);
    scopes.set(scope, values);
    while (scopes.size > maxThreads) {
      const oldest = scopes.keys().next().value;
      for (const key of scopes.get(oldest).keys()) {
        signatures.delete(key);
        versions.delete(key);
        unsaved.delete(key);
      }
      scopes.delete(oldest);
    }
  }
  function legacyEntries() {
    try {
      const store = local(),
        result = [];
      for (const name of Array.from({ length: store.length }, (_, i) => store.key(i))) {
        const info = name && displayKey(name);
        if (!info) continue;
        const raw = store.getItem(name);
        if (raw !== null) result.push({ ...info, raw, updatedAt: 0 });
      }
      return result;
    } catch (error) {
      report(error);
      return [];
    }
  }
  async function migrate() {
    const legacy = legacyEntries();
    for (let index = 0; index < legacy.length; index += 128)
      await database.importLegacy(legacy.slice(index, index + 128));
    const saved = await database.readAll(),
      verified = new Map(saved.map((record) => [record.key, record.raw]));
    for (const record of legacy) {
      // Another tab may have changed either copy. Never remove an unverified one.
      if (verified.get(record.key) !== record.raw) continue;
      try {
        if (local().getItem(record.key) === record.raw) local().removeItem(record.key);
      } catch (error) {
        report(error);
      }
    }
    for (const record of saved.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))) {
      const info = displayKey(record.key);
      if (info?.profile === profile && info.kind === 'expansion')
        expansions.set(record.key, info.scope);
    }
    trimExpansions();
  }
  function trimExpansions() {
    while (expansions.size > maxExpansions) {
      const [key, scope] = expansions.entries().next().value;
      expansions.delete(key);
      scopes.get(scope)?.delete(key);
      signatures.delete(key);
      versions.delete(key);
      unsaved.delete(key);
      enqueue(() => database.remove(key));
    }
  }
  const api = {
    initialize() {
      if (!database.available()) return;
      if (!initialization) initialization = migrate().catch(report);
      return initialization;
    },
    prepare(threadId) {
      if (!database.available() || !threadId) return;
      return (async () => {
        await api.initialize();
        await tail;
        const scope = JSON.stringify([profile, threadId]);
        const fence = revision;
        const records = await database.read(scope).catch((error) => {
          report(error);
          return null;
        });
        if (!records || retired.has(scope)) return;
        if (!scopes.has(scope)) scopes.set(scope, new Map());
        const present = new Set(records.map((record) => record.key));
        for (const key of scopes.get(scope).keys()) {
          if (!present.has(key) && !unsaved.has(key) && (versions.get(key) || 0) <= fence) {
            scopes.get(scope).delete(key);
            signatures.delete(key);
          }
        }
        for (const record of records) {
          // Keep a newer in-memory value if a write raced with this read.
          if (!unsaved.has(record.key) && (versions.get(record.key) || 0) <= fence) {
            scopes.get(scope).set(record.key, record.raw);
            signatures.set(record.key, record.raw);
          }
        }
        touch(scope);
      })();
    },
    getItem(key) {
      const name = profileStorageKey(key, profile),
        info = displayKey(name);
      if (!info || retired.has(info.scope)) return null;
      if (scopes.get(info.scope)?.has(name)) return scopes.get(info.scope).get(name);
      try {
        return local().getItem(name);
      } catch {
        return null;
      }
    },
    setItem(key, value) {
      const name = profileStorageKey(key, profile),
        info = displayKey(name),
        raw = String(value);
      if (!info || retired.has(info.scope)) return;
      cache(info, raw);
      if (signatures.get(name) === raw) return;
      versions.set(name, ++revision);
      unsaved.add(name);
      touch(info.scope);
      signatures.set(name, raw);
      if (!database.available()) {
        try {
          const entries = legacyEntries(),
            existing = entries.find((record) => record.key === name);
          const usage = entries.reduce(
            (sum, record) => sum + record.key.length + record.raw.length,
            0,
          );
          if (
            usage - (existing ? name.length + existing.raw.length : 0) + name.length + raw.length >
            fallbackBudget
          )
            throw new Error('Display cache exceeds the fallback budget');
          local().setItem(name, raw);
          unsaved.delete(name);
        } catch (error) {
          signatures.delete(name);
          report(error);
        }
        return;
      }
      enqueue(async () => {
        try {
          if (!retired.has(info.scope))
            await database.write(name, info.scope, raw, { kind: info.kind, updatedAt: Date.now() });
          if (signatures.get(name) === raw) unsaved.delete(name);
        } catch (error) {
          if (signatures.get(name) === raw) signatures.delete(name);
          throw error;
        }
      });
      if (info.kind === 'expansion') {
        expansions.delete(name);
        expansions.set(name, info.scope);
        trimExpansions();
      }
    },
    removeThread(threadId) {
      const scope = JSON.stringify([profile, threadId]);
      retired.add(scope);
      scopes.delete(scope);
      for (const [key, owner] of expansions) if (owner === scope) expansions.delete(key);
      for (const key of versions.keys())
        if (displayKey(key)?.scope === scope) {
          versions.delete(key);
          signatures.delete(key);
          unsaved.delete(key);
        }
      for (const record of legacyEntries())
        if (record.scope === scope) {
          try {
            local().removeItem(record.key);
          } catch (error) {
            report(error);
          }
        }
      return database.available()
        ? enqueue(() => database.removeScope(scope))
        : Promise.resolve(true);
    },
    flush: () => tail,
  };
  return api;
}
