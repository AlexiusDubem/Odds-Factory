/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 *
 * Pure Football Discovery & OFI (Odds Factory Intelligence) Evaluation Engine:
 * - Multi-page SportyBet discovery (pages 1..6 across Core + Specials/Combos/Cards/Corners/Halves/Team markets).
 * - Country-Disambiguated Leagues ("England · Premier League" vs "Nigeria · Premier League" vs "Russia · Premier League").
 * - Accurate Top 10 Global Leagues detection & prioritization.
 * - Evaluates fixtures using trained OFI ML weights + Club Elo + FotMob/ESPN live stats (zero Gemini dependency).
 */
import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import {
  computeDixonColesProbs,
  enrichEventsWithOpta,
  getFotMobMatchesWindow,
  scoreSportyOutcomeWithOpta,
} from './_lib/opta-engine.js'
import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { scrapePreMatchStatsFromWeb } from './_lib/web-stats-scraper.js'
import { logPicksToLedger } from './_lib/prediction-ledger.js'
import {
  CORE_SPORTYBET_MARKET_IDS,
  EXPANDED_SCAN_MARKET_IDS,
  COMBO_SPECIAL_SCAN_MARKET_IDS,
  ALLOWED_MARKET_FAMILY_LABELS,
} from './_lib/allowed-markets.js'
import {
  createMarketAuditCollector,
  recordAvailableOutcome,
  recordQualifiedPick,
  summarizeMarketAudit,
} from './_lib/market-audit.js'
import {
  SUPPORTED_SPORTS,
  fetchMultiSportPicks,
  getMidnightWindowBounds,
  isInMidnightWindow,
} from './_lib/multi-sport-feed.js'

export const config = { maxDuration: 60 }

const MARKET_FAMILY_LABELS = ALLOWED_MARKET_FAMILY_LABELS

function parseRequestedSports(sportParam = 'football') {
  const raw = String(sportParam || 'football').toLowerCase().trim()
  if (!raw || raw === 'football' || raw === 'soccer') {
    return { sportKey: 'football', sports: ['football'] }
  }
  if (raw === 'all' || raw === 'multi' || raw === 'all_sports') {
    return { sportKey: 'all', sports: [...SUPPORTED_SPORTS] }
  }
  const tokens = raw.split(/[,\s+]+/).map((t) => t.trim()).filter(Boolean)
  const resolved = []
  for (const tok of tokens) {
    if (tok === 'football' || tok === 'soccer') {
      if (!resolved.includes('football')) resolved.push('football')
    } else if (tok === 'basketball' || tok === 'nba' || tok === 'bball') {
      if (!resolved.includes('basketball')) resolved.push('basketball')
    } else if (tok === 'ice_hockey' || tok === 'hockey' || tok === 'nhl') {
      if (!resolved.includes('ice_hockey')) resolved.push('ice_hockey')
    }
  }
  if (resolved.length === 0) return { sportKey: 'football', sports: ['football'] }
  if (resolved.length === 3) return { sportKey: 'all', sports: resolved }
  if (resolved.length === 1) return { sportKey: resolved[0], sports: resolved }
  return { sportKey: resolved.join(','), sports: resolved }
}

const responseCache = new Map()
const RESPONSE_CACHE_TTL_MS = 4 * 60 * 1000

const AMBIGUOUS_LEAGUE_TERMS = [
  'premier league',
  'premiership',
  'premier division',
  'serie a',
  'serie b',
  'primera division',
  'primera a',
  'liga 1',
  'ligue 1',
  'championship',
  'super league',
  'division 1',
  'first division',
  'second division',
  'national league',
  'fa cup',
  'super cup',
  'league cup',
]

export function disambiguateLeagueName(tournamentName = '', categoryName = '') {
  const t = String(tournamentName || '').trim()
  const c = String(categoryName || '').trim()
  if (!t) return c || 'International Football'
  if (!c) return t

  const tLow = t.toLowerCase()
  const cLow = c.toLowerCase()
  // Skip prefixing if country is already embedded or continental/international header is redundant
  if (tLow.includes(cLow) || cLow === 'international' || cLow === 'international clubs') {
    return t
  }
  const isAmbiguous = AMBIGUOUS_LEAGUE_TERMS.some((term) => tLow.includes(term))
  if (isAmbiguous) {
    return `${c} · ${t}`
  }
  // Also prefix lesser-known domestic leagues cleanly so country origin is always crystal clear
  if (!tLow.includes('uefa') && !tLow.includes('champions') && !tLow.includes('europa') && !tLow.includes('conference') && !tLow.includes('copa') && !tLow.includes('world cup')) {
    return `${c} · ${t}`
  }
  return t
}

export function isTop10FootballLeague(name = '', cat = '') {
  const n = String(name || '').toLowerCase()
  const c = String(cat || '').toLowerCase()
  if (n.includes('women') || n.includes('u21') || n.includes('u19') || n.includes('reserves')) return false

  // 1. UEFA Champions League
  if ((n.includes('champions league') || n.includes('ucl')) && !n.includes('afc') && !n.includes('caf') && !n.includes('concacaf') && !n.includes('ofc')) return true
  // 2. England Premier League (strictly England)
  if (n.includes('premier league') && (c.includes('england') || (!c && !n.includes('nigeria') && !n.includes('russia') && !n.includes('egypt') && !n.includes('ghana') && !n.includes('kenya') && !n.includes('scot')))) return true
  // 3. Spain LaLiga (strictly Spain, top flight)
  if ((n === 'laliga' || n === 'la liga' || (n.includes('laliga') && !n.includes('2') && !n.includes('hypermotion'))) && (c.includes('spain') || !c)) return true
  // 4. Italy Serie A (strictly Italy, NOT Brazil Serie A)
  if (n === 'serie a' && (c.includes('italy') || !c)) return true
  if (n.includes('serie a') && c.includes('italy') && !n.includes('serie b') && !n.includes('serie c')) return true
  // 5. Germany Bundesliga (top flight only)
  if ((n === 'bundesliga' || (n.includes('bundesliga') && !n.includes('2.') && !n.includes('3.') && !c.includes('austria'))) && (c.includes('germany') || !c)) return true
  // 6. France Ligue 1 (strictly France, not Ivory Coast)
  if (n.includes('ligue 1') && (c.includes('france') || !c)) return true
  // 7. UEFA Europa League
  if (n.includes('europa league') && !n.includes('conference')) return true
  // 8. UEFA Conference League
  if (n.includes('conference league')) return true
  // 9. Netherlands Eredivisie
  if (n.includes('eredivisie') && (c.includes('netherlands') || !c)) return true
  // 10. Portugal Primeira Liga / Liga Portugal
  if ((n.includes('primeira liga') || n.includes('liga portugal')) && !n.includes('2') && (c.includes('portugal') || !c)) return true

  return false
}

function isAmateurOrRubbishLeague(text) {
  if (!text) return false
  const lower = String(text).toLowerCase()
  return (
    lower.includes('srl') || lower.includes('simulated') ||
    lower.includes('virtual') || lower.includes('electronic') || lower.includes('efootball') ||
    lower.includes('cyber') || lower.includes('esport') || lower.includes('fifa') ||
    lower.includes('pes ')
  )
}

function getTournamentPriority(name = '', cat = '') {
  const n = String(name || '').toLowerCase()
  const c = String(cat || '').toLowerCase()

  if (isTop10FootballLeague(name, cat)) {
    if (n.includes('champions league') || n.includes('ucl')) return 1000
    if (n.includes('premier league') && c.includes('england')) return 980
    if (n.includes('laliga') || n.includes('la liga')) return 960
    if (n.includes('serie a') && c.includes('italy')) return 940
    if (n.includes('bundesliga') && c.includes('germany')) return 930
    if (n.includes('ligue 1') && c.includes('france')) return 910
    if (n.includes('europa league')) return 900
    if (n.includes('conference league')) return 880
    if (n.includes('eredivisie')) return 860
    return 850
  }

  // Tier 2 Pro Leagues worldwide (clean country-aware priority)
  if (n.includes('championship') && c.includes('england')) return 760
  if (n.includes('fa cup') || n.includes('copa del rey') || n.includes('dfb pokal') || n.includes('coppa italia') || n.includes('coupe de france') || n.includes('efl cup')) return 740
  if (n.includes('super lig') && c.includes('turkey')) return 710
  if (n.includes('pro league') && c.includes('belgium')) return 700
  if (n.includes('premiership') && c.includes('scotland')) return 690
  if (n.includes('segunda') || n.includes('serie b') || n.includes('2. bundesliga') || n.includes('ligue 2')) return 680
  if (n.includes('copa libertadores') || n.includes('copa sudamericana') || n.includes('caf champions')) return 660
  if (n.includes('npfl') || (n.includes('premier league') && c.includes('nigeria'))) return 645
  if ((n.includes('serie a') && c.includes('brazil')) || n.includes('liga profesional') || n.includes('saudi pro') || n === 'mls' || n.includes('major league soccer')) return 630
  if (n.includes('premier league') || n.includes('super league') || n.includes('eliteserien') || n.includes('allsvenskan') || n.includes('ekstraklasa') || n.includes('liga mx') || n.includes('j1 league')) return 560
  return 250
}

const WAT_OFFSET_MS = 3600000
function getWATDateParts(ms) {
  const d = new Date(ms + WAT_OFFSET_MS)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  }
}

function formatKickoff(startTimeMs) {
  if (!startTimeMs) return { text: 'Upcoming', tag: 'Upcoming', diffHours: 0 }
  const now = Date.now()
  const diffHours = (startTimeMs - now) / (3600 * 1000)
  const watMatch = getWATDateParts(startTimeMs)
  const watNow = getWATDateParts(now)
  const watTmr = getWATDateParts(now + 86400000)
  const timeStr = `${String(watMatch.hour).padStart(2, '0')}:${String(watMatch.minute).padStart(2, '0')}`
  const isSameDay = watMatch.day === watNow.day && watMatch.month === watNow.month && watMatch.year === watNow.year
  const isTomorrow = watMatch.day === watTmr.day && watMatch.month === watTmr.month && watMatch.year === watTmr.year
  const dateObj = new Date(startTimeMs + WAT_OFFSET_MS)
  const weekday = dateObj.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
  const monthDay = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

  let text = `${weekday}, ${monthDay} • ${timeStr}`
  let tag = weekday
  if (isSameDay) {
    text = `Today, ${timeStr}`
    tag = 'Today'
  } else if (isTomorrow) {
    text = `Tomorrow (${weekday}), ${timeStr}`
    tag = 'Tomorrow'
  }
  return { text, tag, diffHours: Math.round(diffHours * 10) / 10 }
}

function getDurationBounds(durationParam) {
  let timeline = '48'
  let maxHours = 24
  if (durationParam === 'midnight') {
    timeline = '24'
    maxHours = 24
  } else if (durationParam === 'tomorrow') {
    timeline = '48'
    maxHours = 48
  } else if (durationParam === 'today_tomorrow' || durationParam === '2days' || durationParam === '48h') {
    timeline = '48'
    maxHours = 48
  } else if (durationParam === '3days' || durationParam === '72h' || durationParam === '72' || durationParam === '3d') {
    timeline = '72'
    maxHours = 72
  } else if (durationParam === 'weekend') {
    timeline = '120'
    maxHours = 120
  } else if (durationParam === '1week' || durationParam === '168h' || durationParam === '168' || durationParam === 'week' || durationParam === '7d') {
    timeline = '168'
    maxHours = 168
  }
  return { timeline, maxHours }
}

function collectValidJobs(tournaments, durationParam, maxHours) {
  const validEventJobs = []
  const seenEvents = new Set()
  const now = Date.now()
  const nowWAT = getWATDateParts(now)
  const tmrWAT = getWATDateParts(now + 86400000)

  for (const t of tournaments) {
    const rawTournamentName = t.name || ''
    const categoryName = t.categoryName || t.events?.[0]?.sport?.category?.name || ''
    if (isAmateurOrRubbishLeague(rawTournamentName) || isAmateurOrRubbishLeague(categoryName)) continue

    const displayLeague = disambiguateLeagueName(rawTournamentName, categoryName)
    const tournId = t.tournamentId || `tourn-${displayLeague}`
    const top10 = isTop10FootballLeague(rawTournamentName, categoryName)
    const priority = getTournamentPriority(rawTournamentName, categoryName)
    const leagueScope = top10 ? 'top10' : priority >= 620 ? 'major' : 'global'

    for (const e of (t.events || [])) {
      if (!e.eventId || seenEvents.has(e.eventId)) continue
      const home = e.homeTeamName || ''
      const away = e.awayTeamName || ''
      const matchLabel = `${home} vs ${away}`
      if (!home || !away || isAmateurOrRubbishLeague(home) || isAmateurOrRubbishLeague(away) || isAmateurOrRubbishLeague(matchLabel)) continue

      if (e.estimateStartTime) {
        if (durationParam === 'midnight') {
          if (!isInMidnightWindow(e.estimateStartTime, now)) continue
        } else {
          if (e.estimateStartTime <= now + 5 * 60 * 1000) continue
          const diffHours = (e.estimateStartTime - now) / (3600 * 1000)
          if (diffHours < 0.08 || diffHours > maxHours) continue

          const matchWAT = getWATDateParts(e.estimateStartTime)
          const isToday = matchWAT.day === nowWAT.day && matchWAT.month === nowWAT.month && matchWAT.year === nowWAT.year
          const isTomorrow = matchWAT.day === tmrWAT.day && matchWAT.month === tmrWAT.month && matchWAT.year === tmrWAT.year

          if (durationParam === 'today' && !isToday) continue
          if (durationParam === 'tomorrow' && !isTomorrow) continue
          if ((durationParam === 'today_tomorrow' || durationParam === '2days') && !isToday && !isTomorrow) continue
          if (durationParam === '3days' && diffHours > 72) continue
          if (durationParam === 'weekend' && diffHours > 120) continue
          if ((durationParam === '1week' || durationParam === '168h') && diffHours > 168) continue
        }
      }

      if (e.status === 'Live' || e.status === 'Ended' || e.matchStatus === 'Live' || e.matchStatus === 'Ended') {
        continue
      }

      seenEvents.add(e.eventId)
      validEventJobs.push({
        eventId: e.eventId,
        tournId,
        tournamentName: displayLeague,
        rawTournamentName,
        categoryName,
        isTop10League: top10,
        leaguePriority: priority,
        leagueScope,
        homeTeam: home,
        awayTeam: away,
        leagueName: rawTournamentName,
        matchLabel,
        eventObj: e,
      })
    }
  }
  return validEventJobs
}

function extract1x2Context(markets = []) {
  const m1 = markets.find((m) => String(m.id) === '1') || markets.find((m) => String(m.id) === '60100')
  if (!m1 || !Array.isArray(m1.outcomes)) return {}
  let homeOdds = null
  let drawOdds = null
  let awayOdds = null
  for (const o of m1.outcomes) {
    const d = (o.desc || '').toLowerCase()
    const id = String(o.id)
    const val = parseFloat(o.odds)
    if (!val || isNaN(val)) continue
    if (id === '1' || d === 'home' || d === '1') homeOdds = val
    else if (id === '2' || d === 'draw' || d === 'x') drawOdds = val
    else if (id === '3' || d === 'away' || d === '2') awayOdds = val
  }
  return { homeOdds, drawOdds, awayOdds }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { duration = 'today', force = '', sport = 'football', bookmaker = 'sportybet' } = req.query || {}
  const requestedDuration = String(duration).toLowerCase()
  const primaryBookmaker = /^football/i.test(String(bookmaker || '')) ? 'football' : 'sportybet'
  const secondaryBookmaker = primaryBookmaker === 'football' ? 'sportybet' : 'football'
  const BOOKMAKER_ORIGINS = {
    sportybet: 'https://www.sportybet.com',
    football: 'https://www.football.com',
  }
  const { sportKey, sports: requestedSports } = parseRequestedSports(sport)
  const includesFootball = requestedSports.includes('football')
  const extraSports = requestedSports.filter((s) => s !== 'football')
  const cacheKey = `${requestedDuration}:${sportKey}:${primaryBookmaker}`

  const cached = responseCache.get(cacheKey)
  if (!force && cached && Date.now() - cached.ts < RESPONSE_CACHE_TTL_MS) {
    if (Array.isArray(cached.payload?.picks) && cached.payload.picks.length > 0) {
      await logPicksToLedger(cached.payload.picks, 'today-sure-picks-cached').catch(() => {})
    }
    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json({ ...cached.payload, cached: true })
  }

  const { timeline, maxHours } = getDurationBounds(requestedDuration)
  const midnightWindow = requestedDuration === 'midnight' ? getMidnightWindowBounds(Date.now()) : null

  try {
    // Fast path: Basketball and/or Ice Hockey only (no football scan needed)
    if (!includesFootball && extraSports.length > 0) {
      let effectiveMsDuration = requestedDuration
      let autoExpandedFrom = null
      let multi = await fetchMultiSportPicks({
        sports: extraSports,
        duration: effectiveMsDuration,
        maxHours,
        bookmaker: primaryBookmaker,
      })
      if (effectiveMsDuration === 'today' && multi.totalScannedFixtures < 10) {
        const wider48 = await fetchMultiSportPicks({
          sports: extraSports,
          duration: 'today_tomorrow',
          maxHours: 48,
          bookmaker: primaryBookmaker,
        })
        if (wider48.totalScannedFixtures > multi.totalScannedFixtures) {
          multi = wider48
          autoExpandedFrom = 'today'
          effectiveMsDuration = 'today_tomorrow'
        }
        if (multi.totalScannedFixtures < 10) {
          const wider72 = await fetchMultiSportPicks({
            sports: extraSports,
            duration: '3days',
            maxHours: 72,
            bookmaker: primaryBookmaker,
          })
          if (wider72.totalScannedFixtures > multi.totalScannedFixtures) {
            multi = wider72
            autoExpandedFrom = 'today'
            effectiveMsDuration = '3days'
          }
        }
      }
      const rankedPicks = selectFeedPicks(multi.picks)
      const discoveredMarkets = rebuildDiscoveredMarkets(rankedPicks)
      const payload = {
        success: true,
        bookmaker: primaryBookmaker,
        duration: effectiveMsDuration,
        requestedDuration,
        sport: sportKey,
        sports: requestedSports,
        midnightWindow,
        autoExpandedFrom,
        maxHours: effectiveMsDuration === '3days' ? 72 : effectiveMsDuration === 'today_tomorrow' ? 48 : maxHours,
        totalScannedFixtures: multi.totalScannedFixtures,
        count: rankedPicks.length,
        optaVerifiedFixtures: 0,
        skippedNoDataFixtures: 0,
        enrichmentHealth: null,
        competitionsCount: multi.competitions.length,
        competitions: multi.competitions,
        discoveredMarkets,
        marketAudit: null,
        fetchedAt: new Date().toISOString(),
        picks: rankedPicks,
      }
      if (rankedPicks.length > 0) {
        responseCache.set(cacheKey, { ts: Date.now(), payload })
        await logPicksToLedger(rankedPicks.slice(0, 80), 'today-sure-picks-multisport').catch(() => {})
      }
      res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
      return res.status(200).json(payload)
    }

    const extraSportsPromise =
      extraSports.length > 0
        ? fetchMultiSportPicks({
            sports: extraSports,
            duration: requestedDuration,
            maxHours,
            bookmaker: primaryBookmaker,
          }).catch(() => ({ picks: [], competitions: [], totalScannedFixtures: 0 }))
        : Promise.resolve({ picks: [], competitions: [], totalScannedFixtures: 0 })
    // Full-slate scan across Core + Expanded + Combo/OR-Combo/Clean-Sheet markets on SportyBet or Football.com
    const ALL_SCAN_MARKET_IDS = [...new Set([
      ...CORE_SPORTYBET_MARKET_IDS,
      ...EXPANDED_SCAN_MARKET_IDS,
      ...COMBO_SPECIAL_SCAN_MARKET_IDS,
    ])]
    const HALF_SPLIT = Math.ceil(ALL_SCAN_MARKET_IDS.length / 2)
    const CHUNK_ALL = ALL_SCAN_MARKET_IDS.join('%2C')
    const CHUNK_HALF_1 = ALL_SCAN_MARKET_IDS.slice(0, HALF_SPLIT).join('%2C')
    const CHUNK_HALF_2 = ALL_SCAN_MARKET_IDS.slice(HALF_SPLIT).join('%2C')

    const REGION_ORDER = ['ng', 'ke', 'gh', 'tz']
    const HOST_ORDER = [primaryBookmaker, secondaryBookmaker]
    const fetchChunk = async (marketParam, queryTimeline, pageNum = 1) => {
      if (!marketParam) return { ok: false, tournaments: [], totalNum: 0 }
      const attempt = async (hostKey = primaryBookmaker, regionCode = 'ng') => {
        const origin = BOOKMAKER_ORIGINS[hostKey] || BOOKMAKER_ORIGINS.sportybet
        try {
          const resp = await fetch(
            `${origin}/api/${regionCode}/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${marketParam}&pageSize=100&pageNum=${pageNum}&timeline=${queryTimeline}&_t=${Date.now()}`,
            {
              headers: {
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                'Origin': origin,
                'Referer': `${origin}/${regionCode}/`,
              },
              signal: AbortSignal.timeout(6500),
            }
          )
          const text = await resp.text()
          if (!text || !text.trim().startsWith('{')) return null
          const body = JSON.parse(text)
          if (body?.bizCode === 19411) return { rateLimited: true, tournaments: [], totalNum: 0 }
          const tournaments = body?.data?.tournaments || []
          if (body?.bizCode !== 10000 && tournaments.length === 0) return null
          return {
            ok: true,
            bookmaker: hostKey,
            region: regionCode,
            tournaments,
            totalNum: Number(body?.data?.totalNum || 0),
          }
        } catch {
          return null
        }
      }
      for (const hostKey of HOST_ORDER) {
        for (let i = 0; i < REGION_ORDER.length; i++) {
          const res = await attempt(hostKey, REGION_ORDER[i])
          if (res?.ok) return res
          if (res?.rateLimited) break
          if (i < REGION_ORDER.length - 1) {
            await new Promise((r) => setTimeout(r, 180))
          }
        }
      }
      return { ok: false, tournaments: [], totalNum: 0 }
    }

    const mergeTournamentLists = (lists) => {
      const mergedTournaments = new Map()
      for (const list of lists) {
        for (const t of list) {
          const tKey = t.tournamentId || `${t.categoryName || ''}:${t.name || ''}`
          if (!mergedTournaments.has(tKey)) {
            mergedTournaments.set(tKey, {
              ...t,
              events: (t.events || []).map((ev) => ({ ...ev, markets: [...(ev.markets || [])] })),
            })
            continue
          }
          const targetT = mergedTournaments.get(tKey)
          const evMap = new Map(targetT.events.map((ev) => [ev.eventId, ev]))
          for (const ev of (t.events || [])) {
            const existing = evMap.get(ev.eventId)
            if (!existing) {
              const cloned = { ...ev, markets: [...(ev.markets || [])] }
              targetT.events.push(cloned)
              evMap.set(ev.eventId, cloned)
            } else if (Array.isArray(ev.markets)) {
              const seenMkts = new Set(existing.markets.map((m) => `${m.id}-${m.specifier || ''}`))
              for (const m of ev.markets) {
                const mk = `${m.id}-${m.specifier || ''}`
                if (!seenMkts.has(mk)) {
                  existing.markets.push(m)
                  seenMkts.add(mk)
                }
              }
            }
          }
        }
      }
      return [...mergedTournaments.values()]
    }

    const fetchFootballTournamentsMultiPage = async (queryTimeline) => {
      const p1All = await fetchChunk(CHUNK_ALL, queryTimeline, 1)
      let usedHalves = false
      let p1Lists = []
      let p1TotalNum = Number(p1All?.totalNum || 0)

      if (Array.isArray(p1All?.tournaments) && p1All.tournaments.length > 0) {
        p1Lists = [p1All.tournaments]
      } else {
        usedHalves = true
        const p1Half1 = await fetchChunk(CHUNK_HALF_1, queryTimeline, 1)
        await new Promise((r) => setTimeout(r, 150))
        const p1Half2 = await fetchChunk(CHUNK_HALF_2, queryTimeline, 1)
        p1TotalNum = Number(p1Half1?.totalNum || p1Half2?.totalNum || 0)
        if (p1Half1?.tournaments?.length) p1Lists.push(p1Half1.tournaments)
        if (p1Half2?.tournaments?.length) p1Lists.push(p1Half2.tournaments)
      }

      if (p1TotalNum <= 100) {
        return mergeTournamentLists(p1Lists)
      }

      const totalPages = Math.min(20, Math.ceil(p1TotalNum / 100))
      const extraLists = []
      const BATCH_SIZE = 3
      for (let startPg = 2; startPg <= totalPages; startPg += BATCH_SIZE) {
        const batchReqs = []
        for (let pg = startPg; pg < Math.min(totalPages + 1, startPg + BATCH_SIZE); pg++) {
          if (usedHalves) {
            batchReqs.push(fetchChunk(CHUNK_HALF_1, queryTimeline, pg))
            batchReqs.push(fetchChunk(CHUNK_HALF_2, queryTimeline, pg))
          } else {
            batchReqs.push(fetchChunk(CHUNK_ALL, queryTimeline, pg))
          }
        }
        const batchRes = await Promise.all(batchReqs)
        for (const r of batchRes) {
          if (r?.tournaments?.length) extraLists.push(r.tournaments)
        }
        if (startPg + BATCH_SIZE <= totalPages) {
          await new Promise((r) => setTimeout(r, 150))
        }
      }
      return mergeTournamentLists([...p1Lists, ...extraLists])
    }

    const effectiveQueryTimeline = requestedDuration === 'today' ? '24' : timeline
    let [tournaments] = await Promise.all([
      fetchFootballTournamentsMultiPage(effectiveQueryTimeline),
      getFotMobMatchesWindow(Math.min(5, Math.max(2, Math.ceil(maxHours / 24)))).catch(() => []),
    ])

    tournaments.sort(
      (a, b) =>
        getTournamentPriority(b.name, b.categoryName) -
        getTournamentPriority(a.name, a.categoryName)
    )

    let effectiveDuration = requestedDuration
    let effectiveMaxHours = maxHours
    let autoExpandedFrom = null
    let validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)

    // NEVER silently auto-expand 'midnight' into daytime fixtures — midnight stays strictly overnight (00:00–09:30 WAT)
    if (validEventJobs.length < 24 && (requestedDuration === 'today' || requestedDuration === 'tomorrow')) {
      autoExpandedFrom = requestedDuration
      effectiveDuration = 'today_tomorrow'
      effectiveMaxHours = 48
      tournaments = await fetchFootballTournamentsMultiPage('48')
      tournaments.sort(
        (a, b) =>
          getTournamentPriority(b.name, b.categoryName) -
          getTournamentPriority(a.name, a.categoryName)
      )
      validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)

      if (validEventJobs.length < 24) {
        effectiveDuration = '3days'
        effectiveMaxHours = 72
        tournaments = await fetchFootballTournamentsMultiPage('72')
        tournaments.sort(
          (a, b) =>
            getTournamentPriority(b.name, b.categoryName) -
            getTournamentPriority(a.name, a.categoryName)
        )
        validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)
      }
    }

    const scoreJobs = async (jobs) => {
      const auditCollector = createMarketAuditCollector()
      if (jobs.length === 0) {
        return { extractedPicks: [], verifiedCompCounts: new Map(), dynamicMarketMap: new Map(), verifiedCount: 0, skippedNoDataFixtures: 0, auditCollector }
      }
      const daysAhead = Math.min(5, Math.max(2, Math.ceil(effectiveMaxHours / 24)))
      const optaMap = await enrichEventsWithOpta(jobs, daysAhead, 48)

      const extractedPicks = []
      const verifiedCompCounts = new Map()
      const dynamicMarketMap = new Map()
      let verifiedCount = 0
      let skippedNoDataFixtures = 0

      // Batch pre-scrape up to 14 unmatched non-OFI fixtures concurrently (3.0s cap)
      const unmatchedForWeb = []
      const ofiFallbackMap = new Map()
      for (const job of jobs) {
        if (optaMap.has(job.eventId)) continue
        const ofiOnly = predictFixtureWithOFI(job.homeTeam, job.awayTeam, job.tournamentName)
        ofiFallbackMap.set(job.eventId, ofiOnly)
        if (!ofiOnly?.knownClubsMatched && unmatchedForWeb.length < 14) {
          unmatchedForWeb.push(job)
        }
      }
      const webScrapeMap = new Map()
      if (unmatchedForWeb.length > 0) {
        await Promise.race([
          Promise.all(
            unmatchedForWeb.map(async (job) => {
              const ctx = await scrapePreMatchStatsFromWeb(job.homeTeam, job.awayTeam, job.tournamentName, {
                timeoutMs: 2600,
                includeNews: false,
                allowFirecrawl: false,
              }).catch(() => null)
              if (ctx) webScrapeMap.set(job.eventId, ctx)
            })
          ),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ])
      }

      for (const job of jobs) {
        const {
          eventId,
          tournId,
          tournamentName: displayLeague,
          rawTournamentName,
          categoryName,
          isTop10League,
          leaguePriority,
          leagueScope,
          homeTeam: home,
          awayTeam: away,
          matchLabel,
          eventObj: e,
        } = job

        if (!optaMap.has(eventId)) {
          const ofiOnly = ofiFallbackMap.get(eventId) || predictFixtureWithOFI(home, away, displayLeague)
          const webCtx = webScrapeMap.get(eventId) || null
          if (!ofiOnly?.knownClubsMatched && !webCtx?.hasScrapedData) {
            skippedNoDataFixtures++
            continue
          }
          const expH = ofiOnly?.expectedHomeGoals ?? (webCtx?.avgGoalPerTeam || 1.35)
          const expA = ofiOnly?.expectedAwayGoals ?? (webCtx?.avgGoalPerTeam || 1.15)
          const p = ofiOnly?.probs || {}
          const dc = computeDixonColesProbs(expH, expA)
          optaMap.set(eventId, {
            source: webCtx?.hasScrapedData ? `${webCtx.source}_PLUS_OFI` : 'OFI_HISTORICAL_CLUB_MODEL',
            ofiProfile: ofiOnly,
            homeRank: null,
            awayRank: null,
            homeXgPerGame: Number(expH.toFixed(2)),
            awayXgPerGame: Number(expA.toFixed(2)),
            homeXgaPerGame: Number(expA.toFixed(2)),
            awayXgaPerGame: Number(expH.toFixed(2)),
            projectedTotalXg: Number((expH + expA).toFixed(2)),
            projectedCorners: ofiOnly?.projectedCorners ?? 9.4,
            homeFormStr: webCtx?.homeForm?.join('-') || 'N/A',
            awayFormStr: webCtx?.awayForm?.join('-') || 'N/A',
            h2hSummary: webCtx?.bullets?.[0] || null,
            optaInsights: webCtx?.bullets || [],
            flags: {
              homeOverperf: false,
              awayOverperf: false,
              lowScoringGrind: (expH + expA) < 2.05,
            },
            probs: {
              ...dc,
              homeWin: p.homeWin ?? dc.homeWin,
              draw: p.draw ?? dc.draw,
              awayWin: p.awayWin ?? dc.awayWin,
              dc1X: p.dc1X ?? dc.dc1X,
              dcX2: p.dcX2 ?? dc.dcX2,
              dc12: p.dc12 ?? dc.dc12,
              over1_5: p.over15 ?? dc.over1_5,
              over2_5: p.over25 ?? dc.over2_5,
              over3_5: p.over35 ?? dc.over3_5,
              bttsYes: p.bttsYes ?? dc.bttsYes,
            },
          })
        }
        const resolvedOpta = optaMap.get(eventId)
        if (!resolvedOpta) {
          skippedNoDataFixtures++
          continue
        }

        verifiedCount++
        const ko = formatKickoff(e.estimateStartTime)
        const matchContext = extract1x2Context(e.markets || [])
        let matchHadQualifiedPick = false

        for (const m of (e.markets || [])) {
          const mId = String(m.id)
          const mDesc = m.desc || ''
          const specifier = m.specifier || ''

          for (const o of (m.outcomes || [])) {
            const odds = parseFloat(o.odds)
            recordAvailableOutcome(auditCollector, { marketId: mId, marketName: mDesc, odds })
            const scored = scoreSportyOutcomeWithOpta(
              mId,
              mDesc,
              specifier,
              String(o.id),
              (o.desc || '').trim(),
              odds,
              resolvedOpta,
              home,
              away,
              displayLeague,
              { minOdds: 1.15, maxOdds: 3.25, requirePositiveOpta: true, allowOver05: false, matchContext }
            )
            if (!scored) continue

            recordQualifiedPick(auditCollector, scored)
            matchHadQualifiedPick = true

            const fam = scored.marketFamily
            if (!dynamicMarketMap.has(fam)) {
              const meta = MARKET_FAMILY_LABELS[fam] || { label: fam, desc: 'OFI verified markets' }
              dynamicMarketMap.set(fam, {
                id: fam,
                label: meta.label,
                desc: meta.desc,
                pickCount: 0,
                eventIds: new Set(),
                sampleBadges: new Set(),
              })
            }
            const dm = dynamicMarketMap.get(fam)
            dm.pickCount++
            dm.eventIds.add(eventId)
            if (dm.sampleBadges.size < 4) dm.sampleBadges.add(scored.badgeLabel)

            extractedPicks.push({
              id: `live-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
              eventId,
              tournamentId: tournId,
              matchLabel,
              homeTeam: home,
              awayTeam: away,
              league: displayLeague,
              rawLeague: rawTournamentName,
              country: categoryName || 'International',
              isTop10League,
              leaguePriority,
              sport: 'football',
              leagueScope,
              kickoff: ko.text,
              kickoffTag: ko.tag,
              estimateStartTime: e.estimateStartTime || null,
              hoursFromNow: ko.diffHours,
              ofiVersion: resolvedOpta.ofiProfile?.version || null,
              homeElo: resolvedOpta.ofiProfile?.homeElo || null,
              awayElo: resolvedOpta.ofiProfile?.awayElo || null,
              ...scored,
            })
          }
        }

        if (matchHadQualifiedPick) {
          if (!verifiedCompCounts.has(tournId)) {
            verifiedCompCounts.set(tournId, {
              id: tournId,
              name: displayLeague,
              rawName: rawTournamentName,
              categoryName: categoryName || 'International',
              isTop10League,
              priority: leaguePriority,
              eventCount: 0,
              tier: isTop10League ? 'major' : leaguePriority >= 620 ? 'secondary' : 'other',
              sport: 'football',
            })
          }
          verifiedCompCounts.get(tournId).eventCount++
        }
      }

      const enrichmentCounts = {
        totalFixtures: jobs.length,
        espnMatched: 0,
        fotmobMatched: 0,
        h2hMatched: 0,
        webScrapedMatched: 0,
        eloFallbackOnly: 0,
        skippedNoData: skippedNoDataFixtures,
      }
      for (const [, optaVal] of optaMap.entries()) {
        const src = String(optaVal?.source || '').toUpperCase()
        if (src.includes('ESPN')) enrichmentCounts.espnMatched++
        else if (src.includes('FOTMOB')) enrichmentCounts.fotmobMatched++
        else if (src.includes('SCRAP') || src.includes('WEB') || src.includes('SOFASCORE') || src.includes('FBREF')) enrichmentCounts.webScrapedMatched++
        else enrichmentCounts.eloFallbackOnly++
        if (optaVal?.h2h || optaVal?.matchDossier?.h2h || optaVal?.h2hSummary) {
          enrichmentCounts.h2hMatched++
        }
      }
      const liveMatched = enrichmentCounts.espnMatched + enrichmentCounts.fotmobMatched + enrichmentCounts.webScrapedMatched
      const enrichmentHealth = {
        ...enrichmentCounts,
        liveEnrichmentRatePct: jobs.length > 0 ? Number(((liveMatched / jobs.length) * 100).toFixed(1)) : 0,
        h2hCoveragePct: jobs.length > 0 ? Number(((enrichmentCounts.h2hMatched / jobs.length) * 100).toFixed(1)) : 0,
      }

      return { extractedPicks, verifiedCompCounts, dynamicMarketMap, verifiedCount, skippedNoDataFixtures, auditCollector, enrichmentHealth }
    }

    let result = await scoreJobs(validEventJobs)

    if (result.extractedPicks.length === 0 && effectiveDuration === 'today') {
      autoExpandedFrom = 'today'
      effectiveDuration = 'today_tomorrow'
      effectiveMaxHours = 48
      const expandedJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)
      if (expandedJobs.length > 0) {
        result = await scoreJobs(expandedJobs)
      }
    }

    const extraMulti = await extraSportsPromise
    const mergedRawPicks = extraMulti.picks.length > 0
      ? [...result.extractedPicks, ...extraMulti.picks]
      : result.extractedPicks
    const rankedPicks = selectFeedPicks(mergedRawPicks)
    const discoveredCompetitions = [
      ...result.verifiedCompCounts.values(),
      ...(extraMulti.competitions || []),
    ].sort(
      (a, b) => (b.priority || 0) - (a.priority || 0)
    )

    const discoveredMarkets = rebuildDiscoveredMarkets(rankedPicks)
    const marketAudit = summarizeMarketAudit(result.auditCollector, rankedPicks)

    const payload = {
      success: true,
      bookmaker: primaryBookmaker,
      duration: effectiveDuration,
      requestedDuration,
      sport: sportKey,
      sports: requestedSports,
      midnightWindow,
      autoExpandedFrom,
      maxHours: effectiveMaxHours,
      totalScannedFixtures: validEventJobs.length + (extraMulti.totalScannedFixtures || 0),
      count: rankedPicks.length,
      optaVerifiedFixtures: result.verifiedCount,
      skippedNoDataFixtures: result.skippedNoDataFixtures,
      enrichmentHealth: result.enrichmentHealth || null,
      competitionsCount: discoveredCompetitions.length,
      competitions: discoveredCompetitions,
      discoveredMarkets,
      marketAudit,
      fetchedAt: new Date().toISOString(),
      picks: rankedPicks,
    }

    if (rankedPicks.length > 0) {
      responseCache.set(cacheKey, { ts: Date.now(), payload })
      // Persist every shown pre-kickoff pick & price to Firestore ledger (immutable, awaited)
      await logPicksToLedger(rankedPicks, 'today-sure-picks').catch(() => {})
    }

    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json(payload)
  } catch (error) {
    console.error('Error fetching today sure picks:', error)
    const stale = responseCache.get(cacheKey)
    if (stale?.payload) {
      res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=300')
      return res.status(200).json({ ...stale.payload, cached: true, stale: true })
    }
    return res.status(200).json({
      success: true,
      duration: requestedDuration,
      requestedDuration,
      sport: 'football',
      totalScannedFixtures: 0,
      count: 0,
      optaVerifiedFixtures: 0,
      skippedNoDataFixtures: 0,
      competitionsCount: 0,
      competitions: [],
      discoveredMarkets: [],
      fetchedAt: new Date().toISOString(),
      picks: [],
      error: 'Live feed temporarily unavailable',
    })
  }
}

import { scorePickByValue } from './_lib/selection-ranker.js'

function existingPickRank(p) {
  return scorePickByValue(p)
}

function slimPick(p) {
  const insights = Array.isArray(p?.optaStats?.optaInsights) ? p.optaStats.optaInsights.slice(0, 2) : []
  if (!p?.optaStats) return p
  return {
    ...p,
    optaStats: {
      ...p.optaStats,
      optaInsights: insights,
    },
  }
}

function selectFeedPicks(picks = []) {
  const byEvent = new Map()
  for (const pick of picks) {
    const key = pick.eventId || pick.id
    if (!byEvent.has(key)) byEvent.set(key, [])
    byEvent.get(key).push(pick)
  }
  const PRIORITY_MARKET_IDS = new Set(['60301', '60045', '60101', '52', '900041', '900984'])
  const bestPerFixture = []
  for (const group of byEvent.values()) {
    group.sort((a, b) => existingPickRank(b) - existingPickRank(a))
    // Preserve top pick from each distinct market family first so 1X2, Corners, Goals, BTTS, DC, Specials stay available
    const chosen = []
    const chosenIds = new Set()
    const seenFamilies = new Set()
    const seenMarketIds = new Set()
    for (const pick of group) {
      const fam = pick.marketFamily || 'specials'
      if (!seenFamilies.has(fam)) {
        seenFamilies.add(fam)
        seenMarketIds.add(String(pick.marketId || ''))
        chosen.push(slimPick(pick))
        chosenIds.add(pick.id)
      }
      if (chosen.length >= 12) break
    }
    // Preserve flagship Football.com/SportyBet options (Any Team 2UP 60301, Any Team O1.5 60045, etc.)
    for (const pick of group) {
      if (chosen.length >= 18) break
      const mId = String(pick.marketId || '')
      if (PRIORITY_MARKET_IDS.has(mId) && !chosenIds.has(pick.id) && !seenMarketIds.has(mId)) {
        seenMarketIds.add(mId)
        chosen.push(slimPick(pick))
        chosenIds.add(pick.id)
      }
    }
    for (const pick of group) {
      if (chosen.length >= 20) break
      const mId = String(pick.marketId || '')
      if (!chosenIds.has(pick.id) && !seenMarketIds.has(mId)) {
        seenMarketIds.add(mId)
        chosen.push(slimPick(pick))
        chosenIds.add(pick.id)
      }
    }
    for (const pick of group) {
      if (chosen.length >= 20) break
      if (!chosenIds.has(pick.id)) {
        chosen.push(slimPick(pick))
        chosenIds.add(pick.id)
      }
    }
    bestPerFixture.push(...chosen)
  }
  bestPerFixture.sort((a, b) => existingPickRank(b) - existingPickRank(a))

  // Reserve fair slots per present marketFamily before slicing at 1800 so minority families
  // (e.g. cards, dnb, handicap, btts, halves, corners) are never crowded out by goals/DC.
  const MAX_FEED_PICKS = 1800
  const PER_FAMILY_RESERVE = 80
  const reserved = []
  const reservedIds = new Set()
  const familyCounts = new Map()

  for (const pick of bestPerFixture) {
    const fam = pick.marketFamily || 'specials'
    const count = familyCounts.get(fam) || 0
    if (count < PER_FAMILY_RESERVE) {
      familyCounts.set(fam, count + 1)
      reserved.push(pick)
      reservedIds.add(pick.id)
    }
  }

  const finalPicks = [...reserved]
  for (const pick of bestPerFixture) {
    if (finalPicks.length >= MAX_FEED_PICKS) break
    if (!reservedIds.has(pick.id)) {
      finalPicks.push(pick)
      reservedIds.add(pick.id)
    }
  }

  finalPicks.sort((a, b) => existingPickRank(b) - existingPickRank(a))
  return finalPicks.slice(0, MAX_FEED_PICKS)
}

function rebuildDiscoveredMarkets(picks = []) {
  const map = new Map()
  for (const p of picks) {
    const fam = p.marketFamily || 'specials'
    if (!map.has(fam)) {
      const meta = MARKET_FAMILY_LABELS[fam] || { label: fam, desc: 'OFI verified markets' }
      map.set(fam, {
        id: fam,
        label: meta.label,
        desc: meta.desc,
        pickCount: 0,
        eventIds: new Set(),
        sampleBadges: new Set(),
      })
    }
    const dm = map.get(fam)
    dm.pickCount++
    if (p.eventId) dm.eventIds.add(p.eventId)
    if (p.badgeLabel && dm.sampleBadges.size < 4) dm.sampleBadges.add(p.badgeLabel)
  }
  return [...map.values()]
    .map((m) => ({
      id: m.id,
      label: m.label,
      desc: m.desc,
      pickCount: m.pickCount,
      fixtureCount: m.eventIds.size,
      examples: [...m.sampleBadges],
    }))
    .sort((a, b) => b.fixtureCount - a.fixtureCount)
}
