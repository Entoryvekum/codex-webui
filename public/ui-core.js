export const DEFAULT_TURN_PAGE_SIZE = 50;

export function createLatestRequestGate() {
  let generation = 0;
  return {
    next() { generation += 1; return generation; },
    isCurrent(value) { return value === generation; },
  };
}

export function mergeThreadSummaries(current, incoming, mode = "replace") {
  const existing = Array.isArray(current) ? current : [];
  const page = Array.isArray(incoming) ? incoming : [];
  if (mode === "replace") return [...page];

  const mergedById = new Map(existing.map((thread) => [thread.id, thread]));
  for (const thread of page) mergedById.set(thread.id, { ...(mergedById.get(thread.id) || {}), ...thread });

  if (mode === "refresh") {
    const refreshedIds = new Set(page.map((thread) => thread.id));
    return [
      ...page.map((thread) => mergedById.get(thread.id)),
      ...existing.filter((thread) => !refreshedIds.has(thread.id)),
    ];
  }

  const existingIds = new Set(existing.map((thread) => thread.id));
  return [
    ...existing.map((thread) => mergedById.get(thread.id)),
    ...page.filter((thread) => !existingIds.has(thread.id)),
  ];
}

export function resolveConversationFollow({
  following = true,
  previousScrollTop = 0,
  scrollTop = 0,
  scrollHeight = 0,
  clientHeight = 0,
  upwardIntent = false,
  tolerance = 32,
} = {}) {
  const endGap = Math.max(0, scrollHeight - scrollTop - clientHeight);
  if (upwardIntent || scrollTop < previousScrollTop - 0.5) return false;
  if (endGap <= Math.max(0, tolerance)) return true;
  return Boolean(following);
}

export function shouldNotifyApproval({ following = true, pageFocused = true } = {}) {
  return !following || !pageFocused;
}

export function createTurnWindow(turns, pageSize = DEFAULT_TURN_PAGE_SIZE, currentStart, loadMore = 0) {
  const total = Array.isArray(turns) ? turns.length : 0;
  const safePage = Math.max(1, pageSize);
  const baseStart = currentStart == null ? Math.max(0, total - safePage) : Math.max(0, Math.min(currentStart, total));
  const start = Math.max(0, baseStart - Math.max(0, loadMore));
  return { visible: turns.slice(start), hiddenCount: start, start, total };
}

export function selectModelState(models, requestedModel) {
  const catalog = Array.isArray(models) ? models : [];
  const selected = catalog.find((item) => item.model === requestedModel)
    || catalog.find((item) => item.isDefault)
    || catalog[0]
    || { model: "", defaultReasoningEffort: "medium", supportedReasoningEfforts: [] };
  const efforts = (selected.supportedReasoningEfforts || []).map((item) => item.reasoningEffort).filter(Boolean);
  const effort = efforts.includes(selected.defaultReasoningEffort)
    ? selected.defaultReasoningEffort
    : (efforts[0] || selected.defaultReasoningEffort || "medium");
  return { model: selected.model, effort, efforts: efforts.length ? efforts : [effort] };
}

export function resolveModelSpeed(model, preference = "default", enabled = true) {
  const available = enabled && (
    (model?.serviceTiers || []).some(tier => tier.id === "fast" || tier.id === "priority")
    || (model?.additionalSpeedTiers || []).includes("fast")
  );
  const selection = ["default", "standard", "fast"].includes(preference) ? preference : "default";
  // Omission inherits existing settings. Explicit null clears a previous Fast
  // selection, including when switching to a model without that capability.
  const policy = selection === "default" ? {} : {serviceTier: selection === "fast" && available ? "fast" : null};
  return {available, selection, policy};
}

export function filterAppModels(models, { allowAll = false } = {}) {
  return (Array.isArray(models) ? models : []).filter((model) => {
    if (allowAll) return Boolean(model && typeof model.model === "string" && model.model.trim());
    return [model?.model, model?.id, model?.displayName].some((value) => /^gpt(?:[-_.\s]|$)/i.test(String(value || "")));
  });
}

export function resolveComposerPlaceholder({
  followUpType,
  composerMode = "local",
  cloudStartingState,
  isBackgroundSubagentsPanelVisible = false,
  isGoalModeActive = false,
  isPlanModeActive = false,
  placeholderText,
  isHome = false,
} = {}) {
  if (isGoalModeActive) return "Describe your goal, define measurable outcomes for best results";
  if (isPlanModeActive) return "Describe your task to generate a plan...";
  if (placeholderText != null) return placeholderText;
  if (followUpType === "cloud") {
    if (composerMode === "local") return "Create a new local task that references this cloud task";
    if (cloudStartingState === "working-tree") return "Create a new cloud task that includes your current code and will reference this task";
    return "Follow-up to this cloud task";
  }
  if (followUpType === "local") {
    if (composerMode === "cloud") return "Follow-up in a new cloud task";
    return isBackgroundSubagentsPanelVisible
      ? "Ask for follow up changes or @ to tag an agent"
      : "Ask for follow-up changes";
  }
  if (isHome && composerMode === "local") return "Do anything";
  return composerMode === "cloud"
    ? "Ask Codex to do anything in the cloud"
    : "Ask ChatGPT anything. @ to use plugins or mention files";
}

export function getComposerAutocomplete(text, cursor = text.length) {
  const value = String(text || "");
  const end = Math.max(0, Math.min(Number.isFinite(cursor) ? cursor : value.length, value.length));
  const before = value.slice(0, end);
  const slash = before.match(/^\s*\/([^\s/]*)$/);
  if (slash) {
    const start = before.indexOf("/");
    return { type: "slash", query: slash[1], start, end };
  }
  const mention = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!mention) return null;
  const start = before.lastIndexOf("@");
  return { type: "mention", query: mention[1], start, end };
}

export function applyComposerSuggestion(text, match, replacement) {
  const value = String(text || "");
  if (!match || match.start < 0 || match.end < match.start) return { text: value, cursor: value.length };
  const before = value.slice(0, match.start);
  const after = value.slice(match.end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = String(replacement || "") + (needsSpace ? " " : "");
  return { text: before + inserted + after, cursor: before.length + inserted.length };
}
