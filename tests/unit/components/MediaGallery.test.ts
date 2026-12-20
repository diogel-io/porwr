import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';

import type { BlossomBlob } from '@/services/blossom-blobs';
import type { BlossomListResult } from '@/services/blossom-list-service';

/** The Media page's gallery: view-only thumbnails, 12 to a page, newest first (porwr#483). */

const mocks = vi.hoisted(() => ({ listBlossomBlobs: vi.fn() }));

vi.mock('@/services/blossom-list-service', () => ({ listBlossomBlobs: mocks.listBlossomBlobs }));

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}));

import MediaGallery from '@/components/dashboard/MediaGallery.vue';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const SERVER = 'https://blossom.example.com';
const OTHER_SERVER = 'https://media.example.org';

const hash = (n: number) => n.toString(16).padStart(64, '0');
/** Image `n`, uploaded `n` seconds after a fixed time, so a higher `n` is newer. */
const image = (n: number, type = 'image/png'): BlossomBlob => ({
  sha256: hash(n),
  type,
  size: 188_416,
  uploaded: 1_765_500_000 + n,
});
const images = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => image(from + i));

const page = (blobs: BlossomBlob[], nextCursor?: string): BlossomListResult => ({
  ok: true,
  page: { blobs, ...(nextCursor ? { nextCursor } : {}) },
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const stubs = {
  RemoteImage: {
    name: 'RemoteImage',
    props: ['src', 'alt', 'variant'],
    template: '<img :src="src" :alt="alt" :data-variant="variant" />',
  },
  'q-btn': {
    props: ['label', 'disable', 'loading'],
    emits: ['click'],
    template: '<button :disabled="disable" @click="$emit(\'click\')">{{ label }}</button>',
  },
  // Stands in for vue-i18n's global <i18n-t>: shows the keypath, then the server and link slots.
  'i18n-t': {
    props: ['keypath', 'tag'],
    template: '<span>{{ keypath }} <slot name="server" /> <slot name="link" /></span>',
  },
};

const mountGallery = async (props: { pubkey?: string; server?: string } = {}) => {
  const wrapper = mount(MediaGallery, {
    props: { pubkey: ALICE, server: SERVER, ...props },
    global: { stubs },
  });
  await flushPromises();
  return wrapper;
};

type Wrapper = Awaited<ReturnType<typeof mountGallery>>;

const items = (wrapper: Wrapper) => wrapper.findAll('[data-testid="media-gallery-item"] img');
const sources = (wrapper: Wrapper) => items(wrapper).map((img) => img.attributes('src'));
const status = (wrapper: Wrapper) => wrapper.find('[data-testid="media-gallery-status"]').text();
const specLink = (wrapper: Wrapper) => wrapper.find('[data-testid="media-gallery-bud12"]');
const next = (wrapper: Wrapper) => wrapper.find('[data-testid="media-gallery-next"]');
const previous = (wrapper: Wrapper) => wrapper.find('[data-testid="media-gallery-previous"]');

enableAutoUnmount(afterEach);

beforeEach(() => {
  mocks.listBlossomBlobs.mockReset();
  mocks.listBlossomBlobs.mockResolvedValue(page([]));
});

describe('MediaGallery', () => {
  it('asks for the account on the saved server', async () => {
    await mountGallery();

    expect(mocks.listBlossomBlobs).toHaveBeenCalledWith({ server: SERVER, pubkey: ALICE });
  });

  it('shows images only, newest first, from the configured server', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(
      page([image(1), image(2, 'video/mp4'), image(3, 'image/jpeg'), image(4, 'text/plain')]),
    );

    const wrapper = await mountGallery();

    expect(sources(wrapper)).toEqual([`${SERVER}/${hash(3)}`, `${SERVER}/${hash(1)}`]);
  });

  it('pages 12 at a time, forward and back, and says which page is shown', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page(images(1, 13)));
    const wrapper = await mountGallery();

    expect(items(wrapper)).toHaveLength(12);
    expect(sources(wrapper)[0]).toBe(`${SERVER}/${hash(13)}`);
    expect(status(wrapper)).toBe('mediaManagement.gallery.page {"page":1}');
    expect(previous(wrapper).attributes('disabled')).toBeDefined();
    expect(next(wrapper).attributes('disabled')).toBeUndefined();

    await next(wrapper).trigger('click');
    await flushPromises();

    expect(sources(wrapper)).toEqual([`${SERVER}/${hash(1)}`]);
    expect(status(wrapper)).toBe('mediaManagement.gallery.page {"page":2}');
    expect(next(wrapper).attributes('disabled')).toBeDefined();

    await previous(wrapper).trigger('click');
    await flushPromises();

    expect(items(wrapper)).toHaveLength(12);
    expect(status(wrapper)).toBe('mediaManagement.gallery.page {"page":1}');
  });

  it('offers no next page when everything fits on one', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page(images(1, 12)));

    const wrapper = await mountGallery();

    expect(next(wrapper).attributes('disabled')).toBeDefined();
  });

  it('reads further server pages only as far as the page shown needs', async () => {
    mocks.listBlossomBlobs
      .mockResolvedValueOnce(page(images(100, 5), hash(100)))
      .mockResolvedValueOnce(page(images(50, 10), hash(50)))
      .mockResolvedValueOnce(page(images(1, 10), hash(1)))
      .mockResolvedValueOnce(page([]));

    const wrapper = await mountGallery();

    // 13 images are enough to fill page 1 and know a page 2 exists.
    expect(mocks.listBlossomBlobs).toHaveBeenCalledTimes(2);
    expect(mocks.listBlossomBlobs).toHaveBeenLastCalledWith({
      server: SERVER,
      pubkey: ALICE,
      cursor: hash(100),
    });
    expect(items(wrapper)).toHaveLength(12);

    await next(wrapper).trigger('click');
    await flushPromises();

    expect(mocks.listBlossomBlobs).toHaveBeenCalledTimes(3);
    expect(mocks.listBlossomBlobs).toHaveBeenLastCalledWith({
      server: SERVER,
      pubkey: ALICE,
      cursor: hash(50),
    });
    expect(items(wrapper)).toHaveLength(12);
  });

  it('stops asking when a server ignores the cursor and repeats itself', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page(images(1, 3), hash(1)));

    const wrapper = await mountGallery();

    expect(mocks.listBlossomBlobs).toHaveBeenCalledTimes(2);
    expect(items(wrapper)).toHaveLength(3);
    expect(next(wrapper).attributes('disabled')).toBeDefined();
  });

  it('shows an empty state for an account with no images', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page([image(1, 'video/mp4')]));

    const wrapper = await mountGallery();

    expect(items(wrapper)).toHaveLength(0);
    expect(status(wrapper)).toBe('mediaManagement.gallery.empty');
    expect(next(wrapper).exists()).toBe(false);
  });

  it('announces loading in a status region that is there from the start', async () => {
    mocks.listBlossomBlobs.mockReturnValue(new Promise(() => {}));
    const wrapper = mount(MediaGallery, {
      props: { pubkey: ALICE, server: SERVER },
      global: { stubs },
    });

    const region = wrapper.find('[data-testid="media-gallery-status"]');
    expect(region.attributes('role')).toBe('status');
    await flushPromises();

    expect(status(wrapper)).toBe('mediaManagement.gallery.loading');
  });

  it.each(['unreachable', 'refused', 'needs_local_key', 'not_https', 'failed'])(
    'says %s in its own words, naming the server, with no link',
    async (code) => {
      mocks.listBlossomBlobs.mockResolvedValue({ ok: false, code });

      const wrapper = await mountGallery();

      expect(status(wrapper)).toBe(
        `mediaManagement.gallery.errors.${code} {"server":"blossom.example.com"}`,
      );
      expect(specLink(wrapper).exists()).toBe(false);
      expect(items(wrapper)).toHaveLength(0);
    },
  );

  describe('a server with no list (porwr#498)', () => {
    it('names the server and BUD-12, and links to the spec in a new tab', async () => {
      mocks.listBlossomBlobs.mockResolvedValue({ ok: false, code: 'unsupported' });

      const wrapper = await mountGallery();

      expect(status(wrapper)).toBe(
        'mediaManagement.gallery.errors.unsupported blossom.example.com mediaManagement.gallery.errors.unsupportedLink',
      );
      const link = specLink(wrapper);
      expect(link.attributes('href')).toBe(
        'https://github.com/hzrd149/blossom/blob/master/buds/12.md',
      );
      expect(link.attributes('target')).toBe('_blank');
      expect(link.attributes('rel')).toBe('noopener noreferrer');
      expect(items(wrapper)).toHaveLength(0);
    });

    it('keeps the status region and the error colour', async () => {
      mocks.listBlossomBlobs.mockResolvedValue({ ok: false, code: 'unsupported' });

      const wrapper = await mountGallery();

      const region = wrapper.find('[data-testid="media-gallery-status"]');
      expect(region.attributes('role')).toBe('status');
      expect(region.attributes('aria-live')).toBe('polite');
      expect(region.classes()).toContain('text-negative');
      expect(region.element.contains(specLink(wrapper).element)).toBe(true);
    });

    it('says which page is shown first when a later server page has no list', async () => {
      mocks.listBlossomBlobs
        .mockResolvedValueOnce(page(images(1, 5), hash(1)))
        .mockResolvedValueOnce({ ok: false, code: 'unsupported' });

      const wrapper = await mountGallery();

      expect(items(wrapper)).toHaveLength(5);
      expect(status(wrapper)).toMatch(
        /^mediaManagement\.gallery\.page \{"page":1\}\s+mediaManagement\.gallery\.errors\.unsupported blossom\.example\.com/,
      );
      expect(specLink(wrapper).exists()).toBe(true);
    });

    it('shows no link while the list is still loading', async () => {
      const pending = deferred<BlossomListResult>();
      mocks.listBlossomBlobs.mockReturnValue(pending.promise);

      const wrapper = await mountGallery();

      expect(status(wrapper)).toBe('mediaManagement.gallery.loading');
      expect(specLink(wrapper).exists()).toBe(false);
    });
  });

  it('keeps the images it has when a later server page fails, and says why no more follow', async () => {
    mocks.listBlossomBlobs
      .mockResolvedValueOnce(page(images(1, 5), hash(1)))
      .mockResolvedValueOnce({ ok: false, code: 'unreachable' });

    const wrapper = await mountGallery();

    expect(items(wrapper)).toHaveLength(5);
    expect(status(wrapper)).toContain('mediaManagement.gallery.page');
    expect(status(wrapper)).toContain('mediaManagement.gallery.errors.unreachable');
    expect(next(wrapper).attributes('disabled')).toBeDefined();
  });

  it('describes each thumbnail in text', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page([image(1, 'image/svg+xml')]));

    const wrapper = await mountGallery();

    const alt = items(wrapper)[0]!.attributes('alt') ?? '';
    expect(alt).toContain('mediaManagement.gallery.alt');
    expect(alt).toContain('"type":"SVG"');
    expect(alt).toContain('"size":"184 KB"');
    expect(alt).toContain('2025');
  });

  it('offers no action on a thumbnail', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page(images(1, 3)));

    const wrapper = await mountGallery();

    const grid = wrapper.find('[data-testid="media-gallery-grid"]');
    expect(grid.element.tagName).toBe('UL');
    expect(grid.findAll('a')).toHaveLength(0);
    expect(grid.findAll('button')).toHaveLength(0);
    for (const img of items(wrapper)) {
      expect(img.attributes('data-variant')).toBe('banner');
      expect(img.attributes('tabindex')).toBeUndefined();
    }
  });

  describe('reloading', () => {
    it('clears the old server images at once when the saved server changes', async () => {
      mocks.listBlossomBlobs.mockResolvedValueOnce(page(images(1, 3)));
      const wrapper = await mountGallery();
      expect(items(wrapper)).toHaveLength(3);

      const later = deferred<BlossomListResult>();
      mocks.listBlossomBlobs.mockReturnValueOnce(later.promise);
      await wrapper.setProps({ server: OTHER_SERVER });

      expect(items(wrapper)).toHaveLength(0);
      expect(status(wrapper)).toBe('mediaManagement.gallery.loading');
      expect(mocks.listBlossomBlobs).toHaveBeenLastCalledWith({
        server: OTHER_SERVER,
        pubkey: ALICE,
      });

      later.resolve(page([image(9)]));
      await flushPromises();

      expect(sources(wrapper)).toEqual([`${OTHER_SERVER}/${hash(9)}`]);
    });

    it('clears the old account images when another account is chosen', async () => {
      mocks.listBlossomBlobs.mockResolvedValueOnce(page(images(1, 13)));
      const wrapper = await mountGallery();
      await next(wrapper).trigger('click');
      await flushPromises();

      mocks.listBlossomBlobs.mockResolvedValueOnce(page([image(20)]));
      await wrapper.setProps({ pubkey: BOB });
      await flushPromises();

      expect(mocks.listBlossomBlobs).toHaveBeenLastCalledWith({ server: SERVER, pubkey: BOB });
      expect(sources(wrapper)).toEqual([`${SERVER}/${hash(20)}`]);
      expect(status(wrapper)).toBe('mediaManagement.gallery.page {"page":1}');
    });

    it('drops an answer that arrives after another account was chosen', async () => {
      const alice = deferred<BlossomListResult>();
      mocks.listBlossomBlobs.mockReturnValueOnce(alice.promise);
      const wrapper = await mountGallery();

      mocks.listBlossomBlobs.mockResolvedValueOnce(page([image(20)]));
      await wrapper.setProps({ pubkey: BOB });
      await flushPromises();
      alice.resolve(page(images(1, 5)));
      await flushPromises();

      expect(sources(wrapper)).toEqual([`${SERVER}/${hash(20)}`]);
    });
  });
});

describe('MediaGallery heading (porwr#495)', () => {
  it('heads the card with the title string and shows no hint under it', async () => {
    const wrapper = await mountGallery();

    expect(wrapper.find('h2').text()).toBe('mediaManagement.gallery.title');
    expect(wrapper.find('[data-testid="media-gallery-caption"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('mediaManagement.gallery.caption');
  });

  it('names the thumbnail list with the heading string', async () => {
    mocks.listBlossomBlobs.mockResolvedValue(page(images(1, 3)));

    const wrapper = await mountGallery();

    expect(wrapper.find('[data-testid="media-gallery-grid"]').attributes('aria-label')).toBe(
      'mediaManagement.gallery.title',
    );
  });
});
