import { describe, it, expect } from 'vitest'

import { flattenMessages } from '../../plugins/i18n-locales'

/**
 * Chrome rejects the WHOLE extension at load time when a messages.json key
 * contains anything outside [A-Za-z0-9_] — a hyphenated vue-i18n key once
 * produced a dist that no browser could install while every other test stayed
 * green. The flattener now throws at build time; this pins that guard.
 */
describe('flattenMessages (Chrome i18n key guard)', () => {
  it('flattens nested keys with underscores', () => {
    expect(flattenMessages({ pro: { maxBoost: 'Max boost' } })).toEqual({
      pro_maxBoost: 'Max boost',
    })
  })

  it.each([['response-fast'], ['a.b'], ['tab count'], ['key/1']])(
    'rejects leaf keys Chrome cannot load (%s)',
    (bad) => {
      expect(() => flattenMessages({ pro: { [bad]: 'x' } })).toThrow(/Chrome's i18n rejects/)
    },
  )

  it('rejects a bad segment anywhere in the nesting path', () => {
    expect(() => flattenMessages({ 'bad-key': { inner: 'x' } })).toThrow(/Chrome's i18n rejects/)
  })

  it('validates the real locale bundles the build will emit', async () => {
    const en = (await import('../locales/en.json')).default
    const zh = (await import('../locales/zh_CN.json')).default
    const ja = (await import('../locales/ja.json')).default
    const ko = (await import('../locales/ko.json')).default
    const de = (await import('../locales/de.json')).default
    const es = (await import('../locales/es.json')).default
    // Throws if any shipped key carries a Chrome-rejected character.
    for (const bundle of [en, zh, ja, ko, de, es]) {
      expect(() => flattenMessages(bundle as Record<string, unknown>)).not.toThrow()
    }
  })
})
