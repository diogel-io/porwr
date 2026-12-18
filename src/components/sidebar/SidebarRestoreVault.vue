<script lang="ts" setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuasar } from 'quasar';

import { type VaultImportFailure, useVaultManagement } from '@/composables/useVaultManagement';
import useVaultStore from '@/stores/vault-store';

defineOptions({ name: 'SidebarRestoreVault' });

const emit = defineEmits<{ back: [] }>();

/**
 * S20: restore a vault from a backup file, reached from **Restore** on S17 (#482).
 *
 * The restore is the same `vault.import` the Keys > Restore vault page sends (#313): the background
 * proves the password opens the backup before it writes, then locks the vault. So a failure here
 * creates no vault, and success leaves a locked one, which the panel shows as S5, the unlock view.
 *
 * This screen warns less than the Keys page because there is nothing to replace. That only holds
 * while no vault exists, so the vault is checked again immediately before the restore is sent, and
 * the restore is sent without permission to replace a vault. If one has appeared meanwhile, or the
 * check cannot tell, nothing is imported: the background refuses to write over a vault, whatever
 * this screen last read (#485), and the panel re-renders to unlock it or to say the check failed.
 *
 * There is no navigation here, as with S19: the panel re-renders from vault state.
 */
const { t } = useI18n();
const $q = useQuasar();
const vaultStore = useVaultStore();
const { importVaultFromFile } = useVaultManagement();

const backupFile = ref<File | null>(null);
const password = ref('');
const showPassword = ref(false);
const restoring = ref(false);
const failure = ref<VaultImportFailure | null>(null);

const canRestore = computed(() => !!backupFile.value && !!password.value && !restoring.value);

async function onRestore(): Promise<void> {
  if (!canRestore.value || !backupFile.value) return;

  restoring.value = true;
  failure.value = null;
  try {
    await vaultStore.checkVaultStatus();
    if (vaultStore.vaultStatusUnknown || vaultStore.vaultExists) return;

    const result = await importVaultFromFile(backupFile.value, password.value);
    if (!result.success && result.reason === 'vaultExists') {
      // A vault was written after the check above; the background kept it. Say so here, because
      // the refresh below takes the panel on to unlocking it and this step goes with it.
      $q.notify({ type: 'warning', message: t('vault.alreadyExists'), timeout: 8000 });
      await vaultStore.checkVaultStatus();
      return;
    }
    if (!result.success) {
      failure.value = result.reason;
      return;
    }

    $q.notify({ type: 'positive', message: t('sidebar.restoreVault.success'), timeout: 8000 });
    await vaultStore.checkVaultStatus();
  } finally {
    password.value = '';
    restoring.value = false;
  }
}

onBeforeUnmount(() => {
  password.value = '';
});
</script>

<template>
  <div class="sidebar-restore-vault">
    <h2 class="sidebar-setup__title" tabindex="-1" data-step-heading>
      {{ t('sidebar.restoreVault.title') }}
    </h2>
    <p class="sidebar-setup__body">{{ t('sidebar.restoreVault.body') }}</p>

    <q-file
      v-model="backupFile"
      class="sidebar-setup__field"
      dense
      filled
      accept=".json"
      data-testid="sidebar-restore-file"
      :label="t('keyManagement.vaultRestore.fileLabel')"
      :hint="t('keyManagement.vaultRestore.fileHint')"
      :disable="restoring"
      @update:model-value="failure = null"
    >
      <template #prepend>
        <q-icon name="attach_file" />
      </template>
    </q-file>

    <q-input
      v-model="password"
      class="sidebar-setup__field"
      dense
      filled
      autocomplete="off"
      data-testid="sidebar-restore-password"
      :type="showPassword ? 'text' : 'password'"
      :label="t('keyManagement.vaultRestore.passwordLabel')"
      :disable="restoring"
      @update:model-value="failure = null"
      @keyup.enter="onRestore"
    >
      <template #append>
        <q-btn
          flat
          round
          dense
          type="button"
          :icon="showPassword ? 'visibility_off' : 'visibility'"
          :aria-label="
            showPassword
              ? t('sidebar.restoreVault.hidePassword')
              : t('sidebar.restoreVault.showPassword')
          "
          :aria-pressed="showPassword ? 'true' : 'false'"
          data-testid="sidebar-restore-toggle-password"
          @click="showPassword = !showPassword"
        />
      </template>
    </q-input>

    <div
      v-if="failure"
      class="sidebar-setup__error"
      role="alert"
      data-testid="sidebar-restore-error"
    >
      {{ t(`keyManagement.vaultRestore.errors.${failure}`) }}
      {{ t('sidebar.restoreVault.nothingCreated') }}
    </div>

    <div class="sidebar-setup__actions">
      <q-btn
        flat
        no-caps
        data-testid="sidebar-restore-back"
        :label="t('sidebar.setup.back')"
        :disable="restoring"
        @click="emit('back')"
      />
      <q-btn
        no-caps
        class="diogel-btn-primary"
        data-testid="sidebar-restore-submit"
        :label="
          restoring ? t('keyManagement.vaultRestore.checking') : t('sidebar.restoreVault.action')
        "
        :loading="restoring"
        :disable="!canRestore"
        @click="onRestore"
      />
    </div>
  </div>
</template>

<style scoped>
.sidebar-restore-vault {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
</style>
