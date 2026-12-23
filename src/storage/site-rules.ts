/**
 * Pure helpers for per-site loudness rules (v2.3.0).
 *
 * Supports two mutually-exclusive modes:
 *  - `blacklist` (default): EqualLoud balances every site EXCEPT hostnames in
 *    `rules` (zero-config "install and forget" posture).
 *  - `whitelist`: EqualLoud balances ONLY hostnames in `rules`.
 *
 * Hostnames are normalised to lowercase with any leading `www.` stripped so
 * `https://www.YouTube.com/watch?v=...` and `youtube.com` resolve to the same
 * canonical entry. Matching also covers subdomains (`spotify.com` matches
 * `open.spotify.com`).
 */

import { MAX_SITE_RULES, MAX_TARGET_LUFS, MIN_TARGET_LUFS } from '@/audio/config'
import type { SiteRule, SiteRuleMode } from '@/messages/protocol'

/** RFC-ish hostname check: labels of [a-z0-9-], at least one dot or localhost. */
const HOSTNAME_RE =
  /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3})$/

/** Type guard for stored/wire site-rule mode. */
export function isSiteRuleMode(raw: unknown): raw is SiteRuleMode {
  return raw === 'blacklist' || raw === 'whitelist'
}

/** Coerce an unknown value into a valid mode (default 'blacklist'). */
export function normalizeSiteRuleMode(raw: unknown): SiteRuleMode {
  return isSiteRuleMode(raw) ? raw : 'blacklist'
}

/**
 * Normalise a user-entered domain or full URL into a canonical hostname
 * (lowercase, no `www.` prefix, no port/path). Returns `null` for non-http(s)
 * schemes (`chrome://`, `file://`, …) or malformed inputs.
 */
export function normalizeHostname(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null

  let host = ''
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      host = parsed.hostname
    } catch {
      return null
    }
  } else {
    // Allow pasting `www.bilibili.com/video/BV...` or `music.163.com:443`
    try {
      const parsed = new URL(`https://${trimmed}`)
      host = parsed.hostname
    } catch {
      return null
    }
  }

  host = host
    .toLowerCase()
    .replace(/\.+$/, '')
    .replace(/^www\./, '')
  if (!host || host.length > 253) return null
  if (!HOSTNAME_RE.test(host)) return null
  return host
}

/** Extract canonical hostname from a tab URL (returns `null` for chrome:// etc). */
export function hostnameFromUrl(url: string | undefined): string | null {
  if (!url) return null
  if (!/^https?:/i.test(url)) return null
  return normalizeHostname(url)
}

/** Coerce one unknown record into a valid {@link SiteRule}, or null if invalid. */
export function sanitizeSiteRule(raw: unknown): SiteRule | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const hostname = typeof r.hostname === 'string' ? normalizeHostname(r.hostname) : null
  if (!hostname) return null

  const out: SiteRule = { hostname }
  if (typeof r.targetLufs === 'number' && Number.isFinite(r.targetLufs)) {
    out.targetLufs = Math.round(Math.min(MAX_TARGET_LUFS, Math.max(MIN_TARGET_LUFS, r.targetLufs)))
  }
  return out
}

/** Sanitize a list of site rules: drops invalid items, deduplicates by hostname, caps length. */
export function sanitizeSiteRules(raw: unknown): SiteRule[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: SiteRule[] = []
  for (const item of raw) {
    if (out.length >= MAX_SITE_RULES) break
    const rule = sanitizeSiteRule(item)
    if (!rule || seen.has(rule.hostname)) continue
    seen.add(rule.hostname)
    out.push(rule)
  }
  return out
}

/** Whether `hostname` matches `ruleHost` (exact or subdomain). */
export function matchesHostname(hostname: string, ruleHost: string): boolean {
  return hostname === ruleHost || hostname.endsWith(`.${ruleHost}`)
}

export interface SiteBalanceVerdict {
  /** Whether auto-balance should apply to this URL under the current rules. */
  allowed: boolean
  /** Normalised hostname of the URL (null if non-http(s) / invalid). */
  hostname: string | null
  /** The matching rule, if any (prefers exact match over parent-domain match). */
  matchedRule?: SiteRule
}

/**
 * Evaluate whether a tab URL should be balanced under `mode` + `rules`.
 * Exact hostname matches take precedence over parent-domain matches.
 */
export function isSiteBalanced(
  url: string | undefined,
  mode: SiteRuleMode,
  rules: readonly SiteRule[],
): SiteBalanceVerdict {
  const hostname = hostnameFromUrl(url)
  if (!hostname) {
    return { allowed: mode === 'blacklist', hostname: null }
  }

  let matched: SiteRule | undefined
  for (const rule of rules) {
    if (rule.hostname === hostname) {
      matched = rule
      break
    }
    if (matchesHostname(hostname, rule.hostname)) {
      if (!matched || rule.hostname.length > matched.hostname.length) {
        matched = rule
      }
    }
  }

  // In blacklist mode, a rule without `targetLufs` excludes the site; a rule
  // WITH an explicit `targetLufs` keeps the site balanced at that custom target.
  const allowed =
    mode === 'blacklist' ? !matched || matched.targetLufs !== undefined : Boolean(matched)
  return { allowed, hostname, matchedRule: matched }
}

/**
 * Toggle `rawHostname` in `rules`: if an exact entry exists, remove it;
 * otherwise append a new rule (respecting {@link MAX_SITE_RULES}).
 * Returns a fresh array; invalid hostnames leave the list unchanged.
 */
export function toggleSiteRuleList(rules: readonly SiteRule[], rawHostname: string): SiteRule[] {
  const hostname = normalizeHostname(rawHostname)
  if (!hostname) return [...rules]
  const exists = rules.some((r) => r.hostname === hostname)
  if (exists) {
    return rules.filter((r) => r.hostname !== hostname)
  }
  if (rules.length >= MAX_SITE_RULES) return [...rules]
  return [...rules, { hostname }]
}
