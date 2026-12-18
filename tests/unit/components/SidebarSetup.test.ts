import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

/**
 * S17, the first-run choice of a new vault or a restored one (#482).
 *
 * The steps are branches of the component rather than routes, so the panel keeps its one route.
 * What is covered here is that the choice holds no form of its own, that each button leads to its
 * step, and that each step leads back.
 */

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

/*
 * The steps are stood in for: their own tests cover them. Each stub has a heading the way the real
 * ones do, so the focus move can be checked, and a button that emits `back`. Built inside the
 * factories because `vi.mock` is hoisted above the imports.
 */
const { stepStub } = vi.hoisted(() => ({
  stepStub: async (name: string) => {
    const { defineComponent, h } = await import('vue');
    return defineComponent({
      name,
      emits: ['back'],
      setup(_, { emit }) {
        return () =>
          h('div', { class: name }, [
            h('h2', { tabindex: '-1', 'data-step-heading': '' }, name),
            h('button', { class: `${name}__back`, onClick: () => emit('back') }, 'back'),
          ]);
      },
    });
  },
}));

vi.mock('@/components/sidebar/SidebarCreateVault.vue', async () => ({
  default: await stepStub('create-stub'),
}));
vi.mock('@/components/sidebar/SidebarRestoreVault.vue', async () => ({
  default: await stepStub('restore-stub'),
}));

import SidebarSetup from '@/components/sidebar/SidebarSetup.vue';

const mountSetup = () =>
  mount(SidebarSetup, {
    attachTo: document.body,
    global: {
      stubs: {
        'q-icon': true,
        'q-btn': {
          props: ['label'],
          template: '<button>{{ label }}</button>',
        },
      },
    },
  });

const newButton = (wrapper: ReturnType<typeof mountSetup>) =>
  wrapper.get('[data-testid="sidebar-setup-new"]');
const restoreButton = (wrapper: ReturnType<typeof mountSetup>) =>
  wrapper.get('[data-testid="sidebar-setup-restore"]');

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('SidebarSetup', () => {
  it('offers New and Restore, and no password fields', () => {
    const wrapper = mountSetup();

    expect(wrapper.text()).toContain('sidebar.setup.title');
    expect(wrapper.text()).toContain('sidebar.setup.body');
    expect(wrapper.findAll('button').map((button) => button.text())).toEqual([
      'sidebar.setup.new',
      'sidebar.setup.restore',
    ]);
    expect(wrapper.find('input').exists()).toBe(false);
    expect(wrapper.find('.create-stub').exists()).toBe(false);
    expect(wrapper.find('.restore-stub').exists()).toBe(false);
  });

  it('names each choice in full for assistive technology', () => {
    const wrapper = mountSetup();

    expect(newButton(wrapper).attributes('aria-label')).toBe('sidebar.setup.newAriaLabel');
    expect(restoreButton(wrapper).attributes('aria-label')).toBe('sidebar.setup.restoreAriaLabel');
  });

  it('New shows the create step, and Back returns to the choice', async () => {
    const wrapper = mountSetup();

    await newButton(wrapper).trigger('click');
    expect(wrapper.find('.create-stub').exists()).toBe(true);
    expect(wrapper.find('[data-testid="sidebar-setup-new"]').exists()).toBe(false);

    await wrapper.get('.create-stub__back').trigger('click');
    expect(wrapper.find('.create-stub').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sidebar-setup-new"]').exists()).toBe(true);
  });

  it('Restore shows the restore step, and Back returns to the choice', async () => {
    const wrapper = mountSetup();

    await restoreButton(wrapper).trigger('click');
    expect(wrapper.find('.restore-stub').exists()).toBe(true);
    expect(wrapper.find('[data-testid="sidebar-setup-restore"]').exists()).toBe(false);

    await wrapper.get('.restore-stub__back').trigger('click');
    expect(wrapper.find('.restore-stub').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sidebar-setup-restore"]').exists()).toBe(true);
  });

  it("moves focus to each step's heading, so the button pressed is not left behind", async () => {
    const wrapper = mountSetup();

    await restoreButton(wrapper).trigger('click');
    await flushPromises();
    expect(document.activeElement?.textContent).toBe('restore-stub');

    await wrapper.get('.restore-stub__back').trigger('click');
    await flushPromises();
    expect(document.activeElement?.textContent?.trim()).toBe('sidebar.setup.title');

    wrapper.unmount();
  });

  it('keeps every step inside the one setup section', async () => {
    // The panel's other views and the end-to-end suites find setup by this section, whichever step
    // is showing.
    const wrapper = mountSetup();
    await newButton(wrapper).trigger('click');

    expect(wrapper.get('.sidebar-setup').find('.create-stub').exists()).toBe(true);
  });
});
