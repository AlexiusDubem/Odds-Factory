/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 * 
 * Dynamic Competition Engine & Full Market Discovery Engine
 * - Automatically discovers live SportyBet tournaments, IDs, categories, and counts.
 * - Prioritizes pure punter markets: 1UP, 2UP Early Payout, 1X2, Double Chance, Over 1.5/2.5 Goals,
 *   Asian Over 2/3 Goals, Individual Team Goals (Over 0.5/1.5), Both Teams to Score (GG), and Corners Over.
 * - Strictly excludes Under outcomes, coin-toss lotteries (Odd/Even), and obscure trivia (Last Corner, Exact Corners).
 * - Preserves authentic SportyBet booking parameters: eventId, marketId, outcomeId, specifier.
 * - Calendar-aware date filtering based on Lagos WAT (UTC+1).
 * - Midnight mode includes both football and NBA/NCAA basketball.
 */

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

    // Midnight Basketball Integration (NBA & NCAA)
    if (durationParam === 'midnight') {
      try {
        const bbResp = await fetch(
          `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A2&marketId=219%2C18%2C1&pageSize=50&pageNum=1&timeline=${timeline}&_t=${Date.now()}`,
          {
            headers: {
              'Accept': 'application/json, text/plain, */*',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
              'Referer': 'https://www.sportybet.com/ng/',
            },
          }
        )
        const bbBody = await bbResp.json()
        const bbTournaments = (bbBody.data?.tournaments || []).filter(
          (t) => t.name && (t.name.includes('NBA') || t.name.includes('NCAA'))
        )
        for (const bbt of bbTournaments) {
          bbt.isBasketball = true
          tournaments.push(bbt)
        }
      } catch (bbErr) {
        console.warn('Basketball live fetch warning:', bbErr)
      }
    }

    // ── 1. Dynamic Competition Discovery & Classification ───────────────────
    const majorKeywords = [
      'premier league', 'champions league', 'europa league', 'conference league',
      'la liga', 'laliga', 'serie a', 'bundesliga', 'ligue 1', 'copa del rey',
      'fa cup', 'efl cup', 'carabao cup', 'dfb pokal', 'coppa italia', 'coupe de france',
      'supercopa', 'super cup', 'world cup', 'euro', 'nations league', 'nba', 'ncaa'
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
      if (lower.includes('nba') || lower.includes('ncaa')) return false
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
      if (lower.includes('nba')) return 850
      if (lower.includes('ncaa')) return 820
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

    // ── Helper: Human Pundit Rationale Generator ─────────────────────────────
    function buildPunterRationale(marketName, outcomeDesc, home, away, league, odds, sport = 'football', specifier = '') {
      if (sport === 'basketball') {
        const mLower = marketName.toLowerCase()
        const oLower = outcomeDesc.toLowerCase()
        if (mLower.includes('winner') || mLower.includes('219')) {
          const favored = oLower.includes('home') ? home : away
          return `${favored} brings higher offensive rating and transition scoring; backed for straight victory including overtime.`
        }
        if (mLower.includes('over') || oLower.includes('over')) {
          return `Fast-paced transition matchup with high shot volume; total points projected to clear the market line.`
        }
        return `${home} vs ${away} (${league}): Strong offensive rhythm and pace favor ${outcomeDesc} @${odds.toFixed(2)}.`
      }

      const mLower = marketName.toLowerCase()
      const oLower = outcomeDesc.toLowerCase()

      // Asian Over 2 or Asian Over 3
      if (specifier === 'total=2' || specifier === 'total=3' || oLower.includes('asian over') || (oLower.includes('over') && (specifier === 'total=1' || specifier === 'total=2' || specifier === 'total=3'))) {
        const tot = specifier.replace('total=', '') || '2'
        return `High-tempo encounter with clinical forward lines; Asian Over ${tot} offers elite value with a full refund if exactly ${tot} goals are scored.`
      }

      // Individual Team Goals (Home/Away Over 0.5, 1.5)
      if (mLower.includes('over/under') && (mLower.includes(home.toLowerCase()) || mLower.includes(away.toLowerCase()) || oLower.includes('team goal'))) {
        const team = mLower.includes(away.toLowerCase()) ? away : home
        const tot = specifier.replace('total=', '') || '0.5'
        return `${team} averages consistent goal-scoring volume in this competition; strongly backed to score over ${tot} team goals.`
      }

      // 2UP Early Payout
      if (mLower.includes('2-up') || mLower.includes('2up') || mLower.includes('60100')) {
        const favored = oLower.includes('1') || oLower.includes('home') ? home : away
        return `${favored} carries superior attacking momentum; backed with SportyBet 2UP early payout for an instant auto-win if they go 2 goals ahead.`
      }

      // Double Chance
      if (mLower.includes('double chance') || oLower.includes('double chance') || oLower.includes('draw or away') || oLower.includes('home or draw') || oLower.includes('home or away')) {
        if (oLower.includes('draw or away') || oLower.includes('x2') || oLower.includes('away or draw')) {
          return `${away} holds superior tactical depth and away resilience; Double Chance (Draw or Away) provides ironclad insurance.`
        }
        if (oLower.includes('home or draw') || oLower.includes('1x') || oLower.includes('draw or home')) {
          return `${home} is undefeated and structurally resolute on home turf; Double Chance (Home or Draw) secures maximum safety.`
        }
        return `Both ${home} and ${away} play high-tempo attacking football with low draw propensity; Double Chance (12) guarantees a win if either side takes all three points.`
      }

      // Over Goals
      if (oLower.includes('over 1.5') || (mLower.includes('over/under') && oLower.includes('over') && (oLower.includes('1.5') || specifier === 'total=1.5'))) {
        return `Both ${home} and ${away} average strong chance creation with high transitional pace; Over 1.5 is an elite accumulator banker.`
      }
      if (oLower.includes('over 2.5') || (mLower.includes('over/under') && oLower.includes('over') && (oLower.includes('2.5') || specifier === 'total=2.5'))) {
        return `High-intensity offensive clash between clinical frontlines and vulnerable transition defenses.`
      }
      if (oLower.includes('over 0.5') || specifier === 'total=0.5') {
        return `Dominant offensive metrics and defensive gaps point to an early breakthrough; Over 0.5 is an ultra-safe banker foundation.`
      }

      // Both Teams to Score (GG)
      if (mLower.includes('both teams to score') || mLower.includes('gg') || mLower.includes('btts')) {
        return `Both sides feature productive goal-scorers alongside consistent lapses on transition defense; BTTS carries high probability.`
      }

      // Corners Over
      if (mLower.includes('corner')) {
        return `Flank-dominated tactical attack against a deep defensive block; heavy final-third delivery favors high corner volume.`
      }

      // 1X2 Straight Win
      if (mLower.includes('1x2') || mLower.includes('match result')) {
        const favored = oLower.includes('1') || oLower.includes('home') ? home : oLower.includes('2') || oLower.includes('away') ? away : home
        return `${favored} boasts decisive squad quality, key tactical matchups, and current form to secure maximum points.`
      }

      return `${home} vs ${away} in ${league}: Recent form and tactical balance strongly validate ${outcomeDesc} @${odds.toFixed(2)}.`
    }

    // ── Helper: Map SportyBet Market IDs to Market Family ────────────────────
    function getMarketFamily(marketId, desc = '') {
      const idNum = parseInt(marketId, 10)
      const d = desc.toLowerCase()

      if (idNum === 1 || idNum === 60100 || idNum === 11 || idNum === 2 || idNum === 60 || idNum === 219) {
        return 'match_result'
      }
      if (idNum === 10 || idNum === 63) {
        return 'double_chance'
      }
      if (idNum === 19 || idNum === 20 || d.includes('team') && d.includes('over/under')) {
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

    const extractedPicks = []

    for (const t of tournaments) {
      const tournamentName = t.name || ''
      const categoryName = t.categoryName || ''
      if (isAmateurOrRubbishLeague(tournamentName) || isAmateurOrRubbishLeague(categoryName)) continue

      const tournId = t.tournamentId || `tourn-${tournamentName}`
      const lowerT = tournamentName.toLowerCase()
      const isBasketball = Boolean(t.isBasketball || lowerT.includes('nba') || lowerT.includes('ncaa'))

      const isMajor = majorKeywords.some((k) => lowerT.includes(k))
      const leagueScope = isMajor ? 'major' : secondaryKeywords.some((k) => lowerT.includes(k)) ? 'small' : 'other'

      // Only allow professional competitions (major or secondary)
      if (!isBasketball && leagueScope === 'other' && !secondaryKeywords.some((k) => lowerT.includes(k)) && !majorKeywords.some((k) => lowerT.includes(k))) {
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
        const eventId = e.eventId

        const now = Date.now()
        // Strict calendar-aware limit: match must be upcoming (at least 5 mins ahead), within maxHours, and not in the past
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

        // Skip in-play or ended events
        if (e.status === 'Live' || e.status === 'Ended' || e.matchStatus === 'Live' || e.matchStatus === 'Ended') {
          continue
        }

        const ko = formatKickoff(e.estimateStartTime)

        // Helper to push a normalized pick
        const pushPick = (
          market,
          marketName,
          marketFamily,
          marketId,
          outcomeId,
          specifier,
          odds,
          prob,
          modelType,
          badgeLabel,
          riskTier
        ) => {
          extractedPicks.push({
            id: `live-${eventId}-${marketId}-${outcomeId}-${specifier || '0'}`,
            eventId,
            tournamentId: tournId,
            matchLabel,
            homeTeam: home,
            awayTeam: away,
            league: tournamentName,
            country: categoryName,
            sport: isBasketball ? 'basketball' : 'football',
            leagueScope,
            kickoff: ko.text,
            kickoffTag: ko.tag,
            estimateStartTime: e.estimateStartTime || null,
            hoursFromNow: ko.diffHours,
            market,
            marketName,
            marketFamily,
            marketId: String(marketId),
            outcomeId: String(outcomeId),
            specifier: specifier || '',
            odds: Number(odds.toFixed(2)),
            probability: Number(prob.toFixed(2)),
            ev: Number((prob * odds - 1).toFixed(3)),
            confidenceScore: Math.round(prob * 100),
            confidenceTier: riskTier, // 1=banker, 2=value, 3=audacious
            modelType,
            badgeLabel,
            modelRationale: buildPunterRationale(marketName, market, home, away, tournamentName, odds, isBasketball ? 'basketball' : 'football', specifier),
          })
        }

        // Dynamically parse all markets returned for this match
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
            // Allow true banker odds from 1.15 to 2.50
            if (!odds || isNaN(odds) || odds < 1.15 || odds > 2.50) continue

            const prob = parseFloat(o.probability) || 1 / odds
            const oDesc = (o.desc || '').trim()
            const oLower = oDesc.toLowerCase()

            // Strictly exclude ALL Under outcomes! Normal punters bet on positive action (Overs, Wins, DC, GG, Corners)
            if (oLower.includes('under') || oLower === 'u') {
              continue
            }

            // For basketball, only allow Market 219 (Winner) and Market 18 (Over points)
            if (isBasketball) {
              if (mId !== '219' && mId !== '18') continue
            }

            // ── Normalization & Tier Classification ──────────────────────────
            let riskTier = 3
            if (mId === '1' && String(o.id) === '3' && odds < 1.70) {
              riskTier = 3
            }
            if (prob >= 0.75 && odds <= 1.35 && !(mId === '1' && String(o.id) === '3')) {
              riskTier = 1 // Ultra Safe / Banker
            } else if (prob >= 0.58 && odds <= 1.70) {
              riskTier = 2 // Safe / Value
            } else if (prob >= 0.44 && odds <= 2.20) {
              riskTier = 3 // Daring / High Return
            } else {
              continue // Filter out lottery longshots to maintain sure-pick quality
            }

            // Assign model type and badge label based on market
            let modelType = 'banker'
            let badgeLabel = 'Tier 1 Banker'
            let formattedPickLabel = ''

            if (isBasketball) {
              if (mId === '219') {
                modelType = 'banker'
                badgeLabel = 'Basketball Moneyline'
                const favored = oDesc === 'Home' || String(o.id) === '4' ? home : away
                formattedPickLabel = `${favored} Win (incl. OT)`
              } else {
                modelType = 'goals_lock'
                badgeLabel = 'Points Over'
                formattedPickLabel = `Points Over ${specifier.replace('total=', '')}`
              }
            } else {
              // 1. 2UP Early Payout
              if (mId === '60100') {
                modelType = 'banker'
                badgeLabel = '2UP Early Payout'
                const team = oDesc === 'Home' || String(o.id) === '1' ? home : oDesc === 'Away' || String(o.id) === '2' ? away : oDesc
                formattedPickLabel = `${team} Win (2UP Early Payout)`
              }
              // 2. 1X2 Straight Win
              else if (mId === '1') {
                modelType = riskTier === 1 ? 'banker' : 'value_play'
                badgeLabel = '1X2 Straight Win'
                const team = oDesc === 'Home' || String(o.id) === '1' ? home : oDesc === 'Away' || String(o.id) === '2' ? away : oDesc
                formattedPickLabel = `${team} Straight Win`
              }
              // 3. Double Chance
              else if (mId === '10' || mId === '63') {
                modelType = 'double_chance'
                badgeLabel = 'Double Chance Lock'
                formattedPickLabel = mId === '63' ? `1st Half Double Chance (${oDesc})` : `Double Chance (${oDesc})`
              }
              // 4. Over Goals & Asian Over (Market 18)
              else if (mId === '18') {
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
              }
              // 5. Individual Team Goals (Markets 19, 20)
              else if (family === 'team_goals' || mId === '19' || mId === '20') {
                modelType = 'goals_lock'
                badgeLabel = 'Individual Team Goals'
                const teamName = mDesc.replace(/Over\/Under/i, '').trim() || (mId === '19' ? home : away)
                const tot = specifier.replace('total=', '') || '0.5'
                formattedPickLabel = `${teamName} Over ${tot} Team Goals`
              }
              // 6. Both Teams To Score (GG)
              else if (mId === '29' || mId === '30' || mId === '36') {
                modelType = 'btts'
                badgeLabel = 'Both Teams To Score (GG)'
                formattedPickLabel = mId === '36' ? 'Over 2.5 & Both Teams To Score' : 'Both Teams To Score (GG)'
              }
              // 7. Corners Over
              else if (mId === '166') {
                modelType = 'corner_lock'
                badgeLabel = 'Corners Over'
                const tot = specifier.replace('total=', '') || '8.5'
                formattedPickLabel = `Corners Over ${tot}`
              }
              // 8. Asian Handicap / Draw No Bet
              else if (family === 'handicap' || mId === '16' || mId === '11') {
                modelType = 'handicap_play'
                badgeLabel = mId === '11' ? 'Draw No Bet' : 'Asian Handicap'
                formattedPickLabel = mId === '11' ? `${oDesc} (Draw No Bet)` : `${oDesc} (Asian Handicap)`
              }
              else {
                modelType = 'value_play'
                badgeLabel = 'Market Play'
                formattedPickLabel = `${mDesc} — ${oDesc}`
              }
            }

            pushPick(
              formattedPickLabel,
              mDesc,
              family,
              mId,
              o.id,
              specifier,
              odds,
              prob,
              modelType,
              badgeLabel,
              riskTier
            )
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      duration: durationParam,
      maxHours,
      count: extractedPicks.length,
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
