import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LiveSessionStore, parseRollout } from "../live-session-service.js";

const line = (type: string, payload: any, timestamp = "2026-08-11T06:26:25.000Z") => JSON.stringify({ timestamp, type, payload }) + "\n";

describe("Desktop-style live session reader", () => {
  test("recovers latest context statistics after completion and compaction without confusing cumulative totals", () => {
    const directory = mkdtempSync(join(tmpdir(), 'codex-context-usage-')), path = join(directory, 'rollout.jsonl'), store = new LiveSessionStore();
    const report = (tokens: number) => line('event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: tokens, input_tokens: tokens - 200, cached_input_tokens: 100, output_tokens: 200 }, total_token_usage: { total_tokens: 9000000 }, model_context_window: 128000 } });
    try {
      writeFileSync(path, line('event_msg', { type: 'task_started', turn_id: 'context-turn' }) + report(30000) + line('event_msg', { type: 'task_complete', turn_id: 'context-turn' }));
      expect(store.read(path)).toMatchObject({ active: false, turn: null, contextUsage: { tokenUsage: { last: { totalTokens: 30000, cachedInputTokens: 100 }, total: { totalTokens: 9000000 }, modelContextWindow: 128000 }, awaitingUsageAfterCompaction: false } });
      appendFileSync(path, line('compacted', {})); expect(store.read(path).contextUsage.awaitingUsageAfterCompaction).toBe(true);
      appendFileSync(path, line('event_msg', { type: 'token_count', info: null })); expect(store.read(path).contextUsage.tokenUsage.last.totalTokens).toBe(30000);
      appendFileSync(path, report(8000)); expect(store.read(path).contextUsage).toMatchObject({ tokenUsage: { last: { totalTokens: 8000 } }, awaitingUsageAfterCompaction: false });
      expect(new LiveSessionStore().read(path).contextUsage.tokenUsage.last.totalTokens).toBe(8000);
    } finally { rmSync(directory, { recursive: true, force: true }) }
  });
  test("restores the opening prompt from canonical UserMessage records", () => {
    const content = [{ type: "text", text: "Inspect the loading path.", text_elements: [] }, { type: "image", url: "https://example.test/input.png" }];
    const state = parseRollout(
      line("event_msg", { type: "task_started", turn_id: "canonical-turn", started_at: 10 })
      + line("response_item", { type: "message", id: "msg-prompt", role: "user", content: [{ type: "input_text", text: "Inspect the loading path." }] })
      + line("event_msg", { type: "item_completed", turn_id: "canonical-turn", item: { type: "UserMessage", id: "canonical-user", client_id: "client-prompt", content } })
      + line("response_item", { type: "message", id: "canonical-response", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Inspecting the loading path." }] }),
    );
    expect(state.active).toBe(true);
    expect(state.turn.items.map((item: any) => item.type)).toEqual(["userMessage", "agentMessage"]);
    expect(state.turn.items[0]).toMatchObject({ id: "canonical-user", clientId: "client-prompt", content });
  });

  test("keeps canonical user IDs stable across incremental reads and ignores other turns", () => {
    const directory = mkdtempSync(join(tmpdir(), "codex-live-session-"));
    const path = join(directory, "rollout.jsonl"), store = new LiveSessionStore();
    const prompt = { type: "item_completed", turn_id: "canonical-turn", item: { type: "UserMessage", id: "canonical-user", content: [{ type: "text", text: "Opening prompt." }] } };
    try {
      writeFileSync(path, line("event_msg", { type: "task_started", turn_id: "canonical-turn" }) + line("event_msg", prompt));
      expect(store.read(path).turn.items).toHaveLength(1);
      appendFileSync(path, line("event_msg", prompt) + line("event_msg", { ...prompt, turn_id: "old-turn", item: { ...prompt.item, id: "foreign-user" } }));
      expect(store.read(path).turn.items.map((item: any) => item.id)).toEqual(["canonical-user"]);
      appendFileSync(path, line("event_msg", { type: "task_started", turn_id: "new-turn" }) + line("event_msg", prompt));
      expect(store.read(path).turn.items).toHaveLength(0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test("reconstructs an active CLI command and its available output", () => {
    const input = [
      line("event_msg", { type: "task_started", turn_id: "turn-1", started_at: 10 }),
      line("event_msg", { type: "user_message", message: "Start the task." }),
      line("response_item", { type: "message", id: "msg-1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Running now." }] }),
      line("response_item", { type: "custom_tool_call", id: "tool-1", call_id: "call-1", name: "exec", input: 'const r = await tools.exec_command({cmd:"for i in 1 2; do echo $i; done",workdir:"/tmp"}); text(r);' }),
      line("response_item", { type: "custom_tool_call_output", call_id: "call-1", output: "Script running with cell ID 5\nWall time 11.1 seconds\nOutput:\n1\n" }),
      line("event_msg", { type: "user_message", message: "Also check the stylesheet." }),
      line("event_msg", {
        type: "patch_apply_end",
        call_id: "exec-1",
        turn_id: "turn-1",
        stdout: "Success. Updated the following files:\nM /tmp/app.css\n",
        stderr: "",
        success: true,
        status: "completed",
        changes: {
          "/tmp/app.css": { type: "update", unified_diff: "@@ -1 +1 @@\n-old\n+new\n", move_path: null },
          "/tmp/new.ts": { type: "add", content: "export const ready = true;\n" },
        },
      }),
    ].join("");
    const state = parseRollout(input);
    expect(state.active).toBe(true);
    expect(state.turn.status).toBe("inProgress");
    expect(state.turn.items.find((item: any) => item.type === "agentMessage")).toMatchObject({ text: "Running now.", phase: "commentary" });
    expect(state.turn.items.find((item: any) => item.type === "commandExecution")).toMatchObject({ command: "for i in 1 2; do echo $i; done", status: "inProgress", aggregatedOutput: "1\n" });
    expect(state.turn.items.filter((item: any) => item.type === "userMessage")).toEqual([
      expect.objectContaining({ content: [{ type: "text", text: "Also check the stylesheet." }] }),
    ]);
    expect(state.turn.items.find((item: any) => item.type === "fileChange")).toMatchObject({
      status: "completed",
      changes: [{
        path: "/tmp/app.css",
        kind: { type: "update", move_path: null },
        diff: "@@ -1 +1 @@\n-old\n+new\n",
      }, {
        path: "/tmp/new.ts",
        kind: { type: "add", move_path: null },
        diff: "@@ -0,0 +1,1 @@\n+export const ready = true;\n",
      }],
    });
  });

  test("increments without rereading history and stops exposing a completed turn", () => {
    const directory = mkdtempSync(join(tmpdir(), "codex-live-session-"));
    const path = join(directory, "rollout.jsonl");
    const store = new LiveSessionStore();
    try {
      writeFileSync(path, line("event_msg", { type: "task_started", turn_id: "turn-2", started_at: 20 }) + line("response_item", { type: "custom_tool_call", id: "tool-2", call_id: "call-2", name: "exec", input: 'const r=await tools.exec_command({cmd:"bun test"}); text(r);' }));
      expect(store.read(path).turn.items[0]).toMatchObject({ command: "bun test", status: "inProgress" });
      appendFileSync(path, line("response_item", { type: "custom_tool_call_output", call_id: "call-2", output: [{ type: "input_text", text: "Script completed\nWall time 1.0 seconds\nOutput:\n" }, { type: "input_text", text: '{"exit_code":0,"output":"2 pass\\n"}' }] }));
      expect(store.read(path).turn.items[0]).toMatchObject({ status: "completed", aggregatedOutput: "2 pass\n", exitCode: 0 });
      appendFileSync(path, line("event_msg", { type: "task_complete", turn_id: "turn-2", completed_at: 22 }));
      expect(store.read(path)).toMatchObject({ active: false, turn: null });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test("retains Codex terminal records for historical turn restoration", () => {
    const completed = parseRollout(
      line("event_msg", { type: "task_started", turn_id: "failed-turn", started_at: 10 })
      + line("event_msg", { type: "task_complete", turn_id: "failed-turn", started_at: 10, completed_at: 13, duration_ms: 3000, error: { message: "Limit reached.", codex_error_info: "usage_limit_exceeded" } })
      + line("event_msg", { type: "task_started", turn_id: "stopped-turn", started_at: 20 })
      + line("event_msg", { type: "turn_aborted", turn_id: "stopped-turn", started_at: 20, completed_at: 22, duration_ms: 2000, reason: "interrupted" }),
    );
    expect([...completed.terminalTurns.values()]).toEqual([
      { id: "failed-turn", status: "failed", durationMs: 3000, startedAt: 10, completedAt: 13, error: { message: "Limit reached.", codexErrorInfo: "usageLimitExceeded" } },
      { id: "stopped-turn", status: "interrupted", durationMs: 2000, startedAt: 20, completedAt: 22 },
    ]);
  });

  test("appends CLI steering and file edits once during incremental reads", () => {
    const directory = mkdtempSync(join(tmpdir(), "codex-live-session-"));
    const path = join(directory, "rollout.jsonl");
    const store = new LiveSessionStore();
    try {
      writeFileSync(path,
        line("event_msg", { type: "task_started", turn_id: "turn-3", started_at: 30 })
        + line("event_msg", { type: "user_message", message: "Initial prompt" }),
      );
      expect(store.read(path).turn.items).toHaveLength(0);

      appendFileSync(path,
        line("event_msg", { type: "user_message", message: "Steer the active task" }, "2026-08-11T06:26:26.000Z")
        + line("event_msg", {
          type: "patch_apply_end",
          turn_id: "turn-3",
          success: true,
          status: "completed",
          changes: { "/tmp/live.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n", move_path: null } },
        }, "2026-08-11T06:26:27.000Z"),
      );
      const updated = store.read(path).turn;
      expect(updated.items).toHaveLength(2);
      expect(updated.items[0]).toMatchObject({
        id: "host-user-turn-3-2",
        type: "userMessage",
        content: [{ type: "text", text: "Steer the active task" }],
      });
      expect(updated.items[1]).toMatchObject({
        id: "host-patch-turn-3-1",
        type: "fileChange",
        changes: [{ path: "/tmp/live.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" }],
      });
      expect(store.read(path).turn.items).toHaveLength(2);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
