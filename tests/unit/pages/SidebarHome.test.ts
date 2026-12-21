import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import enUS from '@/i18n/en-US';

const state = vi.hoisted(() => ({
  vaultExists: true,
  isUnlocked: true,
  vaultStatusUnknown: false,
}));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock('@/stores/vault-store', () => ({
  default: () => ({
    get vaultExists() {
      return state.vaultExists;
    },
    get isUnlocked() {
      return state.isUnlocked;
    },
    get vaultStatusUnknown() {
      return state.vaultStatusUnknown;
    },
  }),
}));

/**
 * The account store was mocked as permanently empty, with `activeKey: undefined`, so no test could
 * express a vault that holds an account. That is half of why #211 shipped: the panel's empty state
 * was asserted against a store that could never be anything else.
 */
const accounts = vi.hoisted(() => ({
  activeKey: undefined as string | undefined,
  storedKeys: new Set<{ alias: string }>(),
  hydration: 'ready' as 'empty' | 'loading' | 'ready' | 'failed',
}));

vi.mock('@/stores/account-store', () => ({
  default: () => ({
    get activeKey() {
      return accounts.activeKey;
    },
    get storedKeys() {
      return accounts.storedKeys;
    },
    get hydration() {
      return accounts.hydration;
    },
    get activeAccount() {
      if (!accounts.activeKey) return undefined;
      return Array.from(accounts.storedKeys).find((key) => key.alias === accounts.activeKey);
    },
    get hasNoAccounts() {
      return accounts.hydration === 'ready' && accounts.storedKeys.size === 0;
    },
    get needsActiveAccount() {
      return (
        accounts.hydration === 'ready' &&
        accounts.storedKeys.size > 0 &&
        !Array.from(accounts.storedKeys).some((key) => key.alias === accounts.activeKey)
      );
    },
    get readFailed() {
      return accounts.hydration === 'failed';
    },
    getKeys: vi.fn(),
  }),
}));

vi.mock('@/composables/useActiveTab', () => ({ useActiveTab: () => ({ activeOrigin: ref('') }) }));

vi.mock('@/composables/useApprovalQueue', () => ({
  useApprovalQueue: () => ({
    authChallenges: ref([]),
    pending: ref([]),
    current: ref(null),
    // The queue has been read; the panel is past its loading view (porwr#371).
    loading: ref(false),
    content: ref(null),
    decide: vi.fn(),
    refresh: vi.fn(),
  }),
}));

const mountPage = async () => {
  const SidebarHome = (await import('@/pages/sidebar/SidebarHome.vue')).default;
  return mount(SidebarHome, {
    global: {
      stubs: {
        'q-page': { template: '<div><slot /></div>' },
        'q-icon': true,
        'q-btn': { template: '<button>{{ label }}</button>', props: ['label'] },
        ProfileView: true,
        RemoteImagesNotice: true,
        CurrentRequest: true,
        PendingRequestList: true,
        SidebarUnlock: { template: '<div class="sidebar-unlock" />' },
        SidebarVaultStatusError: { template: '<div class="sidebar-vault-status-error" />' },
        SidebarChooseAccount: { template: '<div class="sidebar-choose-account" />' },
        AccountsReadError: {
          template: '<div class="accounts-read-error" :data-surface="surface" />',
          props: ['surface'],
        },
      },
    },
  });
};

describe('SidebarHome body precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.vaultExists = true;
    state.isUnlocked = true;
    state.vaultStatusUnknown = false;
    accounts.activeKey = undefined;
    accounts.storedKeys = new Set();
    accounts.hydration = 'ready';
  });

  describe('when no vault exists', () => {
    beforeEach(() => {
      state.vaultExists = false;
      state.isUnlocked = false;
    });

    it('offers to set Porwr up', async () => {
      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-setup').exists()).toBe(true);
    });

    it('never offers to unlock a vault that does not exist', async () => {
      // The bug this guards (#158): `!isUnlocked` alone put the unlock view in front of a user who
      // had no vault to unlock.
      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-unlock').exists()).toBe(false);
    });
  });

  // #485: a failed read used to look like a first run, and offered set-up over an existing vault.
  describe('when whether a vault exists could not be read (S21)', () => {
    beforeEach(() => {
      state.vaultStatusUnknown = true;
    });

    it.each([
      ['no vault was known', false, false],
      ['a locked vault was known', true, false],
      ['an unlocked vault was known', true, true],
    ])('shows the error instead of anything else when %s', async (_case, exists, unlocked) => {
      state.vaultExists = exists;
      state.isUnlocked = unlocked;

      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-vault-status-error').exists()).toBe(true);
      expect(wrapper.find('.sidebar-setup').exists()).toBe(false);
      expect(wrapper.find('.sidebar-unlock').exists()).toBe(false);
      expect(wrapper.find('.sidebar-home__account').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('account.noActiveAccount');
    });
  });

  describe('when the vault exists but is locked', () => {
    beforeEach(() => {
      state.vaultExists = true;
      state.isUnlocked = false;
    });

    it('shows the unlock view (S2)', async () => {
      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-unlock').exists()).toBe(true);
      expect(wrapper.find('.sidebar-setup').exists()).toBe(false);
    });
  });

  describe('when the vault is unlocked', () => {
    it('shows neither setup nor unlock', async () => {
      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-setup').exists()).toBe(false);
      expect(wrapper.find('.sidebar-unlock').exists()).toBe(false);
    });

    it('shows the active account (#211)', async () => {
      accounts.activeKey = 'Main Account';
      accounts.storedKeys = new Set([{ alias: 'Main Account' }]);

      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-home__account').exists()).toBe(true);
      expect(wrapper.find('.sidebar-home__empty').exists()).toBe(false);
    });

    it('still reports S16 for a vault that genuinely holds no accounts', async () => {
      accounts.hydration = 'ready';
      accounts.storedKeys = new Set();

      const wrapper = await mountPage();

      expect(wrapper.text()).toContain('account.noActiveAccount');
    });

    // `t` is mocked to echo keys, so the real copy is checked against the button it sits above.
    it('points to the page its button names (#324)', () => {
      const description = enUS.account.noActiveAccountDesc;

      expect(description).toContain(`${enUS.sidebar.links.keys} page`);
      expect(description).not.toContain('Accounts');
    });
  });

  /**
   * After a restore (#502). The backup holds the accounts and not which one was active, so the
   * vault is read, holds accounts, and none of them is active. This used to fall through to the
   * "not read yet" spinner, which never stopped.
   */
  describe('unlocked, read, holding accounts, none of them active', () => {
    beforeEach(() => {
      accounts.storedKeys = new Set([{ alias: 'alpha' }, { alias: 'beta' }]);
      accounts.hydration = 'ready';
    });

    it.each([
      ['a new browser, with no active alias', undefined],
      ['over another vault, with an alias it no longer holds', 'old-account'],
    ])('asks the user to choose one after a restore in %s', async (_case, activeKey) => {
      accounts.activeKey = activeKey;

      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-choose-account').exists()).toBe(true);
      expect(wrapper.text()).not.toContain('account.loading');
      expect(wrapper.text()).not.toContain('account.noActiveAccount');
      expect(wrapper.find('.sidebar-home__account').exists()).toBe(false);
    });

    it('is not shown while the vault has not been read', async () => {
      accounts.hydration = 'empty';
      accounts.storedKeys = new Set();

      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-choose-account').exists()).toBe(false);
      expect(wrapper.text()).toContain('account.loading');
    });

    it('gives way to the account once one is active', async () => {
      accounts.activeKey = 'beta';

      const wrapper = await mountPage();

      expect(wrapper.find('.sidebar-choose-account').exists()).toBe(false);
      expect(wrapper.find('.sidebar-home__account').exists()).toBe(true);
    });
  });

  /**
   * The reported bug (#211).
   *
   * The panel mounts while the vault is locked — unlock is a branch inside this component, not a
   * separate route — so it hydrated from a locked vault, where `dexie-storage.get()` answers `{}`.
   * The active alias lives in local storage and survived the lock, so the panel held an alias it
   * could not resolve and rendered "no active account" at a user who had one.
   *
   * This is the state the panel is in for the moment after unlocking, before the store has read
   * the vault back. The lock-to-unlock transition that produces it is covered against a real store
   * in `tests/unit/stores/account-store.test.ts`; what matters here is what the panel draws.
   */
  describe('unlocked, with the vault not yet read back', () => {
    beforeEach(() => {
      accounts.activeKey = 'Main Account';
      accounts.storedKeys = new Set();
      accounts.hydration = 'empty';
    });

    it('does not claim there is no account', async () => {
      const wrapper = await mountPage();

      expect(wrapper.text()).not.toContain('account.noActiveAccount');
    });

    it('says it is still loading instead', async () => {
      const wrapper = await mountPage();

      expect(wrapper.text()).toContain('account.loading');
    });
  });

  /**
   * Unlocked, but the accounts could not be read (#504).
   *
   * Neither "no account" nor "loading" is true: the panel says the read failed and offers to try
   * again. The retry itself is covered in `tests/unit/components/AccountsReadError.test.ts`.
   */
  describe('unlocked, with the accounts read failing', () => {
    beforeEach(() => {
      accounts.activeKey = 'Main Account';
      accounts.storedKeys = new Set();
      accounts.hydration = 'failed';
    });

    it('shows the read error for the panel', async () => {
      const wrapper = await mountPage();

      const error = wrapper.find('.accounts-read-error');
      expect(error.exists()).toBe(true);
      expect(error.attributes('data-surface')).toBe('panel');
    });

    it('neither claims there is no account nor spins', async () => {
      const wrapper = await mountPage();

      expect(wrapper.text()).not.toContain('account.noActiveAccount');
      expect(wrapper.text()).not.toContain('account.loading');
      expect(wrapper.find('.sidebar-choose-account').exists()).toBe(false);
    });
  });
});
