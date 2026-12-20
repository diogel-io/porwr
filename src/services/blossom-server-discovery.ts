/**
 * Finds Blossom servers in kind 10063 User Server Lists other people published (BUD-03,
 * porwr#497).
 *
 * One bounded query, sent only to the fallback relays the user already reads from, and naming no
 * account: the filter has no `authors`. What comes back is untrusted and is checked by the
 * catalogue before it is listed.
 */
import { SimplePool, type Event } from 'nostr-tools';

import { normalizeAndDeduplicateRelays } from './relay-discovery';
import { FALLBACK_RELAYS, storageService } from './storage-service';
import { RELAY_SEEDS } from '@/data/relay-seeds';

export const BLOSSOM_SERVER_LIST_KIND = 10063;
export const BLOSSOM_DISCOVERY_EVENT_LIMIT = 50;
export const BLOSSOM_DISCOVERY_MAX_WAIT_MS = 5_000;
/** A list's servers beyond this many are ignored, so one event cannot fill the catalogue. */
export const BLOSSOM_DISCOVERY_SERVERS_PER_LIST = 10;

export interface BlossomDiscoveryResult {
  servers: string[];
  processedEvents: number;
  error?: string;
}

/**
 * The relays discovery asks: the stored fallback relays, or the default ones when none were ever
 * stored. A stored list with no relay Porwr may connect to stays empty, so nothing is read from
 * relays the user did not choose (T19).
 */
export async function blossomDiscoveryRelays(): Promise<string[]> {
  const stored = await storageService.get<unknown>(FALLBACK_RELAYS);
  if (Array.isArray(stored) && stored.length > 0) {
    return normalizeAndDeduplicateRelays(
      stored.filter((relay): relay is string => typeof relay === 'string'),
    );
  }
  return normalizeAndDeduplicateRelays([...RELAY_SEEDS]);
}

/** The first `server` tag values of a kind 10063, as published. */
export function serversOfList(event: Event): string[] {
  if (event?.kind !== BLOSSOM_SERVER_LIST_KIND || !Array.isArray(event.tags)) return [];
  const servers: string[] = [];
  for (const tag of event.tags) {
    if (servers.length >= BLOSSOM_DISCOVERY_SERVERS_PER_LIST) break;
    if (Array.isArray(tag) && tag[0] === 'server' && typeof tag[1] === 'string') {
      servers.push(tag[1].trim());
    }
  }
  return servers;
}

export async function discoverBlossomServers(
  relays: readonly string[],
): Promise<BlossomDiscoveryResult> {
  const targets = normalizeAndDeduplicateRelays([...relays]);
  if (targets.length === 0) {
    return { servers: [], processedEvents: 0, error: 'No usable relay to discover from' };
  }

  const pool = new SimplePool();
  try {
    const events = await pool.querySync(
      targets,
      { kinds: [BLOSSOM_SERVER_LIST_KIND], limit: BLOSSOM_DISCOVERY_EVENT_LIMIT },
      { maxWait: BLOSSOM_DISCOVERY_MAX_WAIT_MS },
    );
    const servers = new Set<string>();
    let processedEvents = 0;
    // A relay may send more than it was asked for.
    for (const event of events.slice(0, BLOSSOM_DISCOVERY_EVENT_LIMIT * targets.length)) {
      const listed = serversOfList(event);
      if (listed.length > 0) processedEvents++;
      listed.forEach((server) => servers.add(server));
    }
    return { servers: [...servers], processedEvents };
  } catch (error) {
    return {
      servers: [],
      processedEvents: 0,
      error: error instanceof Error ? error.name : 'Error',
    };
  } finally {
    pool.close(targets);
  }
}
