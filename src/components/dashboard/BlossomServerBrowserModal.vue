<script lang="ts" setup>
/**
 * Lists known Blossom servers so the user can pick one without knowing its address (porwr#497).
 *
 * Opening the modal reads the catalogue and, when it is stale, asks the fallback relays for
 * published server lists. No Blossom server is contacted until the user opens one: that asks the
 * background to probe that server alone. Choosing a server only hands its address to the page.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  getBlossomDiscoveryStatus,
  listBlossomServerCatalog,
  probeBlossomServerCapabilities,
  refreshBlossomServerCatalog,
} from '@/services/blossom-server-browser-service';
import { BLOSSOM_BUDS } from '@/services/blossom-server-probe';
import { filterBlossomServers } from '@/utils/blossom-server-filters';
import type {
  BlossomBud,
  BlossomCapabilityState,
  BlossomProbeResult,
  BlossomServerCatalogEntry,
} from '@/types/blossom-server';

const { t } = useI18n();

const props = defineProps<{
  modelValue: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'select', server: string): void;
}>();

const POLL_INTERVAL_MS = 2_000;

const BUD_LABEL_KEYS: Readonly<Record<BlossomBud, string>> = {
  'BUD-02': 'mediaManagement.browser.buds.bud02',
  'BUD-04': 'mediaManagement.browser.buds.bud04',
  'BUD-05': 'mediaManagement.browser.buds.bud05',
  'BUD-06': 'mediaManagement.browser.buds.bud06',
  'BUD-09': 'mediaManagement.browser.buds.bud09',
  'BUD-12': 'mediaManagement.browser.buds.bud12',
  'BUD-13': 'mediaManagement.browser.buds.bud13',
};

type ProbeView = { status: 'checking' } | { status: 'done'; result: BlossomProbeResult };

const servers = ref<BlossomServerCatalogEntry[]>([]);
const loading = ref(false);
const refreshing = ref(false);
const searchText = ref('');
const expandedUrl = ref<string | null>(null);
const probes = ref<Record<string, ProbeView>>({});

const pageSize = ref(10);
const currentPage = ref(1);
const pageSizeOptions = [10, 20, 50];

let pollTimer: number | null = null;

const filteredServers = computed(() => filterBlossomServers(servers.value, searchText.value));
const totalPages = computed(() =>
  Math.max(1, Math.ceil(filteredServers.value.length / pageSize.value)),
);
const pagedServers = computed(() => {
  const start = (currentPage.value - 1) * pageSize.value;
  return filteredServers.value.slice(start, start + pageSize.value);
});

watch([searchText, pageSize], () => {
  currentPage.value = 1;
});

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function poll(): Promise<void> {
  const status = await getBlossomDiscoveryStatus();
  servers.value = await listBlossomServerCatalog();
  if (!status?.isDiscoveryInProgress) {
    refreshing.value = false;
    stopPolling();
  }
}

function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
}

async function refresh(force: boolean): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  const underWay = await refreshBlossomServerCatalog(force);
  // Closed while the request was out.
  if (!props.modelValue) {
    refreshing.value = false;
    return;
  }
  if (underWay) {
    startPolling();
  } else {
    refreshing.value = false;
  }
}

async function open(): Promise<void> {
  loading.value = true;
  try {
    servers.value = await listBlossomServerCatalog();
  } finally {
    loading.value = false;
  }
  await refresh(false);
}

function reset(): void {
  stopPolling();
  refreshing.value = false;
  expandedUrl.value = null;
}

onMounted(() => {
  if (props.modelValue) void open();
});

onBeforeUnmount(stopPolling);

watch(
  () => props.modelValue,
  (shown) => {
    if (shown) void open();
    else reset();
  },
);

async function probe(url: string): Promise<void> {
  const current = probes.value[url];
  if (current?.status === 'checking') return;
  // An answer is kept while the modal lives; a failed check is tried again.
  if (current?.status === 'done' && current.result.success) return;
  probes.value = { ...probes.value, [url]: { status: 'checking' } };
  const result = await probeBlossomServerCapabilities(url);
  probes.value = { ...probes.value, [url]: { status: 'done', result } };
}

function toggle(server: BlossomServerCatalogEntry): void {
  if (expandedUrl.value === server.url) {
    expandedUrl.value = null;
    return;
  }
  expandedUrl.value = server.url;
  void probe(server.url);
}

function budsIn(url: string, state: BlossomCapabilityState): BlossomBud[] {
  const view = probes.value[url];
  if (view?.status !== 'done' || !view.result.success) return [];
  const { capabilities } = view.result;
  return BLOSSOM_BUDS.filter((bud) => capabilities[bud] === state);
}

function probeFailed(url: string): boolean {
  const view = probes.value[url];
  return view?.status === 'done' && !view.result.success;
}

const budLabel = (bud: BlossomBud): string => t(BUD_LABEL_KEYS[bud]);

function close(): void {
  emit('update:modelValue', false);
}

function choose(server: BlossomServerCatalogEntry): void {
  emit('select', server.url);
  close();
}
</script>

<template>
  <q-dialog :model-value="props.modelValue" @update:model-value="emit('update:modelValue', $event)">
    <q-card
      style="min-width: 400px; max-height: 80vh"
      class="column no-wrap"
      data-testid="blossom-browser"
    >
      <q-card-section class="row items-center q-pb-none">
        <div class="text-h6">{{ t('mediaManagement.browser.title') }}</div>
        <q-space />
        <q-btn
          flat
          round
          dense
          icon="refresh"
          :loading="refreshing"
          :aria-label="t('mediaManagement.browser.refresh')"
          class="q-mr-sm"
          data-testid="blossom-browser-refresh"
          @click="refresh(true)"
        >
          <q-tooltip>{{ t('mediaManagement.browser.refresh') }}</q-tooltip>
        </q-btn>
        <q-btn
          flat
          round
          dense
          icon="close"
          :aria-label="t('mediaManagement.browser.close')"
          data-testid="blossom-browser-close"
          @click="close"
        />
      </q-card-section>

      <q-card-section class="q-pt-sm">
        <p class="text-caption q-mb-sm">{{ t('mediaManagement.browser.intro') }}</p>
        <q-input
          v-model="searchText"
          :label="t('mediaManagement.browser.searchPlaceholder')"
          dense
          outlined
          clearable
          data-testid="blossom-browser-search"
        >
          <template #append>
            <q-icon name="search" />
          </template>
        </q-input>
      </q-card-section>

      <q-card-section class="col scroll q-pt-none diogel-scrollbar">
        <div v-if="loading" class="flex justify-center q-my-md" role="status">
          <q-spinner color="primary" size="3em" />
          <div class="q-mt-sm full-width text-center">
            {{ t('mediaManagement.browser.loading') }}
          </div>
        </div>
        <div
          v-else-if="filteredServers.length === 0"
          class="text-center q-pa-lg text-grey"
          data-testid="blossom-browser-empty"
        >
          <q-icon name="cloud_off" size="4em" class="q-mb-md" />
          <div>{{ t('mediaManagement.browser.empty') }}</div>
        </div>
        <q-list v-else separator>
          <template v-for="server in pagedServers" :key="server.url">
            <q-item
              clickable
              :aria-expanded="expandedUrl === server.url"
              data-testid="blossom-browser-server"
              @click="toggle(server)"
            >
              <q-item-section avatar>
                <q-avatar size="32px" color="primary" text-color="white" icon="cloud" />
              </q-item-section>
              <q-item-section>
                <q-item-label>{{ server.hostname }}</q-item-label>
                <q-item-label caption lines="1">{{ server.url }}</q-item-label>
              </q-item-section>
              <q-item-section side>
                <div class="row items-center no-wrap q-gutter-xs">
                  <q-badge
                    :color="server.isSeed ? 'primary' : 'grey-7'"
                    :label="
                      server.isSeed
                        ? t('mediaManagement.browser.seed')
                        : t('mediaManagement.browser.discovered')
                    "
                  />
                  <q-icon :name="expandedUrl === server.url ? 'expand_less' : 'expand_more'" />
                </div>
              </q-item-section>
            </q-item>

            <div
              v-if="expandedUrl === server.url"
              class="q-px-md q-pb-md"
              data-testid="blossom-browser-detail"
            >
              <div role="status" aria-live="polite">
                <div
                  v-if="probes[server.url]?.status !== 'done'"
                  class="row items-center q-gutter-sm q-py-sm"
                  data-testid="blossom-browser-checking"
                >
                  <q-spinner color="primary" size="1.5em" />
                  <span>{{ t('mediaManagement.browser.checking') }}</span>
                </div>
                <div
                  v-else-if="probeFailed(server.url)"
                  class="q-py-sm"
                  data-testid="blossom-browser-could-not-check"
                >
                  {{ t('mediaManagement.browser.couldNotCheck') }}
                </div>
                <div v-else class="q-py-sm" data-testid="blossom-browser-capabilities">
                  <div v-if="budsIn(server.url, 'supported').length > 0" class="q-mb-xs">
                    <span class="text-weight-medium">
                      {{ t('mediaManagement.browser.supported') }}
                    </span>
                    <q-chip
                      v-for="bud in budsIn(server.url, 'supported')"
                      :key="bud"
                      dense
                      color="positive"
                      text-color="white"
                      icon="check"
                      data-testid="blossom-browser-supported"
                    >
                      {{ budLabel(bud) }}
                    </q-chip>
                  </div>
                  <div v-if="budsIn(server.url, 'unsupported').length > 0" class="q-mb-xs">
                    <span class="text-weight-medium">
                      {{ t('mediaManagement.browser.unsupported') }}
                    </span>
                    <q-chip
                      v-for="bud in budsIn(server.url, 'unsupported')"
                      :key="bud"
                      dense
                      icon="close"
                      data-testid="blossom-browser-unsupported"
                    >
                      {{ budLabel(bud) }}
                    </q-chip>
                  </div>
                  <div
                    v-if="budsIn(server.url, 'unknown').length > 0"
                    class="text-caption"
                    data-testid="blossom-browser-not-stated"
                  >
                    {{
                      t('mediaManagement.browser.notStated', {
                        buds: budsIn(server.url, 'unknown').map(budLabel).join(', '),
                      })
                    }}
                  </div>
                </div>
              </div>
              <q-btn
                class="diogel-btn-primary q-mt-sm"
                :label="t('mediaManagement.browser.use')"
                no-caps
                data-testid="blossom-browser-use"
                @click="choose(server)"
              />
            </div>
          </template>
        </q-list>
      </q-card-section>

      <q-card-actions
        v-if="!loading && filteredServers.length > pageSizeOptions[0]!"
        class="row items-center justify-between q-px-md q-pb-md"
      >
        <q-select
          v-model="pageSize"
          :options="pageSizeOptions"
          :label="t('mediaManagement.browser.resultsPerPage')"
          dense
          outlined
          options-dense
          style="width: 140px"
        />
        <q-pagination
          v-model="currentPage"
          :max="totalPages"
          :max-pages="5"
          boundary-numbers
          direction-links
          color="primary"
          dense
        />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>
