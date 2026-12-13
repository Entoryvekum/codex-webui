import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LiveSessionStore, parseRollout } from "../live-session-service.js";

const line = (type: string, payload: any, timestamp = "2026-08-11T06:26:25.000Z") => JSON.stringify({ timestamp, type, payload }) + "\n";

describe('cursor-based live changes',()=>{
  test('restores the model separately for each turn and derives terminal timing from event timestamps',()=>{
    const state=parseRollout(
      line('event_msg',{type:'task_started',turn_id:'a'},'2026-12-13T10:00:00Z')
      +line('turn_context',{turn_id:'a',model:'first-model'})
      +line('event_msg',{type:'task_complete',turn_id:'a'},'2026-12-13T10:00:04Z')
      +line('event_msg',{type:'task_started',turn_id:'b'},'2026-12-13T11:00:00Z')
      +line('turn_context',{turn_id:'b',model:'second-model'})
      +line('event_msg',{type:'turn_aborted',turn_id:'b'},'2026-12-13T11:00:02Z'));
    expect(state.terminalTurns.get('a')).toMatchObject({model:'first-model',startedAt:Date.parse('2026-12-13T10:00:00Z')/1000,completedAt:Date.parse('2026-12-13T10:00:04Z')/1000});
    expect(state.terminalTurns.get('b')).toMatchObject({model:'second-model'});
    expect(state.turnModels.get('a')).toBe('first-model');
  });
  test('paginated logs keep native item IDs and order instead of inventing tools from raw model calls',()=>{
    const canonical=(item:any)=>line('event_msg',{type:'item_completed',turn_id:'turn',item,started_at_ms:1000,completed_at_ms:1100});
    const state=parseRollout(
      line('session_meta',{history_mode:'paginated'})+line('event_msg',{type:'task_started',turn_id:'turn'})
      +canonical({type:'UserMessage',id:'user',content:[{type:'text',text:'Inspect the example.'}]})
      +canonical({type:'AgentMessage',id:'reply',phase:'commentary',content:[{type:'Text',text:'Inspecting.'}]})
      +line('response_item',{type:'message',id:'reply',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'Inspecting.'}]})
      +line('response_item',{type:'custom_tool_call',id:'raw-wrapper',call_id:'raw-call',input:'const r=await tools.exec_command({cmd:"echo example"}); text(r);'})
      +canonical({type:'CommandExecution',id:'native-exec-a',command:['/bin/bash','-lc','echo example'],cwd:'file:///tmp/project',status:'completed',aggregated_output:'example\n',exit_code:0,duration:{secs:1,nanos:250000000}})
      +canonical({type:'CommandExecution',id:'native-exec-b',command:['pwd'],cwd:'file:///tmp/project',status:'completed',aggregated_output:'/tmp/project\n',exit_code:0})
      +line('response_item',{type:'custom_tool_call_output',call_id:'raw-call',output:'Script completed\nOutput:\nexample\n'})
      +canonical({type:'Reasoning',id:'native-thinking',summary_text:[],raw_content:[]})
      +canonical({type:'UserMessage',id:'interjection',content:[{type:'text',text:'Keep this change local.'}]})
      +canonical({type:'FileChange',id:'native-patch',status:'completed',changes:{'/tmp/project/example.txt':{type:'update',unified_diff:'@@ -1 +1 @@\n-old\n+new\n',move_path:null}}})
      +canonical({type:'ContextCompaction',id:'compaction'})
    );
    expect(state.turn.items.map((item:any)=>item.id)).toEqual(['user','reply','native-exec-a','native-exec-b','native-thinking','interjection','native-patch','compaction']);
    expect(state.turn.items[1]).toMatchObject({type:'agentMessage',text:'Inspecting.'});
    expect(state.turn.items[2]).toMatchObject({type:'commandExecution',command:'echo example',cwd:'/tmp/project',durationMs:1250,startedAtMs:1000,completedAtMs:1100});
    expect(state.turn.items[4]).toMatchObject({type:'reasoning',summary:[],content:[]});
    expect(state.turn.items[6].changes[0]).toMatchObject({path:'/tmp/project/example.txt',kind:{type:'update'},diff:'@@ -1 +1 @@\n-old\n+new\n'});
  });

  test('canonical command updates keep their original position and produce only changed native identities',()=>{
    const directory=mkdtempSync(join(tmpdir(),'codex-canonical-live-')),path=join(directory,'rollout.jsonl'),store=new LiveSessionStore();
    const command=(status:string,output:string)=>line('event_msg',{type:'item_completed',turn_id:'turn',item:{type:'CommandExecution',id:'native-command',command:['sleep','1'],status,aggregated_output:output}});
    try{
      writeFileSync(path,line('session_meta',{history_mode:'paginated'})+line('event_msg',{type:'task_started',turn_id:'turn'})+command('in_progress',''));
      const initial=store.readChanges(path,null);expect(initial.turn.items[0]).toMatchObject({id:'native-command',status:'inProgress'});
      appendFileSync(path,line('event_msg',{type:'item_completed',turn_id:'turn',item:{type:'UserMessage',id:'later-input',content:[{type:'text',text:'A follow-up.'}]}})+command('completed','Finished.'));
      const changed=store.readChanges(path,initial.cursor);
      expect(changed.turn.items.map((item:any)=>item.id)).toEqual(['native-command','later-input']);
      expect(changed.turn.items[0]).toMatchObject({status:'completed',aggregatedOutput:'Finished.'});
      expect(store.readChanges(path,changed.cursor).turn.items).toEqual([]);
    }finally{rmSync(directory,{recursive:true,force:true})}
  });

  const begin=(turn='turn')=>line('event_msg',{type:'task_started',turn_id:turn});
  const message=(id:string,text:string)=>line('response_item',{type:'message',id,role:'assistant',phase:'commentary',content:[{type:'output_text',text}]});
  test('unchanged polls omit old content and changed polls send just updated or new items',()=>{
    const directory=mkdtempSync(join(tmpdir(),'codex-live-changes-')),path=join(directory,'rollout.jsonl'),store=new LiveSessionStore();
    try{
      writeFileSync(path,begin()+message('large','old content '.repeat(10000))+message('current','one'));
      const initial=store.readChanges(path,null);expect(initial.incremental).toBe(false);expect(initial.turn.items).toHaveLength(2);
      expect(store.readMetadata(path)).not.toHaveProperty('turn');expect(JSON.stringify(store.readMetadata(path)).length).toBeLessThan(500);
      const same=store.readChanges(path,initial.cursor);expect(same.incremental).toBe(true);expect(same.turn.items).toEqual([]);expect(JSON.stringify(same).length).toBeLessThan(1000);
      appendFileSync(path,message('current','one two')+message('next','new message'));
      const changed=store.readChanges(path,same.cursor);expect(changed.turn.items.map((item:any)=>item.id)).toEqual(['current','next']);expect(changed.incremental).toBe(true);expect(changed.itemOrdinals).toEqual({current:1,next:2});
      changed.turn.items[0].text='mutated client copy';expect(store.read(path).turn.items[1].text).toBe('one two');
      expect(store.readChanges(path,changed.cursor).turn.items).toEqual([]);
      appendFileSync(path,line('event_msg',{type:'token_count',info:{last_token_usage:{total_tokens:123}}}));
      const usage=store.readChanges(path,changed.cursor);expect(usage.turn.items).toEqual([]);expect(usage.contextUsage.tokenUsage.last.totalTokens).toBe(123);
    }finally{rmSync(directory,{recursive:true,force:true})}
  });

  test('an output update to an earlier command is included even when newer messages exist',()=>{
    const directory=mkdtempSync(join(tmpdir(),'codex-live-command-')),path=join(directory,'rollout.jsonl'),store=new LiveSessionStore();
    try{
      writeFileSync(path,begin()+line('response_item',{type:'custom_tool_call',id:'command',call_id:'call',input:'const r=await tools.exec_command({cmd:"echo test"}); text(r);'})+message('later','later response'));
      const initial=store.readChanges(path,null);
      appendFileSync(path,line('response_item',{type:'custom_tool_call_output',call_id:'call',output:'Script completed\nOutput:\nnew result\n'}));
      const changed=store.readChanges(path,initial.cursor);expect(changed.turn.items).toHaveLength(1);expect(changed.turn.items[0]).toMatchObject({id:'command',status:'completed',aggregatedOutput:'new result\n'});
    }finally{rmSync(directory,{recursive:true,force:true})}
  });

  test('restart, turn changes, file replacement and invalid cursors fall back to a complete baseline',()=>{
    const directory=mkdtempSync(join(tmpdir(),'codex-live-baseline-')),path=join(directory,'rollout.jsonl'),store=new LiveSessionStore();
    try{
      writeFileSync(path,begin()+message('a','first'));const initial=store.readChanges(path,null);
      for(const cursor of [{...initial.cursor,generation:'other'}, {...initial.cursor,revision:-1},{...initial.cursor,revision:1e12},{...initial.cursor,revision:0.5}])expect(store.readChanges(path,cursor)).toMatchObject({incremental:false,turn:{items:[{id:'a'}]}});
      expect(new LiveSessionStore().readChanges(path,initial.cursor).incremental).toBe(false);
      appendFileSync(path,begin()+message('b','same turn restarted'));const restarted=store.readChanges(path,initial.cursor);expect(restarted.incremental).toBe(false);expect(restarted.turn.items.map((i:any)=>i.id)).toEqual(['b']);
      appendFileSync(path,begin('another')+message('c','another turn'));const another=store.readChanges(path,restarted.cursor);expect(another.incremental).toBe(false);expect(another.turn.id).toBe('another');
      writeFileSync(join(directory,'replacement'),begin('another')+message('d','new file '.repeat(200)));renameSync(join(directory,'replacement'),path);
      const replaced=store.readChanges(path,another.cursor);expect(replaced.incremental).toBe(false);expect(replaced.turn.items.map((i:any)=>i.id)).toEqual(['d']);
      writeFileSync(path,begin('another')+message('e','short'));expect(store.readChanges(path,replaced.cursor)).toMatchObject({incremental:false,turn:{items:[{id:'e'}]}});
    }finally{rmSync(directory,{recursive:true,force:true})}
  });
  test('evicted readers recover a complete baseline instead of retaining every visited conversation',()=>{
    const directory=mkdtempSync(join(tmpdir(),'codex-live-cache-')),store=new LiveSessionStore({maxEntries:1});
    try{
      const first=join(directory,'first.jsonl'),second=join(directory,'second.jsonl');writeFileSync(first,begin()+message('first','first content'));writeFileSync(second,begin()+message('second','second content'));
      const initial=store.readChanges(first,null);store.readChanges(second,null);
      const recovered=store.readChanges(first,initial.cursor);expect(recovered.incremental).toBe(false);expect(recovered.turn.items[0].text).toBe('first content');
      expect(store.readChanges(first,recovered.cursor).turn.items).toEqual([]);
    }finally{rmSync(directory,{recursive:true,force:true})}
  });
});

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

  test('an explicit restart of the same turn clears its earlier terminal record', () => {
    const directory = mkdtempSync(join(tmpdir(), 'codex-restarted-live-')), path = join(directory, 'rollout.jsonl');
    try {
      writeFileSync(path, line('event_msg', { type: 'task_started', turn_id: 'same-turn' })
        + line('event_msg', { type: 'turn_aborted', turn_id: 'same-turn' })
        + line('event_msg', { type: 'task_started', turn_id: 'same-turn' }));
      expect(new LiveSessionStore().readMetadata(path)).toMatchObject({ active: true, turnId: 'same-turn', terminalTurns: [] });
    } finally { rmSync(directory, { recursive: true, force: true }) }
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
