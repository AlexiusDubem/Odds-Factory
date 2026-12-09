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
  EXPANDED_SPORTYBET_MARKET_IDS,
  getFotMobMatchesWindow,
  scoreSportyOutcomeWithOpta,
} from './_lib/opta-engine.js'
import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { scrapePreMatchStatsFromWeb } from './_lib/web-stats-scraper.js'

export const config = { maxDuration: 60 }

const MARKET_FAMILY_LABELS = {
  early_payout: { label: '1UP & 2UP Early Payout', desc: 'Auto-win when your team goes 1 or 2 goals ahead' },
  match_result: { label: 'Match Result, DNB & HT/FT', desc: '1X2, Home/Away Draw No Bet, Half-Time/Full-Time' },
  double_chance: { label: 'Double Chance', desc: '1X (Home or Draw), X2 (Away or Draw), 12 (Home or Away)' },
  goals: { label: 'Total Goals & Multigoals', desc: 'Over/Under 0.5–3.5, Asian Over 2/3, Multigoals' },
  btts: { label: 'Both Teams to Score (GG)', desc: 'BTTS Yes / No full-time & halves' },
  halves: { label: '1st & 2nd Half Markets', desc: '1H/2H Over 0.5 & 1.5, 1H/2H 1X2 & Double Chance' },
  team_goals: { label: 'Team Goals & Clean Sheets', desc: 'Home/Away Over 0.5/1.5/2.5, Clean Sheet, Win Either Half' },
  corners: { label: 'Corners', desc: 'Match Corners, 1H Corners & Home/Away Team Corners' },
  cards: { label: 'Cards & Bookings', desc: 'Over/Under Bookings & Match Card Markets' },
  handicap: { label: 'Asian & Match Handicaps', desc: 'Goal cushions and split Asian handicap lines' },
  combos: { label: 'Combos & Correct Combos', desc: 'Result & Over/Under, Result & BTTS, DC + Goals' },
  specials: { label: 'Specials & Score First/Both Halves', desc: 'First Goal, Never Down, Early Goals, Goal Both Halves' },
  shots: { label: 'Shots & Shots on Target', desc: 'Total Shots and Team Shots on Target' },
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
    lower.includes('northern premier') || lower.includes('southern league') ||
    lower.includes('southern premier') || lower.includes('isthmian') ||
    lower.includes('challenge cup') || lower.includes('efl trophy') ||
    lower.includes('premier league 2') || lower.includes('development league') ||
    lower.includes('u21') || lower.includes('u23') || lower.includes('u19') ||
    lower.includes('u20') || lower.includes('u18') || lower.includes('youth') || lower.includes('reserves') ||
    lower.includes('b team') || lower.includes('alef') || lower.includes('liga bet') ||
    lower.includes('liga gimel') || lower.includes('tercera') || lower.includes('preferente') ||
    lower.includes('autonomica') || lower.includes('division de honor') ||
    (lower.includes('rfef') && (lower.includes('segunda') || lower.includes('tercera'))) ||
    lower.includes('oberliga') || lower.includes('regionalliga') || lower.includes('landesliga') ||
    lower.includes('verbandsliga') || lower.includes('serie d') || lower.includes('eccellenza') ||
    lower.includes('promozione') || lower.includes('national 2') || lower.includes('national 3') ||
    lower.includes('regional 1') || lower.includes('ligue 3') || lower.includes('derde divisie') ||
    lower.includes('vierde divisie') || lower.includes('srl') || lower.includes('simulated') ||
    lower.includes('virtual') || lower.includes('electronic') || lower.includes('efootball') ||
    lower.includes('cyber') || lower.includes('esport') || lower.includes('fifa') ||
    lower.includes('pes ') || lower.includes('amateur') || lower.includes('regional cup')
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
    timeline = '48'
    maxHours = 36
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
        if (e.estimateStartTime <= now + 5 * 60 * 1000) continue
        const diffHours = (e.estimateStartTime - now) / (3600 * 1000)
        if (diffHours < 0.08 || diffHours > maxHours) continue

        const matchWAT = getWATDateParts(e.estimateStartTime)
        const isToday = matchWAT.day === nowWAT.day && matchWAT.month === nowWAT.month && matchWAT.year === nowWAT.year
        const isTomorrow = matchWAT.day === tmrWAT.day && matchWAT.month === tmrWAT.month && matchWAT.year === tmrWAT.year
        const isMidnightHour = matchWAT.hour >= 22 || matchWAT.hour < 6

        if (durationParam === 'today' && !isToday) continue
        if (durationParam === 'tomorrow' && !isTomorrow) continue
        if ((durationParam === 'today_tomorrow' || durationParam === '2days') && !isToday && !isTomorrow) continue
        if (durationParam === 'midnight' && !isMidnightHour) continue
        if (durationParam === '3days' && diffHours > 72) continue
        if (durationParam === 'weekend' && diffHours > 120) continue
        if ((durationParam === '1week' || durationParam === '168h') && diffHours > 168) continue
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

  const { duration = 'today', force = '' } = req.query || {}
  const requestedDuration = String(duration).toLowerCase()
  const cacheKey = `${requestedDuration}:football`

  const cached = responseCache.get(cacheKey)
  if (!force && cached && Date.now() - cached.ts < RESPONSE_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json({ ...cached.payload, cached: true })
  }

  const { timeline, maxHours } = getDurationBounds(requestedDuration)

  try {
    const CHUNK_CORE = [1, 10, 11, 18, 19, 20, 29, 136, 166, 548, 60100, 60110, 60200, 16, 14].join('%2C')
    const CHUNK_EXPANDED = EXPANDED_SPORTYBET_MARKET_IDS.filter(
      (id) => ![1, 10, 11, 18, 19, 20, 29, 136, 166, 548, 60100, 60110, 60200, 16, 14].includes(id)
    )
    const CHUNK_MID = CHUNK_EXPANDED.slice(0, 18).join('%2C')
    const CHUNK_TAIL = CHUNK_EXPANDED.slice(18).join('%2C')

    const fetchChunk = async (marketParam, queryTimeline, pageNum = 1) => {
      if (!marketParam) return { tournaments: [], totalNum: 0 }
      const attempt = async (regionCode = 'ng') => {
        try {
          const resp = await fetch(
            `https://www.sportybet.com/api/${regionCode}/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${marketParam}&pageSize=60&pageNum=${pageNum}&timeline=${queryTimeline}&_t=${Date.now()}`,
            {
              headers: {
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                'Origin': 'https://www.sportybet.com',
                'Referer': `https://www.sportybet.com/${regionCode}/`,
              },
              signal: AbortSignal.timeout(5500),
            }
          )
          const text = await resp.text()
          if (!text || !text.trim().startsWith('{')) return null
          const body = JSON.parse(text)
          if (body?.bizCode === 19411) return { rateLimited: true, tournaments: [], totalNum: 0 }
          if (body?.bizCode !== 10000 && !body?.data?.tournaments) return null
          return {
            ok: true,
            tournaments: body.data?.tournaments || [],
            totalNum: Number(body.data?.totalNum || 0),
          }
        } catch {
          return null
        }
      }
      const first = await attempt('ng')
      if (first?.ok) return first
      await new Promise((r) => setTimeout(r, first?.rateLimited ? 350 : 200))
      const retryNg = await attempt('ng')
      if (retryNg?.ok) return retryNg
      const gh = await attempt('gh')
      return gh?.ok ? gh : { tournaments: [], totalNum: 0 }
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
      // Fetch page 1 across Core, Mid, and Tail markets first, then only remaining valid pages up to 6
      const [p1CoreRes, p1MidRes, p1TailRes] = await Promise.all([
        fetchChunk(CHUNK_CORE, queryTimeline, 1),
        fetchChunk(CHUNK_MID, queryTimeline, 1),
        fetchChunk(CHUNK_TAIL, queryTimeline, 1),
      ])
      const totalNum = Number(p1CoreRes?.totalNum || 0)
      const totalPages = totalNum > 0 ? Math.min(6, Math.max(1, Math.ceil(totalNum / 60))) : 3
      const extraPages = []
      for (let pg = 2; pg <= totalPages; pg++) {
        extraPages.push(fetchChunk(CHUNK_CORE, queryTimeline, pg))
      }
      const extraRes = extraPages.length > 0 ? await Promise.all(extraPages) : []
      return mergeTournamentLists([
        p1CoreRes.tournaments || [],
        p1MidRes.tournaments || [],
        p1TailRes.tournaments || [],
        ...extraRes.map((r) => r.tournaments || []),
      ])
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

    if (validEventJobs.length < 24 && (requestedDuration === 'today' || requestedDuration === 'tomorrow' || requestedDuration === 'midnight')) {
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
      if (jobs.length === 0) {
        return { extractedPicks: [], verifiedCompCounts: new Map(), dynamicMarketMap: new Map(), verifiedCount: 0, skippedNoDataFixtures: 0 }
      }
      const daysAhead = Math.min(5, Math.max(2, Math.ceil(effectiveMaxHours / 24)))
      const optaMap = await enrichEventsWithOpta(jobs, daysAhead, 36)

      const extractedPicks = []
      const verifiedCompCounts = new Map()
      const dynamicMarketMap = new Map()
      let verifiedCount = 0
      let skippedNoDataFixtures = 0

      // Batch pre-scrape only up to 6 unmatched non-OFI fixtures concurrently (2.4s cap) to prevent serial timeouts
      const unmatchedForWeb = []
      const ofiFallbackMap = new Map()
      for (const job of jobs) {
        if (optaMap.has(job.eventId)) continue
        const ofiOnly = predictFixtureWithOFI(job.homeTeam, job.awayTeam, job.tournamentName)
        ofiFallbackMap.set(job.eventId, ofiOnly)
        if (!ofiOnly?.knownClubsMatched && unmatchedForWeb.length < 6) {
          unmatchedForWeb.push(job)
        }
      }
      const webScrapeMap = new Map()
      if (unmatchedForWeb.length > 0) {
        await Promise.race([
          Promise.all(
            unmatchedForWeb.map(async (job) => {
              const ctx = await scrapePreMatchStatsFromWeb(job.homeTeam, job.awayTeam, job.tournamentName, {
                timeoutMs: 2200,
                includeNews: false,
                allowFirecrawl: false,
              }).catch(() => null)
              if (ctx) webScrapeMap.set(job.eventId, ctx)
            })
          ),
          new Promise((resolve) => setTimeout(resolve, 2500)),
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

      return { extractedPicks, verifiedCompCounts, dynamicMarketMap, verifiedCount, skippedNoDataFixtures }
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

    const rankedPicks = selectFeedPicks(result.extractedPicks)
    const discoveredCompetitions = [...result.verifiedCompCounts.values()].sort(
      (a, b) => (b.priority || 0) - (a.priority || 0)
    )

    const discoveredMarkets = rebuildDiscoveredMarkets(rankedPicks)

    const payload = {
      success: true,
      duration: effectiveDuration,
      requestedDuration,
      sport: 'football',
      autoExpandedFrom,
      maxHours: effectiveMaxHours,
      totalScannedFixtures: validEventJobs.length,
      count: rankedPicks.length,
      optaVerifiedFixtures: result.verifiedCount,
      skippedNoDataFixtures: result.skippedNoDataFixtures,
      competitionsCount: discoveredCompetitions.length,
      competitions: discoveredCompetitions,
      discoveredMarkets,
      fetchedAt: new Date().toISOString(),
      picks: rankedPicks,
    }

    if (rankedPicks.length > 0) {
      responseCache.set(cacheKey, { ts: Date.now(), payload })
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

function existingPickRank(p) {
  const edge = p?.optaStats?.edge ?? p?.ev ?? 0
  const leagueBonus = p?.isTop10League ? 0.04 : (Number(p?.leaguePriority || 0) >= 620 ? 0.015 : 0)
  return (Number(p?.probability || 0) * 0.65) + (Number(edge) * 1.1) + leagueBonus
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
  const bestPerFixture = []
  for (const group of byEvent.values()) {
    group.sort((a, b) => existingPickRank(b) - existingPickRank(a))
    // Preserve top pick from each distinct market family first so 1X2, Corners, Goals, BTTS, DC, Specials stay available
    const chosen = []
    const chosenIds = new Set()
    const seenFamilies = new Set()
    for (const pick of group) {
      const fam = pick.marketFamily || 'specials'
      if (!seenFamilies.has(fam)) {
        seenFamilies.add(fam)
        chosen.push(slimPick(pick))
        chosenIds.add(pick.id)
      }
      if (chosen.length >= 12) break
    }
    for (const pick of group) {
      if (chosen.length >= 12) break
      if (!chosenIds.has(pick.id)) {
        chosen.push(slimPick(pick))
        chosenIds.add(pick.id)
      }
    }
    bestPerFixture.push(...chosen)
  }
  bestPerFixture.sort((a, b) => existingPickRank(b) - existingPickRank(a))
  return bestPerFixture.slice(0, 720)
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
