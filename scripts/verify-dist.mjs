import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const DIST = join(ROOT, 'dist')
const pkgPath = join(ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const RELEASE_ZIP_NAME = `equalloud-v${pkg.version}.zip`
const RELEASE_CRX_NAME = `equalloud-v${pkg.version}.crx`
const RELEASE_ZIP = join(ROOT, 'release', RELEASE_ZIP_NAME)
const RELEASE_CRX = join(ROOT, 'release', RELEASE_CRX_NAME)

const REQUIRED_PERMISSIONS = ['alarms', 'favicon', 'storage', 'tabs']
const FORBIDDEN_PERMISSIONS = ['activeTab', 'offscreen', 'tabCapture', 'webRequest']
const LOCALES = ['en', 'zh_CN', 'ja', 'de', 'ko', 'es']
const BANNED_HOSTS = [
  'google-analytics.com',
  'googletagmanager.com',
  'sentry.io',
  'mixpanel.com',
  'segment.io',
  'amplitude.com',
  'posthog.com',
]
const ALLOWED_HTTP_PREFIXES = ['http://www.w3.org/', 'http://localhost', 'http://127.0.0.1']

const errors = []

function fail(msg) {
  errors.push(msg)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

function listFilesRecursive(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base))
    } else {
      out.push(full.slice(base.length + 1).replace(/\\/g, '/'))
    }
  }
  return out
}

// 1. Manifest + package.json version parity
const manifestPath = join(DIST, 'manifest.json')
if (!existsSync(manifestPath)) {
  fail('Missing dist/manifest.json (run pnpm build first)')
} else {
  const manifest = readJson(manifestPath)

  if (manifest.manifest_version !== 3) {
    fail(`Expected manifest_version === 3, got ${manifest.manifest_version}`)
  }
  if (manifest.version !== pkg.version) {
    fail(`Manifest version "${manifest.version}" !== package.json version "${pkg.version}"`)
  }

  // 2. Permissions allowlist check
  const perms = [...(manifest.permissions ?? [])].sort()
  const expectedPerms = [...REQUIRED_PERMISSIONS].sort()
  if (JSON.stringify(perms) !== JSON.stringify(expectedPerms)) {
    fail(`Manifest permissions [${perms.join(', ')}] !== allowlist [${expectedPerms.join(', ')}]`)
  }
  for (const banned of FORBIDDEN_PERMISSIONS) {
    if (perms.includes(banned)) {
      fail(`Forbidden permission present in manifest: ${banned}`)
    }
  }

  // 3. web_accessible_resources resolution + Worklet presence
  const distFiles = listFilesRecursive(DIST)
  const warEntries = manifest.web_accessible_resources ?? []
  const workletGlobs = [
    { label: 'LUFS AudioWorklet', re: /^assets\/lufs-processor-.*\.js$/ },
    { label: 'Lookahead Limiter AudioWorklet', re: /^assets\/limiter-processor-.*\.js$/ },
  ]
  for (const { label, re } of workletGlobs) {
    const matchedFiles = distFiles.filter((f) => re.test(f))
    if (matchedFiles.length === 0) {
      fail(`Missing ${label} bundle matching ${re}`)
    } else {
      for (const wf of matchedFiles) {
        const sz = statSync(join(DIST, wf)).size
        if (sz < 1000) fail(`${label} bundle ${wf} suspiciously small (${sz} bytes)`)
      }
    }
  }

  for (const entry of warEntries) {
    for (const resPattern of entry.resources ?? []) {
      const re = globToRegex(resPattern)
      const matched = distFiles.filter((f) => re.test(f))
      if (matched.length === 0) {
        fail(`web_accessible_resources entry "${resPattern}" matched 0 files in dist/`)
      }
    }
  }

  // 4. Locales audit
  const manifestTokens = [...JSON.stringify(manifest).matchAll(/__MSG_([A-Za-z0-9_]+)__/g)].map(
    (m) => m[1],
  )
  const localeKeySets = {}
  for (const loc of LOCALES) {
    const locPath = join(DIST, '_locales', loc, 'messages.json')
    if (!existsSync(locPath)) {
      fail(`Missing locale file: dist/_locales/${loc}/messages.json`)
      continue
    }
    try {
      const messages = readJson(locPath)
      localeKeySets[loc] = new Set(Object.keys(messages))
      for (const token of manifestTokens) {
        const entry = messages[token]
        if (!entry || typeof entry.message !== 'string' || entry.message.trim().length === 0) {
          fail(`Locale "${loc}" missing non-empty manifest message for __MSG_${token}__`)
        }
      }
    } catch (err) {
      fail(`Invalid JSON in dist/_locales/${loc}/messages.json: ${String(err)}`)
    }
  }

  if (localeKeySets.en && localeKeySets.zh_CN) {
    const missingInZh = [...localeKeySets.en].filter((k) => !localeKeySets.zh_CN.has(k))
    const extraInZh = [...localeKeySets.zh_CN].filter((k) => !localeKeySets.en.has(k))
    if (missingInZh.length > 0) {
      fail(`zh_CN missing keys present in en: ${missingInZh.join(', ')}`)
    }
    if (extraInZh.length > 0) {
      fail(`zh_CN has extra keys missing from en: ${extraInZh.join(', ')}`)
    }
  }
}

// 5. Release zip & crx verification
if (!existsSync(RELEASE_ZIP)) {
  fail(`Missing release/${RELEASE_ZIP_NAME}`)
} else {
  const zipSize = statSync(RELEASE_ZIP).size
  if (zipSize <= 10_000) {
    fail(`release/${RELEASE_ZIP_NAME} too small (${zipSize} bytes)`)
  }
}

if (!existsSync(RELEASE_CRX)) {
  fail(`Missing release/${RELEASE_CRX_NAME}`)
} else {
  const crxBuf = readFileSync(RELEASE_CRX)
  if (crxBuf.length <= 10_000) {
    fail(`release/${RELEASE_CRX_NAME} too small (${crxBuf.length} bytes)`)
  } else if (crxBuf.subarray(0, 4).toString('ascii') !== 'Cr24' || crxBuf.readUInt32LE(4) !== 3) {
    fail(`release/${RELEASE_CRX_NAME} has invalid CRX3 header`)
  }
}

// 6. JS bundle audit (no trackers or accidental insecure remote http:// endpoints)
if (existsSync(DIST)) {
  const jsFiles = listFilesRecursive(DIST).filter((f) => f.endsWith('.js'))
  for (const rel of jsFiles) {
    const content = readFileSync(join(DIST, rel), 'utf8')
    for (const host of BANNED_HOSTS) {
      if (content.includes(host)) {
        fail(`Banned external tracker host "${host}" found in dist/${rel}`)
      }
    }
    const httpMatches = content.match(/http:\/\/[A-Za-z0-9.-]+[^\s"'`)]*/g) ?? []
    for (const url of httpMatches) {
      if (!ALLOWED_HTTP_PREFIXES.some((prefix) => url.startsWith(prefix))) {
        fail(`Unexpected insecure http:// URL "${url}" found in dist/${rel}`)
      }
    }
  }
}

if (errors.length > 0) {
  console.error('verify-dist FAILED:')
  for (const err of errors) {
    console.error(`  - ${err}`)
  }
  process.exit(1)
}

console.log(
  'verify-dist PASSED: manifest, permissions, worklet, 6 locales, zip, and bundle audit OK',
)
