import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import type { ApprovalRequestContent } from '@/../src-bex/types/background';

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
  }),
}));

vi.mock('@/services/log-service', () => ({
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
  logService: { log: vi.fn() },
}));

import RequestPreview from '@/components/sidebar/RequestPreview.vue';
import { logService } from '@/services/log-service';

const noteId = 'c'.repeat(64);
const author = 'a'.repeat(64);

const repostContent = (): ApprovalRequestContent => ({
  allowRemember: true,
  event: {
    kind: 6,
    created_at: 1_700_000_000,
    tags: [
      ['e', noteId],
      ['p', author],
    ],
    content: JSON.stringify({ id: noteId, pubkey: author, kind: 1, content: 'hello nostr' }),
  },
});

const mountPreview = (content: ApprovalRequestContent) =>
  mount(RequestPreview, {
    props: { content, riskClass: 'standard' },
    global: {
      stubs: {
        'q-btn-toggle': {
          template:
            '<div class="modes"><button v-for="o in options" :key="o.value" :class="`mode-${o.value}`" @click="$emit(\'update:modelValue\', o.value)">{{ o.label }}</button></div>',
          props: ['options', 'modelValue'],
        },
        'q-btn': {
          template:
            '<button class="request-preview__expand" @click="$emit(\'click\')">{{ label }}</button>',
          props: ['label'],
        },
      },
    },
  });

describe('a repost request (kind 6, #323)', () => {
  it('summarises the note in the formatted view instead of printing its JSON', () => {
    const wrapper = mountPreview(repostContent());

    expect(wrapper.text()).toContain('Reposted note');
    expect(wrapper.text()).toContain(noteId);
    expect(wrapper.text()).toContain('hello nostr');
    expect(wrapper.text()).not.toContain('{"');
    expect(wrapper.find('.request-preview__expand').exists()).toBe(false);
  });

  it('still shows the embedded JSON in the raw view', async () => {
    const wrapper = mountPreview(repostContent());

    await wrapper.find('.mode-raw').trigger('click');

    expect(wrapper.find('pre').text()).toContain('{"id"');
  });

  it('keeps the content for other kinds', () => {
    const wrapper = mountPreview({
      allowRemember: true,
      event: { kind: 1, created_at: 1_700_000_000, tags: [], content: 'plain note' },
    });

    expect(wrapper.text()).toContain('plain note');
  });

  it('summarises a generic repost (kind 16) the same way', async () => {
    const wrapper = mountPreview({
      allowRemember: true,
      event: {
        kind: 16,
        created_at: 1_700_000_000,
        tags: [
          ['e', noteId],
          ['p', author],
          ['k', '30023'],
        ],
        content: JSON.stringify({ id: noteId, pubkey: author, kind: 30023, content: 'An article' }),
      },
    });

    expect(wrapper.text()).toContain('Reposted kind');
    expect(wrapper.text()).toContain('An article');
    expect(wrapper.text()).not.toContain('{"');

    await wrapper.find('.mode-raw').trigger('click');

    expect(wrapper.find('pre').text()).toContain('{"id"');
  });
});

// The page channel refuses an incomplete event before it is queued. If one reached the panel all
// the same, the user must still see what they are asked to sign.
describe('an event the formatted view cannot show', () => {
  it.each([
    ['no tags', { kind: 1, created_at: 1_700_000_000, content: 'hidden text' }],
    ['a tag that is not a list', { kind: 1, created_at: 1, tags: [null], content: 'hidden text' }],
    ['no content', { kind: 9734, created_at: 1, tags: [['amount', '21000']] }],
  ])('is shown in full when it has %s', (_name, event) => {
    const wrapper = mountPreview({ allowRemember: true, event: event as never });

    expect(wrapper.find('pre').text()).toBe(JSON.stringify(event, null, 2));
    expect(wrapper.find('.mode-formatted').exists()).toBe(false);
    expect(wrapper.find('.mode-full').exists()).toBe(true);
    // The fallback is logged with the kind and nothing of the event's content.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(logService.log).toHaveBeenLastCalledWith(2, expect.any(String), { kind: event.kind });
    expect(JSON.stringify(vi.mocked(logService.log).mock.calls)).not.toContain('hidden text');
  });
});
