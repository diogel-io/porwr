/**
 * The Blossom server browser's catalogue (porwr#497): servers from the list bundled with Porwr and
 * from kind 10063 lists other people published, with what a probe last learned about each.
 *
 * Anyone can publish a kind 10063 naming any host, so a discovered entry is untrusted. It is kept
 * only if Porwr could upload to it (`normalizeBlossomServer`: `https:`, no credentials) and it
 * names a public host rather than a loopback or numeric address, and the catalogue stops growing
 * at `BLOSSOM_CATALOG_MAX_ENTRIES` (T41).
 */
import { db } from './database';
import { normalizeBlossomServer } from './blossom-server';
import { isRestrictedHostname } from './relay-url';
import { BLOSSOM_SEEDS } from '@/data/blossom-seeds';
import type {
  BlossomCapabilities,
  BlossomDiscoveryState,
  BlossomServerCatalogEntry,
} from '@/types/blossom-server';

/** Published lists are read again once the last read is this old, as the relay catalogue's are. */
export const BLOSSOM_DISCOVERY_STALENESS_MS = 24 * 60 * 60 * 1000;
/** How long a probe's answer is shown before the server is asked again. */
export const BLOSSOM_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000;
/** A run still marked in progress after this long was cut short, and no longer blocks the next. */
export const BLOSSOM_DISCOVERY_RUN_LIMIT_MS = 2 * 60 * 1000;
export const BLOSSOM_CATALOG_MAX_ENTRIES = 500;
export const BLOSSOM_SERVER_MAX_LENGTH = 200;
export const BLOSSOM_DISCOVERY_STATE_ID = 'global';

/**
 * The catalogue's form of `input`, or null when the server may not be listed.
 *
 * A discovered server must also be a bare origin on a public hostname: a path or query adds
 * nothing a user could judge, and a loopback or numeric host would turn a probe into a request
 * to the user's own machine or network.
 */
export function catalogServer(
  input: string,
  source: 'seed' | 'discovery',
): { url: string; hostname: string } | null {
  if (typeof input !== 'string' || input.length > BLOSSOM_SERVER_MAX_LENGTH) return null;
  const server = normalizeBlossomServer(input);
  if (!server.valid || !server.url || !server.hostname) return null;
  if (source === 'discovery') {
    if (isRestrictedHostname(server.hostname) || !server.hostname.includes('.')) return null;
    const parsed = new URL(server.url);
    if (parsed.pathname !== '/' || parsed.search !== '') return null;
  }
  return { url: server.url, hostname: server.hostname };
}

/**
 * Adds a server, or marks one already listed as also coming from `source`.
 * Returns false when the server may not be listed or the catalogue is full.
 */
export async function upsertBlossomServer(
  input: string,
  source: 'seed' | 'discovery',
): Promise<boolean> {
  const server = catalogServer(input, source);
  if (!server) return false;

  return db.transaction('rw', db.blossomServerCatalog, async () => {
    const now = Date.now();
    const existing = await db.blossomServerCatalog.get(server.url);
    if (existing) {
      const isSeed = existing.isSeed || source === 'seed';
      const isDiscovered = existing.isDiscovered || source === 'discovery';
      if (isSeed !== existing.isSeed || isDiscovered !== existing.isDiscovered) {
        await db.blossomServerCatalog.update(server.url, { isSeed, isDiscovered, updatedAt: now });
      }
      return true;
    }
    // Seeds are few and bundled, so only discovery is held to the cap.
    if (
      source === 'discovery' &&
      (await db.blossomServerCatalog.count()) >= BLOSSOM_CATALOG_MAX_ENTRIES
    ) {
      return false;
    }
    await db.blossomServerCatalog.add({
      url: server.url,
      hostname: server.hostname,
      isSeed: source === 'seed',
      isDiscovered: source === 'discovery',
      createdAt: now,
      updatedAt: now,
    });
    return true;
  });
}

/** Puts the bundled servers in the catalogue. Contacts nothing. */
export async function loadSeedBlossomServers(): Promise<void> {
  for (const seed of BLOSSOM_SEEDS) {
    await upsertBlossomServer(seed, 'seed');
  }
}

/** Every listed server: the bundled ones first, then the rest by hostname. */
export async function listBlossomServers(): Promise<BlossomServerCatalogEntry[]> {
  const entries = await db.blossomServerCatalog.toArray();
  return entries.sort((a, b) => {
    if (a.isSeed !== b.isSeed) return a.isSeed ? -1 : 1;
    return a.hostname.localeCompare(b.hostname) || a.url.localeCompare(b.url);
  });
}

export async function getBlossomServer(url: string): Promise<BlossomServerCatalogEntry | null> {
  return (await db.blossomServerCatalog.get(url)) ?? null;
}

export async function saveBlossomCapabilities(
  url: string,
  capabilities: BlossomCapabilities,
  checkedAt: number,
): Promise<void> {
  await db.blossomServerCatalog.update(url, {
    capabilities,
    capabilitiesCheckedAt: checkedAt,
    updatedAt: checkedAt,
  });
}

/** The entry's capabilities while they are recent enough to show without asking again. */
export function freshCapabilities(
  entry: BlossomServerCatalogEntry,
  now = Date.now(),
): { capabilities: BlossomCapabilities; checkedAt: number } | null {
  const { capabilities, capabilitiesCheckedAt: checkedAt } = entry;
  if (!capabilities || typeof checkedAt !== 'number') return null;
  if (checkedAt > now || now - checkedAt > BLOSSOM_CAPABILITY_TTL_MS) return null;
  return { capabilities, checkedAt };
}

export async function getBlossomDiscoveryState(): Promise<BlossomDiscoveryState | null> {
  return (await db.blossomDiscoveryState.get(BLOSSOM_DISCOVERY_STATE_ID)) ?? null;
}

export async function updateBlossomDiscoveryState(
  updates: Partial<Omit<BlossomDiscoveryState, 'id' | 'updatedAt'>>,
): Promise<void> {
  await db.transaction('rw', db.blossomDiscoveryState, async () => {
    const existing = await db.blossomDiscoveryState.get(BLOSSOM_DISCOVERY_STATE_ID);
    await db.blossomDiscoveryState.put({
      isDiscoveryInProgress: false,
      ...existing,
      ...updates,
      id: BLOSSOM_DISCOVERY_STATE_ID,
      updatedAt: Date.now(),
    });
  });
}

/** True when published lists have never been read, or not within the staleness period. */
export function isBlossomDiscoveryStale(
  state: BlossomDiscoveryState | null,
  now = Date.now(),
): boolean {
  if (!state || typeof state.lastDiscoveryAt !== 'number') return true;
  return now - state.lastDiscoveryAt > BLOSSOM_DISCOVERY_STALENESS_MS;
}

/** True while a run is marked in progress and has not outlived `BLOSSOM_DISCOVERY_RUN_LIMIT_MS`. */
export function isBlossomDiscoveryRunning(
  state: BlossomDiscoveryState | null,
  now = Date.now(),
): boolean {
  if (!state?.isDiscoveryInProgress) return false;
  if (typeof state.discoveryStartedAt !== 'number') return false;
  return now - state.discoveryStartedAt <= BLOSSOM_DISCOVERY_RUN_LIMIT_MS;
}
