import { describe, expect, test } from "bun:test";
import { DEFAULT_TURN_PAGE_SIZE, applyComposerSuggestion, createLatestRequestGate, createTurnWindow, filterAppModels, getComposerAutocomplete, mergeThreadSummaries, resolveComposerPlaceholder, resolveConversationFollow, resolveModelSpeed, selectModelState, shouldNotifyApproval } from "../public/ui-core.js";

describe("conversation turn window", () => {
  test("loads fifty turns per conversation page", () => {
    expect(DEFAULT_TURN_PAGE_SIZE).toBe(50);
  });

  test("opens a long conversation with only the newest turns", () => {
    const turns = Array.from({ length: 2693 }, (_, i) => ({ id: `turn-${i}` }));
    const view = createTurnWindow(turns, 80);
    expect(view.visible).toHaveLength(80);
    expect(view.visible[0].id).toBe("turn-2613");
    expect(view.hiddenCount).toBe(2613);
  });

  test("loads an older page without losing the newest turns", () => {
    const turns = Array.from({ length: 200 }, (_, i) => ({ id: `turn-${i}` }));
    const first = createTurnWindow(turns, 80);
    const second = createTurnWindow(turns, 80, first.start, 80);
    expect(second.visible).toHaveLength(160);
    expect(second.visible[0].id).toBe("turn-40");
    expect(second.visible.at(-1)?.id).toBe("turn-199");
    expect(second.hiddenCount).toBe(40);
  });
});

describe("latest request gate", () => {
  test("invalidates an older async response when a new request starts", () => {
    const gate = createLatestRequestGate();
    const oldRequest = gate.next();
    const currentRequest = gate.next();
    expect(gate.isCurrent(oldRequest)).toBe(false);
    expect(gate.isCurrent(currentRequest)).toBe(true);
  });
});

describe("thread summary pages", () => {
  const first = [{ id: "a", name: "A" }, { id: "b", name: "B" }];

  test("appends a page without duplicating overlapping sessions", () => {
    expect(mergeThreadSummaries(first, [{ id: "b", name: "B updated" }, { id: "c", name: "C" }], "append"))
      .toEqual([{ id: "a", name: "A" }, { id: "b", name: "B updated" }, { id: "c", name: "C" }]);
  });

  test("refreshes the newest page while preserving pages already loaded", () => {
    expect(mergeThreadSummaries(first, [{ id: "new", name: "New" }, { id: "a", name: "A updated" }], "refresh"))
      .toEqual([{ id: "new", name: "New" }, { id: "a", name: "A updated" }, { id: "b", name: "B" }]);
  });
});

describe("conversation output following", () => {
  test("stops following after an upward scroll or wheel gesture", () => {
    expect(resolveConversationFollow({ following: true, previousScrollTop: 900, scrollTop: 700, scrollHeight: 1600, clientHeight: 600 })).toBe(false);
    expect(resolveConversationFollow({ following: true, previousScrollTop: 1000, scrollTop: 995, scrollHeight: 1600, clientHeight: 600 })).toBe(false);
    expect(resolveConversationFollow({ following: true, previousScrollTop: 700, scrollTop: 700, scrollHeight: 1600, clientHeight: 600, upwardIntent: true })).toBe(false);
  });

  test("stays paused until the end of the conversation is visible", () => {
    expect(resolveConversationFollow({ following: false, previousScrollTop: 700, scrollTop: 850, scrollHeight: 1600, clientHeight: 600 })).toBe(false);
    expect(resolveConversationFollow({ following: false, previousScrollTop: 850, scrollTop: 970, scrollHeight: 1600, clientHeight: 600 })).toBe(true);
  });
});

describe("approval notification", () => {
  test("sounds only when the conversation is not followed or the page is unfocused", () => {
    expect(shouldNotifyApproval({ following: true, pageFocused: true })).toBe(false);
    expect(shouldNotifyApproval({ following: false, pageFocused: true })).toBe(true);
    expect(shouldNotifyApproval({ following: true, pageFocused: false })).toBe(true);
    expect(shouldNotifyApproval({ following: false, pageFocused: false })).toBe(true);
  });
});

describe("model selection", () => {
  test("keeps only GPT models for the desktop model picker", () => {
    const models = [
      { model: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" },
      { model: "o3", displayName: "o3" },
      { model: "codex-mini", displayName: "Codex Mini" },
      { id: "gpt-5.5", displayName: "GPT-5.5" },
    ];
    expect(filterAppModels(models).map((model) => model.model || model.id)).toEqual(["gpt-5.6-sol", "gpt-5.5"]);
  });

  test("keeps the complete model catalog for a named Codex profile", () => {
    const models = [
      { model: "CCTQ/gpt-6-astra", displayName: "GPT-6 Astra" },
      { model: "deepseek/deepseek-v4-flash", displayName: "DeepSeek V4 Flash", isDefault: true },
      { model: "" },
    ];
    expect(filterAppModels(models, { allowAll: true }).map((model) => model.model)).toEqual([
      "CCTQ/gpt-6-astra",
      "deepseek/deepseek-v4-flash",
    ]);
  });

  test("selects a model and its advertised default effort", () => {
    const models = [
      { model: "gpt-5.5", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
      { model: "gpt-5.6-sol", defaultReasoningEffort: "xhigh", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
    ];
    expect(selectModelState(models, "gpt-5.6-sol")).toEqual({ model: "gpt-5.6-sol", effort: "xhigh", efforts: ["high", "xhigh"] });
  });

  test("falls back to the catalog default when saved model is missing", () => {
    const models = [
      { model: "gpt-5.5", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
    ];
    expect(selectModelState(models, "removed-model").model).toBe("gpt-5.5");
  });
});

describe("model speed", () => {
  const model={serviceTiers:[{id:'priority',name:'Fast'}]};
  test('uses catalog capabilities rather than guessing from model names',()=>{
    expect(resolveModelSpeed(model,'fast')).toMatchObject({available:true,policy:{serviceTier:'fast'}});
    expect(resolveModelSpeed({additionalSpeedTiers:['fast']},'fast').available).toBe(true);
    expect(resolveModelSpeed({serviceTiers:[{id:'ultrafast'}]},'fast').available).toBe(false);
    expect(resolveModelSpeed({model:'gpt-6.1-sol'},'fast')).toMatchObject({available:false,policy:{serviceTier:null}});
  });
  test('inherits settings by default and explicitly clears Fast when Standard is selected',()=>{
    expect(resolveModelSpeed(model).policy).toEqual({});
    expect(resolveModelSpeed(model,'standard').policy).toEqual({serviceTier:null});
    expect(resolveModelSpeed(model,'invalid').selection).toBe('default');
  });
  test('clears a saved Fast preference for unsupported or administratively disabled models',()=>{
    expect(resolveModelSpeed({},'fast').policy).toEqual({serviceTier:null});
    expect(resolveModelSpeed(model,'fast',false)).toMatchObject({available:false,policy:{serviceTier:null}});
  });
});

describe("composer placeholder", () => {
  test("matches the native state priority and follow-up variants", () => {
    expect(resolveComposerPlaceholder({ isGoalModeActive: true, isPlanModeActive: true })).toBe("Describe your goal, define measurable outcomes for best results");
    expect(resolveComposerPlaceholder({ isPlanModeActive: true })).toBe("Describe your task to generate a plan...");
    expect(resolveComposerPlaceholder({ placeholderText: "Waiting for worktree setup…" })).toBe("Waiting for worktree setup…");
    expect(resolveComposerPlaceholder({ followUpType: "local", composerMode: "local" })).toBe("Ask for follow-up changes");
    expect(resolveComposerPlaceholder({ followUpType: "local", composerMode: "local", isBackgroundSubagentsPanelVisible: true })).toBe("Ask for follow up changes or @ to tag an agent");
    expect(resolveComposerPlaceholder({ followUpType: "cloud", composerMode: "local" })).toBe("Create a new local task that references this cloud task");
    expect(resolveComposerPlaceholder({ followUpType: "cloud", composerMode: "cloud", cloudStartingState: "working-tree" })).toBe("Create a new cloud task that includes your current code and will reference this task");
    expect(resolveComposerPlaceholder({ composerMode: "cloud" })).toBe("Ask Codex to do anything in the cloud");
    expect(resolveComposerPlaceholder({ isHome: true, composerMode: "local" })).toBe("Do anything");
  });
});

describe("composer autocomplete", () => {
  test("recognizes slash commands only in the leading composer token", () => {
    expect(getComposerAutocomplete("/pla", 4)).toEqual({ type: "slash", query: "pla", start: 0, end: 4 });
    expect(getComposerAutocomplete("  /model", 8)).toEqual({ type: "slash", query: "model", start: 2, end: 8 });
    expect(getComposerAutocomplete("explain /plan", 13)).toBeNull();
  });

  test("recognizes an at mention at the cursor and replaces only that token", () => {
    const match = getComposerAutocomplete("review @pack next", 12);
    expect(match).toEqual({ type: "mention", query: "pack", start: 7, end: 12 });
    expect(applyComposerSuggestion("review @pack next", match!, "@package.json")).toEqual({ text: "review @package.json next", cursor: 20 });
  });

  test("adds a trailing space when completing at the end", () => {
    const slash = getComposerAutocomplete("/plan", 5)!;
    expect(applyComposerSuggestion("/plan", slash, "/plan")).toEqual({ text: "/plan ", cursor: 6 });
  });
});
