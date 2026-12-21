<script lang="ts" setup>
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';

import useAccountStore from '@/stores/account-store';

defineOptions({ name: 'AccountsReadError' });

/**
 * The vault is unlocked, but its accounts could not be read (#504).
 *
 * Shown in place of an account list or "no accounts", neither of which would be true: nothing is
 * known about what the vault holds. **Try again** reads it again, and the surface then shows
 * whatever the answer calls for. Modelled on S21, the panel's "couldn't check for your vault"
 * (`SidebarVaultStatusError`, #485).
 */
const props = defineProps<{
  /** Where it is shown, which decides what else the user can do: reopen the panel, or reload. */
  surface: 'panel' | 'tab';
}>();

const { t } = useI18n();
const accountStore = useAccountStore();

const reading = ref(false);
const heading = ref<HTMLElement | null>(null);

async function onRetry(): Promise<void> {
  if (reading.value) return;
  reading.value = true;
  try {
    await accountStore.getKeys();
  } finally {
    reading.value = false;
  }
}

onMounted(() => heading.value?.focus());
</script>

<template>
  <section class="accounts-read-error" role="alert" data-testid="accounts-read-error">
    <q-icon name="error_outline" size="2.5em" color="grey-6" aria-hidden="true" />
    <h2 ref="heading" class="accounts-read-error__title" tabindex="-1">
      {{ t('account.readFailed.title') }}
    </h2>
    <p class="accounts-read-error__body">
      {{
        props.surface === 'panel'
          ? t('account.readFailed.panelBody')
          : t('account.readFailed.tabBody')
      }}
    </p>
    <q-btn
      no-caps
      class="diogel-btn-primary accounts-read-error__retry"
      data-testid="accounts-read-error-retry"
      :loading="reading"
      :disable="reading"
      :label="t('account.readFailed.action')"
      @click="onRetry"
    />
  </section>
</template>

<style scoped>
.accounts-read-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
  min-width: 0;
}

.accounts-read-error__title {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
}

.accounts-read-error__title:focus {
  outline: none;
}

.accounts-read-error__title:focus-visible {
  outline: 2px solid var(--q-primary);
  outline-offset: 2px;
}

.accounts-read-error__body {
  margin: 0;
  color: var(--text-muted, #888);
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}

.accounts-read-error__retry {
  min-height: 36px;
}
</style>
