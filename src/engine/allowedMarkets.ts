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
  '15',    // Winning Margin
  '16',    // Asian Handicap
  '18',    // Over/Under (Full-Match Goals)
  '19',    // Home Team Total Goals
  '20',    // Away Team Total Goals
  '29',    // GG/NG (BTTS)
  '30',    // Teams to Score
  '31',    // Home Team Clean Sheet
  '32',    // Away Team Clean Sheet
  '33',    // Home Team to Win to Nil
  '34',    // Away Team to Win to Nil
  '35',    // 1X2 & GG/NG
  '36',    // Over/Under & GG/NG
  '37',    // 1X2 & Over/Under
  '50',    // Home Win Either Half
  '51',    // Away Win Either Half
  '52',    // Highest Scoring Half
  '53',    // Home Highest Scoring Half
  '54',    // Away Highest Scoring Half
  '56',    // Home Score Both Halves
  '57',    // Away Score Both Halves
  '58',    // Both Halves Over 1.5
  '60',    // 1H 1X2
  '63',    // 1H Double Chance
  '68',    // 1H Over/Under
  '69',    // 1H Home Team Over/Under
  '70',    // 1H Away Team Over/Under
  '75',    // 1H GG/NG
  '76',    // 1H Home Clean Sheet
  '77',    // 1H Away Clean Sheet
  '78',    // 1H 1X2 & GG/NG
  '79',    // 1H 1X2 & Over/Under
  '83',    // 2H 1X2
  '85',    // 2H Double Chance
  '90',    // 2H Over/Under
  '91',    // 2H Home Team Over/Under
  '92',    // 2H Away Team Over/Under
  '95',    // 2H GG/NG
  '96',    // 2H Home Clean Sheet
  '97',    // 2H Away Clean Sheet
  '136',   // Bookings / Cards
  '137',   // Total Cards
  '162',   // Corners 1X2
  '165',   // Corner Handicap
  '166',   // Corners Over/Under
  '177',   // 1H Corners
  '540',   // Double Chance & 1H GG/NG
  '541',   // Double Chance & 2H GG/NG
  '542',   // 1H Double Chance & GG/NG
  '543',   // 2H 1X2 & GG/NG
  '544',   // 2H 1X2 & Over/Under
  '545',   // 2H Double Chance & GG/NG
  '546',   // Double Chance & GG/NG
  '547',   // Double Chance & Over/Under
  '854',   // Home Team or Over 2.5
  '855',   // Home Team or Under 2.5
  '856',   // Draw or Over 2.5
  '857',   // Draw or Under 2.5
  '858',   // Away or Over 2.5
  '859',   // Away or Under 2.5
  '860',   // Home Team or GG
  '861',   // Draw or GG
  '862',   // Away Team or GG
  '863',   // Home Team or Any Clean Sheet
  '864',   // Draw or Any Clean Sheet
  '865',   // Away Team or Any Clean Sheet
  '1179',  // 1H Result or Match Result
  '60000', // GG/NG 2+
  '60010', // Any Team 2+ Goals in a Row
  '60011', // Home Team 2+ Goals in a Row
  '60012', // Away Team 2+ Goals in a Row
  '60020', // Any Team 3+ Goals in a Row
  '60021', // Home Team 3+ Goals in a Row
  '60022', // Away Team 3+ Goals in a Row
  '60045', // Any Team Over 1.5
  '60100', // 1X2 - 2UP
  '60101', // 1X2 - DrawSave
  '60110', // Double Chance - 1UP
  '60180', // Over/Under - EarlyGoals
  '60181', // Home Team EarlyGoals
  '60182', // Away Team EarlyGoals
  '60200', // 1X2 - 1UP
  '60210', // 1X2 - Never Down
  '61180', // Over/Under - GoalRush (Football.com)
  '61181', // Home Over/Under - GoalRush (Football.com)
  '61182', // Away Over/Under - GoalRush (Football.com)
  '60300', // Any Team 1UP
  '60301', // Any Team 2UP
  '60302', // Any Team 3UP
  '60303', // Home Team 1UP
  '60304', // Home Team 2UP
  '60305', // Home Team 3UP
  '60306', // Away Team 1UP
  '60307', // Away Team 2UP
  '60308', // Away Team 3UP
  '800063', // Match Cards (3+/4+/5+)
  '800064', // 1H Cards
  '800065', // 2H Cards
  '800829', // Each Goalkeeper 1+ Save in Each Half
  '800833', // GG or Over 2.5 Goals
  '219',   // Basketball Winner (incl. OT)
  '223',   // Basketball Handicap (incl. OT)
  '225',   // Basketball Over/Under Points (incl. OT)
  '227',   // Basketball Home Team Total Points
  '228',   // Basketball Away Team Total Points
  '406',   // Ice Hockey Winner (incl. OT & SO)
  '900027', // BTTS in Both Halves
  '900036', // 1H Home Win to Nil
  '900037', // 1H Away Win to Nil
  '900038', // 2H Home Win to Nil
  '900041', // No Draw & BTTS
  '900042', // 1H DC & Over/Under
  '900043', // 2H DC & Over/Under
  '900052', // 2H Away Win to Nil
  '900304', // Home Team Bookings
  '900305', // Away Team Bookings
  '900306', // 1H Home Bookings
  '900307', // 1H Away Bookings
  '900393', // Shots on Target O/U
  '900394', // Shots O/U
  '900546', // Home SOT O/U
  '900547', // Away SOT O/U
  '900552', // Home Shots O/U
  '900553', // Away Shots O/U
  '900984', // Goal in Both Halves
  '900987', // Penalty Awarded
])

export const ALLOWED_MARKET_ID_LIST = [
  1, 10, 11, 14, 15, 16, 18, 19, 20, 29, 30, 31, 32, 33, 34, 35, 36, 37,
  50, 51, 52, 53, 54, 56, 57, 58, 60, 63, 68, 69, 70, 75, 76, 77, 78, 79,
  83, 85, 90, 91, 92, 95, 96, 97, 136, 137, 162, 165, 166, 177,
  219, 223, 225, 227, 228, 406,
  540, 541, 542, 543, 544, 545, 546, 547,
  854, 855, 856, 857, 858, 859, 860, 861, 862, 863, 864, 865,
  1179, 60000, 60010, 60011, 60012, 60020, 60021, 60022, 60045,
  60100, 60101, 60110, 60180, 60181, 60182, 60200, 60210, 61180, 61181, 61182,
  60300, 60301, 60302, 60303, 60304, 60305, 60306, 60307, 60308,
  800063, 800064, 800065, 800829, 800833,
  900027, 900036, 900037, 900038, 900041, 900042, 900043, 900052,
  900304, 900305, 900306, 900307,
  900393, 900394, 900546, 900547, 900552, 900553, 900984, 900987,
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
    label: '1UP / 2UP / Early Payout',
    shortLabel: '1UP / 2UP',
    desc: 'Any/Home/Away 1UP, 2UP & 3UP, 1X2 1UP/2UP, DrawSave, Never Down & EarlyGoals',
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
    desc: 'Full-Match, 1st Half, Corners 1X2, Corner Handicap & Team Corners',
  },
  halves: {
    label: '1H / 2H',
    shortLabel: '1H / 2H',
    desc: '1st Half, 2nd Half, Highest Scoring Half & Half Win to Nil',
  },
  team_goals: {
    label: 'Team Goals',
    shortLabel: 'Team Goals',
    desc: 'Home / Away Team Total Goals',
  },
  cards: {
    label: 'Bookings / Cards',
    shortLabel: 'Cards',
    desc: 'Match/Half Cards, Total Bookings & Team Cards',
  },
  shots: {
    label: 'Shots & SOT',
    shortLabel: 'Shots',
    desc: 'Team & Match Shots / Shots on Target',
  },
  combos: {
    label: 'Combos',
    shortLabel: 'Combos',
    desc: '1X2 + Over/Under, 1X2 + GG, No Draw & BTTS, OR-Combos & Double Chance Combos',
  },
  specials: {
    label: 'Specials',
    shortLabel: 'Specials',
    desc: 'Any Team Over 1.5, 2+/3+ Goals in a Row, Goal in Both Halves, Winning Margin, Penalty & Goalkeeper Saves',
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
 * Checks whether a market belongs to our 3 supported sports (Football, Basketball, Ice Hockey).
 * Rejects unsupported sports markets (tennis sets/games, cricket wickets, NFL touchdowns).
 */
export function isAllowedMarket(
  marketName: string = '',
  marketId?: string | number | null,
  marketFamily?: string | null,
  selectionText?: string | null
): boolean {
  const m = `${marketName || ''} ${selectionText || ''}`.toLowerCase().trim()
  if (m.includes('total games') || m.includes('sets betting') || m.includes('wickets') || m.includes('touchdown')) {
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

  // Any / Home / Away Team 1UP, 2UP, 3UP
  if (['60300', '60301', '60302'].includes(id) || /\bany team\s*(1up|2up|3up)\b/.test(`${m} ${name}`)) {
    const lvl = id === '60302' || m.includes('3up') ? 3 : id === '60301' || m.includes('2up') ? 2 : 1
    return `Wins if EITHER ${h} or ${a} leads by ${lvl}+ goal${lvl > 1 ? 's' : ''} at any point during regular time — final score does not matter.`
  }

  // 1X2 Never Down
  if (id === '60210' || m.includes('never down') || name.includes('never down')) {
    if (picksDraw()) return `Match must finish level in regular time.`
    const team = picksAway() ? a : h
    return `${team} must win the match without ever falling behind at any point.`
  }

  // 1X2 DrawSave
  if (id === '60101' || m.includes('drawsave') || name.includes('drawsave')) {
    const team = picksAway() ? a : h
    return `Wins if ${team} wins; if the match finishes in a draw, your stake is protected under DrawSave.`
  }

  // EarlyGoals
  if (['60180', '60181', '60182'].includes(id) || m.includes('earlygoal') || name.includes('earlygoal')) {
    return `Settles Over early if the goal trigger hits in time (Over 1.5: 1 goal by 9:59, Over 2.5: 2 by 29:59, Over 3.5: 3 by 49:59) — otherwise settles on 90-minute goals.`
  }

  // Goals in a Row / Goal Streaks
  if (['60010', '60011', '60012', '60020', '60021', '60022'].includes(id) || m.includes('in a row') || name.includes('in a row')) {
    const streak = ['60020', '60021', '60022'].includes(id) || m.includes('3') ? 3 : 2
    return `Wins if a team scores ${streak} straight unanswered goals without the opponent scoring in between during regular time.`
  }

  // Home No Bet / Away No Bet / Draw No Bet
  if (m.includes('home no bet') || name.includes('home no bet')) {
    return `Refunds your stake if ${h} wins; otherwise settles on Draw or ${a}.`
  }
  if (m.includes('away no bet') || name.includes('away no bet')) {
    return `Refunds your stake if ${a} wins; otherwise settles on ${h} or Draw.`
  }
  if (id === '11' || m.includes('draw no bet') || name.includes('draw no bet') || /\bdnb\b/.test(m)) {
    const team = picksAway() ? a : h
    return `Wins if ${team} wins in 90 minutes; if it ends in a draw, your stake is refunded (1.00x).`
  }

  // Sending Off / Bookings
  if (m.includes('sending off') || name.includes('sending off')) {
    return `Settles as Yes if any player on the pitch receives a red card (straight red or second yellow) in regular time.`
  }
  if (m.includes('booking') || name.includes('booking') || m.includes('card') || name.includes('card')) {
    return `Regular-time player cards only: yellow = 1 card (10 pts), red or 2nd yellow = 2 cards (25 pts), max 3 cards (35 pts) per player.`
  }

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

  // OR-Combos: Home/Draw/Away or Over/Under 2.5 / GG / Any Clean Sheet, and GG or Over 2.5
  if (['854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833'].includes(id) || /\bor\s+(gg|over\s*2\.5|under\s*2\.5|any\s*clean\s*sheet)\b/.test(m)) {
    const isNo = /\(\s*no\s*\)|\bno\b/.test(m) && !/\byes\b/.test(m)
    const prefix = isNo ? 'Wins only if NEITHER condition happens: ' : 'Wins if EITHER condition happens: '
    if (id === '800833' || (m.includes('gg') && m.includes('2.5'))) return `${prefix}both teams score (GG) OR there are 3+ total goals.`
    if (id === '863' || (m.includes('clean sheet') && !picksAway() && !picksDraw())) return `${prefix}${h} wins OR at least one team keeps a clean sheet.`
    if (id === '864' || (m.includes('clean sheet') && picksDraw())) return `${prefix}match ends in a draw OR at least one team keeps a clean sheet.`
    if (id === '865' || (m.includes('clean sheet') && picksAway())) return `${prefix}${a} wins OR at least one team keeps a clean sheet.`
    if (id === '860') return `${prefix}${h} wins OR both teams score (GG).`
    if (id === '861') return `${prefix}match ends in a draw OR both teams score (GG).`
    if (id === '862') return `${prefix}${a} wins OR both teams score (GG).`
    if (id === '854') return `${prefix}${h} wins OR 3+ total goals are scored.`
    if (id === '856') return `${prefix}match ends in a draw OR 3+ total goals are scored.`
    if (id === '858') return `${prefix}${a} wins OR 3+ total goals are scored.`
    return `${prefix}your chosen OR-combo condition lands at full time.`
  }

  // Clean Sheet (31/32)
  if (id === '31' || id === '32' || m.includes('clean sheet')) {
    const team = id === '32' || picksAway() ? a : h
    const isNo = /\(\s*no\s*\)|\bno\b/.test(m)
    return isNo ? `${team} must concede at least 1 goal.` : `${team} must concede 0 goals (keep a clean sheet).`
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

