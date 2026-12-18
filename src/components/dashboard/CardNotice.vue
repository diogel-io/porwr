<script lang="ts" setup>
import { computed, ref, useId } from 'vue';

/**
 * A small icon in the corner of a card whose text opens in a floating panel. The Keys pages use
 * the yellow `warning` tone for their key-safety warning (#298); Media Management uses the blue
 * `info` tone to explain the Blossom server list (porwr#489).
 *
 * The panel opens on hover and on keyboard focus, and Escape closes it. Quasar's QTooltip shows on
 * hover only, so focus drives it explicitly, as in `SidebarFooterLinks` (NFR-1, WCAG 1.4.13).
 *
 * The tooltip is only in the DOM while it shows, so screen readers get the same text from a hidden
 * description that is always present.
 */
const props = withDefaults(
  defineProps<{
    title: string;
    message: string;
    tone?: 'warning' | 'info';
    /** Overrides the tone's own icon. */
    icon?: string;
    /** The icon edge the panel lines up with; `right` keeps it on the page in a right-hand corner. */
    align?: 'left' | 'right';
  }>(),
  {
    tone: 'warning',
    align: 'left',
  },
);

const toneIcons = { warning: 'warning_amber', info: 'info' } as const;

const iconName = computed(() => props.icon ?? toneIcons[props.tone]);
/*
 * Quasar's `info` blue is too light for an icon on a white card (1.9:1, where WCAG 1.4.11 wants
 * 3:1), so the info icon takes `--card-notice-info`, which follows the theme. The panel is dark in
 * both themes and keeps `info` for its border and title.
 */
const buttonColor = computed(() => (props.tone === 'warning' ? 'warning' : undefined));
const anchor = computed(() => (props.align === 'right' ? 'bottom right' : 'bottom left'));
const self = computed(() => (props.align === 'right' ? 'top right' : 'top left'));

const descriptionId = `card-notice-${useId()}`;
const focused = ref(false);
</script>

<template>
  <q-btn
    :class="['card-notice', `card-notice--${props.tone}`]"
    :color="buttonColor"
    flat
    round
    dense
    :icon="iconName"
    :aria-label="title"
    :aria-describedby="descriptionId"
    @focus="focused = true"
    @blur="focused = false"
    @keydown.esc="focused = false"
  >
    <span :id="descriptionId" class="card-notice__description">{{ title }}. {{ message }}</span>
    <q-tooltip
      :class="['card-notice__panel', `card-notice__panel--${props.tone}`, 'bg-grey-10 text-white']"
      :anchor="anchor"
      :self="self"
      :offset="[0, 6]"
      max-width="360px"
      :model-value="focused ? true : null"
    >
      <p :class="['card-notice__title', `card-notice__title--${props.tone}`]">{{ title }}</p>
      <p class="card-notice__message">{{ message }}</p>
    </q-tooltip>
  </q-btn>
</template>

<style scoped>
/* Held open deliberately: a dense round q-btn shrinks to its icon, and WCAG 2.2 AA wants 24px (NFR-7). */
.card-notice {
  min-width: 36px;
  min-height: 36px;
}

.card-notice--info {
  color: var(--card-notice-info);
}

/* The global `*:focus-visible` rule squares every focused element; keep this one round. */
.card-notice:focus-visible {
  border-radius: 50%;
}

.card-notice__description {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

.card-notice__title {
  margin: 0 0 6px;
  font-size: 0.95rem;
  font-weight: 600;
}

.card-notice__title--warning {
  color: var(--q-warning);
}

.card-notice__title--info {
  color: var(--q-info);
}

.card-notice__message {
  margin: 0;
  font-size: 0.85rem;
  line-height: 1.45;
  white-space: pre-line;
}
</style>

<style>
/* The panel is teleported out of this component, so its own box cannot be scoped. */
.card-notice__panel {
  padding: 10px 12px;
}

.card-notice__panel--warning {
  border: 1px solid var(--q-warning);
}

.card-notice__panel--info {
  border: 1px solid var(--q-info);
}
</style>
