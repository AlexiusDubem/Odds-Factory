/**
 * Odds Factory — Full SportyBet Football Markets Configuration (Single Source of Truth)
 *
 * Supports ALL SportyBet football markets across major and minor leagues:
 * - Core Fast-Scan Markets: 1X2 (1), Double Chance (10), Over/Unders (18), 1H 1X2 (60),
 *   Corners (166), 1X2 2UP (60100), 1X2 1UP (60200)
 * - Expanded Popular Markets: BTTS/GG (29, 30), Draw No Bet (11), Handicaps (14, 16),
 *   1H Over/Under (68), 1H GG/NG (75), 1H DC (63), 1H Corners (177, 900302, 900303),
 *   2H 1X2 (83), 2H DC (85), 2H Over/Under (90), Team Totals (19, 20, 91, 92), Bookings/Cards (136, 137),
 *   Shots & SOT (900393, 900394, 900546, 900547, 900552, 900553),
 *   Combos & OR-Combos (31, 32, 33, 34, 35, 36, 37, 50, 51, 56, 57, 58, 78, 79, 540..546,
 *   854..865 [Home/Draw/Away or Over/Under 2.5 / GG / Any Clean Sheet], 800833 [GG or Over 2.5],
 *   1179 [1H or FT Result], 900042, 900043),
 *   Early/Team Specials & Goal Streaks (60000, 60300, 60301, 60303, 60304, 60306, 60307)
 * - Plus ANY specific SportyBet event market requested by a user in AI Analyst or Match Inspector.
 */

export const CORE_SPORTYBET_MARKET_IDS = [1, 10, 18, 60, 166, 60100, 60200]

export const EXPANDED_SCAN_MARKET_IDS = [29, 11, 14, 16, 68, 75, 177, 136, 35, 36, 37]

export const COMBO_SPECIAL_SCAN_MARKET_IDS = [
  19, 20, 31, 32, 52, 63, 83, 90, 162, 546,
  854, 855, 856, 857, 858, 859,
  860, 861, 862, 863, 864, 865,
  60010, 60045, 60101, 60110, 60301, 60304, 60307,
  800063, 800833, 900041, 900984,
]

export const OR_COMBO_MARKET_IDS = [
  854, 855, 856, 857, 858, 859,
  860, 861, 862, 863, 864, 865,
  800833,
]

export const ALLOWED_SPORTYBET_MARKET_IDS = [
  ...CORE_SPORTYBET_MARKET_IDS,
  ...EXPANDED_SCAN_MARKET_IDS,
  ...COMBO_SPECIAL_SCAN_MARKET_IDS,
  15, 30, 33, 34, 50, 51, 53, 54, 56, 57, 58, 76, 77, 78, 79, 85, 91, 92, 95, 96, 97,
  137, 165, 540, 541, 542, 543, 544, 545, 547, 548, 549, 550, 552, 553, 1179,
  60000, 60011, 60012, 60020, 60021, 60022,
  60180, 60181, 60182, 60210, 61180, 61181, 61182,
  60300, 60302, 60303, 60305, 60306, 60308,
  800064, 800065, 800829,
  900027, 900036, 900037, 900038, 900042, 900043, 900052,
  900300, 900301, 900302, 900303, 900304, 900305, 900306, 900307,
  900393, 900394, 900546, 900547, 900552, 900553, 900987,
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
    label: '1UP / 2UP / Early Payout',
    desc: 'Any/Home/Away 1UP, 2UP & 3UP, 1X2 1UP/2UP, DrawSave, Never Down, DC 1UP & EarlyGoals',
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
    desc: 'Full-Match, 1st Half, Corners 1X2, Corner Handicap & Team Corners',
  },
  halves: {
    label: '1H / 2H',
    desc: '1st Half, 2nd Half, Highest Scoring Half & Half Win to Nil',
  },
  team_goals: {
    label: 'Team Goals',
    desc: 'Home / Away Team Total Goals',
  },
  cards: {
    label: 'Bookings / Cards',
    desc: 'Match/Half Cards, Total Bookings & Team Cards',
  },
  shots: {
    label: 'Shots & SOT',
    desc: 'Team & Match Shots / Shots on Target',
  },
  combos: {
    label: 'Combos',
    desc: '1X2 + Over/Under, 1X2 + GG, No Draw & BTTS, OR-Combos (Home/Draw/Away or GG/O2.5/Any Clean Sheet), DC Combos & Clean Sheets',
  },
  specials: {
    label: 'Specials',
    desc: 'Any Team Over 1.5, 2+/3+ Goals in a Row, Goal in Both Halves, Winning Margin, Penalty Awarded & Goalkeeper Saves',
  },
}

/**
 * All valid SportyBet football markets are permitted.
 */
export function isAllowedSportyMarketId(marketId) {
  return marketId !== undefined && marketId !== null && String(marketId).trim() !== ''
}
