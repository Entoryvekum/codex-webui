import { createBrowserDatabase } from '../storage/database.js';

export function createSubmissionBackup(options = {}) {
  return createBrowserDatabase({
    ...options,
    name: 'codex-webui-input-recovery',
    storeName: 'inputs',
  });
}

export function recoveryStorageErrorMessage(error) {
  if (
    ['QuotaExceededError', 'NS_ERROR_DOM_QUOTA_REACHED'].includes(error?.name) ||
    [22, 1014].includes(error?.code)
  )
    return 'Browser storage is full. Could not save a local recovery copy.';
  if (['SecurityError', 'NotAllowedError'].includes(error?.name))
    return 'Browser storage is blocked. Allow site storage before editing messages.';
  return 'Could not save a local recovery copy';
}
