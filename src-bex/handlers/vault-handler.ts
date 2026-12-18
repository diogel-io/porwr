/**
 * Vault operation handlers
 * Wraps vault.ts functions for use by the bridge
 */

import type { HandlerResult } from '../types/background';
import type { VaultData } from '@/types/bridge';
import { MIN_PASSWORD_LENGTH } from '@/types/accounts';
import { ErrorCode } from '@/types/error-codes.d';
import {
  unlockVault as unlock,
  lockVault as lock,
  isVaultUnlocked,
  createNewVault,
  exportVault as exportV,
  importVault as importV,
  getVaultData,
  updateVaultData,
  restoreVaultState,
} from '../vault';
import { logService } from '@/services/log-service';

// Re-export restoreVaultState for use by background.ts
export { restoreVaultState };

const logWrapper = <TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  name: string,
): ((...args: TArgs) => Promise<TResult>) => logService.wrapWithLogging(fn, 'VaultHandler', name);

export const handleVaultUnlock = logWrapper(
  async (
    payload: { password: string },
    _origin: string,
  ): Promise<HandlerResult<{ vaultData?: VaultData }>> => {
    void _origin;
    const result = await unlock(payload.password);

    if (result.success) {
      return {
        success: true,
        data: result.vaultData ? { vaultData: result.vaultData as VaultData } : {},
      };
    }

    return {
      success: false,
      error: result.error || 'Unlock failed',
      code: result.errorCode as string,
    };
  },
  'unlock',
);

export const handleVaultLock = logWrapper(
  async (_payload: unknown, _origin: string): Promise<HandlerResult<void>> => {
    void _payload;
    void _origin;
    await lock();
    return { success: true, data: undefined };
  },
  'lock',
);

export const handleVaultIsUnlocked = logWrapper(
  async (_payload: unknown, _origin: string): Promise<HandlerResult<boolean>> => {
    void _payload;
    void _origin;
    return Promise.resolve({ success: true, data: isVaultUnlocked() });
  },
  'isUnlocked',
);

/**
 * Creates the vault from the password alone. The background builds the empty vault: a page sends
 * no vault contents, and anything else it sends is ignored (#244).
 */
export const handleVaultCreate = logWrapper(
  async (
    payload: { password: string },
    _origin: string,
  ): Promise<HandlerResult<{ encryptedVault?: string }>> => {
    void _origin;
    // Enforced here, not only in the UI, so nothing but Porwr's own form decides the minimum (#141).
    if (typeof payload?.password !== 'string' || payload.password.length < MIN_PASSWORD_LENGTH) {
      return {
        success: false,
        error: `The vault password must be at least ${MIN_PASSWORD_LENGTH} characters`,
        code: ErrorCode.GEN_INVALID_INPUT,
      };
    }
    const vaultData: VaultData = { accounts: [], createdAt: new Date().toISOString() };
    const result = await createNewVault(payload.password, vaultData);

    if (result.success) {
      return {
        success: true,
        data: {
          ...(result.encryptedVault ? { encryptedVault: result.encryptedVault } : {}),
        },
      };
    }

    return {
      success: false,
      error: result.error || 'Create failed',
      code: result.errorCode as string,
    };
  },
  'create',
);

export const handleVaultGetData = logWrapper(
  async (_payload: unknown, _origin: string): Promise<HandlerResult<{ vaultData?: VaultData }>> => {
    void _payload;
    void _origin;
    const result = await getVaultData();

    if (result.success) {
      return {
        success: true,
        data: result.vaultData ? { vaultData: result.vaultData as VaultData } : {},
      };
    }

    return {
      success: false,
      error: result.error || 'Get data failed',
      code: result.errorCode as string,
    };
  },
  'getData',
);

export const handleVaultUpdateData = logWrapper(
  async (payload: { vaultData: VaultData }, _origin: string): Promise<HandlerResult<void>> => {
    void _origin;
    const result = await updateVaultData(payload.vaultData);

    if (result.success) {
      return { success: true, data: undefined };
    }

    return {
      success: false,
      error: result.error || 'Update failed',
      code: result.errorCode as string,
    };
  },
  'updateData',
);

export const handleVaultExport = logWrapper(
  async (
    _payload: unknown,
    _origin: string,
  ): Promise<HandlerResult<{ encryptedData?: string }>> => {
    void _payload;
    void _origin;
    const result = await exportV();

    if (result.success) {
      return {
        success: true,
        data: {
          ...(result.encryptedData ? { encryptedData: result.encryptedData } : {}),
        },
      };
    }

    return {
      success: false,
      error: result.error || 'Export failed',
      code: result.errorCode as string,
    };
  },
  'export',
);

export const handleVaultImport = logWrapper(
  async (
    payload: { encryptedData: string; password: string; replaceExisting?: boolean },
    _origin: string,
  ): Promise<HandlerResult<void>> => {
    void _origin;
    const result = await importV(
      payload.encryptedData,
      payload.password,
      payload.replaceExisting === true,
    );

    if (result.success) {
      return { success: true, data: undefined };
    }

    return {
      success: false,
      error: result.error || 'Import failed',
      code: result.errorCode as string,
    };
  },
  'import',
);
