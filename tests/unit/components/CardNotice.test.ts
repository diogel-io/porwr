import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import CardNotice from '@/components/dashboard/CardNotice.vue';

/**
 * A corner icon whose text opens in a panel: the Keys pages' warning (#298) and the Media
 * Management information icon (porwr#489). The content opens on hover and on focus, Escape closes
 * it, and screen readers get it without either.
 */
type NoticeProps = {
  title: string;
  message: string;
  tone?: 'warning' | 'info';
  icon?: string;
  align?: 'left' | 'right';
};

const mountNotice = (props: NoticeProps) =>
  mount(CardNotice, {
    props,
    global: {
      stubs: {
        'q-btn': {
          template:
            '<button class="q-btn-stub" :data-icon="icon" :data-color="color" @focus="$emit(\'focus\')" @blur="$emit(\'blur\')" @keydown="$emit(\'keydown\', $event)"><slot /></button>',
          props: ['icon', 'color'],
          emits: ['focus', 'blur', 'keydown'],
        },
        'q-tooltip': {
          template:
            '<div class="q-tooltip-stub" :data-open="String(modelValue)" :data-anchor="anchor" :data-self="self"><slot /></div>',
          props: ['modelValue', 'anchor', 'self'],
        },
      },
    },
  });

describe('CardNotice.vue', () => {
  it('is a yellow warning icon button named by the title', () => {
    const wrapper = mountNotice({ title: 'Security Warning', message: 'Never share your nsec.' });
    const button = wrapper.find('button');

    expect(button.classes()).toContain('card-notice');
    expect(button.classes()).toContain('card-notice--warning');
    expect(button.attributes('aria-label')).toBe('Security Warning');
    expect(button.attributes('data-icon')).toBe('warning_amber');
    expect(button.attributes('data-color')).toBe('warning');
  });

  it('describes itself to screen readers without needing the tooltip', () => {
    const wrapper = mountNotice({ title: 'Security Warning', message: 'Never share your nsec.' });
    const describedBy = wrapper.find('button').attributes('aria-describedby');

    expect(describedBy).toBeTruthy();
    const description = wrapper.find(`#${describedBy}`);
    expect(description.text()).toContain('Security Warning');
    expect(description.text()).toContain('Never share your nsec.');
  });

  it('shows the title and message in its panel', () => {
    const wrapper = mountNotice({ title: 'Important', message: 'Export your keys.' });

    expect(wrapper.find('.q-tooltip-stub .card-notice__title').text()).toBe('Important');
    expect(wrapper.find('.card-notice__title').classes()).toContain('card-notice__title--warning');
    expect(wrapper.find('.q-tooltip-stub .card-notice__message').text()).toBe('Export your keys.');
  });

  it('opens on keyboard focus and closes on blur or Escape, leaving hover to the tooltip', async () => {
    const wrapper = mountNotice({ title: 'Important', message: 'Export your keys.' });
    const panel = () => wrapper.find('.q-tooltip-stub').attributes('data-open');

    // `null` leaves the tooltip to its own hover handling.
    expect(panel()).toBe('null');

    await wrapper.find('button').trigger('focus');
    expect(panel()).toBe('true');

    await wrapper.find('button').trigger('keydown', { key: 'Escape' });
    expect(panel()).toBe('null');

    await wrapper.find('button').trigger('focus');
    await wrapper.find('button').trigger('blur');
    expect(panel()).toBe('null');
  });

  it('gives each warning on a page its own description id', () => {
    const page = mount(
      defineComponent({
        components: { CardNotice },
        template:
          '<div><CardNotice title="A" message="a" /><CardNotice title="B" message="b" tone="info" /></div>',
      }),
      {
        global: {
          stubs: { 'q-btn': { template: '<button><slot /></button>' }, 'q-tooltip': true },
        },
      },
    );
    const ids = page.findAll('button').map((button) => button.attributes('aria-describedby'));

    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('still accepts a custom icon', () => {
    const wrapper = mountNotice({ title: 'Title', message: 'Message', icon: 'info' });

    expect(wrapper.find('button').attributes('data-icon')).toBe('info');
  });

  it('lines its panel up with the left edge of the icon by default', () => {
    const wrapper = mountNotice({ title: 'Title', message: 'Message' });
    const panel = wrapper.find('.q-tooltip-stub');

    expect(panel.attributes('data-anchor')).toBe('bottom left');
    expect(panel.attributes('data-self')).toBe('top left');
  });

  it('lines its panel up with the right edge of the icon when aligned right', () => {
    const wrapper = mountNotice({ title: 'Title', message: 'Message', align: 'right' });
    const panel = wrapper.find('.q-tooltip-stub');

    expect(panel.attributes('data-anchor')).toBe('bottom right');
    expect(panel.attributes('data-self')).toBe('top right');
  });

  describe('info tone (porwr#489)', () => {
    const info = () =>
      mountNotice({
        title: 'About your Blossom server list',
        message: 'Your Blossom server list (BUD-03) tells Nostr clients where to upload.',
        tone: 'info',
      });

    it('is an information icon coloured by the theme, not by Quasar colour', () => {
      const button = info().find('button');

      expect(button.classes()).toContain('card-notice--info');
      expect(button.attributes('data-icon')).toBe('info');
      // `info` is too light on a white card, so the class sets the colour instead (WCAG 1.4.11).
      expect(button.attributes('data-color')).toBeUndefined();
      expect(button.attributes('aria-label')).toBe('About your Blossom server list');
    });

    it('gives its panel and title the info styling', () => {
      const wrapper = info();

      expect(wrapper.find('.card-notice__title').classes()).toContain('card-notice__title--info');
      expect(wrapper.find('.card-notice__message').text()).toBe(
        'Your Blossom server list (BUD-03) tells Nostr clients where to upload.',
      );
    });

    it('opens on focus and closes on Escape, like the warning', async () => {
      const wrapper = info();
      const panel = () => wrapper.find('.q-tooltip-stub').attributes('data-open');

      await wrapper.find('button').trigger('focus');
      expect(panel()).toBe('true');
      await wrapper.find('button').trigger('keydown', { key: 'Escape' });
      expect(panel()).toBe('null');
    });

    it('still accepts a custom icon', () => {
      const wrapper = mountNotice({ title: 'T', message: 'M', tone: 'info', icon: 'help' });

      expect(wrapper.find('button').attributes('data-icon')).toBe('help');
    });
  });
});
