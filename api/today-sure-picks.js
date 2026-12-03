/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 *
 * Multi-Page Football (200+ matches) + Basketball Discovery & Probability Engine.
 * - Scrapes pages 1..3 (up to 300 SportyBet upcoming football fixtures) across chunked market batches
 *   PLUS SportyBet Basketball (sr:sport:2) enriched with ESPN Basketball standings.
 * - Calibrates probabilities with a vig-free Bayesian blend against live FotMob/Opta/ESPN team stats.
 * - Enforces Underdog Straight-Win Protection so weaker teams aren't blindly picked to win.
 * - Automatically widens empty short windows (`today` -> `today_tomorrow` -> `3days`).
 */
import {
  enrichEventsWithOpta,
  EXPANDED_SPORTYBET_MARKET_IDS,
  getFotMobMatchesWindow,
  scoreSportyOutcomeWithOpta,
} from './_lib/opta-engine.js'
import { fetchBasketballSurePicks } from './_lib/basketball-engine.js'

const MARKET_FAMILY_LABELS = {
  early_payout: { label: '1UP & 2UP Early Payout', desc: 'Auto-win when your team goes 1 or 2 goals up' },
  specials: { label: 'Match Specials', desc: 'Never Down, GG 2+, Early Goals, Score Both Halves, Lead 1/2 Goals, 1st Goal' },
  combos: { label: 'Combo Match', desc: 'Home/Away or Over 2.5, Home/Away or GG, DC + Over 1.5, 1X2 + O1.5, GG + O2.5, 1H or FT' },
  team_goals: { label: 'Team Categories', desc: 'Team Goals O/U, Team Lead Anytime, Team Clean Sheet, Win Either Half, Team Shots & SOT' },
  match_result: { label: '1X2, DNB & HT/FT', desc: 'Straight Wins, Draw No Bet, Half Time / Full Time' },
  double_chance: { label: 'Double Chance', desc: 'Home/Draw (1X), Away/Draw (X2), Home/Away (12)' },
  goals: { label: 'Goals & Multigoals', desc: 'Over 0.5/1.5/2.5, Asian Over 2 & 3, Multigoals 1-3 / 2-4' },
  halves: { label: 'Halves', desc: '1st Half & 2nd Half Over 0.5, DC, 1X2, Half Multigoals' },
  btts: { label: 'Both Teams Score (GG)', desc: 'Both teams to score in the match' },
  corners: { label: 'Corners', desc: 'Match Corners, 1st Half Corners & Home/Away Team Corners' },
  handicap: { label: 'Asian & Match Handicap', desc: 'Goal cushion & split Asian handicap lines' },
  // Basketball market families
  basketball_winner: { label: 'Basketball Winner (incl. OT)', desc: 'Moneyline winner including overtime (no draw)' },
  basketball_totals: { label: 'Basketball Total Points', desc: 'Over/Under full-game and half point totals' },
  basketball_spread: { label: 'Basketball Point Spread', desc: 'Cushioned basketball handicaps & spreads' },
  basketball_team_totals: { label: 'Basketball Team Points', desc: 'Individual team Over/Under point lines' },
}

const responseCache = new Map()
const RESPONSE_CACHE_TTL_MS = 4 * 60 * 1000

const MAJOR_KEYWORDS = [
  'premier league', 'champions league', 'europa league', 'conference league',
  'la liga', 'laliga', 'serie a', 'bundesliga', 'ligue 1', 'copa del rey',
  'fa cup', 'efl cup', 'carabao cup', 'dfb pokal', 'coppa italia', 'coupe de france',
  'supercopa', 'super cup', 'world cup', 'euro', 'nations league',
]

const SECONDARY_KEYWORDS = [
  'championship', 'segunda', 'serie b', '2. bundesliga', 'ligue 2',
  'eredivisie', 'primeira liga', 'pro league', 'super lig', 'premiership',
  'super league', 'league one', 'league two', 'mls', 'saudi pro league',
  'brasileiro', 'copa libertadores', 'copa sudamericana', 'npfl', 'a-league',
  'ekstraklasa', 'veikkausliiga', 'allsvenskan', 'eliteserien', 'superliga',
  'liga 1', 'primera a', 'liga profesional', 'j1 league', 'k league 1',
]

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
  const lower = `${name} ${cat}`.toLowerCase()
  if (lower.includes('champions league') || lower.includes('ucl')) return 1000
  if (lower.includes('nba')) return 960
  if (lower.includes('europa league')) return 920
  if (lower.includes('conference league')) return 880
  if (lower.includes('euroleague')) return 860
  if (lower.includes('premier league') && !lower.includes('northern') && !lower.includes('southern')) return 850
  if (lower.includes('la liga') || lower.includes('laliga')) return 820
  if (lower.includes('serie a')) return 800
  if (lower.includes('bundesliga') && !lower.includes('2.')) return 800
  if (lower.includes('ligue 1')) return 780
  if (lower.includes('championship')) return 720
  if (lower.includes('copa del rey') || lower.includes('fa cup') || lower.includes('dfb pokal') || lower.includes('coppa italia')) return 680
  if (lower.includes('eredivisie') || lower.includes('primeira liga') || lower.includes('super lig')) return 650
  if (lower.includes('copa libertadores') || lower.includes('copa sudamericana')) return 620
  if (lower.includes('saudi pro') || lower.includes('mls') || lower.includes('brasileiro')) return 550
  return 100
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
    const tournamentName = t.name || ''
    const categoryName = t.categoryName || ''
    if (isAmateurOrRubbishLeague(tournamentName) || isAmateurOrRubbishLeague(categoryName)) continue

    const tournId = t.tournamentId || `tourn-${tournamentName}`
    const lowerT = tournamentName.toLowerCase()
    const isMajor = MAJOR_KEYWORDS.some((k) => lowerT.includes(k))
    const leagueScope = isMajor ? 'major' : SECONDARY_KEYWORDS.some((k) => lowerT.includes(k)) ? 'small' : 'other'

    // Keep ALL non-amateur pro leagues — let live FotMob/Opta/ESPN verification decide which fixtures qualify!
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
        tournamentName,
        categoryName,
        leagueScope,
        homeTeam: home,
        awayTeam: away,
        leagueName: tournamentName,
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

  const { duration = 'today', force = '', sport = 'all' } = req.query || {}
  const requestedDuration = String(duration).toLowerCase()
  const requestedSport = String(sport).toLowerCase() // 'all' | 'football' | 'basketball'
  const cacheKey = `${requestedDuration}:${requestedSport}`

  const cached = responseCache.get(cacheKey)
  if (!force && cached && Date.now() - cached.ts < RESPONSE_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json({ ...cached.payload, cached: true })
  }

  const { timeline, maxHours } = getDurationBounds(requestedDuration)

  try {
    // Keep every request compact (<=16 market IDs & pageSize=60 -> ~1–2s per call, zero SportyBet timeout)
    // Wave 1 grabs core + popular markets across pages 1-2; Wave 2 adds specials/combos/team props + page 3
    const CHUNK_CORE = [1, 10, 11, 18, 19, 20, 29, 166, 548, 60100, 60110, 60200, 16, 14].join('%2C')
    const CHUNK_EXPANDED = EXPANDED_SPORTYBET_MARKET_IDS.filter(
      (id) => ![1, 10, 11, 18, 19, 20, 29, 166, 548, 60100, 60110, 60200, 16, 14].includes(id)
    )
    const CHUNK_MID = CHUNK_EXPANDED.slice(0, 18).join('%2C')
    const CHUNK_TAIL = CHUNK_EXPANDED.slice(18).join('%2C')

    const fetchChunk = async (marketParam, queryTimeline, pageNum = 1, extraParams = '') => {
      if (!marketParam) return []
      const attempt = async () => {
        try {
          const resp = await fetch(
            `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${marketParam}&pageSize=60&pageNum=${pageNum}&timeline=${queryTimeline}${extraParams}&_t=${Date.now()}`,
            {
              headers: {
                'Accept': 'application/json, text/plain, */*',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                'Referer': 'https://www.sportybet.com/ng/',
              },
              signal: AbortSignal.timeout(5800),
            }
          )
          const text = await resp.text()
          if (!text || !text.trim().startsWith('{')) return null
          const body = JSON.parse(text)
          return body.data?.tournaments || []
        } catch {
          return null
        }
      }
      const first = await attempt()
      if (first !== null) return first
      await new Promise((r) => setTimeout(r, 400))
      return (await attempt()) || []
    }

    const mergeTournamentLists = (lists) => {
      const mergedTournaments = new Map()
      for (const list of lists) {
        for (const t of list) {
          const tKey = t.tournamentId || t.name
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

    const fetchFootballTournamentsMultiPage = async (queryTimeline, extraParams = '') => {
      // Two fast waves covering up to 240 events (pages 1-4 CORE + specials/combos) cleanly under SportyBet & Vercel timeout limits
      const [p1Core, p2Core] = await Promise.all([
        fetchChunk(CHUNK_CORE, queryTimeline, 1, extraParams),
        fetchChunk(CHUNK_CORE, queryTimeline, 2, extraParams),
      ])
      await new Promise((r) => setTimeout(r, 220))
      const [p1Mid, p1Tail, p3Core, p4Core] = await Promise.all([
        fetchChunk(CHUNK_MID, queryTimeline, 1, extraParams),
        fetchChunk(CHUNK_TAIL, queryTimeline, 1, extraParams),
        fetchChunk(CHUNK_CORE, queryTimeline, 3, extraParams),
        fetchChunk(CHUNK_CORE, queryTimeline, 4, extraParams),
      ])
      return mergeTournamentLists([p1Core, p2Core, p1Mid, p1Tail, p3Core, p4Core])
    }

    let tournaments = []
    let basketResult = { picks: [], competitions: [], eventsCount: 0 }

    const includeFootball = requestedSport === 'all' || requestedSport === 'football'
    const includeBasketball = requestedSport === 'all' || requestedSport === 'basketball'
    const effectiveBasketTimeline = requestedDuration === 'today' ? '48' : timeline

    if (includeFootball) {
      // Query '24' for today-only so pages 1-3 contain ALL today's matches without tomorrow diluting page 1-3
      const effectiveQueryTimeline = requestedDuration === 'today' ? '24' : timeline
      const [mainT] = await Promise.all([
        fetchFootballTournamentsMultiPage(effectiveQueryTimeline),
        getFotMobMatchesWindow(Math.min(5, Math.max(2, Math.ceil(maxHours / 24)))).catch(() => []),
      ])
      tournaments = mainT
    }

    // Fetch Basketball sequentially after Football's multi-page waves (brief cooldown avoids SportyBet WAF throttle)
    if (includeBasketball) {
      if (includeFootball) await new Promise((r) => setTimeout(r, 650))
      basketResult = await fetchBasketballSurePicks(effectiveBasketTimeline, maxHours).catch(() => ({ picks: [], competitions: [], eventsCount: 0 }))
    }

    tournaments.sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))

    let effectiveDuration = requestedDuration
    let effectiveMaxHours = maxHours
    let autoExpandedFrom = null
    let validEventJobs = includeFootball ? collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours) : []

    if (includeFootball && validEventJobs.length < 18 && (requestedDuration === 'today' || requestedDuration === 'tomorrow' || requestedDuration === 'midnight')) {
      autoExpandedFrom = requestedDuration
      effectiveDuration = 'today_tomorrow'
      effectiveMaxHours = 48
      tournaments = await fetchFootballTournamentsMultiPage('48')
      tournaments.sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))
      validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)

      if (validEventJobs.length < 18) {
        effectiveDuration = '3days'
        effectiveMaxHours = 72
        tournaments = await fetchFootballTournamentsMultiPage('72')
        tournaments.sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))
        validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)
      }
    }

    const scoreJobs = async (jobs) => {
      if (!includeFootball || jobs.length === 0) {
        return { extractedPicks: [], verifiedCompCounts: new Map(), dynamicMarketMap: new Map(), verifiedCount: 0, skippedNoDataFixtures: 0 }
      }
      const daysAhead = Math.min(5, Math.max(2, Math.ceil(effectiveMaxHours / 24)))
      const optaMap = await enrichEventsWithOpta(jobs, daysAhead, 24)

      const extractedPicks = []
      const verifiedCompCounts = new Map()
      const dynamicMarketMap = new Map()
      let verifiedCount = 0
      let skippedNoDataFixtures = 0

      for (const job of jobs) {
        const { eventId, tournId, tournamentName, categoryName, leagueScope, homeTeam: home, awayTeam: away, matchLabel, eventObj: e } = job
        const opta = optaMap.get(eventId) || null

        if (!opta) {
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
              opta,
              home,
              away,
              tournamentName,
              { minOdds: 1.12, maxOdds: 3.10, requirePositiveOpta: true, matchContext }
            )
            if (!scored) continue

            matchHadQualifiedPick = true

            const fam = scored.marketFamily
            if (!dynamicMarketMap.has(fam)) {
              const meta = MARKET_FAMILY_LABELS[fam] || { label: fam, desc: 'Live data-verified markets' }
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
              league: tournamentName,
              country: categoryName,
              sport: 'football',
              leagueScope,
              kickoff: ko.text,
              kickoffTag: ko.tag,
              estimateStartTime: e.estimateStartTime || null,
              hoursFromNow: ko.diffHours,
              ...scored,
            })
          }
        }

        if (matchHadQualifiedPick) {
          if (!verifiedCompCounts.has(tournId)) {
            const lowerName = tournamentName.toLowerCase()
            const tier = MAJOR_KEYWORDS.some((k) => lowerName.includes(k))
              ? 'major'
              : SECONDARY_KEYWORDS.some((k) => lowerName.includes(k))
              ? 'secondary'
              : 'other'
            verifiedCompCounts.set(tournId, {
              id: tournId,
              name: tournamentName,
              categoryName,
              eventCount: 0,
              tier,
              sport: 'football',
            })
          }
          verifiedCompCounts.get(tournId).eventCount++
        }
      }

      return { extractedPicks, verifiedCompCounts, dynamicMarketMap, verifiedCount, skippedNoDataFixtures }
    }

    let result = await scoreJobs(validEventJobs)

    if (includeFootball && result.extractedPicks.length === 0 && effectiveDuration === 'today') {
      autoExpandedFrom = 'today'
      effectiveDuration = 'today_tomorrow'
      effectiveMaxHours = 48
      const expandedJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)
      if (expandedJobs.length > 0) {
        result = await scoreJobs(expandedJobs)
      }
    }

    // Merge Basketball picks, competitions, and market discovery cleanly
    const allPicks = [...result.extractedPicks, ...basketResult.picks]
    for (const bp of basketResult.picks) {
      const fam = bp.marketFamily || 'basketball_winner'
      if (!result.dynamicMarketMap.has(fam)) {
        const meta = MARKET_FAMILY_LABELS[fam] || { label: fam, desc: 'Basketball live markets' }
        result.dynamicMarketMap.set(fam, {
          id: fam,
          label: meta.label,
          desc: meta.desc,
          pickCount: 0,
          eventIds: new Set(),
          sampleBadges: new Set(),
        })
      }
      const dm = result.dynamicMarketMap.get(fam)
      dm.pickCount++
      dm.eventIds.add(bp.eventId)
      if (dm.sampleBadges.size < 4) dm.sampleBadges.add(bp.badgeLabel)
    }

    const discoveredCompetitions = [
      ...result.verifiedCompCounts.values(),
      ...basketResult.competitions,
    ].sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))

    const discoveredMarkets = [...result.dynamicMarketMap.values()]
      .map((m) => ({
        id: m.id,
        label: m.label,
        desc: m.desc,
        pickCount: m.pickCount,
        fixtureCount: m.eventIds.size,
        examples: [...m.sampleBadges],
      }))
      .sort((a, b) => b.fixtureCount - a.fixtureCount)

    const payload = {
      success: true,
      duration: effectiveDuration,
      requestedDuration,
      sport: requestedSport,
      autoExpandedFrom,
      maxHours: effectiveMaxHours,
      totalScannedFixtures: validEventJobs.length + basketResult.eventsCount,
      count: allPicks.length,
      optaVerifiedFixtures: result.verifiedCount + basketResult.eventsCount,
      basketballFixtures: basketResult.eventsCount,
      skippedNoDataFixtures: result.skippedNoDataFixtures,
      competitionsCount: discoveredCompetitions.length,
      competitions: discoveredCompetitions,
      discoveredMarkets,
      fetchedAt: new Date().toISOString(),
      picks: allPicks,
    }

    if (allPicks.length > 0) {
      responseCache.set(cacheKey, { ts: Date.now(), payload })
    }

    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json(payload)
  } catch (error) {
    console.error('Error fetching today sure picks:', error)
    return res.status(500).json({ error: 'Failed to fetch live model picks' })
  }
}
