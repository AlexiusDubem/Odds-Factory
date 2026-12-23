/**
 * Odds Factory — Strict Allowed Markets Policy (Single Source of Truth)
 *
 * Across the ENTIRE Odds Factory, ONLY these markets are permitted — nothing more or less:
 *   1. 1X2                 (marketId: 1)
 *   2. Over/Unders         (marketId: 18)
 *   3. Corners             (marketId: 166)
 *   4. 1X2 1UP & 1X2 2UP   (marketId: 60200, 60100)
 *   5. Double Chance       (marketId: 10)
 *   6. 1H 1X2              (marketId: 60)
 */

export type AllowedMarketFamily =
  | 'match_result'
  | 'goals'
  | 'corners'
  | 'early_payout'
  | 'double_chance'
  | 'halves'

export const ALLOWED_MARKET_IDS = new Set<string>([
  '1',     // 1X2
  '10',    // Double Chance
  '18',    // Over/Under (Full-Match Goals)
  '60',    // 1H 1X2
  '166',   // Corners Over/Under
  '60100', // 1X2 - 2UP
  '60200', // 1X2 - 1UP
])

export const ALLOWED_MARKET_ID_LIST = [1, 10, 18, 60, 166, 60100, 60200] as const

export const ALLOWED_MARKET_FAMILIES: readonly AllowedMarketFamily[] = [
  'match_result',
  'early_payout',
  'double_chance',
  'goals',
  'corners',
  'halves',
] as const

export const ALLOWED_MARKET_FAMILY_SET = new Set<string>(ALLOWED_MARKET_FAMILIES)

export const ALLOWED_MARKET_FAMILY_META: Record<AllowedMarketFamily, { label: string; shortLabel: string; desc: string }> = {
  match_result: {
    label: '1X2',
    shortLabel: '1X2',
    desc: 'Full-Time Match Result (Home / Draw / Away)',
  },
  early_payout: {
    label: '1X2 1UP & 2UP',
    shortLabel: '1UP / 2UP',
    desc: '1X2 Early Payout when a team leads by 1 or 2 goals',
  },
  double_chance: {
    label: 'Double Chance',
    shortLabel: 'Double Chance',
    desc: '1X (Home or Draw), X2 (Away or Draw), 12 (Home or Away)',
  },
  goals: {
    label: 'Over/Unders',
    shortLabel: 'Over/Unders',
    desc: 'Full-Match Total Goals Over / Under',
  },
  corners: {
    label: 'Corners',
    shortLabel: 'Corners',
    desc: 'Full-Match Total Corners Over / Under',
  },
  halves: {
    label: '1H 1X2',
    shortLabel: '1H 1X2',
    desc: '1st Half Match Result (Home / Draw / Away)',
  },
}

/**
 * Checks whether a SportyBet market ID is strictly within the allowed policy.
 */
export function isAllowedSportyMarketId(marketId?: string | number | null): boolean {
  if (marketId === undefined || marketId === null || marketId === '') return false
  return ALLOWED_MARKET_IDS.has(String(marketId).trim())
}

/**
 * Strict text/name/family check for any market across the entire engine & UI.
 * Returns true ONLY if the market is one of:
 *   1X2, Over/Unders (full-match goals), Corners, 1X2 1UP/2UP, Double Chance, or 1H 1X2.
 */
export function isAllowedMarket(
  marketName: string = '',
  marketId?: string | number | null,
  marketFamily?: string | null,
  selectionText?: string | null
): boolean {
  // 1. If a numeric SportyBet marketId is supplied, it is the authoritative source of truth.
  if (marketId !== undefined && marketId !== null && String(marketId).trim() !== '') {
    const idStr = String(marketId).trim()
    // Strictly allow only exact policy IDs
    return ALLOWED_MARKET_IDS.has(idStr)
  }

  // 2. Fallback strict classification by name / selection when no marketId is present
  const m = `${marketName || ''} ${selectionText || ''}`.toLowerCase().trim()
  const fam = (marketFamily || '').toLowerCase().trim()

  // Hard reject disallowed families or keywords immediately
  if (
    fam === 'btts' ||
    fam === 'combos' ||
    fam === 'cards' ||
    fam === 'cards_bookings' ||
    fam === 'shots' ||
    fam === 'team_goals' ||
    fam === 'handicap' ||
    fam === 'specials' ||
    fam === 'cleansheet'
  ) {
    return false
  }

  if (
    m.includes('btts') ||
    m.includes('both teams') ||
    /\bgg\b|\bng\b/.test(m) ||
    m.includes('draw no bet') ||
    /\bdnb\b/.test(m) ||
    m.includes('handicap') ||
    m.includes('multigoal') ||
    m.includes('clean sheet') ||
    m.includes('win to nil') ||
    m.includes('win either half') ||
    m.includes('both halves') ||
    m.includes('card') ||
    m.includes('booking') ||
    m.includes('shot') ||
    m.includes('ht/ft') ||
    m.includes('half time/full time') ||
    m.includes('odd/even') ||
    m.includes('exact score') ||
    m.includes('correct score') ||
    m.includes('never down') ||
    m.includes('first goal') ||
    m.includes('1st goal') ||
    m.includes('early goal') ||
    m.includes('moneyline') ||
    m.includes('spread') ||
    m.includes(' & ') ||
    m.includes(' or gg') ||
    m.includes('2nd half') ||
    /\b2h\b/.test(m) ||
    m.includes('dc 1up') ||
    m.includes('double chance 1up') ||
    m.includes('double chance - 1up') ||
    m.includes('1h double chance') ||
    m.includes('1st half double chance') ||
    m.includes('1h corner') ||
    m.includes('1st half corner') ||
    m.includes('team corner') ||
    m.includes('team over') ||
    m.includes('team under') ||
    m.includes('1h over') ||
    m.includes('1h under') ||
    m.includes('1st half over') ||
    m.includes('1st half under') ||
    m.includes('1st half - over') ||
    m.includes('1st half - under') ||
    m.includes('1st half goals') ||
    m.includes('total points') ||
    m.includes('total games')
  ) {
    return false
  }

  // 1H 1X2
  if (
    m.includes('1h 1x2') ||
    m.includes('1st half 1x2') ||
    m.includes('1st half - 1x2') ||
    m.includes('first half 1x2') ||
    m.includes('half-time 1x2') ||
    m.includes('half time 1x2') ||
    m.includes('ht 1x2')
  ) {
    return true
  }

  // Any other 1st half / half market is disallowed
  if (m.includes('1st half') || m.includes('first half') || /\b1h\b/.test(m) || m.includes('half-time') || m.includes('half time')) {
    return false
  }

  // 1X2 1UP and 2UP
  if (/\b1\s*-?\s*up\b|\b2\s*-?\s*up\b/.test(m)) {
    return true
  }

  // Double Chance
  if (
    m.includes('double chance') ||
    m.includes('home or draw') ||
    m.includes('away or draw') ||
    m.includes('draw or away') ||
    m.includes('home or away') ||
    /\b(1x|x2|12)\b/.test(m)
  ) {
    return true
  }

  // Corners (full match)
  if (m.includes('corner')) {
    return true
  }

  // Over/Unders (full match goals)
  if (
    /\b(over|under)\s+\d+(?:\.\d+)?\b/.test(m) ||
    m.includes('over/under') ||
    m.includes('over / under') ||
    m.includes('total=')
  ) {
    return true
  }

  // 1X2
  if (m.includes('1x2') || m.includes('straight win') || m === 'full-time draw (x)' || m.includes('match result')) {
    return true
  }

  return false
}

/**
 * Plain-English layman explanation of what an allowed market means in simple terms.
 * Shown ONLY when a pick is generated so every user immediately understands how it wins.
 */
export function explainMarketInPlainEnglish(
  market: string = '',
  homeTeam: string = 'Home',
  awayTeam: string = 'Away',
  marketId?: string | number | null,
  marketName: string = ''
): string {
  const m = `${market}`.toLowerCase()
  const name = `${marketName}`.toLowerCase()
  const id = marketId !== undefined && marketId !== null ? String(marketId).trim() : ''
  const h = homeTeam || 'Home'
  const a = awayTeam || 'Away'

  const picksAway = () =>
    m.includes(a.toLowerCase()) || /\baway\b|\(2\)|^2$/.test(m)
  const picksDraw = () =>
    /\bdraw\b|\(x\)|^x$/.test(m)

  // 1X2 1UP Early Payout
  if (id === '60200' || m.includes('1up') || name.includes('1up')) {
    const team = picksAway() ? a : h
    return `Wins instantly if ${team} scores first and goes 1 goal ahead — even if they draw or lose later.`
  }

  // 1X2 2UP Early Payout
  if (id === '60100' || m.includes('2up') || name.includes('2up')) {
    const team = picksAway() ? a : h
    return `Wins instantly if ${team} goes 2 goals ahead at any point — even if the game ends in a draw or loss.`
  }

  // 1H 1X2 (First Half Result)
  if (id === '60' || name.includes('1st half') || name.includes('1h 1x2') || m.includes('1st half') || m.includes('1h ')) {
    if (picksDraw()) return `First half only (0–45 mins): ${h} and ${a} must be tied at halftime.`
    const team = picksAway() ? a : h
    return `First half only (0–45 mins): ${team} must be leading at halftime.`
  }

  // Double Chance
  if (id === '10' || name.includes('double chance') || m.includes('double chance')) {
    if (m.includes('1x') || m.includes('home or draw') || m.includes('draw or home')) {
      return `Wins if ${h} wins OR the match ends in a draw. Only loses if ${a} wins.`
    }
    if (m.includes('x2') || m.includes('away or draw') || m.includes('draw or away')) {
      return `Wins if ${a} wins OR the match ends in a draw. Only loses if ${h} wins.`
    }
    if (m.includes('12') || m.includes('home or away')) {
      return `Wins if either ${h} or ${a} wins. Only loses if the match ends in a draw.`
    }
    return `Covers two out of three match results so you have a safety cushion.`
  }

  // Corners Over/Under
  if (id === '166' || name.includes('corner') || m.includes('corner')) {
    const lineMatch = m.match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 8.5
    const isUnder = m.includes('under')
    if (isUnder) {
      const maxNeeded = Math.floor(line)
      return `Total corners from both teams must be ${maxNeeded} or fewer.`
    }
    const minNeeded = Math.floor(line) + 1
    return `Needs ${minNeeded} or more total corners combined from both teams.`
  }

  // Full-Match Goals Over/Under
  if (id === '18' || name.includes('over/under') || /\b(over|under)\s+\d/.test(m)) {
    const lineMatch = m.match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 1.5
    const isUnder = m.includes('under')
    if (Number.isInteger(line)) {
      return isUnder
        ? `Wins with fewer than ${line} goals. Full refund if there are exactly ${line} goals.`
        : `Wins with ${line + 1}+ goals. Full refund if there are exactly ${line} goals.`
    }
    if (isUnder) {
      return `Both teams combined must score ${Math.floor(line)} goals or fewer in 90 minutes.`
    }
    return `Needs ${Math.floor(line) + 1} or more total goals combined in 90 minutes.`
  }

  // 1X2 Full-Time
  if (id === '1' || name.includes('1x2') || m.includes('straight win') || picksDraw()) {
    if (picksDraw()) return `The match must end level (draw) after 90 minutes + stoppage time.`
    const team = picksAway() ? a : h
    return `${team} must win the match after 90 minutes + stoppage time.`
  }

  return `Pick wins if ${market} hits during the match.`
}

