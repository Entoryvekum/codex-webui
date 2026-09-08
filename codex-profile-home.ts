import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
  for (const entry of readdirSync(codexHome)) {
    if (entry === "config.toml" || entry === PROFILE_HOMES_DIRECTORY) continue;
    const link = join(profileHome, entry);
    if (!existsSync(link)) symlinkSync(resolve(codexHome, entry), link);
  }
  writeFileSync(join(profileHome, "config.toml"), mergedConfig, { mode: 0o600 });
  chmodSync(join(profileHome, "config.toml"), 0o600);
  return { path: profileHome, cleanup: () => {} };
}
