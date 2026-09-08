import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeCodexConfig, prepareCodexProfileHome } from "../codex-profile-home.js";

const fixtures: string[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

describe("Codex profile app-server home", () => {
  test("deeply overlays profile tables without losing base values", () => {
    expect(mergeCodexConfig(
      { model: "base", provider: { url: "base", retries: 2 }, tools: ["a"] },
      { model: "profile", provider: { url: "profile" }, tools: ["b"] },
    )).toEqual({ model: "profile", provider: { url: "profile", retries: 2 }, tools: ["b"] });
  });

  test("writes a private merged config and links shared Codex data", () => {
    const source = mkdtempSync(join(tmpdir(), "codex-profile-source-"));
    fixtures.push(source);
    writeFileSync(join(source, "config.toml"), 'model = "base"\n[provider]\nurl = "base"\nretries = 2\n');
    writeFileSync(join(source, "work.config.toml"), 'model = "work"\n[provider]\nurl = "work"\n');
    writeFileSync(join(source, "auth.json"), "shared-auth");
    mkdirSync(join(source, "sessions"));

    const prepared = prepareCodexProfileHome(source, "work");
    const config = Bun.TOML.parse(readFileSync(join(prepared.path, "config.toml"), "utf8"));
    expect(config).toEqual({ model: "work", provider: { url: "work", retries: 2 } });
    expect(lstatSync(join(prepared.path, "auth.json")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(prepared.path, "sessions")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(prepared.path, "config.toml")).mode & 0o777).toBe(0o600);

    prepared.cleanup();
    expect(lstatSync(prepared.path).isDirectory()).toBe(true);
    expect(prepareCodexProfileHome(source, "work").path).toBe(prepared.path);
  });

  test("restores rollout paths created by temporary profile homes", () => {
    const source = mkdtempSync(join(tmpdir(), "codex-profile-source-"));
    const suffix = `${process.pid}${Date.now()}`;
    const oldHome = join(tmpdir(), `codex-webui-work-${suffix}`);
    const otherProfileHome = join(tmpdir(), `codex-webui-other-${suffix}`);
    fixtures.push(oldHome, otherProfileHome, source);
    writeFileSync(join(source, "work.config.toml"), 'model = "work"\n');
    mkdirSync(join(source, "sessions"));

    const database = new Database(join(source, "state_5.sqlite"));
    database.run("CREATE TABLE threads (rollout_path TEXT)");
    const insert = database.query("INSERT INTO threads (rollout_path) VALUES (?)");
    insert.run(join(oldHome, "sessions", "2026", "rollout.jsonl"));
    insert.run(join(otherProfileHome, "sessions", "2026", "rollout.jsonl"));
    database.close();

    const prepared = prepareCodexProfileHome(source, "work");
    expect(lstatSync(oldHome).isSymbolicLink()).toBe(true);
    expect(readlinkSync(oldHome)).toBe(prepared.path);
    expect(() => lstatSync(otherProfileHome)).toThrow();
    expect(prepareCodexProfileHome(source, "work").path).toBe(prepared.path);
  });
});
