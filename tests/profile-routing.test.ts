import { describe, expect, test } from "bun:test";
import { codexAppServerArgs, normalizeCodexProfile, profileStorageKey, withCodexProfile } from "../profile-routing.js";

describe("Codex profile routing", () => {
  test("keeps the default profile behavior unchanged", () => {
    expect(normalizeCodexProfile(null)).toBeNull();
    expect(normalizeCodexProfile("")).toBeNull();
    expect(codexAppServerArgs(null)).toEqual(["app-server", "--stdio"]);
    expect(withCodexProfile("/api/rpc?refresh=1", null)).toBe("/api/rpc?refresh=1");
    expect(profileStorageKey("codex-webui-model", null)).toBe("codex-webui-model");
  });

  test("routes a named profile through the CLI, URLs, and browser storage", () => {
    expect(normalizeCodexProfile("deep-review_2")).toBe("deep-review_2");
    expect(codexAppServerArgs("deep-review_2")).toEqual(["--profile", "deep-review_2", "app-server", "--stdio"]);
    expect(withCodexProfile("/api/account?refresh=1", "deep-review_2")).toBe("/api/account?refresh=1&profile=deep-review_2");
    expect(profileStorageKey("codex-webui-model", "deep-review_2")).toBe("codex-webui-model:profile:deep-review_2");
  });

  test("rejects values that cannot be Codex profile names", () => {
    for (const value of ["deep review", "../other", "name.toml", "中文", "a/b"]) {
      expect(() => normalizeCodexProfile(value)).toThrow(/Invalid Codex profile/);
    }
  });
});
