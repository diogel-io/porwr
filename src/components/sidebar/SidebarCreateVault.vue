<script lang="ts" setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

import { useVault } from '@/composables/useVault';
import { MIN_PASSWORD_LENGTH } from '@/types/accounts';

defineOptions({ name: 'SidebarCreateVault' });

const emit = defineEmits<{ back: [] }>();

const { t } = useI18n();
const { password, confirmPassword, loading, loginError, handleCreate } = useVault();

/**
 * S19: create a new vault, reached from **New** on S17 (#482).
 *
 * This is the form S17 used to hold itself (#198), moved behind the choice of new or restore and
 * otherwise unchanged: the same two fields, the same gate, the same `handleCreate`.
 *
 * There is no navigation here and there must not be. `handleCreate` returns early on a panel route,
 * so the panel re-renders from vault state once the vault exists and lands on S16, the prompt to
 * add a key. Key creation and import stay full-tab: they involve seed phrases and their backup,
 * which a 320px ephemeral column is the wrong place to display.
 */
const tooShort = computed(
  () => password.value.length > 0 && password.value.length < MIN_PASSWORD_LENGTH,
);
const mismatched = computed(
  () => confirmPassword.value.length > 0 && confirmPassword.value !== password.value,
);
const submittable = computed(
  () =>
    password.value.length >= MIN_PASSWORD_LENGTH &&
    confirmPassword.value === password.value &&
    !loading.value,
);
</script>

<template>
  <div class="sidebar-create-vault">
    <h2 class="sidebar-setup__title" tabindex="-1" data-step-heading>
      {{ t('sidebar.createVault.title') }}
    </h2>
    <p class="sidebar-setup__warning">{{ t('sidebar.createVault.warning') }}</p>

    <q-input
      v-model="password"
      class="sidebar-setup__field"
      dense
      filled
      :error="tooShort"
      :error-message="t('sidebar.createVault.minimum', { min: MIN_PASSWORD_LENGTH })"
      :label="t('sidebar.createVault.password')"
      type="password"
    />
    <q-input
      v-model="confirmPassword"
      class="sidebar-setup__field"
      dense
      filled
      :error="mismatched"
      :error-message="t('sidebar.createVault.mismatch')"
      :label="t('sidebar.createVault.confirmPassword')"
      type="password"
      @keyup.enter="submittable && handleCreate()"
    />

    <div v-if="loginError" class="sidebar-setup__error">{{ loginError }}</div>

    <div class="sidebar-setup__actions">
      <q-btn
        flat
        no-caps
        data-testid="sidebar-create-back"
        :label="t('sidebar.setup.back')"
        :disable="loading"
        @click="emit('back')"
      />
      <q-btn
        no-caps
        class="diogel-btn-primary"
        data-testid="sidebar-create-submit"
        :label="t('sidebar.createVault.action')"
        :disable="!submittable"
        :loading="loading"
        @click="handleCreate"
      />
    </div>
  </div>
</template>

<style scoped>
.sidebar-create-vault {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
</style>
