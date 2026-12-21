import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

import enUS from '@/i18n/en-US';

const state = vi.hoisted(() => ({
  storedKeys: [] as Array<{ id: string; alias: string }>,
  setActiveKey: vi.fn(),
}));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock('@/stores/account-store', () => ({
  default: () => ({
    get storedKeys() {
      return new Set(state.storedKeys);
    },
    setActiveKey: state.setActiveKey,
  }),
}));

import SidebarChooseAccount from '@/components/sidebar/SidebarChooseAccount.vue';

const mountView = () =>
  mount(SidebarChooseAccount, {
    attachTo: document.body,
    global: {
      stubs: {
        'q-icon': true,
        'q-btn': {
          template: '<button :disabled="disable" @click="$emit(\'click\')">{{ label }}</button>',
          props: ['label', 'disable'],
        },
      },
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  state.storedKeys = [
    { id: 'a'.repeat(64), alias: 'alice' },
    { id: 'b'.repeat(64), alias: 'bob' },
  ];
  state.setActiveKey.mockResolvedValue(undefined);
});

/** The panel's view for a vault that holds accounts and has none active, as after a restore (#502). */
describe('choosing an account after a restore', () => {
  it('asks the user to choose, and lists every account in the vault', () => {
    const wrapper = mountView();

    expect(wrapper.text()).toContain('sidebar.chooseAccount.title');
    expect(wrapper.findAll('button').map((button) => button.text())).toEqual(['alice', 'bob']);
  });

  it('makes the chosen account active, and only that one', async () => {
    const wrapper = mountView();

    await wrapper.findAll('button')[1]!.trigger('click');
    await flushPromises();

    expect(state.setActiveKey).toHaveBeenCalledTimes(1);
    expect(state.setActiveKey).toHaveBeenCalledWith('bob');
  });

  it('chooses nothing by itself', () => {
    mountView();

    expect(state.setActiveKey).not.toHaveBeenCalled();
  });

  it('states that connected sites keep their identity', () => {
    const wrapper = mountView();

    expect(wrapper.text()).toContain('sidebar.accountSwitcher.scope');
  });

  it('moves focus to its heading, so the change of view is announced', () => {
    const wrapper = mountView();

    expect(document.activeElement).toBe(wrapper.find('h2').element);
    wrapper.unmount();
  });

  // `t` is mocked to echo keys, so the copy itself is checked here.
  it('never says no account is configured, which is only true of an empty vault', () => {
    expect(enUS.sidebar.chooseAccount.title).toBe(enUS.sidebar.accountSwitcher.choose);
    expect(Object.values(enUS.sidebar.chooseAccount).join(' ')).not.toContain(
      enUS.sidebar.accountSwitcher.none,
    );
  });
});
