import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  const temporaryHome = mkdtempSync(join(tmpdir(), `codex-webui-${profile}-`));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(temporaryHome, { recursive: true, force: true });
  };

  try {
    chmodSync(temporaryHome, 0o700);
    for (const entry of readdirSync(codexHome)) {
      if (entry === "config.toml") continue;
      symlinkSync(resolve(codexHome, entry), join(temporaryHome, entry));
    }
    writeFileSync(join(temporaryHome, "config.toml"), mergedConfig, { mode: 0o600 });
    return { path: temporaryHome, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
