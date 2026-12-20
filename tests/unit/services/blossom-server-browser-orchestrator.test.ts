import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BlossomDiscoveryState } from '@/types/blossom-server';

const mocks = vi.hoisted(() => ({
  state: null as BlossomDiscoveryState | null,
  running: false,
  stale: true,
  loadSeeds: vi.fn(),
  update: vi.fn(),
  upsert: vi.fn(),
  relays: vi.fn(),
  discover: vi.fn(),
  log: vi.fn(),
}));

vi.mock('@/services/blossom-server-catalog', () => ({
  getBlossomDiscoveryState: vi.fn(() => Promise.resolve(mocks.state)),
  isBlossomDiscoveryRunning: vi.fn(() => mocks.running),
  isBlossomDiscoveryStale: vi.fn(() => mocks.stale),
  loadSeedBlossomServers: mocks.loadSeeds,
  updateBlossomDiscoveryState: mocks.update,
  upsertBlossomServer: mocks.upsert,
}));

vi.mock('@/services/blossom-server-discovery', () => ({
  blossomDiscoveryRelays: mocks.relays,
  discoverBlossomServers: mocks.discover,
}));

vi.mock('@/services/log-service', () => ({
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
  logService: { log: mocks.log },
}));

import {
  blossomCatalogRefreshFinished,
  startBlossomCatalogRefresh,
} from '@/services/blossom-server-browser-orchestrator';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state = null;
  mocks.running = false;
  mocks.stale = true;
  mocks.loadSeeds.mockResolvedValue(undefined);
  mocks.update.mockResolvedValue(undefined);
  mocks.upsert.mockResolvedValue(true);
  mocks.relays.mockResolvedValue(['wss://mine.example']);
  mocks.discover.mockResolvedValue({ servers: [], processedEvents: 0 });
});

describe('startBlossomCatalogRefresh', () => {
  it('loads the bundled servers but reads no list while the last read is recent', async () => {
    mocks.stale = false;

    await expect(startBlossomCatalogRefresh()).resolves.toBe(false);

    expect(mocks.loadSeeds).toHaveBeenCalledTimes(1);
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('marks the run before resolving, lists what it finds, and stamps the read', async () => {
    mocks.discover.mockResolvedValue({
      servers: ['https://a.example', 'http://b.example'],
      processedEvents: 2,
    });

    await expect(startBlossomCatalogRefresh()).resolves.toBe(true);
    expect(mocks.update.mock.calls[0]?.[0]).toMatchObject({ isDiscoveryInProgress: true });
    expect(typeof mocks.update.mock.calls[0]?.[0].discoveryStartedAt).toBe('number');

    await blossomCatalogRefreshFinished();

    expect(mocks.discover).toHaveBeenCalledWith(['wss://mine.example']);
    expect(mocks.upsert.mock.calls).toEqual([
      ['https://a.example', 'discovery'],
      ['http://b.example', 'discovery'],
    ]);
    const updates = mocks.update.mock.calls.map(([update]) => update);
    expect(updates.some((update) => typeof update.lastDiscoveryAt === 'number')).toBe(true);
    expect(updates.at(-1)).toEqual({ isDiscoveryInProgress: false });
  });

  it('reads again when forced, even if the last read is recent', async () => {
    mocks.stale = false;
    await expect(startBlossomCatalogRefresh(true)).resolves.toBe(true);
    await blossomCatalogRefreshFinished();
    expect(mocks.discover).toHaveBeenCalledTimes(1);
  });

  it('does not stamp a read that failed, so the next opening tries again', async () => {
    mocks.discover.mockResolvedValue({ servers: [], processedEvents: 0, error: 'TypeError' });

    await startBlossomCatalogRefresh();
    await blossomCatalogRefreshFinished();

    const updates = mocks.update.mock.calls.map(([update]) => update);
    expect(updates.some((update) => 'lastDiscoveryAt' in update)).toBe(false);
    expect(updates.at(-1)).toEqual({ isDiscoveryInProgress: false });
    expect(mocks.log).toHaveBeenCalled();
  });

  it('clears the in-progress mark when the run throws', async () => {
    mocks.relays.mockRejectedValue(new Error('storage gone'));

    await startBlossomCatalogRefresh();
    await blossomCatalogRefreshFinished();

    expect(mocks.update.mock.calls.at(-1)?.[0]).toEqual({ isDiscoveryInProgress: false });
    expect(mocks.log).toHaveBeenCalled();
  });

  it('survives a failure to clear the mark', async () => {
    mocks.update.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('db closed'));
    mocks.discover.mockResolvedValue({ servers: [], processedEvents: 0, error: 'x' });

    await startBlossomCatalogRefresh();
    await expect(blossomCatalogRefreshFinished()).resolves.toBeUndefined();
  });

  it('starts nothing while another context has a run under way', async () => {
    mocks.running = true;
    await expect(startBlossomCatalogRefresh(true)).resolves.toBe(true);
    expect(mocks.loadSeeds).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('starts one run for callers that arrive together or while it is under way', async () => {
    let finish: (value: { servers: string[]; processedEvents: number }) => void = () => undefined;
    mocks.discover.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    const [first, second] = await Promise.all([
      startBlossomCatalogRefresh(),
      startBlossomCatalogRefresh(),
    ]);
    expect([first, second]).toEqual([true, true]);
    await expect(startBlossomCatalogRefresh(true)).resolves.toBe(true);

    finish({ servers: [], processedEvents: 0 });
    await blossomCatalogRefreshFinished();
    expect(mocks.discover).toHaveBeenCalledTimes(1);

    await expect(blossomCatalogRefreshFinished()).resolves.toBeUndefined();
  });
});
