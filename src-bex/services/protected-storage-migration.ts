import {
  PERMISSIONS_KEY,
  SITE_BINDINGS_KEY,
  storageService,
  VAULT_AUTO_LOCK_MINUTES,
  VAULT_LAST_ACTIVITY,
} from '@/services/storage-service';
import {
  hasProtected,
  PROTECTED_AUTO_LOCK_MINUTES,
  PROTECTED_LAST_ACTIVITY,
  PROTECTED_LEGACY_MOVE_DONE,
  PROTECTED_LEGACY_MOVE_STARTED,
  PROTECTED_PERMISSIONS,
  PROTECTED_SITE_BINDINGS,
  setProtected,
  type ProtectedKey,
} from '@/services/protected-settings';

import { clearPermissionCache } from '../handlers/permission-handler';
import { clearSiteBindingCache } from './site-binding-store';

/** Each key that used to live in content-script-readable storage, and where it lives now. */
export const MOVED_KEYS: ReadonlyArray<readonly [string, ProtectedKey]> = [
  [PERMISSIONS_KEY, PROTECTED_PERMISSIONS],
  [SITE_BINDINGS_KEY, PROTECTED_SITE_BINDINGS],
  [VAULT_AUTO_LOCK_MINUTES, PROTECTED_AUTO_LOCK_MINUTES],
  [VAULT_LAST_ACTIVITY, PROTECTED_LAST_ACTIVITY],
];

/**
 * Whether the move has already happened on this install.
 *
 * The done marker says so. A started marker without it means a move was cut short, by a failed
 * write or a stopped worker, and the old keys still hold values that were never copied, so that
 * move is finished now. With neither marker, an install that moved its values before the markers
 * existed has a protected last-activity time, which every unlock and every use of Porwr's own
 * pages writes, so that counts as moved too.
 */
async function alreadyMoved(): Promise<boolean> {
  if (await hasProtected(PROTECTED_LEGACY_MOVE_DONE)) return true;
  if (await hasProtected(PROTECTED_LEGACY_MOVE_STARTED)) return false;
  return hasProtected(PROTECTED_LAST_ACTIVITY);
}

/**
 * Move grants, bindings and auto-lock state out of `chrome.storage.local` (#140).
 *
 * Run at background start, before anything reads them. The move happens once per install: after
 * it, nothing in the old keys is ever copied, whatever the protected store holds. During it, a
 * value is copied only when the protected store has none. A move that was cut short is finished at
 * the next start. The old keys are deleted every time, so nothing left there, or written there
 * later, is read again.
 *
 * Copied values are not trusted: each owner validates what it reads, so a grant that breaks the
 * rules is dropped on load (`migrateGrants`), and the auto-lock values are clamped.
 */
export async function migrateProtectedStorage(): Promise<number> {
  const legacy = await storageService.getMultiple(MOVED_KEYS.map(([oldKey]) => oldKey));
  let copied = 0;

  if (!(await alreadyMoved())) {
    // Written first, so a move that fails part-way is known to be unfinished however far it got.
    if (!(await hasProtected(PROTECTED_LEGACY_MOVE_STARTED))) {
      await setProtected(PROTECTED_LEGACY_MOVE_STARTED, true);
    }
    for (const [oldKey, newKey] of MOVED_KEYS) {
      if (legacy[oldKey] === undefined || (await hasProtected(newKey))) continue;
      await setProtected(newKey, legacy[oldKey]);
      copied += 1;
    }
  }
  // Written before the old keys go: if this fails, the next start finishes the move rather than
  // losing what was there, and if the delete fails, the next start deletes without copying.
  if (!(await hasProtected(PROTECTED_LEGACY_MOVE_DONE))) {
    await setProtected(PROTECTED_LEGACY_MOVE_DONE, true);
  }

  await storageService.remove(MOVED_KEYS.map(([oldKey]) => oldKey));

  // A request can arrive before this runs (page handlers are registered at load) and cache an
  // empty list. Clearing the caches makes the next read see what was migrated. If a grant was
  // written in that window, it won and the migrated grants were not copied: the user is asked
  // again, which is the safe direction.
  if (copied > 0) {
    clearPermissionCache();
    clearSiteBindingCache();
  }
  return copied;
}
