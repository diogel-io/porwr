import {
  BLOSSOM_SERVER,
  FALLBACK_RELAYS,
  PERMISSIONS_KEY,
  SITE_BINDINGS_KEY,
  storageService,
  VAULT_AUTO_LOCK_MINUTES,
  VAULT_LAST_ACTIVITY,
} from '@/services/storage-service';
import {
  hasProtected,
  PROTECTED_AUTO_LOCK_MINUTES,
  PROTECTED_BLOSSOM_SERVER,
  PROTECTED_FALLBACK_RELAYS,
  PROTECTED_LAST_ACTIVITY,
  PROTECTED_LEGACY_MOVE_DONE,
  PROTECTED_NETWORK_MOVE_DONE,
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
 * The fallback relays and the Blossom server, which moved later than the keys above and so have a
 * marker of their own.
 */
export const MOVED_NETWORK_KEYS: ReadonlyArray<readonly [string, ProtectedKey]> = [
  [BLOSSOM_SERVER, PROTECTED_BLOSSOM_SERVER],
  [FALLBACK_RELAYS, PROTECTED_FALLBACK_RELAYS],
];

/** Only a value of the kind its setting holds is moved: a string, or a list of strings. */
const movableNetworkValue = (oldKey: string, value: unknown): string | string[] | null => {
  if (oldKey === BLOSSOM_SERVER) return typeof value === 'string' && value ? value : null;
  if (!Array.isArray(value)) return null;
  const relays = value.filter((relay): relay is string => typeof relay === 'string');
  return relays.length > 0 ? relays : null;
};

/**
 * Move the Blossom server and the fallback relays out of `chrome.storage.local`, once per install.
 * After the marker is set nothing in the old keys is copied; they are deleted every time.
 */
async function migrateNetworkSettings(): Promise<void> {
  const oldKeys = MOVED_NETWORK_KEYS.map(([oldKey]) => oldKey);
  const legacy = await storageService.getMultiple(oldKeys);

  if (!(await hasProtected(PROTECTED_NETWORK_MOVE_DONE))) {
    for (const [oldKey, newKey] of MOVED_NETWORK_KEYS) {
      const value = movableNetworkValue(oldKey, legacy[oldKey]);
      if (value === null || (await hasProtected(newKey))) continue;
      await setProtected(newKey, value);
    }
    await setProtected(PROTECTED_NETWORK_MOVE_DONE, true);
  }
  await storageService.remove(oldKeys);
}

/**
 * Whether the move has already happened on this install.
 *
 * The marker says so. An install that moved its values before the marker existed has a protected
 * last-activity time, which every unlock and every use of Porwr's own pages writes, so that counts
 * as moved too.
 */
async function alreadyMoved(): Promise<boolean> {
  return (
    (await hasProtected(PROTECTED_LEGACY_MOVE_DONE)) ||
    (await hasProtected(PROTECTED_LAST_ACTIVITY))
  );
}

/**
 * Move grants, bindings and auto-lock state out of `chrome.storage.local` (#140).
 *
 * Run at background start, before anything reads them. The move happens once per install: after
 * it, nothing in the old keys is ever copied, whatever the protected store holds. During it, a
 * value is copied only when the protected store has none. The old keys are deleted every time, so
 * nothing left there, or written there later, is read again.
 *
 * Copied values are not trusted: each owner validates what it reads, so a grant that breaks the
 * rules is dropped on load (`migrateGrants`), and the auto-lock values are clamped.
 */
export async function migrateProtectedStorage(): Promise<number> {
  const legacy = await storageService.getMultiple(MOVED_KEYS.map(([oldKey]) => oldKey));
  let copied = 0;

  if (!(await alreadyMoved())) {
    for (const [oldKey, newKey] of MOVED_KEYS) {
      if (legacy[oldKey] === undefined || (await hasProtected(newKey))) continue;
      await setProtected(newKey, legacy[oldKey]);
      copied += 1;
    }
  }
  // Written before the old keys go: if this fails, the next start moves again rather than losing
  // what was there, and if the delete fails, the next start deletes without copying.
  if (!(await hasProtected(PROTECTED_LEGACY_MOVE_DONE))) {
    await setProtected(PROTECTED_LEGACY_MOVE_DONE, true);
  }

  await storageService.remove(MOVED_KEYS.map(([oldKey]) => oldKey));
  await migrateNetworkSettings();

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
