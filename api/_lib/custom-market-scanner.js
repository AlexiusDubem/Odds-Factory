/**
 * Odds Factory — Direct Live Bookmaker Custom Market Scanner (Football.com & SportyBet)
 *
 * Queries the user's chosen bookmaker directly (www.football.com or www.sportybet.com)
 * for exact markets, Football.com-only markets (DrawSave, GoalRush, Team 2UP/3UP, Team EarlyGoals, etc.),
 * explicit Yes/No outcome polarity, and dynamic Underdog / Favorite team selection based on live 1X2 odds.
 *
 * Never invents odds or substitutes another market when the requested option is unavailable.
 */

import { isInMidnightWindow } from './multi-sport-feed.js'
import { getSportyMarketFamily } from './opta-engine.js'

const BOOKMAKER_ORIGINS = {
  sportybet: 'https://www.sportybet.com',
  football: 'https://www.football.com',
}

const SCANNER_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
}

// Paired Home/Away market IDs so "underdog" or "favorite" dynamically resolves to the exact side per fixture
export const HOME_AWAY_MARKET_PAIRS = [
  { home: '60304', away: '60307', label: 'Team 2UP' },
  { home: '60303', away: '60306', label: 'Team 1UP' },
  { home: '60305', away: '60308', label: 'Team 3UP' },
  { home: '60011', away: '60012', label: 'Team 2+ Goals in a Row' },
  { home: '60021', away: '60022', label: 'Team 3+ Goals in a Row' },
  { home: '31', away: '32', label: 'Team Clean Sheet' },
  { home: '33', away: '34', label: 'Team Win to Nil' },
  { home: '60181', away: '60182', label: 'Team EarlyGoals' },
  { home: '61181', away: '61182', label: 'Team GoalRush' },
  { home: '19', away: '20', label: 'Team Total Goals' },
  { home: '50', away: '51', label: 'Team Win Either Half' },
  { home: '56', away: '57', label: 'Team Score Both Halves' },
]

const PAIR_BY_ID = new Map()
for (const pair of HOME_AWAY_MARKET_PAIRS) {
  PAIR_BY_ID.set(pair.home, pair)
  PAIR_BY_ID.set(pair.away, pair)
}

function isSimulatedName(name = '') {
  const l = String(name || '').toLowerCase()
  return l.includes('srl') || l.includes('simulated') || l.includes('virtual') || l.includes('esoccer') || l.includes('electronic')
}

function formatKickoffWat(tsMs) {
  if (!tsMs || !Number.isFinite(Number(tsMs))) return 'Upcoming'
  const d = new Date(Number(tsMs) + 3600 * 1000)
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  return `${hh}:${mm} WAT`
}

function matchesDuration(tsMs, duration, nowMs = Date.now()) {
  if (!tsMs || !Number.isFinite(Number(tsMs))) return true
  const start = Number(tsMs)
  if (start <= nowMs + 5 * 60 * 1000) return false
  if (duration === 'midnight') return isInMidnightWindow(start, nowMs)
  const maxHrs =
    duration === 'today' ? 24
    : duration === 'today_tomorrow' ? 48
    : duration === '3days' ? 72
    : duration === 'weekend' ? 120
    : 168
  return start <= nowMs + maxHrs * 3600 * 1000
}

/**
 * Extracts live 1X2 Home/Draw/Away odds from an event's markets to determine
 * which team is the underdog vs favorite.
 */
export function extractLive1x2Odds(markets = []) {
  const m1 = (markets || []).find((m) => String(m?.id) === '1')
  if (!m1 || !Array.isArray(m1.outcomes)) return null
  let homeOdds = null
  let drawOdds = null
  let awayOdds = null
  for (const o of m1.outcomes) {
    const val = parseFloat(o.odds)
    if (!Number.isFinite(val) || val <= 1.0) continue
    const desc = String(o.desc || '').toLowerCase().trim()
    const id = String(o.id || '').trim()
    if (id === '1' || desc === 'home') homeOdds = val
    else if (id === '2' || desc === 'draw') drawOdds = val
    else if (id === '3' || desc === 'away') awayOdds = val
  }
  if (homeOdds == null || awayOdds == null) return null
  const ratio = Math.max(homeOdds / awayOdds, awayOdds / homeOdds)
  return {
    homeOdds,
    drawOdds,
    awayOdds,
    underdogSide: homeOdds > awayOdds ? 'home' : 'away',
    favoriteSide: homeOdds < awayOdds ? 'home' : 'away',
    favoriteUnderdogRatio: Number(ratio.toFixed(2)),
  }
}

/**
 * Picks the exact outcome from a bookmaker market honoring outcomePolarity ('yes' | 'no' | null).
 * Returns null if the exact requested polarity does not exist or has invalid odds (<= 1.01).
 */
export function selectExactOutcomeFromMarket(market, { outcomePolarity = null, minOdds = 1.02, maxOdds = 6.0 } = {}) {
  const outcomes = Array.isArray(market?.outcomes) ? market.outcomes : []
  const validOutcomes = outcomes
    .map((o) => ({
      id: String(o.id ?? '').trim(),
      desc: String(o.desc ?? '').trim(),
      odds: parseFloat(o.odds),
    }))
    .filter((o) => o.id && Number.isFinite(o.odds) && o.odds >= 1.02)

  if (validOutcomes.length === 0) return null

  let chosen = null
  if (outcomePolarity === 'no') {
    chosen = validOutcomes.find((o) => o.id === '76' || /^no$/i.test(o.desc) || /\bng\b/i.test(o.desc))
  } else if (outcomePolarity === 'yes') {
    chosen = validOutcomes.find((o) => o.id === '74' || /^yes$/i.test(o.desc) || /\bgg\b/i.test(o.desc))
  } else {
    chosen = validOutcomes.find((o) => o.odds >= minOdds && o.odds <= maxOdds) || validOutcomes[0]
  }

  if (!chosen || chosen.odds < minOdds || chosen.odds > maxOdds) return null

  // Compute fair no-vig implied probability when all outcomes in the market are priced
  let fairProb = Number((1 / chosen.odds).toFixed(6))
  if (validOutcomes.length >= 2) {
    const sumInv = validOutcomes.reduce((acc, o) => acc + (1 / o.odds), 0)
    if (sumInv > 0) {
      fairProb = Number(Math.min(0.97, Math.max(0.03, (1 / chosen.odds) / sumInv)).toFixed(6))
    }
  }

  return { ...chosen, fairProb }
}

/**
 * Resolves a single event against exact custom criteria (bookmaker, strictMarketIds, teamSideRule, outcomePolarity).
 * Exported so unit tests can verify underdog/favorite/No/Yes logic deterministically!
 */
export function resolveCustomPickFromEvent(
  ev,
  leagueName,
  {
    strictMarketIds = [],
    teamSideRule = null,
    outcomePolarity = null,
    bookmaker = 'football',
    minOdds = 1.02,
    maxOdds = 6.0,
  } = {}
) {
  if (!ev?.eventId) return null
  const home = String(ev.homeTeamName || ev.homeTeam || '').trim()
  const away = String(ev.awayTeamName || ev.awayTeam || '').trim()
  if (!home || !away || isSimulatedName(home) || isSimulatedName(away)) return null

  const markets = Array.isArray(ev.markets) ? ev.markets : []
  if (markets.length === 0) return null

  const ctx1x2 = extractLive1x2Odds(markets)
  const wantedIds = strictMarketIds.map(String)
  let targetIds = [...wantedIds]

  // If user requested "underdog" or "favorite" on a paired Home/Away market, resolve exact side from live 1X2 odds!
  if (teamSideRule === 'underdog' || teamSideRule === 'favorite') {
    if (!ctx1x2 || ctx1x2.favoriteUnderdogRatio < 1.20) {
      // Skip dead-even coin flips where there is no real underdog/favorite
      return null
    }
    const desiredSide = teamSideRule === 'underdog' ? ctx1x2.underdogSide : ctx1x2.favoriteSide
    const narrowed = []
    for (const id of wantedIds) {
      const pair = PAIR_BY_ID.get(id)
      if (pair) {
        const pickedId = desiredSide === 'home' ? pair.home : pair.away
        if (!narrowed.includes(pickedId)) narrowed.push(pickedId)
      }
    }
    if (narrowed.length > 0) {
      targetIds = narrowed
    }
  } else if (teamSideRule === 'home' || teamSideRule === 'away') {
    const narrowed = []
    for (const id of wantedIds) {
      const pair = PAIR_BY_ID.get(id)
      if (pair) {
        const pickedId = teamSideRule === 'home' ? pair.home : pair.away
        if (!narrowed.includes(pickedId)) narrowed.push(pickedId)
      }
    }
    if (narrowed.length > 0) targetIds = narrowed
  }

  for (const mId of targetIds) {
    const mkt = markets.find((m) => String(m?.id) === mId)
    if (!mkt) continue
    const out = selectExactOutcomeFromMarket(mkt, { outcomePolarity, minOdds, maxOdds })
    if (!out) continue

    const mDesc = String(mkt.desc || 'Market').trim()
    const fam = getSportyMarketFamily(mId, mDesc)
    const label = `${mDesc}: ${out.desc}`
    const bmName = bookmaker === 'football' ? 'Football.com' : 'SportyBet'

    // Build honest, crisp 1-sentence rationale (<18 words) grounded strictly in live bookmaker prices
    let rationale = `${bmName} live ${label} priced at @${out.odds.toFixed(2)} (${Math.round(out.fairProb * 100)}% market-implied).`
    if (ctx1x2 && (teamSideRule === 'underdog' || teamSideRule === 'favorite')) {
      const isHomePicked = PAIR_BY_ID.get(mId)?.home === mId
      const pickedTeam = isHomePicked ? home : away
      const picked1x2 = isHomePicked ? ctx1x2.homeOdds : ctx1x2.awayOdds
      if (teamSideRule === 'underdog' && outcomePolarity === 'no') {
        rationale = `${pickedTeam} are @${picked1x2.toFixed(2)} underdogs; ${label} wins unless ${pickedTeam} lead by two goals.`
      } else if (teamSideRule === 'underdog') {
        rationale = `${pickedTeam} are @${picked1x2.toFixed(2)} underdogs on live ${bmName} lines.`
      } else {
        rationale = `${pickedTeam} are @${picked1x2.toFixed(2)} favorites on live ${bmName} lines.`
      }
    }

    return {
      id: `custom-${bookmaker}-${ev.eventId}-${mId}-${out.id}-${mkt.specifier || '0'}`,
      eventId: String(ev.eventId),
      sport: 'football',
      homeTeam: home,
      awayTeam: away,
      matchLabel: `${home} vs ${away}`,
      league: leagueName || 'Football',
      kickoff: formatKickoffWat(ev.estimateStartTime),
      estimateStartTime: ev.estimateStartTime ?? null,
      market: label,
      marketName: mDesc,
      marketFamily: fam,
      marketId: mId,
      outcomeId: out.id,
      specifier: String(mkt.specifier || ''),
      odds: out.odds,
      probability: out.fairProb,
      rawModelProbability: null,
      marketProbability: out.fairProb,
      probabilitySource: 'market-based',
      ratingLabel: 'market-based',
      edge: null,
      bookmaker,
      underdogStrength: ctx1x2 ? ctx1x2.favoriteUnderdogRatio : 1,
      modelRationale: rationale,
    }
  }

  return null
}

/**
 * Queries live upcoming fixtures directly from the chosen bookmaker (Football.com or SportyBet)
 * with `marketId=1,<strictMarketIds>` in 1-2 fast requests so Football.com-only fixtures & markets
 * are ALWAYS discovered accurately without SportyBet or OFI filtering them out!
 */
export async function scanLiveBookmakerCustomMarkets({
  bookmaker = 'football',
  strictMarketIds = [],
  teamSideRule = null,
  outcomePolarity = null,
  duration = 'today_tomorrow',
  leagueFilters = [],
  teamFilters = [],
  maxPages = 3,
  nowMs = Date.now(),
  fetchImpl = fetch,
} = {}) {
  const primaryBm = /^football/i.test(String(bookmaker || '')) ? 'football' : 'sportybet'
  const origin = BOOKMAKER_ORIGINS[primaryBm]
  const timeline =
    duration === 'midnight' || duration === 'today' ? '24'
    : duration === 'today_tomorrow' ? '48'
    : duration === '3days' ? '72'
    : duration === 'weekend' ? '120'
    : '168'

  const queryIds = [...new Set(['1', ...strictMarketIds.map(String)])].filter(Boolean)
  if (queryIds.length <= 1) return []
  const mParam = encodeURIComponent(queryIds.join(','))

  const regions = ['ng', 'ke', 'gh']
  const fetchPage = async (pageNum) => {
    for (const reg of regions) {
      try {
        const url = `${origin}/api/${reg}/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${mParam}&pageSize=100&pageNum=${pageNum}&timeline=${timeline}&_t=${Date.now()}`
        const resp = await fetchImpl(url, {
          headers: { ...SCANNER_HEADERS, Origin: origin, Referer: `${origin}/${reg}/` },
          signal: AbortSignal.timeout(7000),
        })
        if (!resp.ok) continue
        const txt = await resp.text()
        if (!txt || !txt.trim().startsWith('{')) continue
        const json = JSON.parse(txt)
        if (json?.bizCode === 10000 && json?.data) return json.data
      } catch {
        // try next region on the SAME requested bookmaker
      }
    }
    return null
  }

  const p1 = await fetchPage(1)
  if (!p1) return []

  const tournaments = Array.isArray(p1.tournaments) ? [...p1.tournaments] : []
  const totalNum = Number(p1.totalNum || 0)
  const pagesToFetch = Math.min(maxPages, Math.max(1, Math.ceil(totalNum / 100)))
  if (pagesToFetch > 1) {
    const rest = await Promise.all(
      Array.from({ length: pagesToFetch - 1 }, (_, idx) => fetchPage(idx + 2))
    )
    for (const pg of rest) {
      if (Array.isArray(pg?.tournaments)) tournaments.push(...pg.tournaments)
    }
  }

  const seenEvents = new Set()
  const picks = []
  const minOdds = outcomePolarity === 'no' || teamSideRule === 'underdog' ? 1.02 : 1.05

  for (const t of tournaments) {
    const cat = t.categoryName || ''
    const leagueName = cat && !String(t.name || '').toLowerCase().includes(cat.toLowerCase())
      ? `${cat} · ${t.name}`
      : (t.name || 'Football')
    const leagueLow = leagueName.toLowerCase()

    if (leagueFilters.length > 0 && !leagueFilters.some((lf) => leagueLow.includes(String(lf).toLowerCase()))) {
      continue
    }

    for (const ev of (t.events || [])) {
      if (!ev?.eventId || seenEvents.has(ev.eventId)) continue
      if (ev.status === 'Live' || ev.status === 'Ended' || ev.matchStatus === 'Live' || ev.matchStatus === 'Ended') continue
      if (!matchesDuration(ev.estimateStartTime, duration, nowMs)) continue

      if (teamFilters.length > 0) {
        const labelLow = `${ev.homeTeamName || ''} ${ev.awayTeamName || ''}`.toLowerCase()
        if (!teamFilters.some((tf) => labelLow.includes(String(tf).toLowerCase()))) continue
      }

      const resolved = resolveCustomPickFromEvent(ev, leagueName, {
        strictMarketIds,
        teamSideRule,
        outcomePolarity,
        bookmaker: primaryBm,
        minOdds,
        maxOdds: 6.5,
      })
      if (resolved) {
        seenEvents.add(ev.eventId)
        picks.push(resolved)
      }
    }
  }

  // Sort: for "underdog ... No", favor sweet-spot @1.08–@1.32 clear underdogs so target odds are reached cleanly without bloated 1.02 legs
  picks.sort((a, b) => {
    if (teamSideRule === 'underdog' && outcomePolarity === 'no') {
      const score = (p) => {
        const oddsBoost = p.odds >= 1.10 && p.odds <= 1.32 ? 2.6 : p.odds >= 1.07 && p.odds <= 1.38 ? 1.8 : p.odds >= 1.05 ? 0.9 : 0.1
        return (p.probability || 0.7) * 1.5 + Math.min(1.6, (p.underdogStrength || 1) * 0.25) + oddsBoost
      }
      return score(b) - score(a)
    }
    return (b.probability || 0) - (a.probability || 0)
  })

  return picks
}
