<script lang="ts" setup>
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';

import useVaultStore from '@/stores/vault-store';

defineOptions({ name: 'SidebarVaultStatusError' });

/**
 * S21: the panel could not tell whether there is a vault (#485).
 *
 * The vault database read failed or timed out. Set-up (S17) is not shown, because it would offer to
 * create or restore a vault over one that may well be there. **Try again** reads it again; the
 * panel then re-renders to whichever state the answer calls for. There is no navigation here.
 */
const { t } = useI18n();
const vaultStore = useVaultStore();

const checking = ref(false);
const heading = ref<HTMLElement | null>(null);

async function onRetry(): Promise<void> {
  if (checking.value) return;
  checking.value = true;
  try {
    await vaultStore.checkVaultStatus();
  } finally {
    checking.value = false;
  }
}

onMounted(() => heading.value?.focus());
</script>

<template>
  <section class="sidebar-vault-status-error" role="alert">
    <q-icon name="error_outline" size="2.5em" color="grey-6" aria-hidden="true" />
    <h2 ref="heading" class="sidebar-vault-status-error__title" tabindex="-1">
      {{ t('vault.statusUnknown.title') }}
    </h2>
    <p class="sidebar-vault-status-error__body">{{ t('vault.statusUnknown.panelBody') }}</p>
    <q-btn
      no-caps
      class="diogel-btn-primary sidebar-vault-status-error__retry"
      data-testid="sidebar-vault-status-retry"
      :loading="checking"
      :disable="checking"
      :label="t('vault.statusUnknown.action')"
      @click="onRetry"
    />
  </section>
</template>

<style scoped>
/* The column inset belongs to the page, once. See SidebarHome. */
.sidebar-vault-status-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
  min-width: 0;
}

.sidebar-vault-status-error__title {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
}

.sidebar-vault-status-error__title:focus {
  outline: none;
}

.sidebar-vault-status-error__title:focus-visible {
  outline: 2px solid var(--q-primary);
  outline-offset: 2px;
}

.sidebar-vault-status-error__body {
  margin: 0;
  color: var(--text-muted, #888);
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}

.sidebar-vault-status-error__retry {
  min-height: 36px;
}
</style>
