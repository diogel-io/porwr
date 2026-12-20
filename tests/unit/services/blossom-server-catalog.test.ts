import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BlossomDiscoveryState, BlossomServerCatalogEntry } from '@/types/blossom-server';

const catalog = new Map<string, BlossomServerCatalogEntry>();
const states = new Map<string, BlossomDiscoveryState>();

vi.mock('@/services/database', () => ({
  db: {
    blossomServerCatalog: {
      get: vi.fn((url: string) => Promise.resolve(catalog.get(url))),
      add: vi.fn((entry: BlossomServerCatalogEntry) => {
        catalog.set(entry.url, entry);
        return Promise.resolve(entry.url);
      }),
      update: vi.fn((url: string, changes: Partial<BlossomServerCatalogEntry>) => {
        const existing = catalog.get(url);
        if (existing) catalog.set(url, { ...existing, ...changes });
        return Promise.resolve(existing ? 1 : 0);
      }),
      count: vi.fn(() => Promise.resolve(catalog.size)),
      toArray: vi.fn(() => Promise.resolve([...catalog.values()])),
    },
    blossomDiscoveryState: {
      get: vi.fn((id: string) => Promise.resolve(states.get(id))),
      put: vi.fn((state: BlossomDiscoveryState) => {
        states.set(state.id, state);
        return Promise.resolve(state.id);
      }),
    },
    transaction: vi.fn((_mode: string, _table: unknown, callback: () => unknown) =>
      Promise.resolve(callback()),
    ),
  },
}));

vi.mock('@/data/blossom-seeds', () => ({
  BLOSSOM_SEEDS: ['https://seed.example', 'http://plain.example', 'not a url'],
}));

import {
  BLOSSOM_CAPABILITY_TTL_MS,
  BLOSSOM_CATALOG_MAX_ENTRIES,
  BLOSSOM_DISCOVERY_RUN_LIMIT_MS,
  BLOSSOM_DISCOVERY_STALENESS_MS,
  catalogServer,
  freshCapabilities,
  getBlossomDiscoveryState,
  getBlossomServer,
  isBlossomDiscoveryRunning,
  isBlossomDiscoveryStale,
  listBlossomServers,
  loadSeedBlossomServers,
  saveBlossomCapabilities,
  updateBlossomDiscoveryState,
  upsertBlossomServer,
} from '@/services/blossom-server-catalog';
import { unknownCapabilities } from '@/services/blossom-server-probe';

beforeEach(() => {
  catalog.clear();
  states.clear();
});

describe('catalogServer', () => {
  it('normalises an https server', () => {
    expect(catalogServer(' https://Blossom.Example/ ', 'discovery')).toEqual({
      url: 'https://blossom.example',
      hostname: 'blossom.example',
    });
  });

  it.each([
    'http://blossom.example',
    'wss://blossom.example',
    'https://user:secret@blossom.example',
    'blossom.example',
    '',
  ])('refuses %s from any source', (input) => {
    expect(catalogServer(input, 'seed')).toBeNull();
    expect(catalogServer(input, 'discovery')).toBeNull();
  });

  it.each([
    'https://localhost',
    'https://127.0.0.1',
    'https://192.168.1.10',
    'https://[::1]',
    'https://intranet',
    'https://blossom.example/some/path',
    'https://blossom.example?x=1',
  ])('refuses the discovered server %s', (input) => {
    expect(catalogServer(input, 'discovery')).toBeNull();
  });

  it('refuses an over-long address and a value that is not text', () => {
    expect(catalogServer(`https://${'a'.repeat(200)}.example`, 'discovery')).toBeNull();
    expect(catalogServer(42 as unknown as string, 'discovery')).toBeNull();
  });
});

describe('the catalogue', () => {
  it('loads only the usable bundled servers', async () => {
    await loadSeedBlossomServers();
    expect([...catalog.keys()]).toEqual(['https://seed.example']);
    expect(catalog.get('https://seed.example')).toMatchObject({
      hostname: 'seed.example',
      isSeed: true,
      isDiscovered: false,
    });
  });

  it('marks a bundled server that is also discovered, without adding it twice', async () => {
    await loadSeedBlossomServers();
    await expect(upsertBlossomServer('https://seed.example/', 'discovery')).resolves.toBe(true);
    expect(catalog.size).toBe(1);
    expect(catalog.get('https://seed.example')).toMatchObject({ isSeed: true, isDiscovered: true });
  });

  it('leaves an entry untouched when it is seen again from the same source', async () => {
    await upsertBlossomServer('https://found.example', 'discovery');
    const before = catalog.get('https://found.example');
    await upsertBlossomServer('https://found.example', 'discovery');
    expect(catalog.get('https://found.example')).toBe(before);
  });

  it('does not list a server that is not https', async () => {
    await expect(upsertBlossomServer('http://plain.example', 'discovery')).resolves.toBe(false);
    expect(catalog.size).toBe(0);
  });

  it('stops adding discovered servers at the cap, but still takes a bundled one', async () => {
    for (let i = 0; i < BLOSSOM_CATALOG_MAX_ENTRIES; i++) {
      catalog.set(`https://s${i}.example`, {
        url: `https://s${i}.example`,
        hostname: `s${i}.example`,
        isSeed: false,
        isDiscovered: true,
        createdAt: 1,
        updatedAt: 1,
      });
    }
    await expect(upsertBlossomServer('https://one-more.example', 'discovery')).resolves.toBe(false);
    await expect(upsertBlossomServer('https://seed.example', 'seed')).resolves.toBe(true);
    expect(catalog.size).toBe(BLOSSOM_CATALOG_MAX_ENTRIES + 1);
  });

  it('lists bundled servers first, then the rest by hostname', async () => {
    await upsertBlossomServer('https://zeta.example', 'discovery');
    await upsertBlossomServer('https://alpha.example', 'discovery');
    await upsertBlossomServer('https://seed.example', 'seed');
    expect((await listBlossomServers()).map((entry) => entry.hostname)).toEqual([
      'seed.example',
      'alpha.example',
      'zeta.example',
    ]);
  });

  it('reads one server, or null when it is not listed', async () => {
    await upsertBlossomServer('https://found.example', 'discovery');
    expect((await getBlossomServer('https://found.example'))?.hostname).toBe('found.example');
    expect(await getBlossomServer('https://other.example')).toBeNull();
  });
});

describe('capabilities', () => {
  it('keeps a probe answer and shows it only while it is recent', async () => {
    await upsertBlossomServer('https://found.example', 'discovery');
    const capabilities = { ...unknownCapabilities(), 'BUD-06': 'supported' as const };
    await saveBlossomCapabilities('https://found.example', capabilities, 1_000);
    const entry = (await getBlossomServer('https://found.example'))!;

    expect(freshCapabilities(entry, 1_000 + BLOSSOM_CAPABILITY_TTL_MS)).toEqual({
      capabilities,
      checkedAt: 1_000,
    });
    expect(freshCapabilities(entry, 1_001 + BLOSSOM_CAPABILITY_TTL_MS)).toBeNull();
    // A time in the future is not trusted.
    expect(freshCapabilities(entry, 999)).toBeNull();
  });

  it('has nothing to show for a server never probed', async () => {
    await upsertBlossomServer('https://found.example', 'discovery');
    expect(freshCapabilities((await getBlossomServer('https://found.example'))!)).toBeNull();
  });
});

describe('discovery state', () => {
  it('is created on first update and merged afterwards', async () => {
    expect(await getBlossomDiscoveryState()).toBeNull();
    await updateBlossomDiscoveryState({ isDiscoveryInProgress: true, discoveryStartedAt: 5 });
    await updateBlossomDiscoveryState({ lastDiscoveryAt: 9 });
    expect(await getBlossomDiscoveryState()).toMatchObject({
      id: 'global',
      isDiscoveryInProgress: true,
      discoveryStartedAt: 5,
      lastDiscoveryAt: 9,
    });
  });

  it('is stale when never read or older than the staleness period', () => {
    const state = (lastDiscoveryAt?: number): BlossomDiscoveryState => ({
      id: 'global',
      isDiscoveryInProgress: false,
      updatedAt: 0,
      ...(lastDiscoveryAt === undefined ? {} : { lastDiscoveryAt }),
    });
    expect(isBlossomDiscoveryStale(null, 10)).toBe(true);
    expect(isBlossomDiscoveryStale(state(), 10)).toBe(true);
    expect(isBlossomDiscoveryStale(state(10), 10 + BLOSSOM_DISCOVERY_STALENESS_MS)).toBe(false);
    expect(isBlossomDiscoveryStale(state(10), 11 + BLOSSOM_DISCOVERY_STALENESS_MS)).toBe(true);
  });

  it('counts a run as under way only until its time limit', () => {
    const state = (extra: Partial<BlossomDiscoveryState>): BlossomDiscoveryState => ({
      id: 'global',
      isDiscoveryInProgress: true,
      updatedAt: 0,
      ...extra,
    });
    expect(isBlossomDiscoveryRunning(null)).toBe(false);
    expect(isBlossomDiscoveryRunning(state({ isDiscoveryInProgress: false }))).toBe(false);
    // Marked, but with no start time to measure from.
    expect(isBlossomDiscoveryRunning(state({}))).toBe(false);
    expect(
      isBlossomDiscoveryRunning(
        state({ discoveryStartedAt: 100 }),
        100 + BLOSSOM_DISCOVERY_RUN_LIMIT_MS,
      ),
    ).toBe(true);
    expect(
      isBlossomDiscoveryRunning(
        state({ discoveryStartedAt: 100 }),
        101 + BLOSSOM_DISCOVERY_RUN_LIMIT_MS,
      ),
    ).toBe(false);
  });
});
