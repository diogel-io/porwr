import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import type { BlossomProbeResult, BlossomServerCatalogEntry } from '@/types/blossom-server';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  refresh: vi.fn(),
  status: vi.fn(),
  probe: vi.fn(),
}));

vi.mock('@/services/blossom-server-browser-service', () => ({
  listBlossomServerCatalog: mocks.list,
  refreshBlossomServerCatalog: mocks.refresh,
  getBlossomDiscoveryStatus: mocks.status,
  probeBlossomServerCapabilities: mocks.probe,
}));

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}));

import BlossomServerBrowserModal from '@/components/dashboard/BlossomServerBrowserModal.vue';
import { unknownCapabilities } from '@/services/blossom-server-probe';

const pass = { template: '<div><slot /></div>' };
const stubs = {
  'q-dialog': { template: '<div><slot v-if="modelValue" /></div>', props: ['modelValue'] },
  'q-card': pass,
  'q-card-section': pass,
  'q-card-actions': { template: '<div class="paging"><slot /></div>' },
  'q-space': true,
  'q-spinner': true,
  'q-icon': true,
  'q-avatar': true,
  'q-tooltip': true,
  'q-list': pass,
  'q-item': {
    template: '<div :aria-expanded="ariaExpanded" @click="$emit(\'click\')"><slot /></div>',
    props: ['ariaExpanded'],
    emits: ['click'],
  },
  'q-item-section': pass,
  'q-item-label': pass,
  'q-badge': { template: '<span class="badge">{{ label }}</span>', props: ['label'] },
  'q-chip': { template: '<span><slot /></span>' },
  'q-btn': {
    template: '<button :data-loading="loading" @click="$emit(\'click\')">{{ label }}</button>',
    props: ['label', 'loading'],
    emits: ['click'],
  },
  'q-input': {
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    props: ['modelValue'],
    emits: ['update:modelValue'],
  },
  'q-select': true,
  'q-pagination': {
    template: '<button class="next" @click="$emit(\'update:modelValue\', modelValue + 1)" />',
    props: ['modelValue'],
    emits: ['update:modelValue'],
  },
};

const entry = (hostname: string, isSeed = false): BlossomServerCatalogEntry => ({
  url: `https://${hostname}`,
  hostname,
  isSeed,
  isDiscovered: !isSeed,
  createdAt: 1,
  updatedAt: 1,
});

const SEED = entry('seed.example', true);
const FOUND = entry('found.example');

const mountModal = async (modelValue = true) => {
  const wrapper = mount(BlossomServerBrowserModal, { props: { modelValue }, global: { stubs } });
  await flushPromises();
  return wrapper;
};

type Wrapper = Awaited<ReturnType<typeof mountModal>>;
const rows = (wrapper: Wrapper) => wrapper.findAll('[data-testid="blossom-browser-server"]');
const byId = (wrapper: Wrapper, id: string) => wrapper.find(`[data-testid="${id}"]`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue([SEED, FOUND]);
  mocks.refresh.mockResolvedValue(false);
  mocks.status.mockResolvedValue(null);
  mocks.probe.mockResolvedValue({
    success: true,
    capabilities: { ...unknownCapabilities(), 'BUD-06': 'supported', 'BUD-04': 'unsupported' },
    checkedAt: 1,
  } satisfies BlossomProbeResult);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BlossomServerBrowserModal', () => {
  it('reads nothing while it is closed', async () => {
    const wrapper = await mountModal(false);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(rows(wrapper)).toHaveLength(0);
  });

  it('lists the catalogue when opened, labelled by where each server came from', async () => {
    const wrapper = await mountModal();

    expect(mocks.refresh).toHaveBeenCalledWith(false);
    expect(rows(wrapper).map((row) => row.text())).toEqual([
      expect.stringContaining('seed.example'),
      expect.stringContaining('found.example'),
    ]);
    expect(wrapper.findAll('.badge').map((badge) => badge.text())).toEqual([
      'mediaManagement.browser.seed',
      'mediaManagement.browser.discovered',
    ]);
    // Listing probes no server.
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('loads when it is opened after mounting, and stops when closed', async () => {
    const wrapper = await mountModal(false);
    await wrapper.setProps({ modelValue: true });
    await flushPromises();
    expect(rows(wrapper)).toHaveLength(2);

    await rows(wrapper)[0]!.trigger('click');
    await wrapper.setProps({ modelValue: false });
    await wrapper.setProps({ modelValue: true });
    await flushPromises();
    // Opened again with no server expanded.
    expect(byId(wrapper, 'blossom-browser-detail').exists()).toBe(false);
  });

  it('filters by search text and says when nothing matches', async () => {
    const wrapper = await mountModal();
    await wrapper.find('input').setValue('found');
    expect(rows(wrapper)).toHaveLength(1);

    await wrapper.find('input').setValue('nothing');
    expect(rows(wrapper)).toHaveLength(0);
    expect(byId(wrapper, 'blossom-browser-empty').exists()).toBe(true);
  });

  it('probes only the server the user opens, and shows what it supports', async () => {
    const wrapper = await mountModal();
    await rows(wrapper)[1]!.trigger('click');
    await flushPromises();

    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(mocks.probe).toHaveBeenCalledWith('https://found.example');
    expect(rows(wrapper)[1]!.attributes('aria-expanded')).toBe('true');
    expect(byId(wrapper, 'blossom-browser-supported').text()).toBe(
      'mediaManagement.browser.buds.bud06',
    );
    expect(byId(wrapper, 'blossom-browser-unsupported').text()).toBe(
      'mediaManagement.browser.buds.bud04',
    );
    const notStated = byId(wrapper, 'blossom-browser-not-stated').text();
    expect(notStated).toContain('mediaManagement.browser.buds.bud02');
    expect(notStated).not.toContain('mediaManagement.browser.buds.bud06');
  });

  it('keeps an answer while it is open, so reopening a server asks nothing', async () => {
    const wrapper = await mountModal();
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    await rows(wrapper)[0]!.trigger('click');
    expect(byId(wrapper, 'blossom-browser-detail').exists()).toBe(false);
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();

    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(byId(wrapper, 'blossom-browser-capabilities').exists()).toBe(true);
  });

  it('says it could not check a server, and tries again when it is reopened', async () => {
    mocks.probe.mockResolvedValue({ success: false, code: 'unreachable' });
    const wrapper = await mountModal();
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();

    expect(byId(wrapper, 'blossom-browser-could-not-check').exists()).toBe(true);
    expect(byId(wrapper, 'blossom-browser-capabilities').exists()).toBe(false);
    // The server can still be chosen.
    expect(byId(wrapper, 'blossom-browser-use').exists()).toBe(true);

    await rows(wrapper)[0]!.trigger('click');
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(mocks.probe).toHaveBeenCalledTimes(2);
  });

  it('does not start a second probe while one is running', async () => {
    mocks.probe.mockReturnValue(new Promise(() => undefined));
    const wrapper = await mountModal();
    await rows(wrapper)[0]!.trigger('click');
    expect(byId(wrapper, 'blossom-browser-checking').exists()).toBe(true);
    await rows(wrapper)[0]!.trigger('click');
    await rows(wrapper)[0]!.trigger('click');
    expect(mocks.probe).toHaveBeenCalledTimes(1);
  });

  it('hands the chosen address to the page and closes, publishing nothing itself', async () => {
    const wrapper = await mountModal();
    await rows(wrapper)[1]!.trigger('click');
    await flushPromises();
    await byId(wrapper, 'blossom-browser-use').trigger('click');

    expect(wrapper.emitted('select')).toEqual([['https://found.example']]);
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]]);
  });

  it('closes from the close button', async () => {
    const wrapper = await mountModal();
    await byId(wrapper, 'blossom-browser-close').trigger('click');
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]]);
  });

  it('follows a refresh until it ends, then shows what was found', async () => {
    vi.useFakeTimers();
    mocks.list.mockResolvedValue([SEED]);
    mocks.refresh.mockResolvedValue(true);
    mocks.status.mockResolvedValue({ isDiscoveryInProgress: true });
    const wrapper = await mountModal();
    expect(rows(wrapper)).toHaveLength(1);
    expect(byId(wrapper, 'blossom-browser-refresh').attributes('data-loading')).toBe('true');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.status).toHaveBeenCalledTimes(1);

    mocks.list.mockResolvedValue([SEED, FOUND]);
    mocks.status.mockResolvedValue({ isDiscoveryInProgress: false });
    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();

    expect(rows(wrapper)).toHaveLength(2);
    expect(byId(wrapper, 'blossom-browser-refresh').attributes('data-loading')).toBe('false');

    // Polling has stopped.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.status).toHaveBeenCalledTimes(2);
  });

  it('forces a refresh from the refresh button, once at a time', async () => {
    vi.useFakeTimers();
    const wrapper = await mountModal();
    mocks.refresh.mockResolvedValue(true);
    mocks.status.mockResolvedValue({ isDiscoveryInProgress: true });

    await byId(wrapper, 'blossom-browser-refresh').trigger('click');
    await flushPromises();
    await byId(wrapper, 'blossom-browser-refresh').trigger('click');
    await flushPromises();

    expect(mocks.refresh.mock.calls).toEqual([[false], [true]]);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it('stops following a refresh when it is closed while the request is out', async () => {
    vi.useFakeTimers();
    let answer: (value: boolean) => void = () => undefined;
    mocks.refresh.mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    const wrapper = await mountModal();
    await wrapper.setProps({ modelValue: false });
    answer(true);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.status).not.toHaveBeenCalled();
  });

  it('pages a long list', async () => {
    mocks.list.mockResolvedValue(Array.from({ length: 12 }, (_, i) => entry(`s${i}.example`)));
    const wrapper = await mountModal();
    expect(rows(wrapper)).toHaveLength(10);

    await wrapper.find('.next').trigger('click');
    expect(rows(wrapper)).toHaveLength(2);

    // A search starts again from the first page.
    await wrapper.find('input').setValue('example');
    expect(rows(wrapper)).toHaveLength(10);
  });

  it('shows no paging for a short list', async () => {
    const wrapper = await mountModal();
    expect(wrapper.find('.paging').exists()).toBe(false);
  });
});
