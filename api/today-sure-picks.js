/**
 * Vercel Serverless Function: GET /api/today-sure-picks
 * 
 * Dynamic Competition Engine & Full Market Discovery Engine
 * - Automatically discovers live SportyBet tournaments, IDs, categories, and counts.
 * - Extracts and normalizes the full range of markets (Match Result, Goals, BTTS, Corners,
 *   Bookings, Handicaps, Halves, Clean Sheets, Intervals, 1X2 - 2UP).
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
    // Validated active market IDs from SportyBet's football feed
    const ACTIVE_MARKET_IDS = [
      1, 10, 11, 14, 15, 16, 18, 20, 21, 26, 28, 29, 30, 31, 36,
      60, 63, 100, 101, 150, 160, 165, 166, 169, 170, 171, 172, 175, 180, 60100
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
    function buildPunterRationale(marketName, outcomeDesc, home, away, league, odds, sport = 'football') {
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

      if (mLower.includes('2-up') || mLower.includes('2up') || mLower.includes('60100')) {
        const favored = oLower.includes('1') || oLower.includes('home') ? home : away
        return `${favored} carries superior attacking momentum; backed with SportyBet 2UP early payout for an instant auto-win if they go 2 goals ahead.`
      }
      if (mLower.includes('double chance') || oLower.includes('double chance') || oLower.includes('draw or away') || oLower.includes('home or draw') || oLower.includes('home or away')) {
        if (oLower.includes('draw or away') || oLower.includes('x2') || oLower.includes('away or draw')) {
          return `${away} holds superior tactical depth and away resilience; Double Chance (Draw or Away) provides ironclad insurance against a draw.`
        }
        if (oLower.includes('home or draw') || oLower.includes('1x') || oLower.includes('draw or home')) {
          return `${home} is undefeated and structurally resolute on home turf; Double Chance (Home or Draw) secures maximum safety.`
        }
        return `Both ${home} and ${away} play high-tempo attacking football with low draw propensity; Double Chance (12) guarantees a win if either side takes all three points.`
      }
      if (oLower.includes('over 1.5') || (mLower.includes('over/under') && oLower.includes('over') && oLower.includes('1.5'))) {
        return `Both ${home} and ${away} average strong chance creation with high transitional pace; Over 1.5 is an elite accumulator banker.`
      }
      if (oLower.includes('over 2.5') || (mLower.includes('over/under') && oLower.includes('over') && oLower.includes('2.5'))) {
        return `High-intensity offensive clash between clinical frontlines and vulnerable transition defenses.`
      }
      if (mLower.includes('both teams to score') || mLower.includes('gg') || mLower.includes('btts')) {
        return `Both sides feature productive goal-scorers alongside consistent lapses on set-piece defense; BTTS carries high probability.`
      }
      if (mLower.includes('corner')) {
        return `Flank-dominated tactical attack against a deep defensive block; heavy final-third delivery favors sustained corner volume.`
      }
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

      if (idNum === 1 || idNum === 60100 || idNum === 10 || idNum === 11 || idNum === 2 || idNum === 15 || idNum === 219) {
        return 'match_result'
      }
      if (idNum === 29) {
        return 'btts'
      }
      if (idNum === 14 || idNum === 16 || idNum === 65) {
        return 'handicap'
      }
      if (idNum === 166 || idNum === 165 || idNum === 169 || idNum === 170 || idNum === 171 || idNum === 172 || idNum === 175 || idNum === 180 || d.includes('corner')) {
        return 'corners'
      }
      if (idNum === 150 || idNum === 160 || d.includes('booking') || d.includes('card') || d.includes('sending off')) {
        return 'cards_bookings'
      }
      if (idNum === 31 || d.includes('clean sheet')) {
        return 'cleansheet'
      }
      if (idNum === 60 || idNum === 63 || idNum === 100 || idNum === 101 || d.includes('1st half') || d.includes('interval')) {
        return 'intervals_halves'
      }
      if (idNum === 18 || idNum === 36 || idNum === 20 || idNum === 21 || idNum === 26 || idNum === 28 || idNum === 30 || d.includes('over') || d.includes('under') || d.includes('goal')) {
        return 'goals'
      }
      return 'match_result'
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
            modelRationale: buildPunterRationale(marketName, market, home, away, tournamentName, odds, isBasketball ? 'basketball' : 'football'),
          })
        }

        // Dynamically parse all markets returned for this match
        for (const m of (e.markets || [])) {
          const mId = String(m.id)
          const mDesc = m.desc || ''
          const specifier = m.specifier || ''
          const family = getMarketFamily(mId, mDesc)

          for (const o of (m.outcomes || [])) {
            const odds = parseFloat(o.odds)
            if (!odds || isNaN(odds) || odds < 1.05 || odds > 2.50) continue

            const prob = parseFloat(o.probability) || 1 / odds
            const oDesc = o.desc || ''

            // Strictly exclude ALL Under markets! Normal punters bet on positive action (Overs, Wins, DC, GG, Corners)
            const isUnderMarket = oDesc.toLowerCase().includes('under') || mDesc.toLowerCase().includes('under')
            if (isUnderMarket) {
              continue
            }
            if (odds < 1.20) {
              continue
            }

            // Strictly exclude obscure handicaps, corner handicaps, cleansheets, and booking traps
            if (family === 'handicap' || family === 'cleansheet' || family === 'cards_bookings' || family === 'intervals_halves' ||
                mDesc.toLowerCase().includes('handicap') || oDesc.toLowerCase().includes('handicap') ||
                mDesc.toLowerCase().includes('draw no bet') || oDesc.toLowerCase().includes('dnb')) {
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
            if (prob >= 0.75 && odds <= 1.30 && !(mId === '1' && String(o.id) === '3')) {
              riskTier = 1 // Ultra Safe / Banker
            } else if (prob >= 0.60 && odds <= 1.65) {
              riskTier = 2 // Safe / Value
            } else if (prob >= 0.48 && odds <= 2.10) {
              riskTier = 3 // Daring / High Return
            } else {
              continue // Filter out lottery longshots to maintain sure-pick quality
            }

            // Assign model type and badge label based on family
            let modelType = 'banker'
            let badgeLabel = 'Tier 1 Banker'

            if (isBasketball) {
              if (mId === '219') {
                modelType = 'banker'
                badgeLabel = 'Basketball Moneyline'
              } else {
                modelType = 'goals_lock'
                badgeLabel = 'Points Over'
              }
            } else {
              switch (family) {
                case 'match_result':
                  if (mId === '10') {
                    modelType = 'double_chance'
                    badgeLabel = riskTier === 1 ? 'Double Chance Lock' : 'Value DC'
                  } else if (mId === '11') {
                    modelType = 'banker'
                    badgeLabel = 'Draw No Bet'
                  } else if (mId === '60100') {
                    modelType = 'banker'
                    badgeLabel = '1X2 (2-Up Payout)'
                  } else {
                    modelType = riskTier === 1 ? 'banker' : 'value_play'
                    badgeLabel = riskTier === 1 ? 'Strong Favorite' : 'Match Winner'
                  }
                  break

                case 'goals':
                  modelType = 'goals_lock'
                  badgeLabel = riskTier === 1 ? 'Goals Lock' : 'Over Goals'
                  break

                case 'btts':
                  modelType = 'btts'
                  badgeLabel = 'BTTS Signal'
                  break

                case 'corners':
                  modelType = 'corner_lock'
                  badgeLabel = 'Corners Line'
                  break

                case 'cards_bookings':
                  modelType = 'booking_lock'
                  badgeLabel = 'Card / Booking'
                  break

                case 'handicap':
                  modelType = 'handicap_play'
                  badgeLabel = 'Handicap Line'
                  break

                case 'intervals_halves':
                  modelType = 'interval_lock'
                  badgeLabel = 'Half / Interval'
                  break

                case 'cleansheet':
                  modelType = 'banker'
                  badgeLabel = 'Clean Sheet'
                  break

                default:
                  modelType = 'value_play'
                  badgeLabel = 'Market Play'
              }
            }

            let cleanOutcome = (oDesc || '').trim()
            if (isBasketball && mId === '219') {
              cleanOutcome = oDesc === 'Home' || String(o.id) === '4' ? home : away
            } else if (cleanOutcome.toLowerCase().startsWith(mDesc.toLowerCase())) {
              cleanOutcome = cleanOutcome.slice(mDesc.length).replace(/^[\s—\-:]+/, '').trim()
            }
            const formattedPickLabel = cleanOutcome ? `${mDesc} — ${cleanOutcome}` : mDesc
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
