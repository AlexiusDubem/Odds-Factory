/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 *
 * Dynamic Competition & Dynamic Market Discovery Engine powered strictly by Live Opta Data.
 * - Fetches expanded SportyBet football markets (1UP, 2UP, 1X2, Double Chance, Combos,
 *   Multigoals, Over 0.5/1.5/2.5, Asian Over 2/3, Team Goals, Win Either Half, Halves, Corners, Asian Handicap).
 * - Enriches matches with live Opta xG, xGA, xPoints, Form, Corners, H2H, and Injuries.
 * - STRICT NO-FALLBACK RULE: Matches without live Opta data are skipped cleanly.
 * - Returns both `competitions` AND `discoveredMarkets` dynamically for UI filtering.
 */
import {
  enrichEventsWithOpta,
  EXPANDED_SPORTYBET_MARKET_IDS,
  scoreSportyOutcomeWithOpta,
} from './opta-engine.js'

const MARKET_FAMILY_LABELS = {
  early_payout: { label: '1UP & 2UP Early Payout', desc: 'Auto-win when your team goes 1 or 2 goals up' },
  match_result: { label: '1X2, DNB & Match Specials', desc: 'Straight Wins, Draw No Bet, Win to Nil, HT/FT' },
  double_chance: { label: 'Double Chance', desc: 'Home/Draw (1X), Away/Draw (X2), Home/Away (12)' },
  goals: { label: 'Goals & Multigoals', desc: 'Over 0.5/1.5/2.5, Asian Over 2 & 3, Multigoals 2-4' },
  team_goals: { label: 'Team Goals', desc: 'Home or Away Over 0.5/1.5 Goals, Team Multigoals' },
  combos: { label: 'Smart Combos', desc: 'Double Chance + Over 1.5, 1X2 + Over 1.5, GG + Over 2.5' },
  halves: { label: 'Halves & Win Either Half', desc: 'Win Either Half, 1st/2nd Half Over 0.5 & DC' },
  btts: { label: 'Both Teams Score (GG)', desc: 'Both teams to score in the match' },
  corners: { label: 'Corners', desc: 'Match Corners Over 7.5/8.5/9.5, 1st Half & Team Corners' },
  handicap: { label: 'Asian & Match Handicap', desc: 'Goal cushion & split Asian handicap lines' },
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { duration = 'today' } = req.query || {}
  const durationParam = String(duration).toLowerCase()

  let timeline = '24'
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

  try {
    const ACTIVE_MARKET_IDS = EXPANDED_SPORTYBET_MARKET_IDS.join('%2C')

    const fetchTournaments = async (queryTimeline, extraParams = '') => {
      try {
        const resp = await fetch(
          `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${ACTIVE_MARKET_IDS}&pageSize=100&pageNum=1&timeline=${queryTimeline}${extraParams}&_t=${Date.now()}`,
          {
            headers: {
              'Accept': 'application/json, text/plain, */*',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
              'Referer': 'https://www.sportybet.com/ng/',
            },
            signal: AbortSignal.timeout(9000),
          }
        )
        const body = await resp.json()
        return body.data?.tournaments || []
      } catch {
        return []
      }
    }

    let tournaments = await fetchTournaments(timeline)

    if (timeline === '24') {
      const immediate = await fetchTournaments('2.7', '&todayGames=true')
      const existingIds = new Set(tournaments.map((t) => t.tournamentId || t.name))
      for (const it of immediate) {
        if (!existingIds.has(it.tournamentId || it.name)) {
          tournaments.unshift(it)
        } else {
          const target = tournaments.find((t) => (t.tournamentId || t.name) === (it.tournamentId || it.name))
          if (target && Array.isArray(it.events)) {
            const existingEvs = new Set((target.events || []).map((e) => e.eventId))
            for (const ie of it.events) {
              if (!existingEvs.has(ie.eventId)) target.events.push(ie)
            }
          }
        }
      }
    }

    const majorKeywords = [
      'premier league', 'champions league', 'europa league', 'conference league',
      'la liga', 'laliga', 'serie a', 'bundesliga', 'ligue 1', 'copa del rey',
      'fa cup', 'efl cup', 'carabao cup', 'dfb pokal', 'coppa italia', 'coupe de france',
      'supercopa', 'super cup', 'world cup', 'euro', 'nations league',
    ]

    const secondaryKeywords = [
      'championship', 'segunda', 'serie b', '2. bundesliga', 'ligue 2',
      'eredivisie', 'primeira liga', 'pro league', 'super lig', 'premiership',
      'super league', 'league one', 'league two', 'mls', 'saudi pro league',
      'brasileiro', 'copa libertadores', 'copa sudamericana', 'npfl', 'a-league',
      'ekstraklasa', 'veikkausliiga', 'allsvenskan', 'eliteserien', 'superliga',
      'liga 1', 'primera a', 'liga profesional', 'j1 league', 'k league 1',
    ]

    const isAmateurOrRubbishLeague = (text) => {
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

    const getTournamentPriority = (name = '', cat = '') => {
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

    tournaments.sort((a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName))

    // Lagos WAT Date Helpers (UTC+1)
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
      const isTomorrow = watMatch.day === tmrWAT_val(watTmr, watMatch)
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

    function tmrWAT_val(watTmr, watMatch) {
      return watMatch.day === watTmr.day && watMatch.month === watTmr.month && watMatch.year === watTmr.year
    }

    // Collect upcoming professional football events
    const validEventJobs = []
    for (const t of tournaments) {
      const tournamentName = t.name || ''
      const categoryName = t.categoryName || ''
      if (isAmateurOrRubbishLeague(tournamentName) || isAmateurOrRubbishLeague(categoryName)) continue

      const tournId = t.tournamentId || `tourn-${tournamentName}`
      const lowerT = tournamentName.toLowerCase()
      const isMajor = majorKeywords.some((k) => lowerT.includes(k))
      const leagueScope = isMajor ? 'major' : secondaryKeywords.some((k) => lowerT.includes(k)) ? 'small' : 'other'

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

        const now = Date.now()
        if (e.estimateStartTime) {
          if (e.estimateStartTime <= now + (5 * 60 * 1000)) continue
          const diffHours = (e.estimateStartTime - now) / (3600 * 1000)
          if (diffHours < 0.08 || diffHours > maxHours) continue

          const nowWAT = getWATDateParts(now)
          const tmrWAT = getWATDateParts(now + 86400000)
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

    // Batch Scrape Live Opta Stats (No Fallback — Matches without Opta data are skipped!)
    const daysAhead = Math.min(5, Math.max(1, Math.ceil(maxHours / 24)))
    const optaMap = await enrichEventsWithOpta(validEventJobs, daysAhead, 70)

    const extractedPicks = []
    const verifiedCompCounts = new Map()
    const dynamicMarketMap = new Map()
    let optaVerifiedCount = 0
    let skippedNoDataFixtures = 0

    for (const job of validEventJobs) {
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
            { minOdds: 1.12, maxOdds: 3.10, requirePositiveOpta: true }
          )
          if (!scored) continue

          matchHadQualifiedPick = true

          // Track dynamic discovered markets & counts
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
          const tier = majorKeywords.some((k) => lowerName.includes(k))
            ? 'major'
            : secondaryKeywords.some((k) => lowerName.includes(k))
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

    const discoveredCompetitions = [...verifiedCompCounts.values()].sort(
      (a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName)
    )

    const discoveredMarkets = [...dynamicMarketMap.values()]
      .map((m) => ({
        id: m.id,
        label: m.label,
        desc: m.desc,
        pickCount: m.pickCount,
        fixtureCount: m.eventIds.size,
        examples: [...m.sampleBadges],
      }))
      .sort((a, b) => b.fixtureCount - a.fixtureCount)

    return res.status(200).json({
      success: true,
      duration: durationParam,
      maxHours,
      count: extractedPicks.length,
      optaVerifiedFixtures: optaVerifiedCount,
      skippedNoDataFixtures,
      competitionsCount: discoveredCompetitions.length,
      competitions: discoveredCompetitions,
      discoveredMarkets,
      fetchedAt: new Date().toISOString(),
      picks: extractedPicks,
    })
  } catch (error) {
    console.error('Error fetching today sure picks:', error)
    return res.status(500).json({ error: 'Failed to fetch sure picks' })
  }
}
