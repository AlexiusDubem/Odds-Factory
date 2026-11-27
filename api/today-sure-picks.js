/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 *
 * Dynamic Competition & Dynamic Market Discovery Engine powered strictly by Live Opta Data.
 * - Fetches expanded SportyBet football markets (1UP, 2UP, 1X2, Double Chance, Combos,
 *   Match Specials, Team Specials/Goals/Corners/Shots, Multigoals, Halves, Asian Handicap).
 * - Enriches matches in parallel with Opta xG, xGA, Form, Corners, Shots, H2H, and Injuries.
 * - STRICT NO-FALLBACK RULE: Matches without live Opta data are skipped cleanly.
 * - Automatically widens empty short windows (`today` -> `today_tomorrow` -> `3days`)
 *   and caches warm responses so users get verified picks automatically without clicking Retry.
 */
import {
  enrichEventsWithOpta,
  EXPANDED_SPORTYBET_MARKET_IDS,
  getFotMobMatchesWindow,
  scoreSportyOutcomeWithOpta,
} from './opta-engine.js'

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
    lower.includes('u20') || lower.includes('youth') || lower.includes('reserves') ||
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
  if (lower.includes('europa league')) return 920
  if (lower.includes('conference league')) return 880
  if (lower.includes('premier league') && !lower.includes('northern') && !lower.includes('southern')) return 850
  if (lower.includes('la liga') || lower.includes('laliga')) return 820
  if (lower.includes('serie a')) return 800
  if (lower.includes('bundesliga') && !lower.includes('2.')) return 800
  if (lower.includes('ligue 1')) return 780
  if (lower.includes('championship')) return 720
  if (lower.includes('copa del rey') || lower.includes('fa cup') || lower.includes('dfb pokal') || lower.includes('coppa italia')) return 680
  if (lower.includes('eredivisie') || lower.includes('primeira liga')) return 650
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

    if (leagueScope === 'other') {
      const lowerCat = categoryName.toLowerCase()
      if (!lowerCat.includes('international') && !lowerCat.includes('world') && !lowerCat.includes('europe') && !lowerT.includes('cup')) {
        continue
      }
    }

    for (const e of (t.events || [])) {
      const home = e.homeTeamName || ''
      const away = e.awayTeamName || ''
      const matchLabel = `${home} vs ${away}`
      if (isAmateurOrRubbishLeague(home) || isAmateurOrRubbishLeague(away) || isAmateurOrRubbishLeague(matchLabel)) continue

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

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { duration = 'today', force = '' } = req.query || {}
  const requestedDuration = String(duration).toLowerCase()

  const cached = responseCache.get(requestedDuration)
  if (!force && cached && Date.now() - cached.ts < RESPONSE_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json({ ...cached.payload, cached: true })
  }

  const { timeline, maxHours } = getDurationBounds(requestedDuration)

  try {
    // Split market IDs into 3 smaller parallel chunks so SportyBet responds in ~1-3s instead of stalling on one huge payload
    const MARKET_CHUNKS = [
      EXPANDED_SPORTYBET_MARKET_IDS.slice(0, 26).join('%2C'),
      EXPANDED_SPORTYBET_MARKET_IDS.slice(26, 52).join('%2C'),
      EXPANDED_SPORTYBET_MARKET_IDS.slice(52).join('%2C'),
    ].filter(Boolean)

    const fetchChunk = async (marketParam, queryTimeline, extraParams = '') => {
      try {
        const resp = await fetch(
          `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${marketParam}&pageSize=65&pageNum=1&timeline=${queryTimeline}${extraParams}&_t=${Date.now()}`,
          {
            headers: {
              'Accept': 'application/json, text/plain, */*',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
              'Referer': 'https://www.sportybet.com/ng/',
            },
            signal: AbortSignal.timeout(9500),
          }
        )
        const body = await resp.json()
        return body.data?.tournaments || []
      } catch {
        return []
      }
    }

    const fetchTournaments = async (queryTimeline, extraParams = '') => {
      const chunkResults = await Promise.all(
        MARKET_CHUNKS.map((mParam) => fetchChunk(mParam, queryTimeline, extraParams))
      )
      const mergedTournaments = new Map()
      for (const list of chunkResults) {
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

    // Fetch SportyBet upcoming markets (48h + todayGames=true ensures immediate matches are never truncated) & FotMob schedule in parallel
    let tournaments = []
    if (requestedDuration === 'today') {
      const [mainT, immediateT] = await Promise.all([
        fetchTournaments('48'),
        fetchTournaments('2.7', '&todayGames=true'),
        getFotMobMatchesWindow(3).catch(() => []),
      ])
      tournaments = mainT
      const existingIds = new Set(tournaments.map((t) => t.tournamentId || t.name))
      for (const it of immediateT) {
        if (!existingIds.has(it.tournamentId || it.name)) {
          tournaments.unshift(it)
        } else {
          const target = tournaments.find((t) => (t.tournamentId || t.name) === (it.tournamentId || it.name))
          if (target && Array.isArray(it.events)) {
            const existingEvs = new Map(target.events.map((e) => [e.eventId, e]))
            for (const ie of it.events) {
              const ex = existingEvs.get(ie.eventId)
              if (!ex) {
                target.events.push(ie)
              } else if (Array.isArray(ie.markets)) {
                const seenMkts = new Set((ex.markets || []).map((m) => `${m.id}-${m.specifier || ''}`))
                for (const m of ie.markets) {
                  const mk = `${m.id}-${m.specifier || ''}`
                  if (!seenMkts.has(mk)) {
                    ex.markets.push(m)
                    seenMkts.add(mk)
                  }
                }
              }
            }
          }
        }
      }
    } else {
      const [mainT] = await Promise.all([
        fetchTournaments(timeline),
        getFotMobMatchesWindow(Math.min(5, Math.max(2, Math.ceil(maxHours / 24)))).catch(() => []),
      ])
      tournaments = mainT
    }

    tournaments.sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))

    // Automatically widen short windows if no fixtures are left today so users never hit dead screens
    let effectiveDuration = requestedDuration
    let effectiveMaxHours = maxHours
    let autoExpandedFrom = null
    let validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)

    if (validEventJobs.length === 0 && (requestedDuration === 'today' || requestedDuration === 'tomorrow' || requestedDuration === 'midnight')) {
      autoExpandedFrom = requestedDuration
      effectiveDuration = 'today_tomorrow'
      effectiveMaxHours = 48
      validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)

      if (validEventJobs.length === 0) {
        effectiveDuration = '3days'
        effectiveMaxHours = 72
        tournaments = await fetchTournaments('72')
        tournaments.sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))
        validEventJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)
      }
    }

    const scoreJobs = async (jobs) => {
      const daysAhead = Math.min(5, Math.max(2, Math.ceil(effectiveMaxHours / 24)))
      const optaMap = await enrichEventsWithOpta(jobs, daysAhead, 20)

      const extractedPicks = []
      const verifiedCompCounts = new Map()
      const dynamicMarketMap = new Map()
      let optaVerifiedCount = 0
      let skippedNoDataFixtures = 0

      for (const job of jobs) {
        const { eventId, tournId, tournamentName, categoryName, leagueScope, homeTeam: home, awayTeam: away, matchLabel, eventObj: e } = job
        const opta = optaMap.get(eventId) || null

        // STRICT NO-FALLBACK RULE: Skip match completely if no genuine Opta/live team stats exist
        if (!opta) {
          skippedNoDataFixtures++
          continue
        }

        optaVerifiedCount++
        const ko = formatKickoff(e.estimateStartTime)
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
              { minOdds: 1.12, maxOdds: 3.20, requirePositiveOpta: true }
            )
            if (!scored) continue

            matchHadQualifiedPick = true

            const fam = scored.marketFamily
            if (!dynamicMarketMap.has(fam)) {
              const meta = MARKET_FAMILY_LABELS[fam] || { label: fam, desc: 'Live Opta-verified markets' }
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
            })
          }
          verifiedCompCounts.get(tournId).eventCount++
        }
      }

      return { extractedPicks, verifiedCompCounts, dynamicMarketMap, optaVerifiedCount, skippedNoDataFixtures }
    }

    let result = await scoreJobs(validEventJobs)

    // If `today` had fixtures on SportyBet, but all of them lacked Opta coverage,
    // automatically expand to the 48h `today_tomorrow` pool immediately!
    if (result.extractedPicks.length === 0 && effectiveDuration === 'today') {
      autoExpandedFrom = 'today'
      effectiveDuration = 'today_tomorrow'
      effectiveMaxHours = 48
      const expandedJobs = collectValidJobs(tournaments, effectiveDuration, effectiveMaxHours)
      if (expandedJobs.length > 0) {
        result = await scoreJobs(expandedJobs)
      }
    }

    const discoveredCompetitions = [...result.verifiedCompCounts.values()].sort(
      (a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName)
    )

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
      autoExpandedFrom,
      maxHours: effectiveMaxHours,
      count: result.extractedPicks.length,
      optaVerifiedFixtures: result.optaVerifiedCount,
      skippedNoDataFixtures: result.skippedNoDataFixtures,
      competitionsCount: discoveredCompetitions.length,
      competitions: discoveredCompetitions,
      discoveredMarkets,
      fetchedAt: new Date().toISOString(),
      picks: result.extractedPicks,
    }

    if (result.extractedPicks.length > 0) {
      responseCache.set(requestedDuration, { ts: Date.now(), payload })
    }

    res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300')
    return res.status(200).json(payload)
  } catch (error) {
    console.error('Error fetching today sure picks:', error)
    return res.status(500).json({ error: 'Failed to fetch sure picks' })
  }
}
