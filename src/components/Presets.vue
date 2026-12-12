<script setup lang="ts">
/**
 * Preset selector + inline editor (2.1). A preset is a named loudness
 * SCENARIO — target LUFS only; the processing caps and True-Peak ceiling are
 * global Pro settings and live in the Pro panel, not here.
 *
 * Row semantics ("the active preset IS the scenario"):
 *  - tapping a block applies its target and marks it active
 *  - the active preset owns the main slider: dragging the target writes back
 *    into the preset (SW-side), and the block's value follows live
 *  - the gear on each block opens a compact editor below the row (rename,
 *    auto-saved; delete, two-step) — one open at a time
 *  - the trailing "＋" creates a new preset from the current target and
 *    activates it, opening the editor for immediate renaming
 *
 * Factory presets keep their standards citation behind the top-left "?"
 * until renamed away from it.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { MAX_PRESETS, PRESET_NAME_MAX, PRESET_NOTE_MAX } from '@/audio/config'
import { formatMinutesHHMM } from '@/audio/night-schedule'
import InfoTip from '@/components/InfoTip.vue'
import { useDebouncedCallback } from '@/composables/useDebouncedRef'
import type { UserPreset } from '@/messages/protocol'
import { newPresetId } from '@/storage/presets'
import { useTabsStore } from '@/stores/tabs'

defineOptions({ name: 'Presets' })

const tabsStore = useTabsStore()
const { t } = useI18n()

const presets = computed(() => tabsStore.presets)
/** The last-applied preset, or null when the target is "custom" (no owner). */
const activeId = computed(() => tabsStore.settings.activePresetId)
const isNightMode = computed(() => tabsStore.isNightMode)
const nightSchedule = computed(() => tabsStore.nightSchedule)
const nightStateLabel = computed(() => {
  const sched = nightSchedule.value
  if (sched?.enabled) {
    if (isNightMode.value) {
      return sched.overrideUntilMs ? t('nightMode.on') : t('nightMode.autoOn')
    }
    return t('nightMode.autoOff', { start: formatMinutesHHMM(sched.startMinutes) })
  }
  return isNightMode.value ? t('nightMode.on') : t('nightMode.off')
})
const canAdd = computed(() => presets.value.length < MAX_PRESETS)

/** Custom name wins; factory entries fall back to their i18n label. */
function displayName(preset: UserPreset): string {
  if (preset.name && preset.name !== '') return preset.name
  return preset.labelKey ? t(preset.labelKey) : preset.id
}

/** What the top-left "?" bubble shows: the user's note, else the factory
 *  citation, else a hint that notes exist. Every block gets the "?". */
function tipText(preset: UserPreset): string {
  if (preset.note && preset.note !== '') return preset.note
  if (preset.sourceKey) return t(preset.sourceKey)
  return t('presetEditor.noteEmpty')
}

async function apply(preset: UserPreset): Promise<void> {
  if (isNightMode.value) {
    await tabsStore.setNightMode(false)
  }
  await tabsStore.applyPreset(preset.id)
}

async function toggleNightMode(): Promise<void> {
  await tabsStore.toggleNightMode()
}

// --- per-preset editor panel (rename + delete) --------------------------------

const editingId = ref<string | null>(null)
const editing = computed(() => presets.value.find((p) => p.id === editingId.value) ?? null)

/** Local input values; committed via one shared debounce so name and note
 *  never race each other into two conflicting full-list saves. */
const nameDraft = ref('')
const noteDraft = ref('')
const armedDelete = ref(false)

// Seed on open/switch only (not on every store push — that would stomp the
// caret mid-edit).
watch(editingId, (id) => {
  armedDelete.value = false
  const preset = presets.value.find((p) => p.id === id)
  nameDraft.value = preset?.name ?? (preset?.labelKey ? t(preset.labelKey) : '')
  noteDraft.value = preset?.note ?? ''
})

function toggleEdit(preset: UserPreset): void {
  // Commit anything pending while `editing` still points at the old preset —
  // a flush after the switch would write these drafts onto the WRONG one.
  if (editingId.value !== null) debouncedSave.flush()
  editingId.value = editingId.value === preset.id ? null : preset.id
}

const debouncedSave = useDebouncedCallback(() => {
  const current = editing.value
  if (!current) return
  const name = nameDraft.value.trim().slice(0, PRESET_NAME_MAX)
  const note = noteDraft.value.trim().slice(0, PRESET_NOTE_MAX)
  // Emptied fields fall back: name → factory labelKey, note → factory
  // citation (sourceKey), both only meaningful for factory entries.
  void tabsStore.savePresets(
    presets.value.map((p) =>
      p.id === current.id
        ? {
            ...p,
            name: name !== '' ? name : undefined,
            note: note !== '' ? note : undefined,
          }
        : p,
    ),
  )
}, 300)

function onNameInput(event: Event): void {
  nameDraft.value = (event.target as HTMLInputElement).value
  debouncedSave()
}

function onNoteInput(event: Event): void {
  noteDraft.value = (event.target as HTMLTextAreaElement).value
  debouncedSave()
}

function requestDelete(): void {
  const current = editing.value
  if (!current) return
  if (armedDelete.value) {
    armedDelete.value = false
    editingId.value = null
    // Deleting the ACTIVE preset keeps the live target (the SW deselects the
    // id) — the row drops the block, audio doesn't blip.
    void tabsStore.savePresets(presets.value.filter((p) => p.id !== current.id))
  } else {
    armedDelete.value = true
  }
}

// --- create ("＋" block) --------------------------------------------------------

async function addPreset(): Promise<void> {
  if (!canAdd.value) return
  const preset: UserPreset = {
    id: newPresetId(),
    name: t('presetEditor.defaultName', { n: presets.value.length + 1 }),
    targetLufs: tabsStore.settings.targetLufs,
  }
  const saved = await tabsStore.savePresets([...presets.value, preset])
  if (!saved) return
  await tabsStore.applyPreset(preset.id)
  // Open the editor so the fresh "Preset N" can be renamed straight away.
  editingId.value = preset.id
}
</script>

<template>
  <div class="presets-wrap">
    <div class="presets" role="group" :aria-label="t('preset.group')">
      <button
        v-for="p in presets"
        :key="p.id"
        type="button"
        class="seg"
        :class="{ active: !isNightMode && activeId === p.id }"
        :aria-pressed="!isNightMode && activeId === p.id"
        @click="apply(p)"
      >
        <!-- Note bubble, top-RIGHT corner (its position since 2.0): the user's
             note, else the factory citation, else a "no note yet" hint.
             Teleports to <body>; @click.stop keeps it from applying. -->
        <span class="seg-corner seg-info" @click.stop @mousedown.stop @touchstart.stop>
          <InfoTip :tip="tipText(p)" />
        </span>
        <!-- Per-preset editor toggle. Bottom-RIGHT corner (the "actions"
             corner). A span (not <button>) because nested interactive
             elements are invalid HTML; keyboard access via tabindex +
             Enter/Space below. -->
        <span
          class="seg-corner seg-gear"
          role="button"
          tabindex="0"
          :aria-label="t('presetEditor.edit')"
          :title="t('presetEditor.edit')"
          @click.stop="toggleEdit(p)"
          @keydown.enter.stop.prevent="toggleEdit(p)"
          @keydown.space.stop.prevent="toggleEdit(p)"
        >
          <svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true">
            <path
              d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.5.5 0 0 0 .12-.61l-1.92-3.32a.5.5 0 0 0-.59-.22l-2.39.96a7.3 7.3 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.5.5 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.5.5 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.5.5 0 0 0-.12-.61l-2.01-1.58ZM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2Z"
            />
          </svg>
        </span>
        <span class="lab">{{ displayName(p) }}</span>
        <span class="v">{{ p.targetLufs }}</span>
      </button>

      <!-- Create: new preset from the current target, activated immediately. -->
      <button
        v-if="canAdd"
        type="button"
        class="seg add"
        :aria-label="t('presetEditor.addPreset')"
        :title="t('presetEditor.addPreset')"
        @click="addPreset"
      >
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>
    </div>

    <!-- Night Mode overlay: one-tap consumer scene that tames loud ads/explosions
         and lifts quiet dialogue without overwriting user presets or Pro settings. -->
    <button
      type="button"
      class="night-bar"
      :class="{ active: isNightMode }"
      :aria-pressed="isNightMode"
      @click="toggleNightMode"
    >
      <span class="night-left">
        <svg
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
        <span class="night-label">{{ t('nightMode.label') }}</span>
        <span class="night-tip" @click.stop @mousedown.stop @touchstart.stop>
          <InfoTip :tip="t('nightMode.tip')" />
        </span>
      </span>
      <span class="night-state">
        {{ nightStateLabel }}
      </span>
    </button>

    <!-- Per-preset editor: expands below the row (above "Now playing").
         Same grid-rows collapse as the Pro/diagnostics panels. -->
    <div class="settings" :class="{ open: editing !== null }">
      <div class="settings-inner">
        <div v-if="editing" class="panel-pad">
          <div class="edit-row">
            <input
              class="txt"
              type="text"
              :value="nameDraft"
              :placeholder="t('presetEditor.namePlaceholder')"
              :maxlength="PRESET_NAME_MAX"
              :aria-label="t('presetEditor.namePlaceholder')"
              @input="onNameInput"
            />
            <button
              type="button"
              class="del-btn"
              :class="{ armed: armedDelete }"
              @click="requestDelete"
            >
              {{ armedDelete ? t('presetEditor.confirmDelete') : t('presetEditor.delete') }}
            </button>
          </div>
          <!-- Note: what the block's "?" bubble shows. Placeholder carries the
               factory citation (if any) so overriding it is an informed act. -->
          <textarea
            class="txt note"
            rows="2"
            :value="noteDraft"
            :placeholder="
              editing.sourceKey ? t(editing.sourceKey) : t('presetEditor.notePlaceholder')
            "
            :maxlength="PRESET_NOTE_MAX"
            :aria-label="t('presetEditor.notePlaceholder')"
            @input="onNoteInput"
          ></textarea>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.presets-wrap {
  margin: 14px 0 0;
}

.presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

/* Segmented control — square-cornered to match the popup's hard-edged frame.
 * position:relative anchors the corner affordances. Wraps once the row
 * outgrows three blocks; min-width keeps long custom names readable. */
.seg {
  flex: 1;
  min-width: 84px;
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 8px 4px;
  border-radius: 0;
  border: 1px solid var(--hair);
  background: none;
  color: var(--muted);
  cursor: pointer;
  transition:
    color 0.15s,
    border-color 0.15s,
    background 0.15s;
}

.seg:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.seg .lab {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.1;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.seg .v {
  font-family: var(--font-mono);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--faint);
}

.seg.active {
  color: var(--honey);
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

.seg.active .v {
  color: var(--honey-2);
}

.seg:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 1px;
}

/* Corner affordances, right edge: "?" top-right (its position since 2.0),
 * gear bottom-right (the actions corner). Scaled down to sit neatly inside
 * the block's corners without stealing the tap target. */
.seg-corner {
  position: absolute;
  right: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  transform: scale(0.85);
}

.seg-info {
  top: 2px;
  transform-origin: top right;
}

.seg-gear {
  bottom: 2px;
  transform-origin: bottom right;
  padding: 2px;
  color: var(--faint);
  cursor: pointer;
}

.seg-gear:hover {
  color: var(--honey);
}

.seg-gear:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 1px;
}

/* The create block: same frame, glyph-only content. */
.seg.add {
  justify-content: center;
  color: var(--faint);
}

.seg.add:hover {
  color: var(--honey);
}

.night-bar {
  margin-top: 8px;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--hair);
  border-radius: 0;
  background: none;
  color: var(--muted);
  font: 500 11.5px / 1 var(--font-ui);
  cursor: pointer;
  transition:
    color 0.15s,
    border-color 0.15s,
    background-color 0.15s;
}

.night-bar:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.night-bar.active {
  color: var(--honey);
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

.night-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.night-tip {
  display: inline-flex;
  align-items: center;
  transform: scale(0.85);
}

.night-state {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--faint);
}

.night-bar.active .night-state {
  color: var(--honey);
}

/* Editor panel — the popup's established collapse idiom (App.vue .settings):
 * animate grid-template-rows 0fr→1fr; the pad sits on a child of the clipped
 * row, never on the grid item itself. */
.settings {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.26s ease;
}

.settings.open {
  grid-template-rows: 1fr;
}

.settings-inner {
  min-height: 0;
  overflow: hidden;
}

.panel-pad {
  padding-top: 14px;
  margin-top: 12px;
  border-top: 1px solid var(--hair);
}

.edit-row {
  display: flex;
  gap: 8px;
}

.note {
  display: block;
  width: 100%;
  margin-top: 8px;
  resize: none;
  line-height: 1.45;
}

.txt {
  flex: 1;
  min-width: 0;
  font: 500 13px / 1 var(--font-ui);
  color: var(--fg);
  background: var(--surface-2);
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 9px 12px;
  outline: none;
}

.txt:focus-visible {
  border-color: var(--honey-2);
  outline: 2px solid var(--honey);
  outline-offset: -2px;
}

.del-btn {
  font: 500 12px / 1 var(--font-ui);
  color: var(--muted);
  background: none;
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 8px 12px;
  white-space: nowrap;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s;
}

.del-btn:hover {
  border-color: oklch(45% 0.12 30);
  color: oklch(72% 0.16 30);
}

.del-btn.armed {
  color: oklch(72% 0.16 30);
  border-color: oklch(45% 0.12 30);
  background: oklch(30% 0.06 25);
}

.del-btn:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 1px;
}
</style>
