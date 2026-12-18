import { acceptHMRUpdate, defineStore } from 'pinia';
import { logService, LogLevel } from '@/services/log-service';
import { storageService, VAULT_UNLOCKED } from '@/services/storage-service';
import {
  createVault as createVaultBex,
  getVaultPresence,
  lockVault as lockVaultBex,
  unlockVault as unlockVaultBex,
} from '@/services/vault-service';

const useVaultStore = defineStore('vault', {
  state: () => ({
    isUnlocked: false,
    vaultExists: false,
    /**
     * The last vault check could not tell whether there is a vault (#485). `vaultExists` then keeps
     * its previous value, and surfaces show an error with a retry instead of offering set-up.
     */
    vaultStatusUnknown: false,
    isLoading: false,
    lastLockReason: null as 'manual' | 'inactivity' | 'background' | null,
  }),

  actions: {
    listenToLockChanges() {
      storageService.onChanged((changes, areaName) => {
        if (areaName === 'session' && VAULT_UNLOCKED in changes) {
          const unlocked = !!changes[VAULT_UNLOCKED]?.newValue;
          this.isUnlocked = unlocked;
          if (!unlocked) {
            this.lastLockReason = 'background';
          }
        }
      });
    },

    /**
     * Reads whether there is a vault and whether it is unlocked. A read that cannot answer leaves
     * both as they were and sets `vaultStatusUnknown`; it is never taken to mean "no vault" (#485).
     */
    async checkVaultStatus() {
      try {
        const [presence, unlocked] = await Promise.all([
          getVaultPresence(),
          storageService.get<boolean>(VAULT_UNLOCKED, 'session'),
        ]);

        if (presence === 'unknown') {
          this.vaultStatusUnknown = true;
          return;
        }
        this.vaultExists = presence === 'present';
        this.isUnlocked = !!unlocked;
        this.vaultStatusUnknown = false;
      } catch (error: unknown) {
        this.vaultStatusUnknown = true;
        logService.log(LogLevel.ERROR, '[VaultStore] Failed to refresh vault status', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async unlock(password: string) {
      const result = await unlockVaultBex(password);
      if (result.success) {
        this.isUnlocked = true;
        this.lastLockReason = null;
        return { success: true };
      }
      return {
        success: false,
        error: result.error,
        errorCode: result.code,
      };
    },

    async lock(reason: 'manual' | 'inactivity' = 'manual') {
      await lockVaultBex();
      this.isUnlocked = false;
      this.lastLockReason = reason;
    },

    /**
     * Creates the vault from the password alone. The background builds it, empty; accounts are
     * added through the background (`accounts.add`), so no vault contents are put together here
     * (#240, #244).
     */
    async create(password: string) {
      const result = await createVaultBex(password);
      if (result.success) {
        this.vaultExists = true;
        this.isUnlocked = true;
        this.vaultStatusUnknown = false;
        return { success: true };
      }
      return {
        success: false,
        error: result.error,
        errorCode: result.code,
      };
    },
  },
});

export default useVaultStore;

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useVaultStore, import.meta.hot));
}
