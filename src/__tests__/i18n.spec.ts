// @vitest-environment node
//
// This suite reads locale JSON from disk. We deliberately use Node's `node:fs`
// / `node:path` (not Vite's JSON loader) so we see the raw message structure
// instead of the `{ t, b }` descriptors that @intlify/unplugin-vue-i18n
// compiles `.json` imports into. Those Node built-ins are only available when
// the test environment is `node` — under the project default `jsdom` they are
// externalised and their named exports vanish (`resolve is not a function`).
// This file does no DOM work, so running it under node is strictly better.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, it, expect, beforeAll } from 'vitest'

import { i18n } from '@/i18n'

const here = fileURLToPath(new URL('./', import.meta.url))
const LOCALE_CODES = ['en', 'zh_CN', 'ja', 'ko', 'de', 'es'] as const
const rawLocales = Object.fromEntries(
  LOCALE_CODES.map((code) => [
    code,
    JSON.parse(readFileSync(resolve(here, `../locales/${code}.json`), 'utf-8')) as Record<
      string,
      unknown
    >,
  ]),
) as Record<(typeof LOCALE_CODES)[number], Record<string, unknown>>

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const enRaw = rawLocales.en as any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const zhCNRaw = rawLocales.zh_CN as any

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(...collectLeafEntries(value as Record<string, unknown>, path))
    } else {
      entries.push([path, String(value ?? '')])
    }
  }
  return entries.sort((a, b) => a[0].localeCompare(b[0]))
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[0]))].sort()
}

describe('i18n configuration', () => {
  // i18n.ts seeds its initial locale from navigator.language, which in the
  // node test environment is the OS locale (zh-CN on a Chinese-language OS).
  // Pin 'en' so the "in English" assertions below don't depend on the machine
  // running them; the zh cases save/restore around their own swaps.
  beforeAll(() => {
    i18n.global.locale.value = 'en'
  })

  it('has en messages available', () => {
    expect(enRaw).toBeDefined()
    expect(enRaw.popup.title).toBe('EqualLoud')
  })

  it('has zh_CN messages available', () => {
    expect(zhCNRaw).toBeDefined()
    expect(zhCNRaw.popup.title).toBe('EqualLoud')
  })

  it('en and zh_CN have same structure for popup', () => {
    const enKeys = Object.keys(enRaw.popup).sort()
    const zhKeys = Object.keys(zhCNRaw.popup).sort()
    expect(enKeys).toEqual(zhKeys)
  })

  it('en and zh_CN have same structure for tabs', () => {
    const enKeys = Object.keys(enRaw.tabs).sort()
    const zhKeys = Object.keys(zhCNRaw.tabs).sort()
    expect(enKeys).toEqual(zhKeys)
  })

  it('en and zh_CN have same structure for limiter', () => {
    const enKeys = Object.keys(enRaw.limiter).sort()
    const zhKeys = Object.keys(zhCNRaw.limiter).sort()
    expect(enKeys).toEqual(zhKeys)
  })

  it('en and zh_CN have same structure for autobalance', () => {
    const enKeys = Object.keys(enRaw.autobalance).sort()
    const zhKeys = Object.keys(zhCNRaw.autobalance).sort()
    expect(enKeys).toEqual(zhKeys)
  })

  it('en and zh_CN have same structure for settings', () => {
    const enKeys = Object.keys(enRaw.settings).sort()
    const zhKeys = Object.keys(zhCNRaw.settings).sort()
    expect(enKeys).toEqual(zhKeys)
  })

  it('fallback locale is en', () => {
    expect(i18n.global.fallbackLocale.value).toBe('en')
  })

  it('can translate key in English', () => {
    expect(i18n.global.t('popup.title')).toBe('EqualLoud')
  })

  it('can translate footer in English', () => {
    expect(i18n.global.t('footer.brand')).toBe('EqualLoud')
    expect(i18n.global.t('footer.author')).toBe('github.com/mzaxd/EqualLoud')
  })

  it('translates all status messages in English', () => {
    expect(i18n.global.t('popup.status.disabled')).toBe('Volume balancing is off')
    // Typographic ellipsis character (U+2026), not three dots.
    expect(i18n.global.t('popup.status.waiting')).toBe('Waiting for audio…')
  })

  it('can translate key in Chinese via locale swap', () => {
    const prevLocale = i18n.global.locale.value
    i18n.global.locale.value = 'zh_CN'
    expect(i18n.global.t('popup.status.disabled')).toBe('音量平衡已关闭')
    // Restore
    i18n.global.locale.value = prevLocale
  })

  it('translates all autobalance presets in English', () => {
    expect(i18n.global.t('autobalance.presets.broadcast')).toBe('Broadcast')
    expect(i18n.global.t('autobalance.presets.streaming')).toBe('Streaming')
    expect(i18n.global.t('autobalance.presets.podcast')).toBe('Podcast')
    expect(i18n.global.t('autobalance.presets.loud')).toBe('Loud')
  })

  it('translates all autobalance presets in Chinese', () => {
    const prevLocale = i18n.global.locale.value
    i18n.global.locale.value = 'zh_CN'
    expect(i18n.global.t('autobalance.presets.broadcast')).toBe('广播')
    expect(i18n.global.t('autobalance.presets.streaming')).toBe('流媒体')
    expect(i18n.global.t('autobalance.presets.podcast')).toBe('播客')
    expect(i18n.global.t('autobalance.presets.loud')).toBe('响亮')
    i18n.global.locale.value = prevLocale
  })

  it.each(LOCALE_CODES)('%s has exact recursive key parity with en.json', (code) => {
    const enKeys = collectLeafEntries(rawLocales.en).map(([k]) => k)
    const targetKeys = collectLeafEntries(rawLocales[code]).map(([k]) => k)
    expect(targetKeys).toEqual(enKeys)
  })

  it.each(LOCALE_CODES)('%s preserves all placeholders from en.json', (code) => {
    const enMap = new Map(collectLeafEntries(rawLocales.en))
    for (const [path, text] of collectLeafEntries(rawLocales[code])) {
      expect(text.trim().length, `${code}.${path} should be non-empty`).toBeGreaterThan(0)
      expect(extractPlaceholders(text), `${code}.${path} placeholders`).toEqual(
        extractPlaceholders(enMap.get(path) ?? ''),
      )
    }
  })

  it.each([
    ['ja', '音量バランスはオフです'],
    ['ko', '볼륨 균형이 꺼져 있습니다'],
    ['de', 'Lautstärkeausgleich ist aus'],
    ['es', 'El equilibrio de volumen está apagado'],
  ] as const)('translates popup.status.disabled in %s', (code, expected) => {
    const prevLocale = i18n.global.locale.value
    i18n.global.locale.value = code
    expect(i18n.global.t('popup.status.disabled')).toBe(expected)
    i18n.global.locale.value = prevLocale
  })
})
