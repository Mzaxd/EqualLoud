import { createI18n } from 'vue-i18n'

import de from './locales/de.json'
import en from './locales/en.json'
import es from './locales/es.json'
import ja from './locales/ja.json'
import ko from './locales/ko.json'
import zhCN from './locales/zh_CN.json'
import { normalizeLocaleCode } from './stores/settings'

export const i18n = createI18n({
  legacy: false,
  locale: normalizeLocaleCode(typeof navigator !== 'undefined' ? navigator.language : 'en'),
  fallbackLocale: 'en',
  globalInjection: true,
  messages: {
    en,
    zh_CN: zhCN,
    ja,
    ko,
    de,
    es,
  },
})
