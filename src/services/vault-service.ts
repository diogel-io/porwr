import { db } from './database';
import { ErrorCode } from '@/types/error-codes.d';
import { LogLevel, logService } from './log-service';
import type { VaultView } from '@/types/accounts';
import { sendBexMessage } from './bridge-client';

// Re-exported for existing callers; the implementation moved to `bridge-client.ts` when the
// sidebar needed retry behaviour for a surface that outlives service-worker restarts.
export { sendBexMessage };

export async function unlockVault(
  password: string,
): Promise<{ success: boolean; error?: string; code?: string }> {
  try {
    const data = await sendBexMessage('vault.unlock', { password });
    return (
      (data as { success: boolean; error?: string; code?: string }) || {
        success: false,
        error: 'No response from background',
        code: ErrorCode.GEN_UNKNOWN,
      }
    );
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to unlock vault', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      code: ErrorCode.GEN_UNKNOWN,
    };
  }
}

export async function lockVault() {
  try {
    await sendBexMessage('vault.lock');
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to lock vault', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Creates the vault. Only the password is sent; the background builds the empty vault (#244). */
export async function createVault(password: string): Promise<{
  success: boolean;
  error?: string;
  code?: string;
  encryptedVault?: string;
}> {
  try {
    const data = await sendBexMessage('vault.create', { password });
    return (
      (data as {
        success: boolean;
        error?: string;
        code?: string;
        encryptedVault?: string;
      }) || {
        success: false,
        error: 'No response from background',
        code: ErrorCode.GEN_UNKNOWN,
      }
    );
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to create vault', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      code: ErrorCode.GEN_UNKNOWN,
    };
  }
}

export async function isVaultUnlocked(): Promise<boolean> {
  try {
    const data = await sendBexMessage('vault.isUnlocked');
    return !!data;
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to check if vault is unlocked', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Whether the vault is unlocked, for a caller that must tell "locked" from "could not ask" (#504).
 *
 * `isVaultUnlocked` answers `false` when the background could not be asked, which reads the same as
 * a locked vault. A surface that would then report "no accounts" must not take that answer, so this
 * throws instead when the call fails or comes back without a yes or no.
 */
export async function readVaultUnlocked(): Promise<boolean> {
  const unlocked = await sendBexMessage('vault.isUnlocked');
  if (typeof unlocked !== 'boolean') {
    throw new Error('No response from background');
  }
  return unlocked;
}

/**
 * The vault as a page may see it: accounts by id, alias and creation date, with no private key,
 * mnemonic, passphrase or wallet secret in it (#240). Changes go through the `accounts.*` actions.
 */
export async function getVaultView(): Promise<VaultView> {
  const response = await sendBexMessage('vault.getView');
  if (
    !response ||
    typeof response !== 'object' ||
    !('accounts' in response) ||
    !Array.isArray(response.accounts)
  ) {
    const error =
      response && typeof response === 'object' && 'error' in response
        ? String(response.error)
        : 'No response from background';
    throw new Error(error);
  }
  return response;
}

/**
 * Whether there is a vault: `present`, `absent`, or `unknown` when the database could not be read
 * or did not answer in time. Unknown is never reported as absent, because a surface that thinks
 * there is no vault offers to create or restore one (#485).
 */
export type VaultPresence = 'present' | 'absent' | 'unknown';

/** How long the vault read may take before its answer counts as unknown. */
const VAULT_READ_TIMEOUT_MS = 2000;

export async function getVaultPresence(): Promise<VaultPresence> {
  logService.log(LogLevel.DEBUG, '[VaultService] Checking if vault exists via direct DB access');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const vault = await Promise.race([
      db.vaults.get('master'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Database timeout')), VAULT_READ_TIMEOUT_MS);
      }),
    ]);
    logService.log(LogLevel.DEBUG, '[VaultService] Vault presence', { exists: !!vault });
    return vault ? 'present' : 'absent';
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to check if vault exists', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

export async function exportVault(): Promise<{
  success: boolean;
  encryptedData?: string;
  error?: string;
  code?: string;
}> {
  try {
    const data = await sendBexMessage('vault.export');
    return (
      (data as {
        success: boolean;
        encryptedData?: string;
        error?: string;
        code?: string;
      }) || {
        success: false,
        error: 'No response from background',
        code: ErrorCode.GEN_UNKNOWN,
      }
    );
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to export vault', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      code: ErrorCode.GEN_UNKNOWN,
    };
  }
}

/**
 * Restores the vault from a backup. The background checks `password` opens it first (#313), and
 * writes over a vault that is already there only with `replaceExisting` (#485).
 */
export async function importVault(
  encryptedData: string,
  password: string,
  replaceExisting = false,
): Promise<{ success: boolean; error?: string; code?: string }> {
  try {
    const data = await sendBexMessage('vault.import', {
      encryptedData,
      password,
      ...(replaceExisting ? { replaceExisting: true } : {}),
    });
    return (
      (data as { success: boolean; error?: string; code?: string }) || {
        success: false,
        error: 'No response from background',
        code: ErrorCode.GEN_UNKNOWN,
      }
    );
  } catch (error: unknown) {
    logService.log(LogLevel.ERROR, '[VaultService] Failed to import vault', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      code: ErrorCode.GEN_UNKNOWN,
    };
  }
}
