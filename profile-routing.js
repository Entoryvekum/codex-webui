const CODEX_PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/;

export function normalizeCodexProfile(value) {
  if (value == null || value === "") return null;
  if (!CODEX_PROFILE_PATTERN.test(value)) {
    throw new Error("Invalid Codex profile; use only letters, numbers, hyphens, and underscores");
  }
  return value;
}

export function codexAppServerArgs() {
  return ["app-server", "--stdio"];
}

export function withCodexProfile(path, profile, base = "http://localhost") {
  if (!profile) return path;
  const url = new URL(path, base);
  url.searchParams.set("profile", profile);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function withCodexThread(path, threadId, base = "http://localhost") {
  const url = new URL(path, base);
  if (threadId) url.searchParams.set("thread", String(threadId));
  else url.searchParams.delete("thread");
  return `${url.pathname}${url.search}${url.hash}`;
}

export function profileStorageKey(key, profile) {
  return profile ? `${key}:profile:${profile}` : key;
}
