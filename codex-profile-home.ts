import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const PROFILE_HOMES_DIRECTORY = ".codex-webui-profile-homes";

function isTable(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

export function mergeCodexConfig(base: unknown, overlay: unknown): unknown {
  if (!isTable(base) || !isTable(overlay)) return overlay;
  const merged: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(base)) merged[key] = value;
  for (const [key, value] of Object.entries(overlay)) {
    merged[key] = key in merged ? mergeCodexConfig(merged[key], value) : value;
  }
  return merged;
}

export type PreparedCodexHome = {
  path: string;
  cleanup: () => void;
};

function legacyProfileHome(rolloutPath: string, profile: string) {
  const resolvedPath = resolve(rolloutPath);
  const temporaryRoot = resolve(tmpdir());
  const prefix = join(temporaryRoot, `codex-webui-${profile}-`);
  const sessionsMarker = `${sep}sessions${sep}`;
  const sessionsIndex = resolvedPath.indexOf(sessionsMarker, prefix.length);
  if (sessionsIndex < 0) return null;

  const oldHome = resolvedPath.slice(0, sessionsIndex);
  const suffix = oldHome.slice(prefix.length);
  if (!oldHome.startsWith(prefix) || dirname(oldHome) !== temporaryRoot || !/^[A-Za-z0-9]+$/.test(suffix)) return null;
  return oldHome;
}

function pathEntryExists(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function restoreLegacyProfileHomes(codexHome: string, profile: string, profileHome: string) {
  const statePath = join(codexHome, "state_5.sqlite");
  if (!existsSync(statePath)) return 0;

  let database: Database | null = null;
  let restored = 0;
  try {
    database = new Database(statePath, { readonly: true });
    const rows = database.query("SELECT DISTINCT rollout_path FROM threads WHERE rollout_path IS NOT NULL").all() as Array<{ rollout_path: unknown }>;
    const oldHomes = new Set<string>();
    for (const row of rows) {
      if (typeof row.rollout_path !== "string") continue;
      const oldHome = legacyProfileHome(row.rollout_path, profile);
      if (oldHome) oldHomes.add(oldHome);
    }
    for (const oldHome of oldHomes) {
      if (pathEntryExists(oldHome)) continue;
      try {
        symlinkSync(resolve(profileHome), oldHome, "dir");
        restored += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } catch (error) {
    console.warn("[codex-webui] could not restore legacy profile sessions:", error instanceof Error ? error.message : String(error));
  } finally {
    database?.close();
  }
  return restored;
}

export function prepareCodexProfileHome(codexHome: string, profile: string): PreparedCodexHome {
  const basePath = join(codexHome, "config.toml");
  const profilePath = join(codexHome, `${profile}.config.toml`);
  const base = existsSync(basePath) ? Bun.TOML.parse(readFileSync(basePath, "utf8")) : Object.create(null);
  const overlay = Bun.TOML.parse(readFileSync(profilePath, "utf8"));
  const mergedConfig = Bun.TOML.stringify(mergeCodexConfig(base, overlay) as Record<string, unknown>);
  const profileHomes = join(codexHome, PROFILE_HOMES_DIRECTORY);
  const profileHome = join(profileHomes, profile);

  mkdirSync(profileHome, { recursive: true, mode: 0o700 });
  chmodSync(profileHomes, 0o700);
  chmodSync(profileHome, 0o700);
  restoreLegacyProfileHomes(codexHome, profile, profileHome);
  for (const entry of readdirSync(codexHome)) {
    if (entry === "config.toml" || entry === PROFILE_HOMES_DIRECTORY) continue;
    const link = join(profileHome, entry);
    if (!existsSync(link)) symlinkSync(resolve(codexHome, entry), link);
  }
  writeFileSync(join(profileHome, "config.toml"), mergedConfig, { mode: 0o600 });
  chmodSync(join(profileHome, "config.toml"), 0o600);
  return { path: profileHome, cleanup: () => {} };
}
