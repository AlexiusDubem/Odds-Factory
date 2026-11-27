/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 * 
 * Dynamic Competition Engine & Live Opta-Powered Statistical Discovery
 * - Automatically discovers live SportyBet football tournaments, IDs, categories, and counts.
 * - Enriches fixtures with live Opta xG, xGA, xPoints, Form, Corners, H2H, and Injury alerts.
 * - Prioritizes pure punter markets: 1UP, 2UP Early Payout, 1X2, Double Chance, Over 1.5/2.5 Goals,
 *   Asian Over 2/3 Goals, Individual Team Goals (Over 0.5/1.5), Both Teams to Score (GG), and Corners Over.
 * - Strictly excludes Under outcomes, coin-toss lotteries (Odd/Even), obscure trivia, and basketball.
 * - Preserves authentic SportyBet booking parameters: eventId, marketId, outcomeId, specifier.
 * - Calendar-aware date filtering based on Lagos WAT (UTC+1).
 */
import { enrichEventsWithOpta, evaluateMarketWithOpta, buildOptaPunditRationale } from './opta-engine.js'

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { duration = 'today', competitions = '' } = req.query || {}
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
    // Validated active market IDs from SportyBet's football feed:
    // Focus strictly on genuine punter markets: 1X2 (1), 2UP (60100), Over/Under & Asian Over (18),
    // Double Chance (10), Team Over/Under (19, 20), GG/NG (29), Teams to Score (30),
    // Over/Under & GG (36), 1st Half DC (63), 1st Half 1X2 (60), Corners Over/Under (166), Asian Handicap (16), Draw No Bet (11)
    const ACTIVE_MARKET_IDS = [
      1, 10, 11, 16, 18, 19, 20, 29, 30, 36, 60, 63, 166, 60100
    ].join('%2C')

    const fetchTournaments = async (queryTimeline, extraParams = '') => {
      try {
        const resp = await fetch(
          `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${ACTIVE_MARKET_IDS}&pageSize=100&pageNum=1&timeline=${queryTimeline}${extraParams}&_t=${Date.now()}`,
          {
            headers: {
              'Accept': 'application/json, text/plain, */*',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
              'Referer': 'https://www.sportybet.com/ng/',
            },
          }
        )
        const body = await resp.json()
        return body.data?.tournaments || []
      } catch (e) {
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

    // ── 1. Dynamic Competition Discovery & Classification ───────────────────
    const majorKeywords = [
      'premier league', 'champions league', 'europa league', 'conference league',
      'la liga', 'laliga', 'serie a', 'bundesliga', 'ligue 1', 'copa del rey',
      'fa cup', 'efl cup', 'carabao cup', 'dfb pokal', 'coppa italia', 'coupe de france',
      'supercopa', 'super cup', 'world cup', 'euro', 'nations league'
    ]

    const secondaryKeywords = [
      'championship', 'segunda', 'serie b', '2. bundesliga', 'ligue 2',
      'eredivisie', 'primeira liga', 'pro league', 'super lig', 'premiership',
      'super league', 'league one', 'league two', 'mls', 'saudi pro league',
      'brasileiro', 'copa libertadores', 'copa sudamericana', 'npfl', 'a-league',
      'ekstraklasa', 'veikkausliiga', 'allsvenskan', 'eliteserien', 'superliga',
      'liga 1', 'primera a', 'liga profesional', 'j1 league', 'k league 1'
    ]

    const isAmateurOrRubbishLeague = (text) => {
      if (!text) return false
      const lower = String(text).toLowerCase()
      return (
        // English non-league / youth reserves
        lower.includes('northern premier') ||
        lower.includes('southern league') ||
        lower.includes('southern premier') ||
        lower.includes('isthmian') ||
        lower.includes('challenge cup') ||
        lower.includes('efl trophy') ||
        lower.includes('premier league 2') ||
        lower.includes('development league') ||
        lower.includes('u21') ||
        lower.includes('u23') ||
        lower.includes('u19') ||
        lower.includes('u20') ||
        lower.includes('youth') ||
        lower.includes('reserves') ||
        lower.includes('b team') ||
        // Low European tiers & amateur
        lower.includes('alef') ||
        lower.includes('liga bet') ||
        lower.includes('liga gimel') ||
        lower.includes('tercera') ||
        lower.includes('preferente') ||
        lower.includes('autonomica') ||
        lower.includes('division de honor') ||
        (lower.includes('rfef') && (lower.includes('segunda') || lower.includes('tercera'))) ||
        lower.includes('oberliga') ||
        lower.includes('regionalliga') ||
        lower.includes('landesliga') ||
        lower.includes('verbandsliga') ||
        lower.includes('serie d') ||
        lower.includes('eccellenza') ||
        lower.includes('promozione') ||
        lower.includes('national 2') ||
        lower.includes('national 3') ||
        lower.includes('regional 1') ||
        lower.includes('ligue 3') ||
        lower.includes('derde divisie') ||
        lower.includes('vierde divisie') ||
        // Simulated / Virtual / Esports
        lower.includes('srl') ||
        lower.includes('simulated') ||
        lower.includes('virtual') ||
        lower.includes('electronic') ||
        lower.includes('efootball') ||
        lower.includes('cyber') ||
        lower.includes('esport') ||
        lower.includes('fifa') ||
        lower.includes('pes ') ||
        lower.includes('amateur') ||
        lower.includes('regional cup')
      )
    }

    // ── Competition Priority Scoring (Elite Champions League & Major First) ───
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

    // Sort tournaments strictly by Elite Tier Priority so UCL/EPL are ALWAYS first!
    tournaments.sort((a, b) => {
      const pA = getTournamentPriority(a.name, a.categoryName)
      const pB = getTournamentPriority(b.name, b.categoryName)
      return pB - pA
    })

    const discoveredCompetitions = []
    const seenTournIds = new Set()

    for (const t of tournaments) {
      const name = t.name || 'Unknown Tournament'
      const categoryName = t.categoryName || 'International'
      if (isAmateurOrRubbishLeague(name) || isAmateurOrRubbishLeague(categoryName)) continue

      const tournId = t.tournamentId || `tourn-${t.name}`
      if (seenTournIds.has(tournId)) continue
      seenTournIds.add(tournId)

      const lowerName = name.toLowerCase()

      let tier = 'other'
      if (majorKeywords.some((k) => lowerName.includes(k))) {
        tier = 'major'
      } else if (secondaryKeywords.some((k) => lowerName.includes(k))) {
        tier = 'secondary'
      }

      discoveredCompetitions.push({
        id: tournId,
        name,
        categoryName,
        eventCount: (t.events || []).length,
        tier,
      })
    }

    // ── Lagos WAT Date Helpers (WAT = UTC+1) ──────────────────────────────────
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

    // ── Helper: Format Kickoff ───────────────────────────────────────────────
    function formatKickoff(startTimeMs) {
      if (!startTimeMs) return { text: 'Upcoming', tag: 'Upcoming', diffHours: 0 }
      const now = Date.now()
      const diffHours = (startTimeMs - now) / (3600 * 1000)
      const watMatch = getWATDateParts(startTimeMs)
      const watNow = getWATDateParts(now)
      const watTmr = getWATDateParts(now + 86400000)

      const timeStr = `${String(watMatch.hour).padStart(2, '0')}:${String(watMatch.minute).padStart(2, '0')}`
      const isSameDay =
        watMatch.day === watNow.day &&
        watMatch.month === watNow.month &&
        watMatch.year === watNow.year
      const isTomorrow =
        watMatch.day === watTmr.day &&
        watMatch.month === watTmr.month &&
        watMatch.year === watTmr.year

      const dateObj = new Date(startTimeMs + WAT_OFFSET_MS)
      const weekday = dateObj.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
      const monthDay = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

      let text = ''
      let tag = ''
      if (isSameDay) {
        text = `Today, ${timeStr}`
        tag = 'Today'
      } else if (isTomorrow) {
        text = `Tomorrow (${weekday}), ${timeStr}`
        tag = 'Tomorrow'
      } else {
        text = `${weekday}, ${monthDay} • ${timeStr}`
        tag = weekday
      }
      return { text, tag, diffHours: Math.round(diffHours * 10) / 10 }
    }

    // ── Helper: Human Pundit Rationale Generator (Fallback when Opta feed absent) ──
    function buildPunterRationale(marketName, outcomeDesc, home, away, league, odds, specifier = '') {
      const mLower = marketName.toLowerCase()
      const oLower = outcomeDesc.toLowerCase()

      if (specifier === 'total=2' || specifier === 'total=3' || oLower.includes('asian over') || (oLower.includes('over') && (specifier === 'total=1' || specifier === 'total=2' || specifier === 'total=3'))) {
        const tot = specifier.replace('total=', '') || '2'
        return `High-tempo encounter with clinical forward lines; Asian Over ${tot} offers value with a full refund if exactly ${tot} goals are scored.`
      }
      if (mLower.includes('over/under') && (mLower.includes(home.toLowerCase()) || mLower.includes(away.toLowerCase()) || oLower.includes('team goal'))) {
        const team = mLower.includes(away.toLowerCase()) ? away : home
        const tot = specifier.replace('total=', '') || '0.5'
        return `${team} averages consistent goal-scoring volume in ${league}; backed to score over ${tot} team goals.`
      }
      if (mLower.includes('2-up') || mLower.includes('2up') || mLower.includes('60100')) {
        const favored = oLower.includes('1') || oLower.includes('home') ? home : away
        return `${favored} backed with SportyBet 2UP early payout for an auto-win if they establish a 2-goal lead.`
      }
      if (mLower.includes('double chance') || oLower.includes('double chance') || oLower.includes('draw or away') || oLower.includes('home or draw') || oLower.includes('home or away')) {
        if (oLower.includes('draw or away') || oLower.includes('x2') || oLower.includes('away or draw')) {
          return `${away} holds strong tactical depth and away resilience; Double Chance (X2) provides safety.`
        }
        if (oLower.includes('home or draw') || oLower.includes('1x') || oLower.includes('draw or home')) {
          return `${home} is structurally compact on home turf; Double Chance (1X) secures high coverage.`
        }
        return `Both ${home} and ${away} play open football with low draw propensity; Double Chance (12) covers either winner.`
      }
      if (oLower.includes('over 1.5') || (mLower.includes('over/under') && oLower.includes('over') && (oLower.includes('1.5') || specifier === 'total=1.5'))) {
        return `Both ${home} and ${away} generate steady shot volume; Over 1.5 Goals fits high-probability accumulator construction.`
      }
      if (oLower.includes('over 2.5') || (mLower.includes('over/under') && oLower.includes('over') && (oLower.includes('2.5') || specifier === 'total=2.5'))) {
        return `High-intensity clash between productive frontlines and vulnerable transition defenses.`
      }
      if (oLower.includes('over 0.5') || specifier === 'total=0.5') {
        return `Attacking metrics point to an early breakthrough; Over 0.5 offers strong accumulator protection.`
      }
      if (mLower.includes('both teams to score') || mLower.includes('gg') || mLower.includes('btts')) {
        return `Both sides create regular big chances while conceding transitions; BTTS is supported.`
      }
      if (mLower.includes('corner')) {
        return `Wing-heavy attacking shape against a compact defensive block projects elevated corner volume.`
      }
      if (mLower.includes('1x2') || mLower.includes('match result')) {
        const favored = oLower.includes('1') || oLower.includes('home') ? home : oLower.includes('2') || oLower.includes('away') ? away : home
        return `${favored} holds key tactical and league positioning advantages to secure full points.`
      }

      return `${home} vs ${away} (${league}): Tactical profile supports ${outcomeDesc} @${odds.toFixed(2)}.`
    }

    // ── Helper: Map SportyBet Market IDs to Market Family ────────────────────
    function getMarketFamily(marketId, desc = '') {
      const idNum = parseInt(marketId, 10)
      const d = desc.toLowerCase()

      if (idNum === 1 || idNum === 60100 || idNum === 11 || idNum === 2 || idNum === 60) {
        return 'match_result'
      }
      if (idNum === 10 || idNum === 63) {
        return 'double_chance'
      }
      if (idNum === 19 || idNum === 20 || (d.includes('team') && d.includes('over/under'))) {
        return 'team_goals'
      }
      if (idNum === 18) {
        return 'goals'
      }
      if (idNum === 29 || idNum === 30 || idNum === 36) {
        return 'btts'
      }
      if (idNum === 166) {
        return 'corners'
      }
      if (idNum === 16 || idNum === 14 || idNum === 65) {
        return 'handicap'
      }
      return 'goals'
    }

    // ── Step 2: Filter Upcoming Professional Football Events First ──────────
    const validEventJobs = []
    for (const t of tournaments) {
      const tournamentName = t.name || ''
      const categoryName = t.categoryName || ''
      if (isAmateurOrRubbishLeague(tournamentName) || isAmateurOrRubbishLeague(categoryName)) continue

      const tournId = t.tournamentId || `tourn-${tournamentName}`
      const lowerT = tournamentName.toLowerCase()
      const isMajor = majorKeywords.some((k) => lowerT.includes(k))
      const leagueScope = isMajor ? 'major' : secondaryKeywords.some((k) => lowerT.includes(k)) ? 'small' : 'other'

      if (leagueScope === 'other' && !secondaryKeywords.some((k) => lowerT.includes(k)) && !majorKeywords.some((k) => lowerT.includes(k))) {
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

    // ── Step 3: Batch Scrape Live Opta xG, Form, Insights, H2H & Corners ────
    const daysAhead = Math.min(4, Math.max(1, Math.ceil(maxHours / 24)))
    const optaMap = await enrichEventsWithOpta(validEventJobs, daysAhead, 36)

    // ── Step 4: Evaluate Every Market Against Independent Opta Model ────────
    const extractedPicks = []
    let optaVerifiedCount = 0

    for (const job of validEventJobs) {
      const { eventId, tournId, tournamentName, categoryName, leagueScope, homeTeam: home, awayTeam: away, matchLabel, eventObj: e } = job
      const opta = optaMap.get(eventId) || null
      if (opta) optaVerifiedCount++
      const ko = formatKickoff(e.estimateStartTime)

      for (const m of (e.markets || [])) {
        const mId = String(m.id)
        const mDesc = m.desc || ''
        const specifier = m.specifier || ''
        const family = getMarketFamily(mId, mDesc)
        const mLower = mDesc.toLowerCase()

        // Strictly filter out coin-toss lottery or micro-interval nonsense
        if (
          mLower.includes('odd/even') ||
          mLower.includes('last corner') ||
          mLower.includes('exact corner') ||
          mLower.includes('corner range') ||
          mLower.includes('booking') ||
          mLower.includes('card') ||
          mLower.includes('sending off') ||
          mLower.includes('minute') ||
          mLower.includes('interval') ||
          mLower.includes('clean sheet')
        ) {
          continue
        }

        for (const o of (m.outcomes || [])) {
          const odds = parseFloat(o.odds)
          if (!odds || isNaN(odds) || odds < 1.15 || odds > 2.50) continue

          const oDesc = (o.desc || '').trim()
          const oLower = oDesc.toLowerCase()

          // Strictly exclude ALL Under outcomes
          if (oLower.includes('under') || oLower === 'u') continue

          const bookProb = parseFloat(o.probability) || 1 / odds
          const optaEval = evaluateMarketWithOpta(opta, mId, mDesc, oDesc, specifier, odds, home, away)

          // Trap & Negative-Edge Rejection: Drop traps flagged by Opta (low-xG overs, lucky-points away traps, bad edge)
          if (opta) {
            if (optaEval.trapWarning && optaEval.edge < -0.02) continue
            if (optaEval.edge < -0.07) continue
            if (optaEval.optaProb < 0.45) continue
          }

          const prob = opta ? optaEval.blendedProb : bookProb

          // Tier classification based on genuine Opta-calibrated probability
          let riskTier = 3
          if (mId === '1' && String(o.id) === '3' && odds < 1.70) {
            riskTier = 3
          }
          if (prob >= 0.74 && odds <= 1.40 && !(mId === '1' && String(o.id) === '3')) {
            riskTier = 1 // Tier 1 Banker
          } else if (prob >= 0.58 && odds <= 1.75) {
            riskTier = 2 // Value Play
          } else if (prob >= 0.46 && odds <= 2.25) {
            riskTier = 3 // High-Return Play
          } else {
            continue
          }

          let modelType = 'banker'
          let badgeLabel = 'Tier 1 Banker'
          let formattedPickLabel = ''

          if (mId === '60100') {
            modelType = 'banker'
            badgeLabel = '2UP Early Payout'
            const team = oDesc === 'Home' || String(o.id) === '1' ? home : oDesc === 'Away' || String(o.id) === '2' ? away : oDesc
            formattedPickLabel = `${team} Win (2UP Early Payout)`
          } else if (mId === '1') {
            modelType = riskTier === 1 ? 'banker' : 'value_play'
            badgeLabel = '1X2 Straight Win'
            const team = oDesc === 'Home' || String(o.id) === '1' ? home : oDesc === 'Away' || String(o.id) === '2' ? away : oDesc
            formattedPickLabel = `${team} Straight Win`
          } else if (mId === '10' || mId === '63') {
            modelType = 'double_chance'
            badgeLabel = 'Double Chance Lock'
            formattedPickLabel = mId === '63' ? `1st Half Double Chance (${oDesc})` : `Double Chance (${oDesc})`
          } else if (mId === '18') {
            modelType = 'goals_lock'
            if (specifier === 'total=2') {
              badgeLabel = 'Asian Over 2.0 (Refund on 2)'
              formattedPickLabel = 'Asian Over 2.0 Goals'
            } else if (specifier === 'total=3') {
              badgeLabel = 'Asian Over 3.0 (Refund on 3)'
              formattedPickLabel = 'Asian Over 3.0 Goals'
            } else if (specifier === 'total=1.5') {
              badgeLabel = 'Over 1.5 Goals'
              formattedPickLabel = 'Over 1.5 Goals'
            } else if (specifier === 'total=2.5') {
              badgeLabel = 'Over 2.5 Goals'
              formattedPickLabel = 'Over 2.5 Goals'
            } else if (specifier === 'total=0.5') {
              badgeLabel = 'Over 0.5 Goals'
              formattedPickLabel = 'Over 0.5 Goals'
            } else {
              badgeLabel = 'Goals Over'
              formattedPickLabel = `Over ${specifier.replace('total=', '')} Goals`
            }
          } else if (family === 'team_goals' || mId === '19' || mId === '20') {
            modelType = 'goals_lock'
            badgeLabel = 'Individual Team Goals'
            const teamName = mDesc.replace(/Over\/Under/i, '').trim() || (mId === '19' ? home : away)
            const tot = specifier.replace('total=', '') || '0.5'
            formattedPickLabel = `${teamName} Over ${tot} Team Goals`
          } else if (mId === '29' || mId === '30' || mId === '36') {
            modelType = 'btts'
            badgeLabel = 'Both Teams To Score (GG)'
            formattedPickLabel = mId === '36' ? 'Over 2.5 & Both Teams To Score' : 'Both Teams To Score (GG)'
          } else if (mId === '166') {
            modelType = 'corner_lock'
            badgeLabel = 'Corners Over'
            const tot = specifier.replace('total=', '') || '8.5'
            formattedPickLabel = `Corners Over ${tot}`
          } else if (family === 'handicap' || mId === '16' || mId === '11') {
            modelType = 'handicap_play'
            badgeLabel = mId === '11' ? 'Draw No Bet' : 'Asian Handicap'
            formattedPickLabel = mId === '11' ? `${oDesc} (Draw No Bet)` : `${oDesc} (Asian Handicap)`
          } else {
            modelType = 'value_play'
            badgeLabel = 'Market Play'
            formattedPickLabel = `${mDesc} — ${oDesc}`
          }

          const rationale = opta
            ? buildOptaPunditRationale(opta, mDesc, oDesc, home, away, tournamentName, specifier)
            : buildPunterRationale(mDesc, formattedPickLabel, home, away, tournamentName, odds, specifier)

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
            market: formattedPickLabel,
            marketName: mDesc,
            marketFamily: family,
            marketId: mId,
            outcomeId: String(o.id),
            specifier,
            odds: Number(odds.toFixed(2)),
            probability: Number(prob.toFixed(3)),
            ev: Number((prob * odds - 1).toFixed(3)),
            confidenceScore: Math.round(prob * 100),
            confidenceTier: riskTier,
            modelType,
            badgeLabel,
            modelRationale: rationale,
            optaStats: opta ? {
              source: opta.source,
              homeRank: opta.homeRank,
              awayRank: opta.awayRank,
              homeXgPerGame: opta.homeXgPerGame,
              awayXgPerGame: opta.awayXgPerGame,
              homeXgaPerGame: opta.homeXgaPerGame,
              awayXgaPerGame: opta.awayXgaPerGame,
              projectedTotalXg: opta.projectedTotalXg,
              projectedCorners: opta.projectedCorners,
              homeFormStr: opta.homeFormStr,
              awayFormStr: opta.awayFormStr,
              h2hSummary: opta.h2hSummary,
              optaInsights: opta.optaInsights,
              missingPlayersSample: opta.missingPlayersSample,
              optaProb: optaEval.optaProb,
              edge: optaEval.edge,
              trapWarning: optaEval.trapWarning,
            } : undefined,
          })
        }
      }
    }

    return res.status(200).json({
      success: true,
      duration: durationParam,
      maxHours,
      count: extractedPicks.length,
      optaVerifiedFixtures: optaVerifiedCount,
      competitionsCount: discoveredCompetitions.length,
      competitions: discoveredCompetitions,
      fetchedAt: new Date().toISOString(),
      picks: extractedPicks,
    })
  } catch (error) {
    console.error('Error fetching today sure picks:', error)
    return res.status(500).json({ error: 'Failed to fetch sure picks' })
  }
}
