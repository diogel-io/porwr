import { acceptHMRUpdate, defineStore } from 'pinia';
import { watch } from 'vue';
import type {
  AccountSummary,
  AddAccountRequest,
  AddRemoteAccountRequest,
  ImportEncryptedRequest,
} from '@/types/accounts';
import {
  connectRemoteSigner,
  get,
  getActive,
  importEncryptedKey,
  renameAlias,
  save,
  setActive,
} from '../services/dexie-storage';
import { LogLevel, logService } from '../services/log-service';
import { NOSTR_ACTIVE, storageService } from '../services/storage-service';
import useVaultStore from './vault-store';

/**
 * Whether the accounts held here reflect the vault.
 *
 * An empty `storedKeys` used to mean two different things — the vault holds no accounts, and we
 * never managed to read it — and every consumer rendered the first meaning for both. That is #211:
 * the panel mounts while the vault is locked, `dexie-storage.get()` answers `{}` for a locked vault,
 * and the resulting empty set was indistinguishable from a vault with no accounts in it.
 *
 * - `empty`: not read, as while the vault is locked.
 * - `loading`: a read is under way.
 * - `ready`: read; `storedKeys` is what the vault holds.
 * - `failed`: the vault is unlocked but the last read failed (#504), or the background answered that
 *   it is locked while the session says it is not (#506). Nothing is known about its accounts, so no
 *   surface may say it holds none; they offer to try again instead.
 */
export type AccountHydration = 'empty' | 'loading' | 'ready' | 'failed';

interface AccountState {
  storedKeys: Set<AccountSummary>;
  isListening: boolean;
  isFollowingVault: boolean;
  hydration: AccountHydration;
  activeKey: string | undefined;
}

const useAccountStore = defineStore('account', {
  state: (): AccountState => ({
    storedKeys: new Set<AccountSummary>(),
    isListening: false,
    isFollowingVault: false,
    hydration: 'empty',
    activeKey: undefined,
  }),

  getters: {
    /**
     * The account the alias in `activeKey` names, or `undefined`.
     *
     * Five surfaces each carried their own copy of this lookup and so each had to be fixed
     * separately. It resolves against `storedKeys`, which is empty whenever the vault is locked, so
     * a consumer must read `hydration` before concluding anything from `undefined`.
     */
    activeAccount(state): AccountSummary | undefined {
      const activeAlias = state.activeKey;
      if (!activeAlias) return undefined;
      return Array.from(state.storedKeys).find((key) => key.alias === activeAlias);
    },

    /**
     * The active account, or the first one held, for surfaces that work on any account rather
     * than specifically the active one.
     *
     * The relay and contact pages both fall back this way and then repair `activeKey` from it.
     * Kept as a second getter rather than folded into `activeAccount`, because the two answers
     * genuinely differ and the panel must not silently show an account nobody selected.
     */
    activeAccountOrFirst(): AccountSummary | undefined {
      return this.activeAccount ?? Array.from(this.storedKeys)[0];
    },

    /** True once the vault has been read: `activeAccount` is only meaningful from here. */
    isHydrated(state): boolean {
      return state.hydration === 'ready';
    },

    /**
     * A vault that was read and holds no accounts — S16, "no account configured".
     *
     * Distinct from a vault that has not been read, which is what the panel was reporting as S16.
     */
    hasNoAccounts(state): boolean {
      return state.hydration === 'ready' && state.storedKeys.size === 0;
    },

    /**
     * A vault that was read and holds accounts, none of them active (#502).
     *
     * A restore leaves no account active, because a backup does not say which one was. This is its
     * own state rather than a fall-through to "not read yet", which spun forever, or to
     * `activeAccountOrFirst`, which would show an account nobody selected: the panel asks the user
     * to choose one.
     */
    needsActiveAccount(state): boolean {
      return state.hydration === 'ready' && state.storedKeys.size > 0 && !this.activeAccount;
    },

    /**
     * The vault is unlocked but its accounts could not be read (#504).
     *
     * Not the same as a vault with no accounts, which `hasNoAccounts` reports: surfaces show an error
     * with Try again, which calls `getKeys` again.
     */
    readFailed(state): boolean {
      return state.hydration === 'failed';
    },
  },

  actions: {
    /**
     * Adds an account through the background, which keeps its key (#240). Importing passes the key
     * in once; generating passes none. What comes back, and what is held here, never has a key.
     */
    async saveKey(request: AddAccountRequest): Promise<AccountSummary> {
      try {
        const account = await save(request);
        this.storedKeys.add(account);
        this.activeKey = account.alias;
        return account;
      } catch (error) {
        console.error('Failed to save key:', error);
        throw error;
      }
    },
    /** Imports a NIP-49 `ncryptsec`, decrypted in the background, and makes it active (#141). */
    async importEncryptedKey(request: ImportEncryptedRequest): Promise<AccountSummary> {
      const account = await importEncryptedKey(request);
      this.storedKeys.add(account);
      this.activeKey = account.alias;
      return account;
    },
    /** Connects an account held by a NIP-46 remote signer and makes it active (#138). */
    async connectRemoteSigner(request: AddRemoteAccountRequest): Promise<AccountSummary> {
      const account = await connectRemoteSigner(request);
      this.storedKeys.add(account);
      this.activeKey = account.alias;
      return account;
    },
    async getKeys(): Promise<void> {
      // A locked vault answers `{}` to every read, so reading one would record a confident and
      // wrong "this vault has no accounts". Nine surfaces call this on mount and several of them
      // can be reached while locked, so the guard belongs here rather than at each call site.
      if (!useVaultStore().isUnlocked) {
        this.clearKeys();
        // The active alias lives in local storage, not the vault, so it is readable either way.
        this.activeKey = await getActive();
        return;
      }

      this.hydration = 'loading';
      try {
        // The vault store says unlocked, from the session marker. A background that answers
        // "locked" here disagrees with it, as a worker that has not finished starting would, and
        // that is a failed read, not a vault with no accounts (#506).
        const storedKeys = new Set(Object.values(await get({ failIfLocked: true })));
        const activeAlias = await getActive();
        this.storedKeys = storedKeys;
        // The stored alias can name an account this vault does not hold, as it does after a
        // restore (#502). Held here it would be shown as the active account, so it is dropped.
        this.activeKey = Array.from(storedKeys).some((key) => key.alias === activeAlias)
          ? activeAlias
          : undefined;
        this.hydration = 'ready';
      } catch (error: unknown) {
        // A read that threw has told us nothing about the vault, so it is never reported as an empty
        // one (#504). The accounts held from an earlier read are kept but no longer `ready`, and the
        // failure is settled here: every surface reads `readFailed`, and none has to catch it.
        // Unless the vault locked meanwhile: then nothing was to be read, and that is not a failure.
        if (!useVaultStore().isUnlocked) {
          this.clearKeys();
          return;
        }
        this.hydration = 'failed';
        logService.log(LogLevel.WARN, '[AccountStore] Could not read the accounts', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    /**
     * Drops everything the vault supplied.
     *
     * The active alias lives in local storage rather than the vault and survives a lock, which is
     * exactly why it must not be trusted on its own: it names an account we can no longer read.
     */
    clearKeys(): void {
      this.storedKeys = new Set<AccountSummary>();
      this.hydration = 'empty';
    },
    async setActiveKey(alias: string) {
      // Persist first: pages watching `activeKey` reload from storage, and would otherwise read the
      // previous account (#397).
      await setActive(alias);
      this.activeKey = alias;
    },
    async renameKeyAlias(currentAlias: string, newAlias: string) {
      await renameAlias(currentAlias, newAlias);
      await this.getKeys();
      if (this.activeKey === currentAlias) {
        this.activeKey = newAlias;
      }
    },
    /**
     * Keeps the accounts in step with the vault's lock state (#211).
     *
     * Hydration used to happen once, in whichever component mounted first. The panel mounts while
     * the vault is locked by design — `App.vue` exempts it from the redirect to login, because it
     * owns a view for every vault state — so it hydrated from a locked vault, got nothing, and
     * never looked again. Unlocking re-rendered the branch and left the accounts as they were.
     *
     * Both directions matter and must stay together. Clearing on lock without hydrating on unlock
     * would empty every open dashboard page the moment auto-lock fires and leave it that way.
     */
    followVaultLockState(): void {
      if (this.isFollowingVault) return;
      this.isFollowingVault = true;

      const vaultStore = useVaultStore();

      watch(
        () => vaultStore.isUnlocked,
        (unlocked) => {
          if (unlocked) {
            void this.getKeys();
            return;
          }
          this.clearKeys();
        },
        { immediate: true },
      );
    },
    listenToStorageChanges() {
      if (this.isListening) return;

      storageService.onChanged((changes, areaName) => {
        if (areaName === 'local' && NOSTR_ACTIVE in changes) {
          void this.getKeys();
        }
      });

      this.isListening = true;
    },
  },
});
export default useAccountStore;

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useAccountStore, import.meta.hot));
}
