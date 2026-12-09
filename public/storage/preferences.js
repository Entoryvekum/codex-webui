import { profileStorageKey } from '../../profile-routing.js';

// Small preferences remain synchronous. Storage failures never block navigation.
export function createPreferences({ storage, profile = null }) {
  const fallback = new Map();
  const local = () => (typeof storage === 'function' ? storage() : storage);
  return {
    getItem(key) {
      const name = profileStorageKey(key, profile);
      if (fallback.has(name)) return fallback.get(name);
      try {
        return local().getItem(name);
      } catch {
        return null;
      }
    },
    setItem(key, value) {
      const name = profileStorageKey(key, profile),
        text = String(value);
      try {
        local().setItem(name, text);
        fallback.delete(name);
      } catch {
        fallback.set(name, text);
      }
    },
    removeItem(key) {
      const name = profileStorageKey(key, profile);
      try {
        local().removeItem(name);
        fallback.delete(name);
      } catch {
        fallback.set(name, null);
      }
    },
  };
}
