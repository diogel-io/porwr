import { restoreVaultState } from '../vault';
import { isAutoLockOverdue, restoreLastActivity } from './auto-lock';

/**
 * Restores the unlocked vault when the background starts, or leaves it locked. Resolves to whether
 * it was restored.
 *
 * The last activity is read as part of the auto-lock check, not before it. If it cannot be read,
 * nothing can say whether auto-lock was due, so the key is not restored: `restoreVaultState` treats
 * the failure as any other failed restore and starts locked, which clears the session marker and
 * the persisted key. Porwr's open pages then see a locked vault, instead of a marker that says
 * unlocked over a background that is not (#506).
 *
 * Extracted from `background.ts`, which cannot be imported in tests, so the ordering is covered.
 */
export function restoreVaultAtStartup(): Promise<boolean> {
  return restoreVaultState(async () => {
    await restoreLastActivity();
    return isAutoLockOverdue();
  });
}
