import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  restoreVaultState: vi.fn(),
  restoreLastActivity: vi.fn(),
  isAutoLockOverdue: vi.fn(),
}));

vi.mock('@/../src-bex/vault', () => ({ restoreVaultState: mocks.restoreVaultState }));
vi.mock('@/../src-bex/services/auto-lock', () => ({
  restoreLastActivity: mocks.restoreLastActivity,
  isAutoLockOverdue: mocks.isAutoLockOverdue,
}));

import { restoreVaultAtStartup } from '@/../src-bex/services/vault-startup';

/**
 * Restoring the unlocked vault when the background starts (#506).
 *
 * `restoreVaultState` is given the auto-lock check and starts locked when that check says so or
 * throws (`tests/unit/vault-session.test.ts`). What is covered here is the check it is given.
 */
describe('restoreVaultAtStartup', () => {
  /** The auto-lock check `restoreVaultState` was handed. */
  const overdueCheck = (): (() => Promise<boolean>) =>
    mocks.restoreVaultState.mock.calls[0]![0] as () => Promise<boolean>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.restoreVaultState.mockResolvedValue(true);
    mocks.restoreLastActivity.mockResolvedValue(undefined);
    mocks.isAutoLockOverdue.mockResolvedValue(false);
  });

  it('answers whether the vault was restored', async () => {
    await expect(restoreVaultAtStartup()).resolves.toBe(true);

    mocks.restoreVaultState.mockResolvedValue(false);
    await expect(restoreVaultAtStartup()).resolves.toBe(false);
  });

  it('reads the last activity before asking whether auto-lock is overdue', async () => {
    const order: string[] = [];
    mocks.restoreLastActivity.mockImplementation(() => {
      order.push('restoreLastActivity');
      return Promise.resolve();
    });
    mocks.isAutoLockOverdue.mockImplementation(() => {
      order.push('isAutoLockOverdue');
      return Promise.resolve(true);
    });
    await restoreVaultAtStartup();

    await expect(overdueCheck()()).resolves.toBe(true);
    expect(order).toEqual(['restoreLastActivity', 'isAutoLockOverdue']);
  });

  it('fails the check when the last activity cannot be read, so no key is restored', async () => {
    mocks.restoreLastActivity.mockRejectedValue(new Error('database down'));
    await restoreVaultAtStartup();

    await expect(overdueCheck()()).rejects.toThrow('database down');
    expect(mocks.isAutoLockOverdue).not.toHaveBeenCalled();
  });
});
