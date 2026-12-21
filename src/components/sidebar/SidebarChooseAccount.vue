<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';

import useAccountStore from '@/stores/account-store';
import type { AccountSummary } from '@/types/accounts';

defineOptions({ name: 'SidebarChooseAccount' });

/**
 * The vault was read and holds accounts, but none is active (#502).
 *
 * A restore leaves it so, because a backup holds the accounts and not which one was active. Porwr
 * does not choose one for the user: the active account is the identity a new site binds to, and the
 * panel must not show an account nobody selected. So it lists them and asks. Choosing one here is
 * the same as choosing it from the header's account switcher, and the panel then shows it.
 */
const { t } = useI18n();
const accountStore = useAccountStore();

const accounts = computed<AccountSummary[]>(() => Array.from(accountStore.storedKeys));

const choosing = ref(false);
const heading = ref<HTMLElement | null>(null);

async function choose(alias: string): Promise<void> {
  if (choosing.value) return;
  choosing.value = true;
  try {
    await accountStore.setActiveKey(alias);
  } finally {
    choosing.value = false;
  }
}

onMounted(() => heading.value?.focus());
</script>

<template>
  <section class="sidebar-choose-account" data-testid="sidebar-choose-account">
    <q-icon name="account_circle" size="2.5em" color="grey-6" aria-hidden="true" />
    <h2 ref="heading" class="sidebar-choose-account__title" tabindex="-1">
      {{ t('sidebar.chooseAccount.title') }}
    </h2>
    <p class="sidebar-choose-account__body">{{ t('sidebar.chooseAccount.body') }}</p>

    <ul class="sidebar-choose-account__list" :aria-label="t('sidebar.chooseAccount.listLabel')">
      <li v-for="account in accounts" :key="account.id">
        <q-btn
          no-caps
          outline
          class="sidebar-choose-account__option"
          :disable="choosing"
          :label="account.alias"
          @click="choose(account.alias)"
        />
      </li>
    </ul>

    <p class="sidebar-choose-account__scope">{{ t('sidebar.accountSwitcher.scope') }}</p>
  </section>
</template>

<style scoped>
/* The column inset belongs to the page, once. See SidebarHome. */
.sidebar-choose-account {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
  min-width: 0;
}

.sidebar-choose-account__title {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
}

.sidebar-choose-account__title:focus {
  outline: none;
}

.sidebar-choose-account__title:focus-visible {
  outline: 2px solid var(--q-primary);
  outline-offset: 2px;
}

.sidebar-choose-account__body,
.sidebar-choose-account__scope {
  margin: 0;
  color: var(--text-muted, #888);
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}

.sidebar-choose-account__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  margin: 0;
  padding: 0;
  list-style: none;
}

/* An alias can be long, and must wrap rather than push the panel sideways. */
.sidebar-choose-account__option {
  width: 100%;
  min-height: 36px;
  overflow-wrap: anywhere;
}
</style>
