import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BlossomServerCatalogEntry } from '@/types/blossom-server';

const mocks = vi.hoisted(() => ({
  loadSeeds: vi.fn(),
  list: vi.fn(),
  getState: vi.fn(),
  getServer: vi.fn(),
  fresh: vi.fn(),
  save: vi.fn(),
  running: vi.fn(),
  start: vi.fn(),
  probe: vi.fn(),
  log: vi.fn(),
}));

vi.mock('@/services/blossom-server-catalog', () => ({
  loadSeedBlossomServers: mocks.loadSeeds,
  listBlossomServers: mocks.list,
  getBlossomDiscoveryState: mocks.getState,
  getBlossomServer: mocks.getServer,
  freshCapabilities: mocks.fresh,
  saveBlossomCapabilities: mocks.save,
  isBlossomDiscoveryRunning: mocks.running,
}));

vi.mock('@/services/blossom-server-browser-orchestrator', () => ({
  startBlossomCatalogRefresh: mocks.start,
}));

vi.mock('@/services/blossom-server-probe', () => ({ probeBlossomServer: mocks.probe }));

vi.mock('@/services/log-service', () => ({
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
  logService: { log: mocks.log },
}));

import {
  handleBlossomBrowserGetStatus,
  handleBlossomBrowserList,
  handleBlossomBrowserProbe,
  handleBlossomBrowserRefresh,
} from '@/../src-bex/handlers/blossom-browser-handler';

const ENTRY: BlossomServerCatalogEntry = {
  url: 'https://blossom.example',
  hostname: 'blossom.example',
  isSeed: true,
  isDiscovered: false,
  createdAt: 1,
  updatedAt: 1,
};
const CAPABILITIES = { 'BUD-06': 'supported' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadSeeds.mockResolvedValue(undefined);
  mocks.list.mockResolvedValue([ENTRY]);
  mocks.getState.mockResolvedValue(null);
  mocks.getServer.mockResolvedValue(ENTRY);
  mocks.fresh.mockReturnValue(null);
  mocks.save.mockResolvedValue(undefined);
  mocks.running.mockReturnValue(false);
  mocks.start.mockResolvedValue(true);
  mocks.probe.mockResolvedValue(CAPABILITIES);
});

describe('handleBlossomBrowserList', () => {
  it('puts the bundled servers in place and returns the catalogue', async () => {
    await expect(handleBlossomBrowserList()).resolves.toEqual({ success: true, data: [ENTRY] });
    expect(mocks.loadSeeds).toHaveBeenCalledTimes(1);
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('fails with its own words when the catalogue cannot be read', async () => {
    mocks.list.mockRejectedValue(new Error('IndexedDB: secret detail'));
    const result = await handleBlossomBrowserList();
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain('secret detail');
  });
});

describe('handleBlossomBrowserGetStatus', () => {
  it('returns null before any refresh', async () => {
    await expect(handleBlossomBrowserGetStatus()).resolves.toEqual({ success: true, data: null });
  });

  it('reports a run a stopped worker left marked as over', async () => {
    mocks.getState.mockResolvedValue({
      id: 'global',
      isDiscoveryInProgress: true,
      discoveryStartedAt: 1,
      updatedAt: 1,
    });
    const result = await handleBlossomBrowserGetStatus();
    expect(result).toMatchObject({ success: true, data: { isDiscoveryInProgress: false } });

    mocks.running.mockReturnValue(true);
    expect(await handleBlossomBrowserGetStatus()).toMatchObject({
      data: { isDiscoveryInProgress: true },
    });
  });

  it('fails when the state cannot be read', async () => {
    mocks.getState.mockRejectedValue('nope');
    expect((await handleBlossomBrowserGetStatus()).success).toBe(false);
  });
});

describe('handleBlossomBrowserRefresh', () => {
  it('forces only when the payload says exactly true', async () => {
    await expect(handleBlossomBrowserRefresh({ force: true })).resolves.toEqual({
      success: true,
      data: true,
    });
    expect(mocks.start).toHaveBeenLastCalledWith(true);

    mocks.start.mockResolvedValue(false);
    await expect(handleBlossomBrowserRefresh()).resolves.toEqual({ success: true, data: false });
    expect(mocks.start).toHaveBeenLastCalledWith(false);

    await handleBlossomBrowserRefresh({ force: 'yes' as unknown as boolean });
    expect(mocks.start).toHaveBeenLastCalledWith(false);
  });

  it('fails when the refresh cannot start', async () => {
    mocks.start.mockRejectedValue(new Error('db'));
    expect((await handleBlossomBrowserRefresh()).success).toBe(false);
  });
});

describe('handleBlossomBrowserProbe', () => {
  it.each([undefined, '', 42, 'http://blossom.example', 'wss://blossom.example', 'nonsense'])(
    'refuses %j before anything is read or sent',
    async (blossomServer) => {
      await expect(handleBlossomBrowserProbe({ blossomServer })).resolves.toMatchObject({
        success: false,
        code: 'not_https',
      });
      expect(mocks.getServer).not.toHaveBeenCalled();
      expect(mocks.probe).not.toHaveBeenCalled();
    },
  );

  it('refuses a server that is not in the catalogue', async () => {
    mocks.getServer.mockResolvedValue(null);
    await expect(
      handleBlossomBrowserProbe({ blossomServer: 'https://elsewhere.example' }),
    ).resolves.toMatchObject({ success: false, code: 'unknown_server' });
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('probes the normalised catalogue address and keeps the answer', async () => {
    const result = await handleBlossomBrowserProbe({ blossomServer: 'https://Blossom.Example/' });

    expect(mocks.getServer).toHaveBeenCalledWith('https://blossom.example');
    expect(mocks.probe).toHaveBeenCalledWith('https://blossom.example');
    expect(result).toMatchObject({ success: true, data: { capabilities: CAPABILITIES } });
    expect(mocks.save).toHaveBeenCalledWith(
      'https://blossom.example',
      CAPABILITIES,
      expect.any(Number),
    );
  });

  it('answers from a recent probe without contacting the server', async () => {
    mocks.fresh.mockReturnValue({ capabilities: CAPABILITIES, checkedAt: 7 });
    await expect(
      handleBlossomBrowserProbe({ blossomServer: 'https://blossom.example' }),
    ).resolves.toEqual({ success: true, data: { capabilities: CAPABILITIES, checkedAt: 7 } });
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('reports a server that could not be checked, and saves nothing', async () => {
    mocks.probe.mockResolvedValue(null);
    await expect(
      handleBlossomBrowserProbe({ blossomServer: 'https://blossom.example' }),
    ).resolves.toMatchObject({ success: false, code: 'unreachable' });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('reports a failure as a code and logs the host and error name only', async () => {
    mocks.probe.mockRejectedValue(new RangeError('server text that must not travel'));
    const result = await handleBlossomBrowserProbe({ blossomServer: 'https://blossom.example' });

    expect(result).toMatchObject({ success: false, code: 'failed' });
    expect(JSON.stringify(result)).not.toContain('server text');
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('server text');
    expect(mocks.log.mock.calls.at(-1)?.[2]).toEqual({
      host: 'blossom.example',
      error: 'RangeError',
    });
  });

  it('runs one probe for requests that overlap, then probes again afterwards', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mocks.probe.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    const first = handleBlossomBrowserProbe({ blossomServer: 'https://blossom.example' });
    const second = handleBlossomBrowserProbe({ blossomServer: 'https://blossom.example/' });
    await vi.waitFor(() => expect(mocks.probe).toHaveBeenCalledTimes(1));
    finish(CAPABILITIES);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(mocks.probe).toHaveBeenCalledTimes(1);

    await handleBlossomBrowserProbe({ blossomServer: 'https://blossom.example' });
    expect(mocks.probe).toHaveBeenCalledTimes(2);
  });
});
