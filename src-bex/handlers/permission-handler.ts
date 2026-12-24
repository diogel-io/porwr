/**
 * Permission management for Nostr signing and non-signing requests.
 *
 * A grant is keyed by origin, account, request type, and event kind.
 *
 * The request type is part of the key because it used to be absent: every grant was
 * `(origin, eventKind)`, and `-1` meant "no event kind" at the approval call sites but "any event
 * kind" in the checker, so approving a `get_public_key` request with "always" wrote a record that
 * authorised signing any event kind (#136).
 *
 * The account is part of the key because a grant belongs to the identity the user was looking at
 * when they gave it. Without it, connecting a second account to a site inherited the first
 * account's permissions (#116).
 *
 * Origins are normalised on the way in and on the way out. The binding store already did this and
 * the grant store did not, so the two keyed the same site differently — and `disconnectSite`
 * normalises before filtering grants, which meant a grant stored under an unnormalised origin would
 * have survived the user disconnecting that site.
 */

import { getProtected, PROTECTED_PERMISSIONS, setProtected } from '@/services/protected-settings';
import { LogLevel, logService } from '@/services/log-service';
import { classifyRequest, getAllowedDurations } from '@/services/approval-preview';
import { normalizeOrigin } from '../services/origin';
import type { PermissionEventKind, PermissionGrant } from '../types/background';

const SIGN_EVENT = 'sign_event';

// In-memory cache
let permissionCache: PermissionGrant[] | null = null;

/** Anything written before the current shape: missing a request type, an account, or both. */
interface LegacyPermissionGrant {
  origin: string;
  eventKind: number | PermissionEventKind;
  requestType?: string;
  accountPubkey?: string;
  granted: boolean;
  timestamp: number;
  expiry?: number;
}

/** How long a timed (`8h`) grant lasts. */
const TIMED_GRANT_MS = 8 * 60 * 60 * 1000;

/** The duration a grant was given for, read back from whether it expires. */
const grantDuration = (grant: Pick<PermissionGrant, 'expiry'>): '8h' | 'always' =>
  grant.expiry === undefined ? 'always' : '8h';

/**
 * Whether the request's risk class allows a standing grant of this duration (D11, D12, #139).
 *
 * A wildcard is never allowed: it would answer every kind. A grant written before a request type
 * became elevated, such as an `always` decrypt grant, no longer passes and is dropped.
 */
const durationAllowed = (
  requestType: string,
  eventKind: PermissionEventKind,
  duration: '8h' | 'always',
): boolean =>
  // A wildcard would answer every kind, elevated and unknown ones included, so it cannot meet any
  // per-kind limit and is never honoured. Nothing writes one (#136); this drops any left over.
  eventKind !== 'any' &&
  getAllowedDurations(
    classifyRequest(requestType, typeof eventKind === 'number' ? eventKind : -1),
    true,
  ).includes(duration);

const isMigrated = (grant: PermissionGrant | LegacyPermissionGrant): grant is PermissionGrant =>
  typeof (grant as PermissionGrant).requestType === 'string' &&
  typeof (grant as PermissionGrant).accountPubkey === 'string';

/**
 * Bring stored grants onto the keyed shape, discarding whatever cannot be attributed.
 *
 * Every record written before the account dimension existed is ambiguous in the same way: it does
 * not say which identity the user was granting for. A vault with several accounts gives no way to
 * tell, and a vault with one today may have had others yesterday. Guessing would hand one identity
 * the authority another was given, which is the defect this dimension exists to prevent.
 *
 * So they are discarded. The user is asked again the next time a site requests something, and the
 * new grant records the account. Nothing is broadened, and no authority is invented (#116, SR-6).
 */
const migrateGrants = (
  stored: Array<PermissionGrant | LegacyPermissionGrant>,
  now: number,
): { grants: PermissionGrant[]; discarded: number } => {
  const grants: PermissionGrant[] = [];
  let discarded = 0;

  for (const grant of stored) {
    if (!isMigrated(grant)) {
      discarded += 1;
      continue;
    }

    // Records written before the store normalised are re-keyed onto the canonical origin, so they
    // match the bindings and so `disconnectSite` can find them. One that names no web origin is
    // discarded on the same reasoning as an unattributable one: it cannot be honoured safely.
    const origin = normalizeOrigin(grant.origin);
    if (!origin) {
      discarded += 1;
      continue;
    }

    // An expired grant answers nothing, and one longer than its risk class allows is no longer
    // honoured; both are removed rather than kept as dead weight (#139).
    if (
      !isLive(grant, now) ||
      !durationAllowed(grant.requestType, grant.eventKind, grantDuration(grant))
    ) {
      discarded += 1;
      continue;
    }

    grants.push(origin === grant.origin ? grant : { ...grant, origin });
  }

  return { grants, discarded };
};

async function loadPermissions(): Promise<PermissionGrant[]> {
  if (permissionCache) {
    return permissionCache;
  }

  // Kept out of content-script storage (#140).
  const raw = await getProtected<unknown>(PROTECTED_PERMISSIONS);
  const stored = (Array.isArray(raw) ? raw : []) as Array<PermissionGrant | LegacyPermissionGrant>;
  const { grants, discarded } = migrateGrants(stored, Date.now());

  const rekeyed = grants.some((grant, index) => grant !== stored[index]);

  if (discarded > 0 || rekeyed || grants.length !== stored.length) {
    logService.log(LogLevel.WARN, '[Permissions] Rewrote stored grants on load', {
      discarded,
      rekeyed,
    });
    permissionCache = grants;
    await setProtected(PROTECTED_PERMISSIONS, grants);
    return grants;
  }

  permissionCache = grants;
  return grants;
}

async function savePermissions(permissions: PermissionGrant[]): Promise<void> {
  permissionCache = permissions;
  await setProtected(PROTECTED_PERMISSIONS, permissions);
}

/**
 * Granted, and not expired. A timed grant is the eight-hour one, so an expiry further away than
 * that is not one Porwr wrote and does not count.
 */
const isLive = (grant: PermissionGrant, now: number): boolean =>
  grant.granted &&
  (grant.expiry === undefined || (grant.expiry > now && grant.expiry <= now + TIMED_GRANT_MS));

const sameScope = (
  grant: PermissionGrant,
  origin: string,
  accountPubkey: string,
  requestType: string,
  eventKind: PermissionEventKind,
): boolean =>
  grant.origin === origin &&
  grant.accountPubkey === accountPubkey &&
  grant.requestType === requestType &&
  grant.eventKind === eventKind;

/** Live, and no longer than its risk class allows. */
const isHonoured = (grant: PermissionGrant, now: number): boolean =>
  isLive(grant, now) && durationAllowed(grant.requestType, grant.eventKind, grantDuration(grant));

/** Remove one grant that can no longer answer, so expired grants do not accumulate (#139). */
const dropGrant = async (stale: PermissionGrant): Promise<void> => {
  const permissions = await loadPermissions();
  await savePermissions(permissions.filter((grant) => grant !== stale));
};

export async function checkPermission(
  rawOrigin: string,
  accountPubkey: string,
  requestType: string,
  eventKind: PermissionEventKind,
): Promise<{ granted: boolean; always?: boolean }> {
  // No account means nothing to check against. Matching "any account" here would reintroduce the
  // inheritance this dimension removes.
  if (!accountPubkey) return { granted: false };

  // An origin we will not store a grant for is an origin we will not honour one for either.
  const origin = normalizeOrigin(rawOrigin);
  if (!origin) return { granted: false };

  const permissions = await loadPermissions();
  const now = Date.now();

  const exactMatch = permissions.find((grant) =>
    sameScope(grant, origin, accountPubkey, requestType, eventKind),
  );
  if (exactMatch) {
    if (isHonoured(exactMatch, now)) {
      return { granted: true, always: exactMatch.expiry === undefined };
    }
    await dropGrant(exactMatch);
    return { granted: false };
  }

  // A wildcard only ever answers a signing request, and only one written as a wildcard on purpose.
  // It can no longer be produced as a side effect of a request that carries no event kind.
  if (requestType !== SIGN_EVENT) return { granted: false };

  const wildcard = permissions.find((grant) =>
    sameScope(grant, origin, accountPubkey, SIGN_EVENT, 'any'),
  );
  if (wildcard && isHonoured(wildcard, now)) {
    return { granted: true, always: wildcard.expiry === undefined };
  }
  if (wildcard) await dropGrant(wildcard);

  return { granted: false };
}

export async function grantPermission(
  rawOrigin: string,
  accountPubkey: string,
  requestType: string,
  // Deliberately narrower than PermissionEventKind: a wildcard must be asked for explicitly on a
  // signing request, and nothing offers that yet, so this path cannot create one (#136).
  eventKind: number | null,
  duration: '8h' | 'always',
): Promise<void> {
  if (duration !== '8h' && duration !== 'always') {
    throw new Error(`Unsupported permission duration: ${String(duration)}`);
  }

  if (!durationAllowed(requestType, eventKind, duration)) {
    throw new Error(`A ${duration} grant is not allowed for this request (D12)`);
  }

  if (!accountPubkey) {
    throw new Error('A permission grant must name the account it was given to');
  }

  const origin = normalizeOrigin(rawOrigin);
  if (!origin) {
    throw new Error(`A permission grant must name a web origin, not ${JSON.stringify(rawOrigin)}`);
  }

  const permissions = await loadPermissions();
  const filtered = permissions.filter(
    (grant) => !sameScope(grant, origin, accountPubkey, requestType, eventKind),
  );

  const grant: PermissionGrant = {
    origin,
    accountPubkey,
    requestType,
    eventKind,
    granted: true,
    timestamp: Date.now(),
    ...(duration === '8h' ? { expiry: Date.now() + TIMED_GRANT_MS } : {}),
  };

  await savePermissions([...filtered, grant]);
}

export async function revokePermission(
  rawOrigin: string,
  accountPubkey: string,
  requestType: string,
  eventKind: PermissionEventKind,
): Promise<void> {
  const origin = normalizeOrigin(rawOrigin) ?? rawOrigin;
  const permissions = await loadPermissions();
  await savePermissions(
    permissions.filter((grant) => !sameScope(grant, origin, accountPubkey, requestType, eventKind)),
  );
}

/** Every grant for one origin, whichever account holds it. For the Connected Sites view. */
export async function getGrantsForOrigin(rawOrigin: string): Promise<PermissionGrant[]> {
  const origin = normalizeOrigin(rawOrigin);
  if (!origin) return [];

  const permissions = await loadPermissions();
  return permissions.filter((grant) => grant.origin === origin);
}

/** Drops every grant held by an account not in `accountPubkeys`, for accounts that are gone. */
export async function revokeGrantsExcept(accountPubkeys: ReadonlySet<string>): Promise<number> {
  const permissions = await loadPermissions();
  const remaining = permissions.filter((grant) => accountPubkeys.has(grant.accountPubkey));

  if (remaining.length !== permissions.length) await savePermissions(remaining);
  return permissions.length - remaining.length;
}

/** Drops every grant an account holds, for when that account is removed or disconnected. */
export async function revokeGrantsForAccount(accountPubkey: string): Promise<number> {
  const permissions = await loadPermissions();
  const remaining = permissions.filter((grant) => grant.accountPubkey !== accountPubkey);

  if (remaining.length !== permissions.length) await savePermissions(remaining);
  return permissions.length - remaining.length;
}

export async function getGrantedPermissions(): Promise<PermissionGrant[]> {
  return loadPermissions();
}

export function clearPermissionCache(): void {
  permissionCache = null;
}
