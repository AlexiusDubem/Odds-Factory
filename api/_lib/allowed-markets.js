/**
 * Odds Factory — Full SportyBet Football Markets Configuration (Single Source of Truth)
 *
 * Supports ALL SportyBet football markets across major and minor leagues:
 * - Core Fast-Scan Markets: 1X2 (1), Double Chance (10), Over/Unders (18), 1H 1X2 (60),
 *   Corners (166), 1X2 2UP (60100), 1X2 1UP (60200)
 * - Expanded Popular Markets: BTTS/GG (29, 30), Draw No Bet (11), Handicaps (14, 16),
 *   1H Over/Under (68), 1H GG/NG (75), 1H DC (63), 1H Corners (177, 900302, 900303),
 *   2H 1X2 (83), 2H Over/Under (90), Team Totals (19, 20, 91, 92), Bookings/Cards (136, 137),
 *   Shots & SOT (900393, 900394, 900546, 900547, 900552, 900553),
 *   Combos (31, 32, 33, 34, 35, 36, 37, 50, 51, 56, 57, 58, 540, 541, 544, 854, 858, 860, 862, 900042, 900043),
 *   Early/Team Specials & Goal Streaks (60000, 60300, 60301, 60303, 60304, 60306, 60307)
 * - Plus ANY specific SportyBet event market requested by a user in AI Analyst or Match Inspector.
 */

export const CORE_SPORTYBET_MARKET_IDS = [1, 10, 18, 60, 166, 60100, 60200]

export const EXPANDED_SCAN_MARKET_IDS = [29, 11, 14, 68, 75, 177, 136, 35, 36, 37]

export const ALLOWED_SPORTYBET_MARKET_IDS = [
  ...CORE_SPORTYBET_MARKET_IDS,
  ...EXPANDED_SCAN_MARKET_IDS,
]

export const ALLOWED_SPORTYBET_MARKET_ID_SET = new Set(
  ALLOWED_SPORTYBET_MARKET_IDS.map((id) => String(id))
)

export const ALLOWED_MARKET_FAMILY_LABELS = {
  match_result: {
    label: '1X2',
    desc: 'Full-Time Match Result (Home / Draw / Away)',
  },
  early_payout: {
    label: '1X2 1UP & 2UP',
    desc: '1X2 Early Payout when a team leads by 1 or 2 goals',
  },
  double_chance: {
    label: 'Double Chance',
    desc: '1X (Home or Draw), X2 (Away or Draw), 12 (Home or Away)',
  },
  goals: {
    label: 'Over/Unders',
    desc: 'Full-Match & Half Total Goals Over / Under',
  },
  btts: {
    label: 'GG / BTTS',
    desc: 'Both Teams to Score (Yes / No)',
  },
  dnb: {
    label: 'Draw No Bet',
    desc: 'Home or Away Win (Stake refunded on Draw)',
  },
  handicap: {
    label: 'Handicap',
    desc: 'European & Asian Goal Handicaps',
  },
  corners: {
    label: 'Corners',
    desc: 'Full-Match, 1st Half & Team Corners',
  },
  halves: {
    label: '1H / 2H',
    desc: '1st Half & 2nd Half Markets',
  },
  team_goals: {
    label: 'Team Goals',
    desc: 'Home / Away Team Total Goals',
  },
  cards: {
    label: 'Bookings / Cards',
    desc: 'Total Yellow/Red Cards & Bookings',
  },
  shots: {
    label: 'Shots & SOT',
    desc: 'Team & Match Shots / Shots on Target',
  },
  combos: {
    label: 'Combos',
    desc: '1X2 + Over/Under, 1X2 + GG, Double Chance Combos',
  },
  specials: {
    label: 'Specials',
    desc: 'Goal Streaks, Winning Margin, Multigoals & Custom Props',
  },
}

/**
 * All valid SportyBet football markets are permitted.
 */
export function isAllowedSportyMarketId(marketId) {
  return marketId !== undefined && marketId !== null && String(marketId).trim() !== ''
}
