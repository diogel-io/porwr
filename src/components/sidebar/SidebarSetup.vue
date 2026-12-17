<script lang="ts" setup>
import { nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import SidebarCreateVault from '@/components/sidebar/SidebarCreateVault.vue';
import SidebarRestoreVault from '@/components/sidebar/SidebarRestoreVault.vue';

defineOptions({ name: 'SidebarSetup' });

const { t } = useI18n();

/**
 * S17: no vault yet. Offers the two ways in: a new vault (S19) or one restored from a backup (S20).
 *
 * Creation used to open a full tab, which the specification required until 2026-08-22 and which put
 * a browser window in the middle of first-run onboarding. It then moved into this screen, as two
 * password fields with no other action, because a click in front of the form was reported as
 * clunky (#198). That assumed every install was a new user. Someone moving to a new machine with a
 * backup had to create a throwaway vault and restore over it from the Keys page, so the choice is
 * now asked first, at the cost of one click for a new user (#482).
 *
 * The steps are branches of this component, not routes, so the panel keeps its single route and
 * the surface boundary holds. There is no navigation here and there must not be: the panel
 * re-renders from vault state once a vault exists.
 */
type Step = 'choice' | 'new' | 'restore';

const step = ref<Step>('choice');
const root = ref<HTMLElement | null>(null);

// Each step replaces the whole screen, so focus would otherwise be left on a button that no longer
// exists. Moving it to the new heading tells a screen reader where it is.
watch(step, async () => {
  await nextTick();
  root.value?.querySelector<HTMLElement>('[data-step-heading]')?.focus();
});
</script>

<template>
  <section ref="root" class="sidebar-setup" :aria-label="t('sidebar.setup.ariaLabel')">
    <q-icon class="sidebar-setup__icon" color="grey-5" name="lock_open" size="2.5em" />

    <template v-if="step === 'choice'">
      <h2 class="sidebar-setup__title" tabindex="-1" data-step-heading>
        {{ t('sidebar.setup.title') }}
      </h2>
      <p class="sidebar-setup__body">{{ t('sidebar.setup.body') }}</p>

      <div class="sidebar-setup__actions sidebar-setup__choices">
        <q-btn
          no-caps
          class="diogel-btn-primary"
          data-testid="sidebar-setup-new"
          :label="t('sidebar.setup.new')"
          :aria-label="t('sidebar.setup.newAriaLabel')"
          @click="step = 'new'"
        />
        <q-btn
          no-caps
          outline
          data-testid="sidebar-setup-restore"
          :label="t('sidebar.setup.restore')"
          :aria-label="t('sidebar.setup.restoreAriaLabel')"
          @click="step = 'restore'"
        />
      </div>
    </template>

    <SidebarCreateVault v-else-if="step === 'new'" @back="step = 'choice'" />

    <SidebarRestoreVault v-else @back="step = 'choice'" />
  </section>
</template>

<style scoped>
/*
 * The two step components share this screen's look, so its classes reach into them. They are only
 * ever rendered here.
 */
.sidebar-setup {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 12px;
}

.sidebar-setup :deep(.sidebar-setup__title) {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 600;
}

.sidebar-setup :deep(.sidebar-setup__title:focus) {
  outline: none;
}

.sidebar-setup :deep(.sidebar-setup__title:focus-visible) {
  outline: 2px solid var(--q-primary);
  outline-offset: 2px;
}

.sidebar-setup :deep(.sidebar-setup__body) {
  margin: 0;
  font-size: 0.85rem;
  opacity: 0.75;
}

.sidebar-setup :deep(.sidebar-setup__field) {
  width: 100%;
}

.sidebar-setup :deep(.sidebar-setup__error) {
  font-size: 0.85rem;
  color: var(--q-negative);
}

.sidebar-setup :deep(.sidebar-setup__actions) {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}

/* The two choices are equal, so neither sits at the trailing edge as a form's submit would. */
.sidebar-setup .sidebar-setup__choices {
  justify-content: center;
}

/* NFR-7: a target small enough to miss is a target that fails the requirement. */
.sidebar-setup :deep(.sidebar-setup__actions .q-btn) {
  min-height: 36px;
}
</style>
