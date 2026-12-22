import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Event } from 'nostr-tools';

const mocks = vi.hoisted(() => ({
  querySync: vi.fn(),
  close: vi.fn(),
  stored: undefined as unknown,
}));

vi.mock('nostr-tools', () => ({
  SimplePool: class {
    querySync = mocks.querySync;
    close = mocks.close;
  },
}));

// The fallback relays are read from the protected store, never from `chrome.storage.local`.
vi.mock('@/services/network-settings', () => ({
  readStoredFallbackRelays: vi.fn(() => Promise.resolve(mocks.stored)),
}));

vi.mock('@/data/relay-seeds', () => ({ RELAY_SEEDS: ['wss://default.example'] }));

import {
  BLOSSOM_DISCOVERY_SERVERS_PER_LIST,
  blossomDiscoveryRelays,
  discoverBlossomServers,
  serversOfList,
} from '@/services/blossom-server-discovery';

const list = (tags: unknown[], kind = 10063): Event =>
  ({ kind, tags, id: 'e', pubkey: 'p', content: '', created_at: 1, sig: 's' }) as unknown as Event;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stored = undefined;
  mocks.querySync.mockResolvedValue([]);
});

describe('blossomDiscoveryRelays', () => {
  it('uses the default relays when none were ever stored', async () => {
    expect(await blossomDiscoveryRelays()).toEqual(['wss://default.example']);
    mocks.stored = [];
    expect(await blossomDiscoveryRelays()).toEqual(['wss://default.example']);
  });

  it('uses the stored fallback relays, skipping anything that is not a relay address', async () => {
    mocks.stored = ['wss://mine.example', 42, 'nonsense'];
    expect(await blossomDiscoveryRelays()).toEqual(['wss://mine.example']);
  });

  it('asks no relay when every stored relay is unusable, rather than the defaults', async () => {
    mocks.stored = ['ws://plain.example'];
    expect(await blossomDiscoveryRelays()).toEqual([]);
  });
});

describe('serversOfList', () => {
  it('reads the server tags of a kind 10063 in order', () => {
    expect(
      serversOfList(
        list([
          ['server', ' https://a.example '],
          ['r', 'wss://x'],
          ['server', 'https://b.example'],
        ]),
      ),
    ).toEqual(['https://a.example', 'https://b.example']);
  });

  it('ignores other kinds, malformed tags and servers past the per-list limit', () => {
    expect(serversOfList(list([['server', 'https://a.example']], 10002))).toEqual([]);
    expect(serversOfList(list([['server'], 'server', ['server', 7]]))).toEqual([]);
    expect(serversOfList({ kind: 10063 } as unknown as Event)).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => ['server', `https://s${i}.example`]);
    expect(serversOfList(list(many))).toHaveLength(BLOSSOM_DISCOVERY_SERVERS_PER_LIST);
  });
});

describe('discoverBlossomServers', () => {
  it('queries nothing without a usable relay', async () => {
    const result = await discoverBlossomServers(['ws://plain.example']);
    expect(result).toMatchObject({ servers: [], processedEvents: 0 });
    expect(result.error).toBeTruthy();
    expect(mocks.querySync).not.toHaveBeenCalled();
  });

  it('asks only for kind 10063, names no author, and closes the pool', async () => {
    mocks.querySync.mockResolvedValue([
      list([['server', 'https://a.example']]),
      list([
        ['server', 'https://a.example'],
        ['server', 'http://b.example'],
      ]),
      list([]),
    ]);

    const result = await discoverBlossomServers(['wss://mine.example']);

    expect(mocks.querySync).toHaveBeenCalledTimes(1);
    const [relays, filter] = mocks.querySync.mock.calls[0] as [string[], Record<string, unknown>];
    expect(relays).toEqual(['wss://mine.example']);
    expect(filter).toEqual({ kinds: [10063], limit: 50 });
    // Returned as published; the catalogue decides what may be listed.
    expect(result).toEqual({
      servers: ['https://a.example', 'http://b.example'],
      processedEvents: 2,
    });
    expect(mocks.close).toHaveBeenCalledWith(['wss://mine.example']);
  });

  it('reports a failed query by its error name and still closes the pool', async () => {
    mocks.querySync.mockRejectedValue(new TypeError('relay said something'));
    const result = await discoverBlossomServers(['wss://mine.example']);
    expect(result).toEqual({ servers: [], processedEvents: 0, error: 'TypeError' });
    expect(mocks.close).toHaveBeenCalled();

    mocks.querySync.mockRejectedValue('text');
    expect((await discoverBlossomServers(['wss://mine.example'])).error).toBe('Error');
  });
});
