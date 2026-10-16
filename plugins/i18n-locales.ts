import { readdirSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, basename, dirname } from 'node:path'

import type { Plugin } from 'vite'

type LocaleObject = Record<string, unknown>

/**
 * Chrome's i18n message names allow only [A-Za-z0-9_]. Anything else (e.g. a
 * hyphenated vue-i18n key like `response-fast`) makes Chrome REFUSE TO LOAD
 * the entire extension — silently, at install time, with every unit test
 * still green. Reject such keys at build time instead.
 */
const CHROME_I18N_KEY = /^[A-Za-z0-9_]+$/

export function flattenMessages(obj: LocaleObject, parentKey = ''): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = parentKey ? `${parentKey}_${key}` : key
    if (value && typeof value === 'object') {
      Object.assign(result, flattenMessages(value as LocaleObject, fullKey))
    } else {
      if (!CHROME_I18N_KEY.test(fullKey)) {
        throw new Error(
          `i18n key "${fullKey}" contains characters Chrome's i18n rejects ` +
            `(allowed: letters, digits, underscore). Rename the vue-i18n key.`,
        )
      }
      result[fullKey] = String(value ?? '')
    }
  }
  return result
}

function readLocales(dir: string): Array<{ lang: string; messages: Record<string, string> }> {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  return files.map((file) => {
    const lang = basename(file, '.json')
    const raw = JSON.parse(readFileSync(resolve(dir, file), 'utf-8')) as LocaleObject
    const flat = flattenMessages(raw)
    return { lang, messages: flat }
  })
}

function toChromeMessages(messages: Record<string, string>): Record<string, { message: string }> {
  const out: Record<string, { message: string }> = {}
  for (const [k, v] of Object.entries(messages)) {
    out[k] = { message: v }
  }
  return out
}

export default function i18nLocalesPlugin(): Plugin {
  let root = process.cwd()
  let localesDir = resolve(root, 'src/locales')
  let publicLocalesDir = resolve(root, 'public/_locales')

  function writeToPublic(): void {
    try {
      // Clean up the entire _locales directory first to remove stale files
      rmSync(publicLocalesDir, { recursive: true, force: true })
      const bundles = readLocales(localesDir)
      for (const { lang, messages } of bundles) {
        const chromeMessages = toChromeMessages(messages)
        const targetFile = resolve(publicLocalesDir, `${lang}/messages.json`)
        mkdirSync(dirname(targetFile), { recursive: true })
        writeFileSync(targetFile, JSON.stringify(chromeMessages, null, 2), 'utf-8')
      }
    } catch (err) {
      // Surface dev-time problems (e.g. an i18n key Chrome would reject) —
      // the production build fails loudly on the same check.
      console.warn(`[i18n-locales] ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    name: 'i18n-locales',
    configResolved(cfg) {
      root = cfg.root
      localesDir = resolve(root, 'src/locales')
      publicLocalesDir = resolve(root, 'public/_locales')
    },
    configureServer(server) {
      // Initial write so dev CRX has files available
      writeToPublic()
      // Watch for changes and update
      server.watcher.add(localesDir)
      const handler = () => writeToPublic()
      server.watcher.on('add', handler)
      server.watcher.on('change', handler)
      server.watcher.on('unlink', handler)
    },
    buildStart() {
      // Make sure we watch the directory for incremental builds
      this.addWatchFile(localesDir)
    },
    generateBundle() {
      // Emit as bundle assets for production build
      const bundles = readLocales(localesDir)
      for (const { lang, messages } of bundles) {
        const chromeMessages = toChromeMessages(messages)
        this.emitFile({
          type: 'asset',
          fileName: `_locales/${lang}/messages.json`,
          source: JSON.stringify(chromeMessages, null, 2),
        })
      }
    },
  }
}
