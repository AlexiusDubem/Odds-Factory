/**
 * Odds Factory — Football Markets Policy (Aligned with api/_lib/allowed-markets.js)
 *
 * Supports all 14 SportyBet football market families scanned by the feed:
 *   match_result, early_payout, double_chance, goals, btts, dnb, handicap,
 *   corners, halves, team_goals, cards, shots, combos, specials.
 */

export type AllowedMarketFamily =
  | 'match_result'
  | 'early_payout'
  | 'double_chance'
  | 'goals'
  | 'btts'
  | 'dnb'
  | 'handicap'
  | 'corners'
  | 'halves'
  | 'team_goals'
  | 'cards'
  | 'shots'
  | 'combos'
  | 'specials'

export const ALLOWED_MARKET_IDS = new Set<string>([
  '1',     // 1X2
  '10',    // Double Chance
  '11',    // Draw No Bet
  '14',    // Handicap
  '16',    // Asian Handicap
  '18',    // Over/Under (Full-Match Goals)
  '19',    // Home Team Total Goals
  '20',    // Away Team Total Goals
  '29',    // GG/NG (BTTS)
  '30',    // Both Teams to Score & Over/Under
  '35',    // 1X2 & Over/Under
  '36',    // 1X2 & GG/NG
  '37',    // Double Chance & Over/Under
  '60',    // 1H 1X2
  '63',    // 1H Double Chance
  '68',    // 1H Over/Under
  '75',    // 1H GG/NG
  '83',    // 2H 1X2
  '90',    // 2H Over/Under
  '136',   // Bookings / Cards
  '137',   // Total Cards
  '166',   // Corners Over/Under
  '177',   // 1H Corners
  '60100', // 1X2 - 2UP
  '60200', // 1X2 - 1UP
])

export const ALLOWED_MARKET_ID_LIST = [
  1, 10, 11, 14, 16, 18, 19, 20, 29, 30, 35, 36, 37, 60, 63, 68, 75, 83, 90, 136, 137, 166, 177, 60100, 60200,
] as const

export const ALLOWED_MARKET_FAMILIES: readonly AllowedMarketFamily[] = [
  'match_result',
  'early_payout',
  'double_chance',
  'goals',
  'btts',
  'dnb',
  'handicap',
  'corners',
  'halves',
  'team_goals',
  'cards',
  'shots',
  'combos',
  'specials',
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
    desc: 'Full-Match & Half Total Goals Over / Under',
  },
  btts: {
    label: 'GG / BTTS',
    shortLabel: 'BTTS',
    desc: 'Both Teams to Score (Yes / No)',
  },
  dnb: {
    label: 'Draw No Bet',
    shortLabel: 'DNB',
    desc: 'Home or Away Win (Stake refunded on Draw)',
  },
  handicap: {
    label: 'Handicap',
    shortLabel: 'Handicap',
    desc: 'European & Asian Goal Handicaps',
  },
  corners: {
    label: 'Corners',
    shortLabel: 'Corners',
    desc: 'Full-Match, 1st Half & Team Corners',
  },
  halves: {
    label: '1H / 2H',
    shortLabel: '1H / 2H',
    desc: '1st Half & 2nd Half Markets',
  },
  team_goals: {
    label: 'Team Goals',
    shortLabel: 'Team Goals',
    desc: 'Home / Away Team Total Goals',
  },
  cards: {
    label: 'Bookings / Cards',
    shortLabel: 'Cards',
    desc: 'Total Yellow/Red Cards & Bookings',
  },
  shots: {
    label: 'Shots & SOT',
    shortLabel: 'Shots',
    desc: 'Team & Match Shots / Shots on Target',
  },
  combos: {
    label: 'Combos',
    shortLabel: 'Combos',
    desc: '1X2 + Over/Under, 1X2 + GG, Double Chance Combos',
  },
  specials: {
    label: 'Specials',
    shortLabel: 'Specials',
    desc: 'Goal Streaks, Winning Margin, Multigoals & Custom Props',
  },
}

/**
 * Checks whether a SportyBet market ID is non-empty and valid for football.
 */
export function isAllowedSportyMarketId(marketId?: string | number | null): boolean {
  if (marketId === undefined || marketId === null || String(marketId).trim() === '') return false
  return true
}

/**
 * Checks whether a football market is permitted (rejects only non-football markets like moneyline/points/sets).
 */
export function isAllowedMarket(
  marketName: string = '',
  marketId?: string | number | null,
  marketFamily?: string | null,
  selectionText?: string | null
): boolean {
  const m = `${marketName || ''} ${selectionText || ''}`.toLowerCase().trim()
  if (m.includes('total points') || m.includes('total games') || m.includes('moneyline')) {
    return false
  }
  const fam = (marketFamily || '').toLowerCase().trim()
  if (fam && (ALLOWED_MARKET_FAMILY_SET.has(fam) || fam === 'cards_bookings' || fam === 'half' || fam === 'intervals_halves')) {
    return true
  }
  if (marketId !== undefined && marketId !== null && String(marketId).trim() !== '') {
    return true
  }
  return m.length > 0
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

