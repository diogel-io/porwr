<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import RemoteImage from '@/components/shared/RemoteImage.vue';
import { BLOSSOM_BUD12_URL } from '@/data/docs';
import {
  blobAddress,
  galleryImages,
  type BlossomBlob,
  type BlossomListErrorCode,
} from '@/services/blossom-blobs';
import { normalizeBlossomServer } from '@/services/blossom-server';
import { listBlossomBlobs } from '@/services/blossom-list-service';

/**
 * The images the account keeps on its Blossom server, 12 to a page, newest first (porwr#483).
 *
 * View only: a thumbnail has no link and no action. Each loads from the configured server through
 * `RemoteImage`, so "Load remote images" still holds it back (T32). The server's list is read a
 * page at a time, and only as far as the page the user is on needs.
 */

defineOptions({ name: 'MediaGallery' });

const props = defineProps<{
  /** The account whose images are shown. */
  pubkey: string;
  /** Its saved Blossom server, never the text being typed. */
  server: string;
}>();

const { t } = useI18n();

const GALLERY_PAGE_SIZE = 12;
/** The most server pages one move between gallery pages reads, for a list with few images. */
const MAX_FETCHES_PER_MOVE = 5;

const blobs = ref<BlossomBlob[]>([]);
const nextCursor = ref<string | undefined>();
const exhausted = ref(false);
const pageIndex = ref(0);
const state = ref<'loading' | 'ready' | 'error'>('loading');
const errorCode = ref<BlossomListErrorCode | null>(null);
const busy = ref(false);
/** Set once the gallery is in the DOM, so announcements are added to an existing region. */
const mounted = ref(false);

/** Bumped on every reload, so an answer for an earlier account or server is dropped. */
let generation = 0;

const images = computed(() => galleryImages(blobs.value));
const hostname = computed(() => normalizeBlossomServer(props.server).hostname ?? props.server);

const shown = computed(() =>
  images.value
    .slice(pageIndex.value * GALLERY_PAGE_SIZE, (pageIndex.value + 1) * GALLERY_PAGE_SIZE)
    .flatMap((blob) => {
      const src = blobAddress(props.server, blob.sha256);
      return src ? [{ blob, src, alt: altText(blob) }] : [];
    }),
);

const hasPrevious = computed(() => pageIndex.value > 0);
const hasNext = computed(
  () => images.value.length > (pageIndex.value + 1) * GALLERY_PAGE_SIZE || !exhausted.value,
);

const errorText = computed(() =>
  errorCode.value
    ? t(`mediaManagement.gallery.errors.${errorCode.value}`, { server: hostname.value })
    : '',
);

/**
 * True while the status line says the server has no list (porwr#498). That message carries a link
 * to BUD-12, so the template renders it instead of `statusText`.
 */
const showsUnsupported = computed(
  () =>
    mounted.value &&
    errorCode.value === 'unsupported' &&
    (state.value === 'error' || (state.value === 'ready' && images.value.length > 0)),
);

/** "Page N" ahead of the message when a later server page is the one that had no list. */
const unsupportedPrefix = computed(() =>
  state.value === 'ready' ? t('mediaManagement.gallery.page', { page: pageIndex.value + 1 }) : '',
);

const statusText = computed(() => {
  if (!mounted.value) return '';
  if (state.value === 'loading') return t('mediaManagement.gallery.loading');
  if (state.value === 'error') return errorText.value;
  if (images.value.length === 0) return t('mediaManagement.gallery.empty');
  // A later server page that failed leaves the images already read, and says why no more follow.
  return [t('mediaManagement.gallery.page', { page: pageIndex.value + 1 }), errorText.value]
    .filter(Boolean)
    .join(' ');
});

const dateFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

/** "PNG" for `image/png`, "SVG" for `image/svg+xml`. */
function typeLabel(type: string): string {
  const subtype = type.split('/')[1] ?? '';
  return (subtype.split('+')[0] ?? '').toUpperCase() || type;
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function altText(blob: BlossomBlob): string {
  return t('mediaManagement.gallery.alt', {
    date: dateFormat.format(new Date(blob.uploaded * 1000)),
    type: typeLabel(blob.type),
    size: sizeLabel(blob.size),
  });
}

/** Reads the next server page into the buffer. False once the answer is for an earlier load. */
async function fetchNext(load: number): Promise<boolean> {
  const result = await listBlossomBlobs({
    server: props.server,
    pubkey: props.pubkey,
    ...(nextCursor.value ? { cursor: nextCursor.value } : {}),
  });
  if (load !== generation) return false;

  if (!result.ok) {
    errorCode.value = result.code;
    exhausted.value = true;
    if (blobs.value.length === 0) state.value = 'error';
    return true;
  }

  const known = new Set(blobs.value.map((blob) => blob.sha256));
  const fresh = result.page.blobs.filter((blob) => !known.has(blob.sha256));
  blobs.value = [...blobs.value, ...fresh];
  nextCursor.value = result.page.nextCursor;
  // A server that ignores `cursor` answers with the same blobs again; that ends the list too.
  if (!result.page.nextCursor || fresh.length === 0) exhausted.value = true;
  return true;
}

/** Reads server pages until there are `count` images, the list ends, or the move's budget is spent. */
async function ensureImages(count: number, load: number): Promise<void> {
  for (let fetches = 0; fetches < MAX_FETCHES_PER_MOVE; fetches += 1) {
    if (images.value.length >= count || exhausted.value) return;
    if (!(await fetchNext(load))) return;
  }
}

async function reload(): Promise<void> {
  generation += 1;
  const load = generation;
  // What showed for the previous account or server goes before anything is asked for.
  blobs.value = [];
  nextCursor.value = undefined;
  exhausted.value = false;
  pageIndex.value = 0;
  errorCode.value = null;
  state.value = 'loading';
  busy.value = true;

  // One image past the page, so Next is offered only when there is something after it.
  await ensureImages(GALLERY_PAGE_SIZE + 1, load);
  if (load !== generation) return;
  if (state.value === 'loading') state.value = 'ready';
  busy.value = false;
}

async function showNext(): Promise<void> {
  if (busy.value || !hasNext.value) return;
  const load = generation;
  busy.value = true;
  await ensureImages((pageIndex.value + 2) * GALLERY_PAGE_SIZE + 1, load);
  if (load !== generation) return;
  busy.value = false;
  if (images.value.length > (pageIndex.value + 1) * GALLERY_PAGE_SIZE) pageIndex.value += 1;
}

function showPrevious(): void {
  if (busy.value || !hasPrevious.value) return;
  pageIndex.value -= 1;
}

watch(
  () => [props.pubkey, props.server] as const,
  () => void reload(),
);

onMounted(() => {
  mounted.value = true;
  void reload();
});
</script>

<template>
  <section class="media-gallery" data-testid="media-gallery">
    <h2 class="text-subtitle1 q-mt-none q-mb-md">{{ t('mediaManagement.gallery.title') }}</h2>

    <ul
      v-if="shown.length > 0"
      class="media-gallery__grid"
      :aria-label="t('mediaManagement.gallery.title')"
      data-testid="media-gallery-grid"
    >
      <li
        v-for="item in shown"
        :key="item.blob.sha256"
        class="media-gallery__item"
        data-testid="media-gallery-item"
      >
        <RemoteImage
          :src="item.src"
          :alt="item.alt"
          variant="banner"
          class="media-gallery__image"
          loading="lazy"
        />
      </li>
    </ul>

    <nav
      v-if="images.length > 0"
      class="media-gallery__pager row items-center q-gutter-sm q-mt-md"
      :aria-label="t('mediaManagement.gallery.pages')"
    >
      <q-btn
        flat
        no-caps
        icon="chevron_left"
        :label="t('mediaManagement.gallery.previous')"
        :disable="busy || !hasPrevious"
        data-testid="media-gallery-previous"
        @click="showPrevious"
      />
      <q-btn
        flat
        no-caps
        icon-right="chevron_right"
        :label="t('mediaManagement.gallery.next')"
        :disable="busy || !hasNext"
        :loading="busy && state === 'ready'"
        data-testid="media-gallery-next"
        @click="showNext"
      />
    </nav>
    <!-- In the DOM from the start, so screen readers announce each change of its text. -->
    <p
      class="media-gallery__status q-mt-sm q-mb-none"
      :class="{ 'text-negative': errorCode !== null }"
      role="status"
      aria-live="polite"
      data-testid="media-gallery-status"
    >
      <template v-if="showsUnsupported">
        {{ unsupportedPrefix }}
        <i18n-t keypath="mediaManagement.gallery.errors.unsupported" tag="span" scope="global">
          <template #server>{{ hostname }}</template>
          <template #link>
            <a
              :href="BLOSSOM_BUD12_URL"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="media-gallery-bud12"
              >{{ t('mediaManagement.gallery.errors.unsupportedLink') }}</a
            >
          </template>
        </i18n-t>
      </template>
      <template v-else>{{ statusText }}</template>
    </p>
  </section>
</template>

<style scoped>
.media-gallery__grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.media-gallery__item {
  aspect-ratio: 1;
  overflow: hidden;
  border-radius: 8px;
  background: rgba(127, 127, 127, 0.12);
}

.media-gallery__image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* The link to BUD-12 keeps the message's colour, and is underlined so it still reads as a link. */
.media-gallery__status a {
  color: inherit;
  text-decoration: underline;
}

@media (max-width: 1023px) {
  .media-gallery__grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 599px) {
  .media-gallery__grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
