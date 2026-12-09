import { createBrowserDatabase } from './database.js';
import { createPreferences } from './preferences.js';
import { createDisplayStorage } from './display-state.js';
import { createSubmissionBackup } from '../conversation/submission-backup.js';
import { createSubmissionJournal } from '../conversation/submission-journal.js';

export function createBrowserStorage({
  storage = () => globalThis.localStorage,
  indexedDB = () => globalThis.indexedDB,
  profile = null,
  onError = () => {},
} = {}) {
  const display = createDisplayStorage({
    storage,
    profile,
    database: createBrowserDatabase({ name: 'codex-webui-display-state', indexedDB }),
    onError: (error) => onError('display', error),
  });
  return {
    preferences: createPreferences({ storage, profile }),
    display,
    recovery: createSubmissionJournal({
      storage,
      profile,
      backup: createSubmissionBackup({ indexedDB }),
      onError: (error) => onError('recovery', error),
    }),
    initialize: () => display.initialize(),
  };
}
