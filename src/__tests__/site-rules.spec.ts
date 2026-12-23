import { describe, expect, it } from 'vitest'

import {
  hostnameFromUrl,
  isSiteBalanced,
  matchesHostname,
  normalizeHostname,
  sanitizeSiteRules,
  toggleSiteRuleList,
} from '@/storage/site-rules'

describe('normalizeHostname', () => {
  it('normalises bare domains, uppercase, www prefix, and full URLs', () => {
    expect(normalizeHostname('YouTube.COM')).toBe('youtube.com')
    expect(normalizeHostname('www.bilibili.com')).toBe('bilibili.com')
    expect(normalizeHostname('https://www.music.163.com/song?id=1')).toBe('music.163.com')
    expect(normalizeHostname('open.spotify.com/track/123')).toBe('open.spotify.com')
    expect(normalizeHostname('localhost:3000')).toBe('localhost')
  })

  it('rejects non-http(s) schemes, blanks, and malformed hosts', () => {
    expect(normalizeHostname('')).toBeNull()
    expect(normalizeHostname('   ')).toBeNull()
    expect(normalizeHostname('chrome://extensions')).toBeNull()
    expect(normalizeHostname('file:///tmp/a.mp4')).toBeNull()
    expect(normalizeHostname('not a domain')).toBeNull()
    expect(normalizeHostname('justword')).toBeNull()
  })
})

describe('hostnameFromUrl', () => {
  it('extracts normalised hostnames only from http(s) URLs', () => {
    expect(hostnameFromUrl('https://www.YouTube.com/watch?v=1')).toBe('youtube.com')
    expect(hostnameFromUrl('chrome://settings')).toBeNull()
    expect(hostnameFromUrl(undefined)).toBeNull()
  })
})

describe('matchesHostname & isSiteBalanced', () => {
  it('matches exact domains and subdomains without false partial suffix matches', () => {
    expect(matchesHostname('spotify.com', 'spotify.com')).toBe(true)
    expect(matchesHostname('open.spotify.com', 'spotify.com')).toBe(true)
    expect(matchesHostname('notspotify.com', 'spotify.com')).toBe(false)
  })

  it('blacklist mode allows unlisted sites and blocks matched sites/subdomains', () => {
    const rules = [{ hostname: 'spotify.com' }]
    expect(isSiteBalanced('https://youtube.com/watch', 'blacklist', rules).allowed).toBe(true)
    expect(isSiteBalanced('https://open.spotify.com/', 'blacklist', rules).allowed).toBe(false)
  })

  it('whitelist mode blocks unlisted sites and allows only matched sites', () => {
    const rules = [{ hostname: 'youtube.com' }]
    expect(isSiteBalanced('https://www.youtube.com/watch', 'whitelist', rules).allowed).toBe(true)
    expect(isSiteBalanced('https://bilibili.com/', 'whitelist', rules).allowed).toBe(false)
  })
})

describe('sanitizeSiteRules & toggleSiteRuleList', () => {
  it('drops invalid entries, deduplicates normalised hostnames, and clamps targetLufs', () => {
    const clean = sanitizeSiteRules([
      { hostname: 'https://www.YouTube.com/watch', targetLufs: -18 },
      { hostname: 'youtube.com' }, // duplicate
      { hostname: 'chrome://extensions' }, // invalid
      { hostname: 'music.163.com', targetLufs: -99 }, // clamped to -36
      null,
    ])
    expect(clean).toEqual([
      { hostname: 'youtube.com', targetLufs: -18 },
      { hostname: 'music.163.com', targetLufs: -36 },
    ])
  })

  it('toggles a domain on and off cleanly', () => {
    const added = toggleSiteRuleList([], 'https://www.music.163.com')
    expect(added).toEqual([{ hostname: 'music.163.com' }])
    const removed = toggleSiteRuleList(added, 'music.163.com')
    expect(removed).toEqual([])
  })

  it('keeps site balanced in blacklist mode when rule has an explicit targetLufs', () => {
    const rules = [{ hostname: 'bilibili.com', targetLufs: -18 }, { hostname: 'spotify.com' }]
    const custom = isSiteBalanced('https://www.bilibili.com/video/BV1', 'blacklist', rules)
    expect(custom.allowed).toBe(true)
    expect(custom.matchedRule?.targetLufs).toBe(-18)

    const excluded = isSiteBalanced('https://open.spotify.com/', 'blacklist', rules)
    expect(excluded.allowed).toBe(false)
  })
})
