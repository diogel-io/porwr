import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@/services/vault-service', () => ({ sendBexMessage: mocks.send }));

import {
  getBlossomDiscoveryStatus,
  listBlossomServerCatalog,
  probeBlossomServerCapabilities,
  refreshBlossomServerCatalog,
} from '@/services/blossom-server-browser-service';
import { unknownCapabilities } from '@/services/blossom-server-probe';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('listBlossomServerCatalog', () => {
  it('returns the catalogue, or nothing when the answer is not a list or the request fails', async () => {
    mocks.send.mockResolvedValueOnce([{ url: 'https://a.example' }]);
    expect(await listBlossomServerCatalog()).toEqual([{ url: 'https://a.example' }]);
    expect(mocks.send).toHaveBeenCalledWith('blossom.browser.list');

    mocks.send.mockResolvedValueOnce({ success: false });
    expect(await listBlossomServerCatalog()).toEqual([]);

    mocks.send.mockRejectedValueOnce(new Error('no background'));
    expect(await listBlossomServerCatalog()).toEqual([]);
  });
});

describe('refreshBlossomServerCatalog', () => {
  it('says whether a read is under way', async () => {
    mocks.send.mockResolvedValueOnce(true);
    expect(await refreshBlossomServerCatalog(true)).toBe(true);
    expect(mocks.send).toHaveBeenCalledWith('blossom.browser.refresh', { force: true });

    mocks.send.mockResolvedValueOnce(false);
    expect(await refreshBlossomServerCatalog()).toBe(false);
    expect(mocks.send).toHaveBeenLastCalledWith('blossom.browser.refresh', { force: false });

    mocks.send.mockResolvedValueOnce({ success: false, error: 'x' });
    expect(await refreshBlossomServerCatalog()).toBe(false);

    mocks.send.mockRejectedValueOnce(new Error('no background'));
    expect(await refreshBlossomServerCatalog()).toBe(false);
  });
});

describe('getBlossomDiscoveryStatus', () => {
  it('returns the state, or null', async () => {
    mocks.send.mockResolvedValueOnce({ id: 'global', isDiscoveryInProgress: true });
    expect(await getBlossomDiscoveryStatus()).toMatchObject({ isDiscoveryInProgress: true });

    mocks.send.mockResolvedValueOnce(null);
    expect(await getBlossomDiscoveryStatus()).toBeNull();

    mocks.send.mockRejectedValueOnce(new Error('no background'));
    expect(await getBlossomDiscoveryStatus()).toBeNull();
  });
});

describe('probeBlossomServerCapabilities', () => {
  const capabilities = { ...unknownCapabilities(), 'BUD-06': 'supported' };

  it('returns a checked capability map', async () => {
    mocks.send.mockResolvedValueOnce({ success: true, capabilities, checkedAt: 5, extra: 'x' });
    expect(await probeBlossomServerCapabilities('https://a.example')).toEqual({
      success: true,
      capabilities,
      checkedAt: 5,
    });
    expect(mocks.send).toHaveBeenCalledWith('blossom.browser.probe', {
      blossomServer: 'https://a.example',
    });
  });

  it.each([
    [{ success: false, code: 'unreachable' }, 'unreachable'],
    [{ success: false, code: 'something the server said' }, 'failed'],
    [{ success: true, capabilities: { 'BUD-02': 'yes' }, checkedAt: 5 }, 'failed'],
    [{ success: true, capabilities, checkedAt: 'now' }, 'failed'],
    [null, 'failed'],
    ['text', 'failed'],
  ])('turns %j into the code %s', async (response, code) => {
    mocks.send.mockResolvedValueOnce(response);
    expect(await probeBlossomServerCapabilities('https://a.example')).toEqual({
      success: false,
      code,
    });
  });

  it('fails with a code when the background cannot be reached', async () => {
    mocks.send.mockRejectedValueOnce(new Error('no background'));
    expect(await probeBlossomServerCapabilities('https://a.example')).toEqual({
      success: false,
      code: 'failed',
    });
  });
});
