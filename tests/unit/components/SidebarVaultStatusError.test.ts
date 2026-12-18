import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S21: the panel could not read whether there is a vault (#485).
 *
 * The state replaces set-up, which would offer to create a vault over one that may be there. All it
 * can do is say so and read the vault again.
 */

const testState = vi.hoisted(() => ({
  checkVaultStatus: vi.fn(),
}));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/vault-store', () => ({
  default: () => ({ checkVaultStatus: testState.checkVaultStatus }),
}));

import SidebarVaultStatusError from '@/components/sidebar/SidebarVaultStatusError.vue';

const mountState = () =>
  mount(SidebarVaultStatusError, {
    attachTo: document.body,
    global: {
      stubs: {
        'q-icon': true,
        'q-btn': {
          props: ['label', 'disable', 'loading'],
          emits: ['click'],
          template:
            '<button v-bind="$attrs" :disabled="disable" :data-loading="loading" @click="$emit(\'click\')">{{ label }}</button>',
        },
      },
    },
  });

const retry = (wrapper: ReturnType<typeof mountState>) =>
  wrapper.get('[data-testid="sidebar-vault-status-retry"]');

describe('SidebarVaultStatusError (S21, #485)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.checkVaultStatus.mockResolvedValue(undefined);
  });

  it('says the vault could not be checked, and that nothing was changed', () => {
    const wrapper = mountState();

    expect(wrapper.get('section').attributes('role')).toBe('alert');
    expect(wrapper.get('h2').text()).toBe('vault.statusUnknown.title');
    expect(wrapper.text()).toContain('vault.statusUnknown.panelBody');
    expect(retry(wrapper).text()).toBe('vault.statusUnknown.action');
    wrapper.unmount();
  });

  it('moves focus to its heading, since it replaces whatever had focus', () => {
    const wrapper = mountState();

    expect(document.activeElement).toBe(wrapper.get('h2').element);
    wrapper.unmount();
  });

  it('reads the vault again on Try again', async () => {
    const wrapper = mountState();

    await retry(wrapper).trigger('click');
    await flushPromises();

    expect(testState.checkVaultStatus).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('disables Try again while the check runs, so it is not sent twice', async () => {
    let finish: () => void = () => undefined;
    testState.checkVaultStatus.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const wrapper = mountState();

    await retry(wrapper).trigger('click');
    expect(retry(wrapper).attributes('disabled')).toBeDefined();
    expect(retry(wrapper).attributes('data-loading')).toBe('true');
    await retry(wrapper).trigger('click');
    expect(testState.checkVaultStatus).toHaveBeenCalledTimes(1);

    finish();
    await flushPromises();
    expect(retry(wrapper).attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

});
