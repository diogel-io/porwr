import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The vault is unlocked, but its accounts could not be read (#504).
 *
 * Shown on the Keys page and in the panel instead of an account list or "no accounts". All it can
 * do is say so and read the accounts again.
 */

const testState = vi.hoisted(() => ({
  getKeys: vi.fn(),
}));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/account-store', () => ({
  default: () => ({ getKeys: testState.getKeys }),
}));

import AccountsReadError from '@/components/shared/AccountsReadError.vue';

const mountState = (surface: 'panel' | 'tab') =>
  mount(AccountsReadError, {
    attachTo: document.body,
    props: { surface },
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
  wrapper.get('[data-testid="accounts-read-error-retry"]');

describe('AccountsReadError (#504)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.getKeys.mockResolvedValue(undefined);
  });

  it('says the accounts could not be read, and that nothing was changed', () => {
    const wrapper = mountState('tab');

    expect(wrapper.get('section').attributes('role')).toBe('alert');
    expect(wrapper.get('h2').text()).toBe('account.readFailed.title');
    expect(wrapper.text()).toContain('account.readFailed.tabBody');
    expect(retry(wrapper).text()).toBe('account.readFailed.action');
    wrapper.unmount();
  });

  it('tells the panel to reopen rather than reload', () => {
    const wrapper = mountState('panel');

    expect(wrapper.text()).toContain('account.readFailed.panelBody');
    expect(wrapper.text()).not.toContain('account.readFailed.tabBody');
    wrapper.unmount();
  });

  it('moves focus to its heading, since it replaces whatever had focus', () => {
    const wrapper = mountState('tab');

    expect(document.activeElement).toBe(wrapper.get('h2').element);
    wrapper.unmount();
  });

  it('reads the accounts again on Try again', async () => {
    const wrapper = mountState('tab');

    await retry(wrapper).trigger('click');
    await flushPromises();

    expect(testState.getKeys).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('reads once at a time, however often Try again is pressed', async () => {
    let finish: () => void = () => undefined;
    testState.getKeys.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const wrapper = mountState('tab');

    await retry(wrapper).trigger('click');
    expect(retry(wrapper).attributes('disabled')).toBeDefined();
    await retry(wrapper).trigger('click');
    expect(testState.getKeys).toHaveBeenCalledTimes(1);

    finish();
    await flushPromises();
    expect(retry(wrapper).attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });
});
