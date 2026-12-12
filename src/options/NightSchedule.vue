<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { formatMinutesHHMM, parseHHMM } from '@/audio/night-schedule'
import { useTabsStore } from '@/stores/tabs'

defineOptions({ name: 'NightSchedule' })

const tabsStore = useTabsStore()
const { t } = useI18n()

const schedule = computed(() => tabsStore.nightSchedule)
const startStr = computed(() => formatMinutesHHMM(schedule.value.startMinutes))
const endStr = computed(() => formatMinutesHHMM(schedule.value.endMinutes))

const overrideTimeStr = computed(() => {
  const until = schedule.value.overrideUntilMs
  if (typeof until !== 'number' || Date.now() >= until) return null
  const d = new Date(until)
  return formatMinutesHHMM(d.getHours() * 60 + d.getMinutes())
})

async function toggleEnabled(): Promise<void> {
  await tabsStore.setNightSchedule({
    enabled: !schedule.value.enabled,
    startMinutes: schedule.value.startMinutes,
    endMinutes: schedule.value.endMinutes,
  })
}

async function onStartChange(event: Event): Promise<void> {
  const parsed = parseHHMM((event.target as HTMLInputElement).value)
  if (parsed === null) return
  await tabsStore.setNightSchedule({
    enabled: schedule.value.enabled,
    startMinutes: parsed,
    endMinutes: schedule.value.endMinutes,
  })
}

async function onEndChange(event: Event): Promise<void> {
  const parsed = parseHHMM((event.target as HTMLInputElement).value)
  if (parsed === null) return
  await tabsStore.setNightSchedule({
    enabled: schedule.value.enabled,
    startMinutes: schedule.value.startMinutes,
    endMinutes: parsed,
  })
}
</script>

<template>
  <div class="ns">
    <div class="ns-head">
      <button
        type="button"
        class="ns-toggle"
        :class="{ on: schedule.enabled }"
        :aria-pressed="schedule.enabled"
        @click="toggleEnabled"
      >
        <span class="ns-toggle-dot" aria-hidden="true" />
        <span>{{ t('nightSchedule.enableLabel') }}</span>
      </button>
    </div>

    <p class="ns-hint">{{ t('nightSchedule.enableHint') }}</p>

    <div class="ns-times" :class="{ disabled: !schedule.enabled }">
      <label class="ns-field">
        <span class="ns-label">{{ t('nightSchedule.start') }}</span>
        <input
          class="ns-time"
          type="time"
          :value="startStr"
          :disabled="!schedule.enabled"
          @change="onStartChange"
        />
      </label>
      <label class="ns-field">
        <span class="ns-label">{{ t('nightSchedule.end') }}</span>
        <input
          class="ns-time"
          type="time"
          :value="endStr"
          :disabled="!schedule.enabled"
          @change="onEndChange"
        />
      </label>
    </div>

    <p v-if="schedule.enabled" class="ns-status">
      <template v-if="overrideTimeStr">
        {{ t('nightSchedule.overrideHint', { until: overrideTimeStr }) }}
      </template>
      <template v-else>
        {{ t('nightSchedule.activeHint', { start: startStr, end: endStr }) }}
      </template>
    </p>

    <p class="ns-shortcut">{{ t('nightSchedule.shortcutHint') }}</p>
  </div>
</template>

<style scoped>
.ns-head {
  display: flex;
  align-items: center;
}

.ns-toggle {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  border: 1px solid var(--hair);
  border-radius: 0;
  background: none;
  color: var(--muted);
  font: 500 13px / 1 var(--font-ui);
  cursor: pointer;
  transition:
    color 0.15s,
    border-color 0.15s,
    background-color 0.15s;
}

.ns-toggle:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.ns-toggle.on {
  color: var(--honey);
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

.ns-toggle-dot {
  width: 8px;
  height: 8px;
  background: var(--faint);
}

.ns-toggle.on .ns-toggle-dot {
  background: var(--honey);
}

.ns-hint {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}

.ns-times {
  margin-top: 12px;
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
}

.ns-times.disabled {
  opacity: 0.48;
}

.ns-field {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ns-label {
  font-size: 12px;
  color: var(--muted);
}

.ns-time {
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--fg);
  background: var(--surface-2);
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 6px 10px;
  color-scheme: dark;
}

.ns-time:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 1px;
}

.ns-status {
  margin-top: 10px;
  font-size: 12px;
  color: var(--honey);
}

.ns-shortcut {
  margin-top: 10px;
  font-size: 11.5px;
  color: var(--faint);
}
</style>
