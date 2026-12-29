/**
 * Odds Factory — Unified OFI + Live Scraper (News & Stats) Intelligence Helper
 *
 * Ensures EVERY pick — discovered, audited, fixture-analyzed, batch-explained,
 * or processed by the AI Analyst Chat — is evaluated by BOTH:
 *   1. OFI ML / Elo / Expected-Goals Engine (`predictFixtureWithOFI`)
 *   2. Multi-Source Web Scraper (Bing News RSS, BBC Sport RSS, DuckDuckGo HTML,
 *      optional Python BeautifulSoup service, and Firecrawl news/injuries)
 */

import { predictFixtureWithOFI } from './ofi-runtime.js'
import { scrapePreMatchStatsFromWeb } from './web-stats-scraper.js'
import { researchFixtureContext } from './firecrawl-researcher.js'

const INJURY_SIGNAL_RE = /\b(injur(?:y|ed|ies)|ruled out|suspended|suspension|sidelined|doubtful|miss(?:es|ing)|knock|absent|red card|ban)\b/i

function dedupeLines(lines = [], max = 5) {
  const seen = new Set()
  const out = []
  for (const raw of lines) {
    const clean = String(raw || '').trim()
    if (!clean || clean.length < 15) continue
    const key = clean.toLowerCase().slice(0, 65)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

/**
 * Runs OFI prediction + Web News/Stats Scraper + Firecrawl News together for one fixture.
 */
export async function analyzeWithOFIAndScraper(homeTeam = '', awayTeam = '', league = '', options = {}) {
  const h = String(homeTeam || '').trim()
  const a = String(awayTeam || '').trim()
  const timeoutMs = Number(options.timeoutMs) || 3000
  const allowFirecrawl = options.allowFirecrawl !== false

  const [ofi, webScrape, firecrawl] = await Promise.all([
    Promise.resolve(predictFixtureWithOFI(h, a, league, { matchDate: options.matchDate || '' })),
    scrapePreMatchStatsFromWeb(h, a, league, { timeoutMs, allowFirecrawl: false }).catch(() => ({
      hasScrapedData: false,
      source: 'none',
      homeForm: [],
      awayForm: [],
      avgGoalPerTeam: null,
      injuries: [],
      bullets: [],
    })),
    allowFirecrawl
      ? researchFixtureContext(h, a, league, { timeoutMs: Math.min(3500, timeoutMs + 500) }).catch(() => ({
          available: false,
          bullets: [],
          injuries: [],
          tacticalUpdates: [],
          hasImpactSignal: false,
        }))
      : Promise.resolve({ available: false, bullets: [], injuries: [], tacticalUpdates: [], hasImpactSignal: false }),
  ])

  const mergedBullets = dedupeLines([
    ...(firecrawl?.bullets || []),
    ...(webScrape?.injuries || []),
    ...(webScrape?.bullets || []),
  ], 5)

  const mergedInjuries = dedupeLines([
    ...(firecrawl?.injuries || []),
    ...(webScrape?.injuries || []),
    ...mergedBullets.filter((b) => INJURY_SIGNAL_RE.test(b)),
  ], 4)

  const homeFormStr = webScrape?.homeForm?.length ? webScrape.homeForm.join('-') : ''
  const awayFormStr = webScrape?.awayForm?.length ? webScrape.awayForm.join('-') : ''

  const hasNews = mergedBullets.length > 0 || mergedInjuries.length > 0
  const hasStats = Boolean(ofi || webScrape?.avgGoalPerTeam || homeFormStr || awayFormStr)
  const sources = []
  if (ofi) sources.push(ofi.version || 'OFI')
  if (webScrape?.hasScrapedData) sources.push(webScrape.source || 'WEB_SCRAPER')
  if (firecrawl?.available) sources.push('FIRECRAWL_NEWS')

  const evidenceParts = []
  if (ofi) {
    evidenceParts.push(
      `OFI Elo ${h} ${Math.round(ofi.homeElo ?? 1500)} vs ${a} ${Math.round(ofi.awayElo ?? 1500)} · Exp Goals ${ofi.expectedHomeGoals ?? '—'}–${ofi.expectedAwayGoals ?? '—'}`
    )
  }
  if (homeFormStr || awayFormStr) {
    evidenceParts.push(`Scraped Form: ${h} (${homeFormStr || '—'}) vs ${a} (${awayFormStr || '—'})`)
  }
  if (mergedInjuries.length > 0) {
    evidenceParts.push(`Injury/Squad Alert: ${mergedInjuries[0]}`)
  } else if (mergedBullets.length > 0) {
    evidenceParts.push(`Live News: ${mergedBullets[0]}`)
  }

  return {
    homeTeam: h,
    awayTeam: a,
    league,
    ofi,
    webScrape,
    firecrawl,
    hasData: hasNews || hasStats,
    hasNews,
    hasInjuryAlert: mergedInjuries.length > 0,
    injuries: mergedInjuries,
    bullets: mergedBullets,
    tacticalUpdates: firecrawl?.tacticalUpdates || [],
    homeFormStr,
    awayFormStr,
    sources,
    summaryLine: evidenceParts.join(' | '),
  }
}

/**
 * Concurrently analyzes a batch of fixtures with OFI + Scraper (news & stats).
 */
export async function batchAnalyzeWithOFIAndScraper(fixtures = [], options = {}) {
  const maxFixtures = Number(options.maxFixtures) || 8
  const timeoutMs = Number(options.timeoutMs) || 2600
  const allowFirecrawl = options.allowFirecrawl !== false
  const map = new Map()

  if (!Array.isArray(fixtures) || fixtures.length === 0) return map

  const seen = new Set()
  const unique = []
  for (const f of fixtures) {
    const h = String(f?.homeTeam || (f?.matchLabel || '').split(' vs ')[0] || '').trim()
    const a = String(f?.awayTeam || (f?.matchLabel || '').split(' vs ')[1] || '').trim()
    if (!h || !a) continue
    const key = `${h.toLowerCase()}::${a.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({
      eventId: f.eventId || f.id || `${h} vs ${a}`,
      matchLabel: f.matchLabel || `${h} vs ${a}`,
      homeTeam: h,
      awayTeam: a,
      league: f.league || f.leagueName || 'Football',
    })
    if (unique.length >= maxFixtures) break
  }

  await Promise.race([
    Promise.all(
      unique.map(async (f) => {
        const intel = await analyzeWithOFIAndScraper(f.homeTeam, f.awayTeam, f.league, {
          timeoutMs,
          allowFirecrawl,
        }).catch(() => null)
        if (intel) {
          map.set(f.eventId, intel)
          map.set(f.matchLabel, intel)
        }
      })
    ),
    new Promise((resolve) => setTimeout(resolve, timeoutMs + 1200)),
  ])

  return map
}
