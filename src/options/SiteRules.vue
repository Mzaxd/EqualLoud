<script setup lang="ts">
/**
 * Per-site loudness rules manager (options page, v2.3.0).
 *
 * Supports two mutually-exclusive modes:
 *  - blacklist (default): balance every site EXCEPT domains in the list
 *  - whitelist: balance ONLY domains in the list
 *
 * All writes route through the SW (SET_SITE_RULE_MODE / SET_SITE_RULES) so
 * active tabs and any open popup react immediately via STATE_PUSH.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { MAX_SITE_RULES, MAX_TARGET_LUFS, MIN_TARGET_LUFS } from '@/audio/config'
import type { SiteRuleMode } from '@/messages/protocol'
import { normalizeHostname } from '@/storage/site-rules'
import { useTabsStore } from '@/stores/tabs'

defineOptions({ name: 'SiteRules' })

const tabsStore = useTabsStore()
const { t } = useI18n()

const mode = computed(() => tabsStore.siteRuleMode)
const rules = computed(() => tabsStore.siteRules)
const canAdd = computed(() => rules.value.length < MAX_SITE_RULES)

const domainInput = ref('')
const targetInput = ref<string>('')
const inputError = ref('')

const TARGET_LUFS_OPTIONS: number[] = []
for (let v = MAX_TARGET_LUFS; v >= MIN_TARGET_LUFS; v--) {
  TARGET_LUFS_OPTIONS.push(v)
}

async function setMode(next: SiteRuleMode): Promise<void> {
  if (mode.value === next) return
  await tabsStore.setSiteRuleMode(next)
}

function parseTargetSelect(val: string): number | undefined {
  if (!val) return undefined
  const n = Number(val)
  if (!Number.isFinite(n)) return undefined
  return Math.round(Math.min(MAX_TARGET_LUFS, Math.max(MIN_TARGET_LUFS, n)))
}

async function addRule(): Promise<void> {
  inputError.value = ''
  const host = normalizeHostname(domainInput.value)
  if (!host) {
    inputError.value = t('siteRules.invalidDomain')
    return
  }
  if (rules.value.some((r) => r.hostname === host)) {
    inputError.value = t('siteRules.duplicateDomain')
    return
  }
  if (!canAdd.value) return
  const targetLufs = parseTargetSelect(targetInput.value)
  const nextRule = targetLufs !== undefined ? { hostname: host, targetLufs } : { hostname: host }
  const ok = await tabsStore.saveSiteRules([...rules.value, nextRule])
  if (ok) {
    domainInput.value = ''
    targetInput.value = ''
  }
}

async function updateRuleTarget(hostname: string, rawVal: string): Promise<void> {
  const targetLufs = parseTargetSelect(rawVal)
  const next = rules.value.map((r) => {
    if (r.hostname !== hostname) return r
    return targetLufs !== undefined
      ? { hostname: r.hostname, targetLufs }
      : { hostname: r.hostname }
  })
  await tabsStore.saveSiteRules(next)
}

async function removeRule(hostname: string): Promise<void> {
  await tabsStore.saveSiteRules(rules.value.filter((r) => r.hostname !== hostname))
}
</script>

<template>
  <div class="sr">
    <!-- Mode toggle -->
    <div class="mode-row" role="group" :aria-label="t('siteRules.modeLabel')">
      <button
        type="button"
        class="mode-btn"
        :class="{ on: mode === 'blacklist' }"
        :aria-pressed="mode === 'blacklist'"
        @click="setMode('blacklist')"
      >
        {{ t('siteRules.modeBlacklist') }}
      </button>
      <button
        type="button"
        class="mode-btn"
        :class="{ on: mode === 'whitelist' }"
        :aria-pressed="mode === 'whitelist'"
        @click="setMode('whitelist')"
      >
        {{ t('siteRules.modeWhitelist') }}
      </button>
    </div>

    <p class="mode-hint">
      {{ mode === 'blacklist' ? t('siteRules.blacklistHint') : t('siteRules.whitelistHint') }}
    </p>

    <!-- Add domain form -->
    <form class="add-row" @submit.prevent="addRule">
      <input
        v-model="domainInput"
        class="txt"
        type="text"
        :placeholder="t('siteRules.placeholder')"
        :aria-label="t('siteRules.placeholder')"
        @input="inputError = ''"
      />
      <select v-model="targetInput" class="sel" :aria-label="t('siteRules.targetLabel')">
        <option value="">
          {{ mode === 'blacklist' ? t('siteRules.targetExcluded') : t('siteRules.targetDefault') }}
        </option>
        <option v-for="lufs in TARGET_LUFS_OPTIONS" :key="lufs" :value="String(lufs)">
          {{ lufs }} LUFS
        </option>
      </select>
      <button class="btn" type="submit" :disabled="!canAdd || !domainInput.trim()">
        {{ t('siteRules.add') }}
      </button>
    </form>
    <p v-if="inputError" class="err">{{ inputError }}</p>

    <!-- Rule list -->
    <p v-if="rules.length === 0" class="empty">
      {{ mode === 'blacklist' ? t('siteRules.emptyBlacklist') : t('siteRules.emptyWhitelist') }}
    </p>
    <ul v-else class="list">
      <li v-for="rule in rules" :key="rule.hostname" class="item">
        <span class="host">{{ rule.hostname }}</span>
        <div class="item-actions">
          <select
            class="sel"
            :value="rule.targetLufs !== undefined ? String(rule.targetLufs) : ''"
            :aria-label="t('siteRules.targetLabel')"
            @change="updateRuleTarget(rule.hostname, ($event.target as HTMLSelectElement).value)"
          >
            <option value="">
              {{
                mode === 'blacklist' ? t('siteRules.targetExcluded') : t('siteRules.targetDefault')
              }}
            </option>
            <option v-for="lufs in TARGET_LUFS_OPTIONS" :key="lufs" :value="String(lufs)">
              {{ lufs }} LUFS
            </option>
          </select>
          <button class="btn danger" type="button" @click="removeRule(rule.hostname)">
            {{ t('siteRules.remove') }}
          </button>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.sr {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mode-row {
  display: flex;
  gap: 8px;
}

.mode-btn {
  flex: 1;
  font: 500 12.5px / 1.2 var(--font-ui);
  color: var(--muted);
  background: none;
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 10px 12px;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s,
    background-color 0.18s;
}

.mode-btn:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.mode-btn.on {
  color: var(--honey);
  border-color: var(--honey);
  background: var(--honey-soft);
}

.mode-hint {
  font-size: 12.5px;
  color: var(--muted);
  line-height: 1.5;
  margin: 0;
}

.add-row {
  display: flex;
  gap: 8px;
}

.txt {
  flex: 1;
  min-width: 0;
  font: 500 13px / 1 var(--font-mono);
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

.err {
  font-size: 12px;
  color: oklch(72% 0.16 30);
  margin: -4px 0 0;
}

.empty {
  font-size: 12.5px;
  color: var(--faint);
  margin: 0;
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border: 1px solid var(--hair);
  padding: 9px 12px;
}

.host {
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.sel {
  font: 500 12px / 1 var(--font-mono);
  color: var(--fg);
  background: var(--surface-2);
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 8px 10px;
  outline: none;
  cursor: pointer;
}

.sel:focus-visible {
  border-color: var(--honey-2);
  outline: 2px solid var(--honey);
  outline-offset: -2px;
}

.btn {
  font: 500 12px / 1 var(--font-ui);
  color: var(--fg);
  background: none;
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 8px 14px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    color 0.18s,
    border-color 0.18s;
}

.btn:hover:not(:disabled) {
  border-color: var(--honey-2);
  color: var(--honey);
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn.danger:hover:not(:disabled) {
  color: oklch(72% 0.16 30);
  border-color: oklch(45% 0.12 30);
}
</style>
