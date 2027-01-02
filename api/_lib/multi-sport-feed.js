/**
 * Odds Factory — Multi-Sport Live Feed (Basketball & Ice Hockey) + Strict Midnight Window
 *
 * Scans live SportyBet upcoming slates for:
 * - Basketball (sr:sport:2): Winner (incl. OT), Handicap/Spread (incl. OT), Over/Under Points (incl. OT),
 *   Team Totals / Individual Overs & Unders (full game + 1st half)
 * - Ice Hockey (sr:sport:4): Winner (incl. OT & SO), 1X2 (Reg.), Double Chance (Reg.),
 *   Over/Under Goals (Reg.), Individual Home/Away Team Overs & Unders (Reg.), Handicap
 *
 * Probability Policy:
 * - Never fabricates ML model ratings for Basketball or Ice Hockey.
 * - Uses vig-free SportyBet implied probabilities (with 2x normalization for overlapping 3-way Double Chance)
 *   and honestly labels every pick `probabilitySource: 'market-based'`, `ratingLabel: 'market-based'`,
 *   `rawModelProbability: null`, `ev: null`, `edge: null`, `isValue: false`.
 *
 * Strict Midnight Window Policy:
 * - Represents the single upcoming overnight WAT session (00:00–09:30 WAT, UTC+1) so games run
 *   while the user sleeps until wake-up, NEVER leaking daytime fixtures or mixing two nights.
 */

export const SUPPORTED_SPORTS = ['football', 'basketball', 'ice_hockey']

export const SPORTY_SPORT_CONFIG = {
  basketball: {
    sportKey: 'basketball',
    sportId: 'sr:sport:2',
    label: 'Basketball',
    // 219=Winner(incl.OT), 223=Handicap(incl.OT), 225=Over/Under(incl.OT),
    // 227/228=Home/Away Total(incl.OT), 69/70=1st Half Home/Away Total, 11=Draw No Bet
    marketIds: ['219', '223', '225', '227', '228', '69', '70', '11'],
    maxPages: 5,
  },
  ice_hockey: {
    sportKey: 'ice_hockey',
    sportId: 'sr:sport:4',
    label: 'Ice Hockey',
    // 406=Winner(incl.OT&SO), 1=1X2(Reg.), 10=Double Chance(Reg.),
    // 18=Over/Under(Reg.), 19=Home Team Over/Under(Reg.), 20=Away Team Over/Under(Reg.), 16=Handicap
    marketIds: ['406', '1', '10', '18', '19', '20', '16'],
    maxPages: 5,
  },
}

const SPORTY_REGIONS = ['ng', 'ke', 'gh', 'tz']
const SPORTY_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://www.sportybet.com/ng/',
}

const BLOCKED_MULTI_SPORT_KEYWORDS = [
  'simulated',
  'srl',
  'esports',
  'e-basketball',
  'ebasketball',
  'e-hockey',
  'ehockey',
  'cyber',
  'virtual',
  '3x3',
  'short',
  'amateur',
  'friendly',
  'u16',
  'u17',
  'u18',
  'u19',
  'youth',
  'reserve',
  'gt league',
  'h2h gg',
  'battle',
]

const MAJOR_MULTI_SPORT_PRIORITIES = [
  { re: /\bnba\b/i, priority: 980, top: true },
  { re: /\bnhl\b/i, priority: 970, top: true },
  { re: /\beuroleague\b/i, priority: 920, top: true },
  { re: /\bncaa\b/i, priority: 890, top: true },
  { re: /\biihf\b|world\s+championship|world\s+juniors/i, priority: 880, top: true },
  { re: /\bkhl\b|\bahl\b|\bshl\b|\bliiga\b|\bdel\b|\bnational\s+league\b/i, priority: 840, top: false },
  { re: /\bnbl\b|\bacb\b|\blega\s*a\b|\bbbl\b|\blnb\b|\bb\.?league\b|\bkbl\b|\bcba\b/i, priority: 830, top: false },
  { re: /\bohl\b|\bwhl\b|\bqmjhl\b|\bwnba\b|\bg\s+league\b/i, priority: 800, top: false },
]

/**
 * WAT is UTC+1 year-round (no DST). Returns calendar parts in WAT.
 */
export function getWATDateParts(ms = Date.now()) {
  const d = new Date(ms + 3600 * 1000)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  }
}

/**
 * Returns the exact [startMs, endMs] bounds for the single upcoming overnight WAT session
 * (00:00 WAT to 09:30 WAT).
 *
 * - If it is currently inside tonight's overnight window (00:00–09:19 WAT), returns
 *   [nowMs + 10min, today 09:30 WAT].
 * - Otherwise (09:20–23:59 WAT), returns [tomorrow 00:00 WAT, tomorrow 09:30 WAT].
 *
 * Never mixes two separate nights and never leaks daytime (09:31–23:59 WAT) matches.
 */
export function getMidnightWindowBounds(nowMs = Date.now()) {
  const wat = getWATDateParts(nowMs)
  const minLeadMs = nowMs + 10 * 60 * 1000

  // Midnight 00:00 WAT of the current WAT calendar day in UTC ms = Date.UTC(y, m, d, 0, 0) - 1h
  const todayMidnightUtcMs = Date.UTC(wat.year, wat.month, wat.day, 0, 0, 0, 0) - 3600 * 1000
  const todayEndUtcMs = Date.UTC(wat.year, wat.month, wat.day, 9, 30, 0, 0) - 3600 * 1000

  if (nowMs < todayEndUtcMs - 10 * 60 * 1000) {
    // Currently inside today's 00:00–09:20 WAT overnight session
    return {
      startMs: Math.max(todayMidnightUtcMs, minLeadMs),
      endMs: todayEndUtcMs,
      label: '00:00–09:30 WAT',
    }
  }

  // Otherwise target the next overnight session (tomorrow 00:00–09:30 WAT)
  const nextMidnightUtcMs = todayMidnightUtcMs + 24 * 3600 * 1000
  const nextEndUtcMs = todayEndUtcMs + 24 * 3600 * 1000
  return {
    startMs: Math.max(nextMidnightUtcMs, minLeadMs),
    endMs: nextEndUtcMs,
    label: '00:00–09:30 WAT',
  }
}

export function isInMidnightWindow(startMs, nowMs = Date.now()) {
  const ts = Number(startMs || 0)
  if (!Number.isFinite(ts) || ts <= 0) return false
  const { startMs: winStart, endMs: winEnd } = getMidnightWindowBounds(nowMs)
  return ts >= winStart && ts <= winEnd
}

export function formatWATKickoff(ms) {
  const ts = Number(ms || 0)
  if (!Number.isFinite(ts) || ts <= 0) return 'Upcoming'
  const p = getWATDateParts(ts)
  const hh = String(p.hour).padStart(2, '0')
  const mm = String(p.minute).padStart(2, '0')
  return `${hh}:${mm} WAT`
}

export function isBlockedMultiSportName(name = '') {
  const low = String(name || '').toLowerCase()
  if (!low) return false
  return BLOCKED_MULTI_SPORT_KEYWORDS.some((kw) => low.includes(kw))
}

export function getMultiSportPriority(tournamentName = '', categoryName = '') {
  const combined = `${categoryName} ${tournamentName}`
  for (const entry of MAJOR_MULTI_SPORT_PRIORITIES) {
    if (entry.re.test(combined)) {
      return { priority: entry.priority, isTopLeague: entry.top }
    }
  }
  return { priority: 640, isTopLeague: false }
}

/**
 * Computes vig-free implied probability from active outcomes in a SportyBet market.
 * For 3-way overlapping Double Chance markets (10, 63, 85), outcomes sum to 2.0
 * instead of 1.0, so the normalized share is multiplied by 2.
 */
export function computeVigFreeProbability(odds, outcomes = [], marketId = '') {
  const val = Number(odds)
  if (!Number.isFinite(val) || val <= 1.01) return null

  const active = (Array.isArray(outcomes) ? outcomes : [])
    .filter((o) => o && (o.isActive === undefined || Number(o.isActive) === 1))
    .map((o) => Number(o.odds))
    .filter((x) => Number.isFinite(x) && x > 1.01)

  if (active.length < 2) {
    return Number(Math.max(0.03, Math.min(0.95, 1 / val)).toFixed(6))
  }

  const invSum = active.reduce((acc, x) => acc + 1 / x, 0)
  if (!Number.isFinite(invSum) || invSum <= 0) return null

  const mId = String(marketId || '')
  const isOverlappingDoubleChance =
    (mId === '10' || mId === '63' || mId === '85') && active.length === 3
  const multiplier = isOverlappingDoubleChance ? 2 : 1

  const prob = ((1 / val) / invSum) * multiplier
  return Number(Math.max(0.03, Math.min(0.95, prob)).toFixed(6))
}

function parseSpecifierValue(specifier = '', key = '') {
  const raw = String(specifier || '')
  if (!raw) return ''
  for (const part of raw.split('|')) {
    const [k, v] = part.split('=')
    if (k === key && v !== undefined) return v.trim()
  }
  const eq = raw.split('=')
  return eq.length >= 2 ? eq[1].trim() : ''
}

function formatMultiSportSelection(sportKey, market, outcome, homeTeam, awayTeam) {
  const mId = String(market.id || '')
  const oDesc = String(outcome.desc || '').trim()
  const oLow = oDesc.toLowerCase()
  const spec = String(market.specifier || '')
  const totalVal = parseSpecifierValue(spec, 'total')
  const hcpVal = parseSpecifierValue(spec, 'hcp')

  if (sportKey === 'basketball') {
    if (mId === '219') {
      const winner = oLow === 'home' || outcome.id === '4' ? homeTeam : awayTeam
      return {
        marketFamily: 'match_result',
        marketName: 'Winner (incl. OT)',
        label: `${winner} Winner (incl. OT)`,
        badgeLabel: 'ML (OT)',
      }
    }
    if (mId === '223') {
      const side = oLow.includes('home') ? homeTeam : oLow.includes('away') ? awayTeam : oDesc
      const lineStr = oDesc.match(/[+-]\d+(?:\.\d+)?/)?.[0] || hcpVal
      return {
        marketFamily: 'handicap',
        marketName: 'Handicap (incl. OT)',
        label: lineStr && !oDesc.includes(homeTeam) && !oDesc.includes(awayTeam)
          ? `${side} ${lineStr} Handicap (incl. OT)`
          : `${oDesc} Handicap (incl. OT)`,
        badgeLabel: `Spread ${lineStr || ''}`.trim(),
      }
    }
    if (mId === '225') {
      const dir = oLow.startsWith('under') ? 'Under' : 'Over'
      const line = totalVal || oDesc.replace(/[^0-9.]/g, '')
      return {
        marketFamily: 'goals',
        marketName: 'Over/Under Points (incl. OT)',
        label: `${dir} ${line} Points (incl. OT)`.replace(/\s+/g, ' ').trim(),
        badgeLabel: `${dir} ${line} Pts`.trim(),
      }
    }
    if (mId === '227' || mId === '228') {
      const team = mId === '227' ? homeTeam : awayTeam
      const dir = oLow.startsWith('under') ? 'Under' : 'Over'
      const line = totalVal || oDesc.replace(/[^0-9.]/g, '')
      return {
        marketFamily: 'team_goals',
        marketName: mId === '227' ? 'Home Team Total Points' : 'Away Team Total Points',
        label: `${team} Team ${dir} ${line} Points`.replace(/\s+/g, ' ').trim(),
        badgeLabel: `Team ${dir} ${line}`.trim(),
      }
    }
    if (mId === '11') {
      const winner = oLow === 'home' || outcome.id === '4' ? homeTeam : awayTeam
      return {
        marketFamily: 'dnb',
        marketName: 'Draw No Bet (Reg. Time)',
        label: `${winner} DNB (Draw = Refund)`,
        badgeLabel: 'DNB',
      }
    }
    if (mId === '69' || mId === '70') {
      const team = mId === '69' ? homeTeam : awayTeam
      const dir = oLow.startsWith('under') ? 'Under' : 'Over'
      const line = totalVal || oDesc.replace(/[^0-9.]/g, '')
      return {
        marketFamily: 'halves',
        marketName: mId === '69' ? '1st Half Home Team Total' : '1st Half Away Team Total',
        label: `${team} 1st Half ${dir} ${line} Points`.replace(/\s+/g, ' ').trim(),
        badgeLabel: `1H Team ${dir} ${line}`.trim(),
      }
    }
  }

  if (sportKey === 'ice_hockey') {
    if (mId === '406') {
      const winner = oLow === 'home' || outcome.id === '4' ? homeTeam : awayTeam
      return {
        marketFamily: 'match_result',
        marketName: 'Winner (incl. OT & SO)',
        label: `${winner} Winner (incl. OT & SO)`,
        badgeLabel: 'ML (OT/SO)',
      }
    }
    if (mId === '1') {
      const label =
        oLow === 'home' || outcome.id === '1'
          ? `${homeTeam} Win (Reg. Time)`
          : oLow === 'away' || outcome.id === '3'
            ? `${awayTeam} Win (Reg. Time)`
            : 'Draw (Reg. Time)'
      return {
        marketFamily: 'match_result',
        marketName: '1X2 (Reg. Time)',
        label,
        badgeLabel: '1X2 Reg',
      }
    }
    if (mId === '10') {
      const label =
        oLow.includes('home or draw') || oLow === '1x' || outcome.id === '9'
          ? `${homeTeam} or Draw (Reg. Time)`
          : oLow.includes('draw or away') || oLow === 'x2' || outcome.id === '11'
            ? `Draw or ${awayTeam} (Reg. Time)`
            : `${homeTeam} or ${awayTeam} (Reg. Time)`
      return {
        marketFamily: 'double_chance',
        marketName: 'Double Chance (Reg. Time)',
        label,
        badgeLabel: 'DC Reg',
      }
    }
    if (mId === '18') {
      const dir = oLow.startsWith('under') ? 'Under' : 'Over'
      const line = totalVal || oDesc.replace(/[^0-9.]/g, '')
      return {
        marketFamily: 'goals',
        marketName: 'Over/Under Goals (Reg. Time)',
        label: `${dir} ${line} Goals (Reg. Time)`.replace(/\s+/g, ' ').trim(),
        badgeLabel: `${dir} ${line}G`.trim(),
      }
    }
    if (mId === '19' || mId === '20') {
      const team = mId === '19' ? homeTeam : awayTeam
      const dir = oLow.startsWith('under') ? 'Under' : 'Over'
      const line = totalVal || oDesc.replace(/[^0-9.]/g, '')
      return {
        marketFamily: 'team_goals',
        marketName: mId === '19' ? 'Home Team Over/Under (Reg.)' : 'Away Team Over/Under (Reg.)',
        label: `${team} Team ${dir} ${line} Goals (Reg.)`.replace(/\s+/g, ' ').trim(),
        badgeLabel: `Team ${dir} ${line}G`.trim(),
      }
    }
    if (mId === '16') {
      const lineStr = oDesc.match(/[+-]\d+(?:\.\d+)?/)?.[0] || hcpVal
      return {
        marketFamily: 'handicap',
        marketName: 'Handicap (Reg. Time)',
        label: `${oDesc} Handicap (Reg. Time)`,
        badgeLabel: `Hcp ${lineStr || ''}`.trim(),
      }
    }
  }

  return null
}

function matchesDurationWindow(startMs, duration = 'today_tomorrow', maxHours = 48, nowMs = Date.now()) {
  if (!startMs || startMs <= nowMs + 5 * 60 * 1000) return false
  if (duration === 'midnight') {
    return isInMidnightWindow(startMs, nowMs)
  }

  const diffHours = (startMs - nowMs) / (3600 * 1000)
  if (diffHours < 0.08 || diffHours > maxHours) return false

  const nowWAT = getWATDateParts(nowMs)
  const tmrWAT = getWATDateParts(nowMs + 86400000)
  const mWAT = getWATDateParts(startMs)
  const isToday = mWAT.day === nowWAT.day && mWAT.month === nowWAT.month && mWAT.year === nowWAT.year
  const isTomorrow = mWAT.day === tmrWAT.day && mWAT.month === tmrWAT.month && mWAT.year === tmrWAT.year

  if (duration === 'today') return isToday
  if (duration === 'tomorrow') return isTomorrow
  if (duration === 'today_tomorrow' || duration === '2days') return isToday || isTomorrow
  if (duration === '3days') return diffHours <= 72
  if (duration === 'weekend') return diffHours <= 120
  if (duration === '1week' || duration === '168h') return diffHours <= 168
  return diffHours <= maxHours
}

/**
 * Normalizes a single SportyBet event (Basketball or Ice Hockey) into honestly labeled
 * market-based picks. Strictly ignores suspended/inactive markets and outcomes.
 */
export function extractMultiSportPicksFromEvent(ev, tournament, sportKey, options = {}) {
  const minOdds = options.minOdds ?? 1.12
  const maxOdds = options.maxOdds ?? 3.50
  const picks = []
  if (!ev?.eventId) return picks

  const homeTeam = String(ev.homeTeamName || '').trim()
  const awayTeam = String(ev.awayTeamName || '').trim()
  if (!homeTeam || !awayTeam) return picks

  const rawTournament = String(tournament?.name || ev?.sport?.category?.tournament?.name || '').trim()
  const categoryName = String(tournament?.categoryName || ev?.sport?.category?.name || '').trim()
  if (
    isBlockedMultiSportName(rawTournament) ||
    isBlockedMultiSportName(categoryName) ||
    isBlockedMultiSportName(homeTeam) ||
    isBlockedMultiSportName(awayTeam)
  ) {
    return picks
  }

  const displayLeague =
    categoryName && !rawTournament.toLowerCase().includes(categoryName.toLowerCase())
      ? `${categoryName} · ${rawTournament}`
      : rawTournament || categoryName || (sportKey === 'basketball' ? 'Basketball' : 'Ice Hockey')
  const { priority, isTopLeague } = getMultiSportPriority(rawTournament, categoryName)
  const kickoff = formatWATKickoff(ev.estimateStartTime)

  for (const m of (ev.markets || [])) {
    // STRICT: Only accept open/active SportyBet markets (status === 0)
    if (m.status !== undefined && Number(m.status) !== 0) continue
    const activeOutcomes = (m.outcomes || []).filter(
      (o) => o && (o.isActive === undefined || Number(o.isActive) === 1)
    )
    if (activeOutcomes.length === 0) continue

    for (const o of activeOutcomes) {
      const odds = parseFloat(o.odds)
      if (!Number.isFinite(odds) || odds < minOdds || odds > maxOdds) continue

      const formatted = formatMultiSportSelection(sportKey, m, o, homeTeam, awayTeam)
      if (!formatted) continue

      const marketProb = computeVigFreeProbability(odds, activeOutcomes, m.id)
      if (marketProb === null || marketProb < 0.25) continue

      const impliedPct = Math.round(marketProb * 100)
      const sportTag = sportKey === 'basketball' ? 'Basketball' : 'Ice Hockey'

      picks.push({
        id: `ms-${sportKey}-${ev.eventId}-${m.id}-${o.id}-${m.specifier || '0'}`,
        eventId: ev.eventId,
        matchLabel: `${homeTeam} vs ${awayTeam}`,
        homeTeam,
        awayTeam,
        league: displayLeague,
        tournamentId: tournament?.tournamentId || `tourn-${sportKey}-${displayLeague}`,
        sport: sportKey,
        kickoff,
        estimateStartTime: ev.estimateStartTime || null,
        isTop10League: isTopLeague,
        leaguePriority: priority,
        leagueScope: isTopLeague ? 'top10' : priority >= 800 ? 'major' : 'global',
        market: formatted.label,
        marketName: formatted.marketName,
        marketFamily: formatted.marketFamily,
        badgeLabel: formatted.badgeLabel,
        marketId: String(m.id),
        outcomeId: String(o.id),
        specifier: m.specifier || '',
        odds: Number(odds.toFixed(2)),
        probability: marketProb,
        rawModelProbability: null,
        marketProbability: marketProb,
        probabilitySource: 'market-based',
        ratingLabel: 'market-based',
        isValue: false,
        ev: null,
        edge: null,
        ofiVersion: null,
        confidenceScore: impliedPct,
        confidenceTier: marketProb >= 0.72 ? 1 : marketProb >= 0.56 ? 2 : 3,
        optaStats: null,
        modelRationale: `${sportTag} live line priced around ${impliedPct}% fair implied probability (${formatted.marketName}, market-based).`,
      })
    }
  }

  return picks
}

async function fetchSportySportPage(sportCfg, timeline, pageNum, fetchImpl, bookmaker = 'sportybet') {
  const mId = encodeURIComponent(sportCfg.marketIds.join(','))
  const sId = encodeURIComponent(sportCfg.sportId)

  const hostOrigins =
    bookmaker === 'football'
      ? ['https://www.football.com', 'https://www.sportybet.com']
      : ['https://www.sportybet.com', 'https://www.football.com']

  for (const origin of hostOrigins) {
    for (const region of SPORTY_REGIONS) {
      try {
        const url = `${origin}/api/${region}/factsCenter/pcUpcomingEvents?sportId=${sId}&marketId=${mId}&pageSize=100&pageNum=${pageNum}&timeline=${timeline}&_t=${Date.now()}`
        const resp = await fetchImpl(url, {
          headers: { ...SPORTY_HEADERS, Origin: origin, Referer: `${origin}/${region}/` },
          signal: AbortSignal.timeout(8500),
        })
        if (!resp.ok) continue
        const txt = await resp.text()
        if (!txt || !txt.trim().startsWith('{')) continue
        const json = JSON.parse(txt)
        if (json?.bizCode === 10000 && json?.data) {
          return json.data
        }
      } catch {
        // Try next regional host sequentially
      }
    }
  }
  return null
}

/**
 * Fetches live Basketball and/or Ice Hockey picks from SportyBet or Football.com with strict window filtering
 * and zero silent auto-expansion for `duration === 'midnight'`.
 */
export async function fetchMultiSportPicks({
  sports = ['basketball', 'ice_hockey'],
  duration = 'today_tomorrow',
  maxHours = 48,
  nowMs = Date.now(),
  bookmaker = 'sportybet',
  fetchImpl = fetch,
} = {}) {
  const targetSports = sports.filter((s) => Boolean(SPORTY_SPORT_CONFIG[s]))
  if (targetSports.length === 0) {
    return { picks: [], competitions: [], totalScannedFixtures: 0 }
  }

  const timeline =
    duration === 'midnight'
      ? '24'
      : duration === 'today'
        ? '24'
        : duration === 'tomorrow' || duration === 'today_tomorrow' || duration === '2days'
          ? '48'
          : duration === '3days'
            ? '72'
            : duration === 'weekend'
              ? '120'
              : '168'

  const effectiveMaxHours = duration === 'midnight' ? 24 : maxHours
  const allPicks = []
  const compMap = new Map()
  const seenEvents = new Set()
  const primaryBookmaker = /^football/i.test(String(bookmaker || '')) ? 'football' : 'sportybet'

  for (const sportKey of targetSports) {
    const cfg = SPORTY_SPORT_CONFIG[sportKey]
    const p1 = await fetchSportySportPage(cfg, timeline, 1, fetchImpl, primaryBookmaker)
    const tournaments = Array.isArray(p1?.tournaments) ? [...p1.tournaments] : []
    const totalNum = Number(p1?.totalNum || 0)
    const pagesToFetch = Math.min(cfg.maxPages, Math.max(1, Math.ceil(totalNum / 100)))

    for (let pg = 2; pg <= pagesToFetch; pg++) {
      await new Promise((r) => setTimeout(r, 120))
      const extra = await fetchSportySportPage(cfg, timeline, pg, fetchImpl, primaryBookmaker)
      if (Array.isArray(extra?.tournaments)) {
        tournaments.push(...extra.tournaments)
      }
    }

    for (const t of tournaments) {
      for (const ev of (t.events || [])) {
        if (!ev?.eventId || seenEvents.has(ev.eventId)) continue
        if (ev.status === 'Live' || ev.status === 'Ended' || ev.matchStatus === 'Live' || ev.matchStatus === 'Ended') continue
        if (!matchesDurationWindow(ev.estimateStartTime, duration, effectiveMaxHours, nowMs)) continue

        const evPicks = extractMultiSportPicksFromEvent(ev, t, sportKey)
        if (evPicks.length === 0) continue

        seenEvents.add(ev.eventId)
        allPicks.push(...evPicks)

        const first = evPicks[0]
        const compKey = `${sportKey}:${first.league}`
        if (!compMap.has(compKey)) {
          compMap.set(compKey, {
            id: first.tournamentId,
            name: first.league,
            sport: sportKey,
            priority: first.leaguePriority,
            isTop10: first.isTop10League,
            count: 0,
          })
        }
        compMap.get(compKey).count += 1
      }
    }
  }

  return {
    picks: allPicks,
    competitions: [...compMap.values()].sort((a, b) => (b.priority || 0) - (a.priority || 0)),
    totalScannedFixtures: seenEvents.size,
  }
}
