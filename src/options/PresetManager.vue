<script setup lang="ts">
/**
 * Preset management (options page, 2.1 final form). Day-to-day editing
 * (rename, create, apply) happens right in the popup preset row; this page is
 * the low-frequency backend: overview list, apply, two-step delete, and
 * restore-factory. All writes go through the SW (SET_PRESETS full replace /
 * APPLY_PRESET), so the popup updates on the next STATE_PUSH.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import type { UserPreset } from '@/messages/protocol'
import { restoreFactoryPresets } from '@/storage/presets'
import { useTabsStore } from '@/stores/tabs'

defineOptions({ name: 'PresetManager' })

const tabsStore = useTabsStore()
const { t } = useI18n()

const presets = computed(() => tabsStore.presets)
const activeId = computed(() => tabsStore.settings.activePresetId)

/** Custom name wins; factory entries fall back to their i18n label. */
function displayName(preset: UserPreset): string {
  if (preset.name && preset.name !== '') return preset.name
  return preset.labelKey ? t(preset.labelKey) : preset.id
}

// --- delete (two-step inline confirm, no native dialog) ------------------------

const armedDeleteId = ref<string | null>(null)

function requestDelete(preset: UserPreset): void {
  if (armedDeleteId.value === preset.id) {
    armedDeleteId.value = null
    void tabsStore.savePresets(presets.value.filter((p) => p.id !== preset.id))
  } else {
    armedDeleteId.value = preset.id
  }
}

// --- restore factory -------------------------------------------------------------

async function restoreFactory(): Promise<void> {
  await tabsStore.savePresets(restoreFactoryPresets(presets.value))
}
</script>

<template>
  <div class="pm">
    <p v-if="presets.length === 0" class="empty">{{ t('presetEditor.empty') }}</p>
    <ul class="list">
      <li
        v-for="p in presets"
        :key="p.id"
        class="item"
        :class="{ active: activeId === p.id }"
      >
        <div class="item-head">
          <div class="item-title">
            <span class="name">{{ displayName(p) }}</span>
            <span v-if="activeId === p.id" class="badge">{{ t('presetEditor.active') }}</span>
          </div>
          <div class="item-actions">
            <button class="btn" type="button" @click="tabsStore.applyPreset(p.id)">
              {{ t('presetEditor.apply') }}
            </button>
            <button
              class="btn danger"
              :class="{ armed: armedDeleteId === p.id }"
              type="button"
              @click="requestDelete(p)"
            >
              {{
                armedDeleteId === p.id
                  ? t('presetEditor.confirmDelete')
                  : t('presetEditor.delete')
              }}
            </button>
          </div>
        </div>
        <p class="sum">{{ p.targetLufs }} LUFS</p>
        <p v-if="p.note" class="note">{{ p.note }}</p>
      </li>
    </ul>

    <button class="btn restore" type="button" @click="restoreFactory">
      {{ t('presetEditor.restore') }}
    </button>
  </div>
</template>

<style scoped>
.pm {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.empty {
  font-size: 13px;
  color: var(--muted);
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.item {
  border: 1px solid var(--hair);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.item.active {
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

.item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.item-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.name {
  font-family: var(--font-serif);
  font-size: 15px;
  font-weight: 500;
  color: var(--fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.badge {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--honey);
  border: 1px solid var(--honey-2);
  padding: 2px 6px;
  white-space: nowrap;
}

.item-actions {
  display: inline-flex;
  gap: 6px;
}

.sum {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  margin: 0;
}

.note {
  font-size: 12.5px;
  color: var(--muted);
  line-height: 1.5;
  margin: 0;
}

/* Small ghost buttons, same idiom as the options-page locale/reload buttons. */
.btn {
  font: 500 12px / 1 var(--font-ui);
  color: var(--fg);
  background: none;
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 7px 12px;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s;
}

.btn:hover:not(:disabled) {
  border-color: var(--honey-2);
  color: var(--honey);
}

.btn:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 1px;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn.danger:hover:not(:disabled) {
  color: oklch(72% 0.16 30);
  border-color: oklch(45% 0.12 30);
}

.btn.danger.armed {
  color: oklch(72% 0.16 30);
  border-color: oklch(45% 0.12 30);
  background: oklch(30% 0.06 25);
}

.btn.restore {
  align-self: flex-start;
}
</style>
