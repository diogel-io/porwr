import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import useVaultStore from '@/stores/vault-store';

const {
  mockCreateVault,
  mockGetVaultPresence,
  mockLockVault,
  mockUnlockVault,
  mockStorageGet,
  mockOnChanged,
} = vi.hoisted(() => ({
  mockCreateVault: vi.fn(),
  mockGetVaultPresence: vi.fn(),
  mockLockVault: vi.fn(),
  mockUnlockVault: vi.fn(),
  mockStorageGet: vi.fn(),
  mockOnChanged: vi.fn(),
}));

vi.mock('@/services/vault-service', () => ({
  createVault: mockCreateVault,
  getVaultPresence: mockGetVaultPresence,
  lockVault: mockLockVault,
  unlockVault: mockUnlockVault,
}));

vi.mock('@/services/storage-service', () => ({
  VAULT_UNLOCKED: 'VAULT_UNLOCKED',
  storageService: { get: mockStorageGet, onChanged: mockOnChanged },
}));

describe('vault-store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('starts locked, with no vault, not loading', () => {
    const store = useVaultStore();
    expect(store.isUnlocked).toBe(false);
    expect(store.vaultExists).toBe(false);
    expect(store.isLoading).toBe(false);
    expect(store.lastLockReason).toBeNull();
    expect(store.vaultStatusUnknown).toBe(false);
  });

  describe('checkVaultStatus', () => {
    it('reflects vault existence and unlocked state from the background', async () => {
      mockGetVaultPresence.mockResolvedValue('present');
      mockStorageGet.mockResolvedValue(true);

      const store = useVaultStore();
      await store.checkVaultStatus();

      expect(store.vaultExists).toBe(true);
      expect(store.isUnlocked).toBe(true);
      expect(mockStorageGet).toHaveBeenCalledWith('VAULT_UNLOCKED', 'session');
    });

    it('reports no vault only when the read found none', async () => {
      mockGetVaultPresence.mockResolvedValue('absent');
      mockStorageGet.mockResolvedValue(false);

      const store = useVaultStore();
      store.vaultExists = true;
      await store.checkVaultStatus();

      expect(store.vaultExists).toBe(false);
      expect(store.vaultStatusUnknown).toBe(false);
    });

    // #485: a failed read was taken to mean "no vault", which offered set-up over an existing one.
    it('marks the status unknown and keeps what it knew when the vault cannot be read', async () => {
      mockGetVaultPresence.mockResolvedValue('unknown');
      mockStorageGet.mockResolvedValue(false);

      const store = useVaultStore();
      store.vaultExists = true;
      store.isUnlocked = true;
      await store.checkVaultStatus();

      expect(store.vaultStatusUnknown).toBe(true);
      expect(store.vaultExists).toBe(true);
      expect(store.isUnlocked).toBe(true);
    });

    it('never reports no vault from an unknown read on a fresh store', async () => {
      mockGetVaultPresence.mockResolvedValue('unknown');
      mockStorageGet.mockResolvedValue(false);

      const store = useVaultStore();
      await store.checkVaultStatus();

      expect(store.vaultStatusUnknown).toBe(true);
    });

    it('marks the status unknown, and logs, when the check throws', async () => {
      mockGetVaultPresence.mockResolvedValue('absent');
      mockStorageGet.mockRejectedValue(new Error('storage down'));

      const store = useVaultStore();
      store.vaultExists = true;
      await expect(store.checkVaultStatus()).resolves.toBeUndefined();

      expect(store.vaultStatusUnknown).toBe(true);
      expect(store.vaultExists).toBe(true);
      expect(store.isUnlocked).toBe(false);
    });

    it('clears the unknown status once a later read answers', async () => {
      mockStorageGet.mockResolvedValue(false);
      const store = useVaultStore();
      mockGetVaultPresence.mockResolvedValueOnce('unknown');
      await store.checkVaultStatus();
      expect(store.vaultStatusUnknown).toBe(true);

      mockGetVaultPresence.mockResolvedValueOnce('present');
      await store.checkVaultStatus();

      expect(store.vaultStatusUnknown).toBe(false);
      expect(store.vaultExists).toBe(true);
    });
  });

  describe('unlock', () => {
    it('marks the vault unlocked and clears the lock reason on success', async () => {
      mockUnlockVault.mockResolvedValue({ success: true, vaultData: { accounts: [] } });

      const store = useVaultStore();
      store.lastLockReason = 'inactivity';
      const result = await store.unlock('correct-password');

      expect(result).toEqual({ success: true });
      expect(store.isUnlocked).toBe(true);
      expect(store.lastLockReason).toBeNull();
    });

    it('returns the failure result without changing unlocked state', async () => {
      mockUnlockVault.mockResolvedValue({
        success: false,
        error: 'Invalid password',
        code: 'VLT_INVALID_PASSWORD',
      });

      const store = useVaultStore();
      const result = await store.unlock('wrong-password');

      expect(result).toEqual({
        success: false,
        error: 'Invalid password',
        errorCode: 'VLT_INVALID_PASSWORD',
      });
      expect(store.isUnlocked).toBe(false);
    });
  });

  describe('lock', () => {
    it('locks the vault and records the reason (defaulting to manual)', async () => {
      mockLockVault.mockResolvedValue(undefined);
      const store = useVaultStore();
      store.isUnlocked = true;

      await store.lock();

      expect(mockLockVault).toHaveBeenCalledTimes(1);
      expect(store.isUnlocked).toBe(false);
      expect(store.lastLockReason).toBe('manual');
    });

    it('records a non-default lock reason when given one', async () => {
      mockLockVault.mockResolvedValue(undefined);
      const store = useVaultStore();

      await store.lock('inactivity');

      expect(store.lastLockReason).toBe('inactivity');
    });
  });

  describe('create', () => {
    it('creates the vault from the password alone; the background builds it (#240, #244)', async () => {
      mockCreateVault.mockResolvedValue({ success: true, encryptedVault: 'v2:abc' });
      const store = useVaultStore();

      const result = await store.create('pw');

      expect(result).toEqual({ success: true });
      expect(store.vaultExists).toBe(true);
      expect(store.isUnlocked).toBe(true);
      expect(mockCreateVault).toHaveBeenCalledWith('pw');
    });

    it('clears an unknown status once a vault has been created', async () => {
      mockCreateVault.mockResolvedValue({ success: true });
      const store = useVaultStore();
      store.vaultStatusUnknown = true;

      await store.create('pw');

      expect(store.vaultStatusUnknown).toBe(false);
    });

    it('returns the failure result without marking the vault as existing', async () => {
      mockCreateVault.mockResolvedValue({ success: false, error: 'boom', code: 'GEN_UNKNOWN' });
      const store = useVaultStore();

      const result = await store.create('pw');

      expect(result).toEqual({ success: false, error: 'boom', errorCode: 'GEN_UNKNOWN' });
      expect(store.vaultExists).toBe(false);
    });
  });

  describe('listenToLockChanges', () => {
    it('updates isUnlocked and records a background lock reason when locked remotely', () => {
      const store = useVaultStore();
      store.isUnlocked = true;

      store.listenToLockChanges();
      const listener = mockOnChanged.mock.calls[0]?.[0] as (
        changes: Record<string, { newValue?: unknown }>,
        areaName: string,
      ) => void;
      listener({ VAULT_UNLOCKED: { newValue: false } }, 'session');

      expect(store.isUnlocked).toBe(false);
      expect(store.lastLockReason).toBe('background');
    });

    it('ignores changes outside the session storage area', () => {
      const store = useVaultStore();
      store.isUnlocked = true;

      store.listenToLockChanges();
      const listener = mockOnChanged.mock.calls[0]?.[0] as (
        changes: Record<string, { newValue?: unknown }>,
        areaName: string,
      ) => void;
      listener({ VAULT_UNLOCKED: { newValue: false } }, 'local');

      expect(store.isUnlocked).toBe(true);
    });
  });
});
