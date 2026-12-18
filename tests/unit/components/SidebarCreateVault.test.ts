import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';

/**
 * S19, the create-vault step of setup (#198, #482). It was S17 itself until #482 put the choice of
 * new or restore in front of it.
 *
 * What is worth covering here is the gate on the submit button. `handleCreate` returns silently
 * when the password is short or the two do not match, so a form that let either through would look
 * to the user like a button that does nothing.
 */

/*
 * The refs cannot be built in `vi.hoisted`: it runs before `vue` is imported, so `ref` is not yet
 * defined there. The holder is hoisted instead, and filled in `beforeEach` — which is soon enough,
 * because `useVault()` is not called until the component mounts.
 */
const holder = vi.hoisted(() => ({ vault: undefined as unknown }));

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/composables/useVault', () => ({
  useVault: () => holder.vault,
}));

import SidebarCreateVault from '@/components/sidebar/SidebarCreateVault.vue';

const mountForm = () =>
  mount(SidebarCreateVault, {
    global: {
      stubs: {
        'q-input': { props: ['modelValue', 'error'], template: '<input :data-error="error" />' },
        /*
         * No explicit `$emit('click')`. A native click on the stub's root already reaches the
         * component's own `@click` through attribute fallthrough, so emitting as well fires each
         * handler twice — which reads as a duplicate-submit bug that is not there.
         */
        'q-btn': {
          props: ['label', 'disable', 'loading'],
          template: '<button :disabled="disable">{{ label }}</button>',
        },
      },
    },
  });

const submitButton = (wrapper: ReturnType<typeof mountForm>) =>
  wrapper.get('[data-testid="sidebar-create-submit"]');
const backButton = (wrapper: ReturnType<typeof mountForm>) =>
  wrapper.get('[data-testid="sidebar-create-back"]');

let state: {
  password: ReturnType<typeof ref<string>>;
  confirmPassword: ReturnType<typeof ref<string>>;
  loading: ReturnType<typeof ref<boolean>>;
  loginError: ReturnType<typeof ref<string>>;
  handleCreate: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  state = {
    password: ref(''),
    confirmPassword: ref(''),
    loading: ref(false),
    loginError: ref(''),
    handleCreate: vi.fn(),
  };
  holder.vault = state;
});

describe('SidebarCreateVault', () => {
  it('refuses to submit an empty form', () => {
    expect(submitButton(mountForm()).attributes('disabled')).toBeDefined();
  });

  it('refuses a password under eight characters', () => {
    state.password.value = 'short';
    state.confirmPassword.value = 'short';

    expect(submitButton(mountForm()).attributes('disabled')).toBeDefined();
  });

  it('refuses two passwords that do not match', () => {
    state.password.value = 'longenough1';
    state.confirmPassword.value = 'longenough2';

    expect(submitButton(mountForm()).attributes('disabled')).toBeDefined();
  });

  it('allows a long enough password that matches', async () => {
    state.password.value = 'longenough1';
    state.confirmPassword.value = 'longenough1';

    const wrapper = mountForm();
    expect(submitButton(wrapper).attributes('disabled')).toBeUndefined();

    await submitButton(wrapper).trigger('click');
    expect(state.handleCreate).toHaveBeenCalledTimes(1);
  });

  it('refuses to submit again while a creation is in flight', () => {
    state.password.value = 'longenough1';
    state.confirmPassword.value = 'longenough1';
    state.loading.value = true;

    expect(submitButton(mountForm()).attributes('disabled')).toBeDefined();
  });

  it('offers Back to the choice of new or restore, and nothing else (#482)', async () => {
    const wrapper = mountForm();
    expect(wrapper.findAll('button')).toHaveLength(2);

    await backButton(wrapper).trigger('click');
    expect(wrapper.emitted('back')).toHaveLength(1);
    expect(state.handleCreate).not.toHaveBeenCalled();
  });

  it('cannot go back while a creation is in flight', () => {
    state.loading.value = true;

    expect(backButton(mountForm()).attributes('disabled')).toBeDefined();
  });
});
