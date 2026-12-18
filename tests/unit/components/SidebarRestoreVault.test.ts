import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S20, restoring a vault from a backup on first run (#482).
 *
 * The restore itself is `vault.import`, covered with the Keys page's restore (#313). What this
 * screen adds is the gate on its button, saying each failure in place, clearing the password, and
 * not importing at all if a vault has appeared since the panel decided there was none.
 */

const testState = vi.hoisted(() => ({
  notify: vi.fn(),
  importVaultFromFile: vi.fn(),
  vaultPresence: vi.fn(),
  storageGet: vi.fn(),
}));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('quasar', async (importOriginal) => ({
  ...(await importOriginal<typeof import('quasar')>()),
  useQuasar: () => ({ notify: testState.notify }),
}));
vi.mock('@/composables/useVaultManagement', () => ({
  useVaultManagement: () => ({ importVaultFromFile: testState.importVaultFromFile }),
}));
// The store is real; only what it asks the background is not. That way the test sees the store
// change the way the panel will, rather than a mock agreeing with itself.
vi.mock('@/services/vault-service', () => ({
  createVault: vi.fn(),
  getVaultPresence: testState.vaultPresence,
  lockVault: vi.fn(),
  unlockVault: vi.fn(),
}));
vi.mock('@/services/storage-service', () => ({
  VAULT_UNLOCKED: 'VAULT_UNLOCKED',
  storageService: { get: testState.storageGet, onChanged: vi.fn() },
}));

import SidebarRestoreVault from '@/components/sidebar/SidebarRestoreVault.vue';
import useVaultStore from '@/stores/vault-store';

const QFileStub = {
  name: 'QFileStub',
  props: ['modelValue', 'accept'],
  emits: ['update:modelValue'],
  template: '<div class="file-stub" :data-accept="accept" />',
};

const mountScreen = () =>
  mount(SidebarRestoreVault, {
    global: {
      stubs: {
        'q-icon': true,
        'q-file': QFileStub,
        'q-input': {
          props: ['modelValue', 'type'],
          emits: ['update:modelValue'],
          template:
            '<div><input class="password-stub" :type="type" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" /><slot name="append" /></div>',
        },
        'q-btn': {
          props: ['label', 'disable', 'loading'],
          emits: ['click'],
          template:
            '<button v-bind="$attrs" :disabled="disable" @click="$emit(\'click\')">{{ label }}</button>',
        },
      },
    },
  });

type Screen = ReturnType<typeof mountScreen>;

const backup = new File(['{"encryptedData":"v2:abc"}'], 'backup.json');

const chooseFile = (wrapper: Screen) =>
  wrapper.getComponent(QFileStub).vm.$emit('update:modelValue', backup);
const typePassword = (wrapper: Screen, password = 'pw') =>
  wrapper.get('.password-stub').setValue(password);
const fillIn = async (wrapper: Screen, password = 'pw') => {
  chooseFile(wrapper);
  await typePassword(wrapper, password);
};

const restoreButton = (wrapper: Screen) => wrapper.get('[data-testid="sidebar-restore-submit"]');
const passwordValue = (wrapper: Screen) =>
  (wrapper.get('.password-stub').element as HTMLInputElement).value;

describe('SidebarRestoreVault (#482)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    testState.vaultPresence.mockResolvedValue('absent');
    testState.storageGet.mockResolvedValue(false);
  });

  it('accepts only .json files', () => {
    expect(mountScreen().get('.file-stub').attributes('data-accept')).toBe('.json');
  });

  it('keeps Restore disabled until both a file and a password are given', async () => {
    const wrapper = mountScreen();
    expect(restoreButton(wrapper).attributes('disabled')).toBeDefined();

    chooseFile(wrapper);
    await flushPromises();
    expect(restoreButton(wrapper).attributes('disabled')).toBeDefined();

    await typePassword(wrapper);
    expect(restoreButton(wrapper).attributes('disabled')).toBeUndefined();
  });

  it('keeps Restore disabled with a password and no file', async () => {
    const wrapper = mountScreen();
    await typePassword(wrapper);

    expect(restoreButton(wrapper).attributes('disabled')).toBeDefined();
  });

  it.each(['invalidFile', 'wrongPassword', 'failed'] as const)(
    'says %s in place, says no vault was created, and lets the user try again',
    async (reason) => {
      testState.importVaultFromFile.mockResolvedValue({ success: false, reason });
      const wrapper = mountScreen();
      await fillIn(wrapper, 'secret');

      await restoreButton(wrapper).trigger('click');
      await flushPromises();

      expect(testState.importVaultFromFile).toHaveBeenCalledWith(backup, 'secret');
      const error = wrapper.get('[data-testid="sidebar-restore-error"]');
      expect(error.attributes('role')).toBe('alert');
      expect(error.text()).toContain(`keyManagement.vaultRestore.errors.${reason}`);
      expect(error.text()).toContain('sidebar.restoreVault.nothingCreated');
      // The Keys page's "current vault has not been changed" would be untrue: there is none.
      expect(error.text()).not.toContain('keyManagement.vaultRestore.unchanged');
      expect(testState.notify).not.toHaveBeenCalled();
      expect(useVaultStore().vaultExists).toBe(false);

      // The password is cleared, so trying again means typing it again.
      expect(passwordValue(wrapper)).toBe('');
      await typePassword(wrapper, 'secret');
      expect(wrapper.find('[data-testid="sidebar-restore-error"]').exists()).toBe(false);
      expect(restoreButton(wrapper).attributes('disabled')).toBeUndefined();
    },
  );

  it('does not import if a vault exists by the time Restore is pressed', async () => {
    const wrapper = mountScreen();
    await fillIn(wrapper);
    testState.vaultPresence.mockResolvedValue('present');

    await restoreButton(wrapper).trigger('click');
    await flushPromises();

    // Nothing is replaced from a screen that never warned it would replace anything. The store now
    // says a vault exists, so the panel moves on to unlock it.
    expect(testState.importVaultFromFile).not.toHaveBeenCalled();
    expect(useVaultStore().vaultExists).toBe(true);
    expect(passwordValue(wrapper)).toBe('');
  });

  // #485: a read that cannot tell is not "no vault", so nothing is sent.
  it('does not import when the vault check cannot tell whether a vault is there', async () => {
    const wrapper = mountScreen();
    await fillIn(wrapper);
    testState.vaultPresence.mockResolvedValue('unknown');

    await restoreButton(wrapper).trigger('click');
    await flushPromises();

    expect(testState.importVaultFromFile).not.toHaveBeenCalled();
    expect(useVaultStore().vaultStatusUnknown).toBe(true);
    expect(passwordValue(wrapper)).toBe('');
  });

  it('sends the restore without permission to replace a vault (#485)', async () => {
    testState.importVaultFromFile.mockResolvedValue({ success: true });
    const wrapper = mountScreen();
    await fillIn(wrapper, 'secret');

    await restoreButton(wrapper).trigger('click');
    await flushPromises();

    expect(testState.importVaultFromFile).toHaveBeenCalledWith(backup, 'secret');
    expect(testState.importVaultFromFile.mock.calls[0]).toHaveLength(2);
  });

  it('says so and moves on to unlock when the background found a vault after all (#485)', async () => {
    testState.importVaultFromFile.mockImplementation(async () => {
      // Another tab created a vault after the check; the background refused to replace it.
      testState.vaultPresence.mockResolvedValue('present');
      return { success: false, reason: 'vaultExists' };
    });
    const wrapper = mountScreen();
    await fillIn(wrapper);

    await restoreButton(wrapper).trigger('click');
    await flushPromises();

    expect(testState.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: 'vault.alreadyExists' }),
    );
    expect(useVaultStore().vaultExists).toBe(true);
    expect(wrapper.find('[data-testid="sidebar-restore-error"]').exists()).toBe(false);
    expect(passwordValue(wrapper)).toBe('');
  });

  it('on success, says so and refreshes the store, so the panel shows unlock', async () => {
    testState.importVaultFromFile.mockImplementation(async () => {
      // The background has written the vault and locked it.
      testState.vaultPresence.mockResolvedValue('present');
      return { success: true };
    });
    const wrapper = mountScreen();
    await fillIn(wrapper, 'secret');

    await restoreButton(wrapper).trigger('click');
    await flushPromises();

    expect(testState.importVaultFromFile).toHaveBeenCalledWith(backup, 'secret');
    expect(testState.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'positive', message: 'sidebar.restoreVault.success' }),
    );
    const store = useVaultStore();
    expect(store.vaultExists).toBe(true);
    expect(store.isUnlocked).toBe(false);
    expect(passwordValue(wrapper)).toBe('');
  });

  it('restores on Enter in the password field, as with the button', async () => {
    testState.importVaultFromFile.mockResolvedValue({ success: true });
    const wrapper = mountScreen();
    await fillIn(wrapper);

    await wrapper.get('.password-stub').trigger('keyup.enter');
    await flushPromises();

    expect(testState.importVaultFromFile).toHaveBeenCalledTimes(1);
  });

  it('refuses to restore twice at once', async () => {
    let finish: (value: unknown) => void = () => undefined;
    testState.importVaultFromFile.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const wrapper = mountScreen();
    await fillIn(wrapper);

    await restoreButton(wrapper).trigger('click');
    await flushPromises();
    expect(restoreButton(wrapper).attributes('disabled')).toBeDefined();
    expect(
      wrapper.get('[data-testid="sidebar-restore-back"]').attributes('disabled'),
    ).toBeDefined();

    finish({ success: false, reason: 'failed' });
    await flushPromises();
    expect(testState.importVaultFromFile).toHaveBeenCalledTimes(1);
  });

  it('shows and hides the password from a labelled button', async () => {
    const wrapper = mountScreen();
    const toggle = () => wrapper.get('[data-testid="sidebar-restore-toggle-password"]');

    expect(wrapper.get('.password-stub').attributes('type')).toBe('password');
    expect(toggle().attributes('aria-label')).toBe('sidebar.restoreVault.showPassword');

    await toggle().trigger('click');
    expect(wrapper.get('.password-stub').attributes('type')).toBe('text');
    expect(toggle().attributes('aria-label')).toBe('sidebar.restoreVault.hidePassword');
  });

  it('Back leaves without restoring', async () => {
    const wrapper = mountScreen();
    await fillIn(wrapper);

    await wrapper.get('[data-testid="sidebar-restore-back"]').trigger('click');

    expect(wrapper.emitted('back')).toHaveLength(1);
    expect(testState.importVaultFromFile).not.toHaveBeenCalled();
  });

  it('clears the password when the screen goes away', async () => {
    const wrapper = mountScreen();
    await typePassword(wrapper, 'secret');
    const vm = wrapper.vm as unknown as { $: { setupState: { password: string } } };

    wrapper.unmount();

    expect(vm.$.setupState.password).toBe('');
  });
});
