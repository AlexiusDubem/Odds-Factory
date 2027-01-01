/**
 * Odds Factory — Complete SportyBet & Football.com Football Market Rules Catalog
 *
 * Canonical reference of all 9 football market categories + exact settlement rules.
 * Used by:
 *   - /api/chat (grounded Q&A whenever a user asks how any market works or settles)
 *   - rollover-settlement.js (reference for exact triggers: EarlyGoals cutoffs, Bookings points, etc.)
 *   - Web / Bot tooltips and plain-English market explanations.
 *
 * General rule: Unless stated otherwise, football markets settle on 90 minutes plus injury time.
 * Matches interrupted and not resumed within 48 hours void undecided bets.
 */

export const GENERAL_FOOTBALL_SETTLEMENT_NOTES = [
  'Unless stated otherwise, all football markets settle on 90 minutes plus injury/stoppage time (extra time and penalties are excluded unless the market explicitly states overtime/penalties/to qualify).',
  'Matches postponed or abandoned and not resumed within 48 hours void undecided bets (1.00x); markets already unconditionally decided (like 2UP after a 2-goal lead, or Over 1.5 after 2 goals) still settle.',
  'Bookings/Cards: Regular-time player cards only (halftime cards count in 2nd half). Yellow = 1 card (10 pts), red or second yellow-red = 2 cards (25 pts), maximum 3 cards (35 pts) per player.',
  'Corners: Only corners actually taken count — awarded corners not taken before the whistle do not count.',
  'EarlyGoals (Over pre-match): Over 1.5 settles early on 1 goal by 9:59; Over 2.5 on 2 goals by 29:59; Over 3.5 on 3 goals by 49:59; otherwise settles on full-time goals.',
  'Player markets: Own goals do not count toward goalscorer/player goal bets; non-starters / unused bench players are voided.',
]

export const MARKET_RULES_CATALOG = [
  // ── 1. Match Result, Early Payout & Handicaps ────────────────────────────
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: '1X2',
    aliases: ['match result', 'full time result', 'straight win', '1x2'],
    marketIds: ['1'],
    rule: 'Settles on whether the home team wins (1), the match ends in a draw (X), or the away team wins (2) in regular 90 minutes plus stoppage time (overtime excluded).',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: '1UP',
    aliases: ['1x2 1up', '1up', 'early payout 1up'],
    marketIds: ['60200'],
    rule: 'Pays out early as a winner if your picked team takes a 1-goal lead at any point, or wins the match; Draw settles on the full-time score.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: '2UP',
    aliases: ['1x2 2up', '2up', 'early payout 2up'],
    marketIds: ['60100'],
    rule: 'Pays out early as a winner if your picked team takes a 2-goal lead at any point (even if the match is later drawn, lost, or abandoned), or wins the match.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: '1X2 - DrawSave',
    aliases: ['drawsave', 'draw save', '1x2 drawsave'],
    marketIds: ['60101'],
    rule: 'Pays out on your backed team winning; if the match finishes in a draw, your stake is protected under the DrawSave rule.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: '1X2 - Never Down',
    aliases: ['never down', '1x2 never down'],
    marketIds: ['60210'],
    rule: 'Wins if your picked team wins the match without trailing at any point during play (loses if they ever fall behind); Draw settles on regular 1X2.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Any team 1UP / 2UP / 3UP',
    aliases: ['any team 1up', 'any team 2up', 'any team 3up', 'any team leads by 2', 'any team leads by 3'],
    marketIds: ['60300', '60301', '60302'],
    rule: 'Settles as Yes if EITHER team holds a 1-goal (1UP), 2-goal (2UP), or 3-goal (3UP) lead at any point during the match, regardless of the final score.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Home / Away team 1UP / 2UP / 3UP',
    aliases: ['home team 1up', 'away team 1up', 'home team 2up', 'away team 2up', 'home team 3up', 'away team 3up'],
    marketIds: ['60303', '60304', '60305', '60306', '60307', '60308'],
    rule: 'Settles as Yes if the named team (Home or Away) holds a 1-goal, 2-goal, or 3-goal lead at any point during the match.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Double Chance',
    aliases: ['double chance', '1x', 'x2', '12', 'home or draw', 'away or draw', 'home or away'],
    marketIds: ['10'],
    rule: 'Covers two of the three regular-time outcomes (1X = Home or Draw, X2 = Draw or Away, 12 = Home or Away) and wins if either happens.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Double Chance 1UP',
    aliases: ['double chance 1up', 'dc 1up'],
    marketIds: ['60110'],
    rule: 'Wins if either side in your Double Chance pick takes a 1-goal lead at any point, or matches the final regular-time result.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Draw No Bet',
    aliases: ['draw no bet', 'dnb'],
    marketIds: ['11'],
    rule: 'Wins if your picked team wins in regular time; stake is voided/refunded (1.00x) if the match ends in a draw.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Home No Bet / Away No Bet',
    aliases: ['home no bet', 'away no bet', 'hnb', 'anb'],
    marketIds: ['12', '13'],
    rule: 'Home No Bet wins if Draw or Away lands and refunds if Home wins. Away No Bet wins if Home or Draw lands and refunds if Away wins.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Rest Match Winner',
    aliases: ['rest match winner', 'win the rest', 'rest of the match'],
    marketIds: [],
    rule: 'Settles on the winner using only goals scored after the bet is placed (the score effectively resets to 0-0 at bet placement).',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Handicap (European 3-Way)',
    aliases: ['handicap', 'european handicap', '3-way handicap'],
    marketIds: ['14'],
    rule: 'Applies a whole-number goal start or deficit to a team (shown in brackets like 0:1) and includes the draw option on the adjusted regular-time score.',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Asian Handicap',
    aliases: ['asian handicap', 'ah', 'quarter handicap'],
    marketIds: ['16'],
    rule: 'Applies whole, half, or quarter goal lines with no draw; whole-line ties refund (1.00x) and quarter lines (.25 / .75) split your stake into two halves (allowing half-win or half-loss).',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Winning Margin',
    aliases: ['winning margin', 'margin of victory'],
    marketIds: ['15'],
    rule: 'Settles on the exact goal difference between the winning and losing teams in regular time (or a draw / no goal).',
  },
  {
    category: 'Match Result, Early Payout & Handicaps',
    name: 'Winning Method / To Qualify / Will There Be Overtime',
    aliases: ['winning method', 'to qualify', 'will there be overtime', 'extra time'],
    marketIds: [],
    rule: 'Winning Method settles on team + method (regular time, extra time, or penalties). To Qualify settles on which team advances (incl. ET/penalties). Will There Be Overtime settles Yes if the tie goes to extra time.',
  },

  // ── 2. Goals, GG/NG & Scores ─────────────────────────────────────────────
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Over/Under Goals',
    aliases: ['over/under', 'total goals', 'over 1.5', 'over 2.5', 'under 2.5', 'under 3.5'],
    marketIds: ['18'],
    rule: 'Settles on combined regular-time match goals against half lines (clear win/loss), whole lines (exact match refunds 1.00x), or quarter lines (.25/.75 split stake into half-win/half-loss).',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Home / Away Team Over/Under',
    aliases: ['home team over/under', 'away team over/under', 'team goals', 'individual over'],
    marketIds: ['19', '20'],
    rule: 'Settles on whether only the named team’s regular-time goals finish above or below the stated line.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Over/Under EarlyGoals (Match & Team)',
    aliases: ['earlygoals', 'early goals', 'over/under earlygoals'],
    marketIds: ['60180', '60181', '60182'],
    rule: 'Pre-match Over picks settle early as winners if the goal trigger hits in time — Over 1.5: 1 goal by 9:59; Over 2.5: 2 goals by 29:59; Over 3.5: 3 goals by 49:59 — otherwise settles on full-time goals. Team EarlyGoals applies the same rule to that team’s goals only.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Any Team Over',
    aliases: ['any team over', 'any team over 1.5', 'any team to score 2+'],
    marketIds: ['60045'],
    rule: 'Settles as Yes if at least one of the two teams scores more than the stated goal line in regular time (e.g. Any Team Over 1.5 wins if Home >= 2 OR Away >= 2).',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'GG/NG (Both Teams to Score)',
    aliases: ['gg/ng', 'gg', 'ng', 'btts', 'both teams to score'],
    marketIds: ['29', '60000'],
    rule: 'GG (Yes) wins if both teams score at least once in regular time; NG (No) wins if at least one team fails to score. GG 2+ requires both teams to score 2+ goals each.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Exact Goals / Goal Range / Goal Bounds / Multigoals',
    aliases: ['exact goals', 'goal range', 'goal bounds', 'multigoals', 'home multigoals', 'away multigoals'],
    marketIds: ['548', '549', '550'],
    rule: 'Exact Goals settles on the exact regular-time goal count (match or named team). Goal Range, Goal Bounds, and Multigoals win when regular-time goals fall inside the chosen min-max bracket (e.g. 1-3 or 4+).',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Odd/Even (Match & Team)',
    aliases: ['odd/even', 'odd or even', 'home odd/even', 'away odd/even'],
    marketIds: [],
    rule: 'Settles on whether regular-time goals (combined or for the named team) are odd or even. Zero (0) always counts as Even.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Teams to Score',
    aliases: ['teams to score', 'only home to score', 'only away to score', 'neither team to score'],
    marketIds: ['30'],
    rule: 'Settles on which side scores in regular time: Home only, Away only, Both teams, or Neither (0-0).',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Next Goal / Last Goal / Next Scoring Type',
    aliases: ['next goal', 'last goal', 'first goal', 'next scoring type'],
    marketIds: [],
    rule: 'Next Goal / Last Goal settle on which team scores that specified regular-time goal (or No Goal). Next Scoring Type settles on method: Shot, Header, Penalty, Direct Freekick/Corner, Own Goal, or No Goal.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Clean Sheet & Win to Nil',
    aliases: ['clean sheet', 'home clean sheet', 'away clean sheet', 'win to nil', 'win to nill'],
    marketIds: ['31', '32', '33', '34'],
    rule: 'Clean Sheet Yes wins if that team concedes 0 goals in regular time. Win to Nil Yes wins only if that team both wins the match AND concedes 0 goals.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Correct Score & Multiscores',
    aliases: ['correct score', 'multiscores', 'multi score'],
    marketIds: [],
    rule: 'Correct Score settles on the exact regular-time scoreline (home goals first). Multiscores wins if the final regular-time score matches any scoreline in the grouped selection.',
  },
  {
    category: 'Goals, GG/NG & Scores',
    name: 'Nth Penalty Scored',
    aliases: ['nth penalty scored', 'penalty scored', 'penalty awarded'],
    marketIds: ['900987'],
    rule: 'Nth Penalty Scored settles on whether the specified in-match penalty kick is scored or missed. Penalty Awarded settles Yes if a regular-time penalty is awarded.',
  },

  // ── 3. Goals in a Row / Goal Streaks ─────────────────────────────────────
  {
    category: 'Goals in a Row / Goal Streaks',
    name: 'Any / Home / Away Team to Score 2+ or 3+ Goals in a Row',
    aliases: ['goals in a row', '2 goals in a row', '3 goals in a row', 'goal streak', 'unanswered goals', 'consecutive goals'],
    marketIds: ['60010', '60011', '60012', '60020', '60021', '60022'],
    rule: 'Yes wins if the named team (or either team for Any) scores 2 or 3 consecutive unanswered goals without the opponent scoring in between during regular time; No wins otherwise.',
  },

  // ── 4. Combo Markets (AND / OR) ──────────────────────────────────────────
  {
    category: 'Combo Markets (AND / OR)',
    name: 'AND Combos (1X2 / DC / O/U / GG / Half GG / Nth Goal)',
    aliases: ['1x2 & gg', '1x2 & over', 'over/under & gg', 'double chance & gg', 'double chance & over', 'no draw & btts', 'nth goal & 1x2'],
    marketIds: ['35', '36', '37', '540', '541', '546', '547', '900041'],
    rule: 'AND combos win ONLY when BOTH conditions land in regular time (e.g. Double Chance & 1st Half GG requires both full-time Double Chance AND 1st half both teams to score).',
  },
  {
    category: 'Combo Markets (AND / OR)',
    name: 'OR Combos (Home/Draw/Away or Over/Under / GG / Any Clean Sheet)',
    aliases: ['home or over', 'away or over', 'draw or over', 'home or gg', 'away or gg', 'draw or gg', 'or any clean sheet', 'gg or over 2.5'],
    marketIds: ['854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833'],
    rule: 'OR combos win if EITHER the first condition OR the second condition (or both) happens in regular time — for example, Away or Any Clean Sheet wins if Away wins OR either team keeps a clean sheet.',
  },

  // ── 5. Half-Time / Full-Time & Halves ────────────────────────────────────
  {
    category: 'Half-Time / Full-Time & Halves',
    name: 'Half Time/Full Time (HT/FT & HT/FT Combos)',
    aliases: ['ht/ft', 'half time/full time', 'halftime/fulltime', 'ht/ft correct score', 'ht/ft & over'],
    marketIds: ['47'],
    rule: 'Wins only if both the half-time result and the full-time regular result match your pair (and any paired Correct Score / Over/Under / Exact Goals condition also lands).',
  },
  {
    category: 'Half-Time / Full-Time & Halves',
    name: 'Goal in Both Halves / Both Halves Over or Under x.5',
    aliases: ['goal in both halves', 'both halves over', 'both halves under', 'score both halves', 'btts in both halves'],
    marketIds: ['56', '57', '58', '900027', '900984'],
    rule: 'Goal in Both Halves wins if >= 1 goal is scored in 1H AND >= 1 in 2H. Both Halves Over/Under x.5 requires each half individually to stay above/below x.5. Team Score Both Halves requires that team to score in both halves.',
  },
  {
    category: 'Half-Time / Full-Time & Halves',
    name: 'Win Both Halves / Win Either Half / Highest Scoring Half',
    aliases: ['win both halves', 'win either half', 'highest scoring half'],
    marketIds: ['50', '51', '52', '53', '54'],
    rule: 'Win Both Halves requires outscoring the opponent in 1H separately AND in 2H separately. Win Either Half requires winning 1H, 2H, or both. Highest Scoring Half compares total goals in 1H vs 2H (or Tie).',
  },
  {
    category: 'Half-Time / Full-Time & Halves',
    name: '1st Half & 2nd Half Markets (1X2, DC, DNB, Handicap, O/U, GG/NG, Clean Sheet, Combos)',
    aliases: ['1st half', '2nd half', 'first half', 'second half', '1h', '2h'],
    marketIds: ['60', '63', '68', '69', '70', '75', '76', '77', '78', '79', '83', '85', '90', '91', '92', '95', '96', '97', '542', '543', '544', '545', '552', '553'],
    rule: '1st Half markets settle strictly on 1st half goals (0–45 + 1st-half stoppage). 2nd Half markets settle strictly on goals scored during the 2nd half alone (resetting the score to 0-0 at halftime).',
  },

  // ── 6. Corners ───────────────────────────────────────────────────────────
  {
    category: 'Corners',
    name: 'Corners (1X2, Over/Under, Team, Handicap, Range, Odd/Even, Race to X, 1H & Minute Intervals)',
    aliases: ['corners', 'corner', 'corners 1x2', 'corner handicap', 'race to corners', '1st half corners'],
    marketIds: ['162', '165', '166', '177', '900300', '900301', '900302', '900303'],
    rule: 'Only corners actually taken count (awarded corners never kicked do not count), timed when the kick is taken. Covers full match, 1st half, team totals, 1X2, handicap, range, odd/even, race to X, and 5/10/15-min intervals.',
  },

  // ── 7. Bookings & Cards ──────────────────────────────────────────────────
  {
    category: 'Bookings & Cards',
    name: 'Bookings & Cards (Total Bookings, Booking Points, 1X2, Sending Off, 1H & Intervals)',
    aliases: ['bookings', 'cards', 'booking points', 'sending off', 'red card', 'yellow card', 'total bookings'],
    marketIds: ['136', '137', '138', '800063', '800064', '800065', '900304', '900305', '900306', '900307'],
    rule: 'Regular-time player cards only (halftime cards count in 2nd half; bench/manager cards excluded). Card count: yellow = 1, red or 2nd yellow = 2 (max 3/player). Booking points: yellow = 10, red or 2nd yellow = 25 (max 35/player). Sending Off settles Yes if any player receives a red card.',
  },

  // ── 8. Time Interval Markets ─────────────────────────────────────────────
  {
    category: 'Time Interval Markets',
    name: 'Time Intervals (1-min, 5/10/15-min, 10-min Nth Goal)',
    aliases: ['time interval', '10 min interval', '5 minutes', '10 minutes', '15 minutes', '1 minute'],
    marketIds: [],
    rule: 'Settles strictly on events (goals, corners, bookings, offsides, penalties) inside the stated clock window (TV clock first, else match clock). First-half stoppage time counts inside 41-45, 31-40, and 31-45 intervals.',
  },

  // ── 9. Player & Stat Markets ─────────────────────────────────────────────
  {
    category: 'Player & Stat Markets',
    name: 'Player Goalscorers, Shots, Passes, Tackles, Saves, Cards & Woodwork',
    aliases: ['goalscorer', 'first goalscorer', 'anytime goalscorer', 'player shots', 'shots on target', 'player assists', 'player passes', 'player tackles', 'player saves', 'player carded', 'posts and crossbars', 'woodwork'],
    marketIds: ['800829', '900393', '900394', '900546', '900547', '900552', '900553'],
    rule: 'Own goals never count for goalscorer/player goal bets; non-starters / unused bench players are voided. Shots on Target = goals + saved on-target efforts (woodwork misses excluded). Posts & Crossbars counts live-play woodwork hits that do not go straight in.',
  },

  // ── 10. Overtime & Penalty Shootout ──────────────────────────────────────
  {
    category: 'Overtime & Penalty Shootout',
    name: 'Overtime (Extra Time) & Penalty Shootout Markets',
    aliases: ['overtime', 'extra time', 'penalty shootout', 'shootout'],
    marketIds: [],
    rule: 'Overtime markets settle strictly on the 30-minute extra-time period (score resets to 0-0; Overtime 1st Half uses the first 15 minutes only). Penalty Shootout markets settle strictly on post-match shootout kicks.',
  },
]

/**
 * Searches the complete SportyBet/Football.com market rules catalog for a user query.
 * Returns up to `maxMatches` relevant rules so the AI can answer market rule questions accurately.
 */
export function lookupMarketRules(query = '', maxMatches = 4) {
  const q = String(query || '').toLowerCase().trim()
  if (!q) return []

  const scored = []
  for (const entry of MARKET_RULES_CATALOG) {
    let score = 0
    const nameLow = entry.name.toLowerCase()
    const catLow = entry.category.toLowerCase()
    if (q.includes(nameLow)) score += 10
    for (const alias of entry.aliases || []) {
      if (alias.length >= 2 && q.includes(alias.toLowerCase())) {
        score += alias.length >= 6 ? 8 : 5
      }
    }
    const qTokens = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 3)
    for (const tok of qTokens) {
      if (nameLow.includes(tok)) score += 2
      else if (catLow.includes(tok)) score += 1
      else if (entry.rule.toLowerCase().includes(tok)) score += 0.5
    }
    if (score >= 4) {
      scored.push({ entry, score })
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxMatches)
    .map((s) => s.entry)
}

/**
 * Returns a concise plain-text rule block suitable for grounding an AI QA response.
 */
export function formatMarketRulesContext(query = '', maxMatches = 4) {
  const hits = lookupMarketRules(query, maxMatches)
  if (hits.length === 0) return ''
  return hits
    .map((h) => `- ${h.name} (${h.category}): ${h.rule}`)
    .join('\n')
}
