const CODEX_PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/;

export function normalizeCodexProfile(value) {
  if (value == null || value === "") return null;
  if (!CODEX_PROFILE_PATTERN.test(value)) {
    throw new Error("Invalid Codex profile; use only letters, numbers, hyphens, and underscores");
  }
  return value;
}

export function codexAppServerArgs(profile) {
  return profile
    ? ["--profile", profile, "app-server", "--stdio"]
    : ["app-server", "--stdio"];
}

export function withCodexProfile(path, profile, base = "http://localhost") {
  if (!profile) return path;
  const url = new URL(path, base);
  url.searchParams.set("profile", profile);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function profileStorageKey(key, profile) {
  return profile ? `${key}:profile:${profile}` : key;
}
