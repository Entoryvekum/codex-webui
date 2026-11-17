import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ApprovalModelRouter, normalizeApprovalModel, prepareApprovalModelRouter } from "../approval-model-router.js";

function main(thread: string, turn: string) {
  return { "x-codex-turn-metadata": JSON.stringify({ session_id: thread, thread_id: thread, root_turn_id: turn }) };
}
function guardian(thread: string, turn: string) {
  return { ...main(thread, turn), "x-openai-subagent": "guardian", "x-codex-parent-thread-id": thread };
}

describe("approval model routing", () => {
  test("accepts opaque gateway model names and rejects malformed selections", () => {
    expect(normalizeApprovalModel(null)).toBeNull();
    expect(normalizeApprovalModel("")).toBeNull();
    expect(normalizeApprovalModel(" relay-a/codex-auto-review ")).toBe("relay-a/codex-auto-review");
    for (const value of [false, {}, 7, "  ", "model\nheader", "model\0", "a".repeat(513)]) expect(() => normalizeApprovalModel(value)).toThrow();
  });

  test("changes only Guardian calls and snapshots model selection by root turn", () => {
    const router = new ApprovalModelRouter("https://gateway.invalid/v1", "http://127.0.0.1:8899");
    try {
      router.set("a", "relay-a/reviewer"); router.set("b", "relay-b/reviewer");
      const request = { model: "main-model", input: [{ text: "Unchanged main input" }] };
      expect(router.rewrite(request, main("a", "turn-1"))).toBe(request);
      expect(router.rewrite(request, main("b", "turn-1"))).toBe(request);
      const review = { model: "codex-auto-review", input: [{ text: "Unchanged review input" }], reasoning: { effort: "low" } };
      expect(router.rewrite(review, guardian("a", "turn-1"))).toEqual({ ...review, model: "relay-a/reviewer" });
      expect(router.rewrite(review, guardian("b", "turn-1"))).toEqual({ ...review, model: "relay-b/reviewer" });
      router.set("a", "relay-c/reviewer");
      router.rewrite(request, main("a", "turn-2"));
      expect(router.rewrite(review, guardian("a", "turn-2")).model).toBe("relay-c/reviewer");
      expect(router.rewrite(review, guardian("a", "turn-1")).model).toBe("relay-a/reviewer");
      expect(router.rewrite(review, main("a", "turn-2"))).toBe(review);
      expect(router.rewrite(review, {})).toBe(review);
    } finally { router.dispose(); }
  });

  test("keeps a cleared selection separate from older reviews and fails closed on an unknown turn", () => {
    const router = new ApprovalModelRouter("http://gateway.invalid/v1", "http://localhost:8899");
    try {
      router.set("a", "reviewer"); router.rewrite({ model: "main" }, main("a", "old"));
      router.set("a", null); router.rewrite({ model: "main" }, main("a", "new"));
      const review = { model: "codex-auto-review" };
      expect(router.rewrite(review, guardian("a", "new"))).toBe(review);
      expect(router.rewrite(review, guardian("a", "old")).model).toBe("reviewer");
      router.set("a", "other");
      expect(() => router.rewrite(review, guardian("a", "unknown"))).toThrow("Approval turn route is unavailable");
      router.forget("a"); expect(router.get("a")).toBeNull();
    } finally { router.dispose(); }
  });

  test("uses root metadata for nested agents and WebSocket response.create messages", () => {
    const router = new ApprovalModelRouter("https://gateway.invalid/v1", "http://localhost:8899");
    try {
      router.set("root", "selected-reviewer");
      const header = main("root", "root-turn");
      router.rewrite({ model: "main" }, header);
      const nested = { ...guardian("root", "root-turn"), "x-codex-parent-thread-id": "nested-agent" };
      const request = { type: "response.create", response: { model: "codex-auto-review", input: [], client_metadata: { "x-codex-turn-metadata": header["x-codex-turn-metadata"] } } };
      expect(router.rewrite(request, nested)).toEqual({ ...request, response: { ...request.response, model: "selected-reviewer" } });
      expect(router.baseURL).toMatch(/^http:\/\/localhost:8899\/internal\/codex-model\/[a-f0-9]{64}\/v1$/);
      expect(router.matches(new URL(router.baseURL + "/responses"))).toBe(true);
      expect(router.matches(new URL("http://localhost:8899/internal/codex-model/other/v1/responses"))).toBe(false);
      expect((router as any).destination(new URL(router.baseURL + "//attacker.invalid/responses")).hostname).toBe("gateway.invalid");
    } finally { router.dispose(); }
  });

  test("prepares a native base URL override without editing provider credentials or config", () => {
    const root = mkdtempSync(join(tmpdir(), "approval-router-config-"));
    const path = join(root, "config.toml");
    const config = 'model_provider = "my.gateway"\n[model_providers."my.gateway"]\nbase_url = "https://gateway.invalid/v1"\nenv_key = "FIXTURE_KEY"\n';
    writeFileSync(path, config);
    const prepared = prepareApprovalModelRouter(root, "http://localhost:8899", {});
    try {
      expect(prepared).not.toBeNull();
      expect(prepared!.args[1]).toStartWith('model_providers={"my.gateway" = {base_url = ');
      expect(prepared!.args.join(" ")).not.toContain("FIXTURE_KEY");
      expect(readFileSync(path, "utf8")).toBe(config);
    } finally { prepared?.router.dispose(); rmSync(root, { recursive: true, force: true }); }
  });

  test("leaves subscription routing unchanged even with an API key in the environment", () => {
    const root = mkdtempSync(join(tmpdir(), "approval-router-auth-"));
    writeFileSync(join(root, "config.toml"), 'model = "main"\n');
    writeFileSync(join(root, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: {} }));
    try { expect(prepareApprovalModelRouter(root, "http://localhost:8899", { OPENAI_API_KEY: "fixture" })).toBeNull(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});
