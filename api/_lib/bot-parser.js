/**
 * Deterministic Bot Intent Parser for Odds Factory (Web, Telegram, WhatsApp).
 *
 * Responsibilities:
 * 1. Detect sport and reject non-football sports with a clear "football only" reply.
 * 2. Detect football markets (including casual phrasing & typos like "Both team to recieve a card").
 * 3. Detect target odds without confusing market lines (Over 2.5, 1H, 2UP) or leg counts.
 * 4. Detect slip edit commands: remove, swap/replace, change market, keep safe, adjust odds.
 * 5. Extract pasted fixture legs ONLY when lines genuinely contain team names — never read a
 *    natural-language sentence as team names.
 */

const SUPPORTED_SPORT_PATTERNS = [
  {
    sport: 'basketball',
    label: 'Basketball',
    pattern: /\b(basketball|nba|wnba|euroleague|eurocup|fiba|bball|ncaab|ncaa\s+basketball|nbl\s+basketball|b\.?\s*league|kbl|g\s+league|hoops|baskets|3\s*pointers?|rebounds?|assists?\s+props?)\b/i,
  },
  {
    sport: 'ice_hockey',
    label: 'Ice Hockey',
    pattern: /\b(ice\s+hockey|hockey|nhl|khl|ahl|ohl|whl|qmjhl|iihf|world\s+juniors|stanley\s+cup|puck)\b/i,
  },
  {
    sport: 'football',
    label: 'Football',
    pattern: /\b(football|soccer|epl|premier\s+league|la\s*liga|serie\s*a|bundesliga|ligue\s*1|champions\s+league|ucl|europa\s+league)\b/i,
  },
]

const UNSUPPORTED_SPORTS = [
  { sport: 'american_football', label: 'American Football (NFL)', pattern: /\b(nfl|american\s+football|super\s*bowl|touchdowns?)\b/i },
  { sport: 'table_tennis', label: 'Table Tennis', pattern: /\b(table\s+tennis|ping\s+pong|tt\s+cup|setka\s+cup)\b/i },
  { sport: 'tennis', label: 'Tennis', pattern: /\b(tennis|atp|wta|wimbledon|roland\s+garros|us\s+open\s+tennis|australian\s+open|grand\s+slam|sets?\s+betting)\b/i },
  { sport: 'cricket', label: 'Cricket', pattern: /\b(cricket|ipl|t20|odi|bbl|psl\s+cricket|test\s+match|wickets?|runs?\s+over)\b/i },
  { sport: 'baseball', label: 'Baseball', pattern: /\b(baseball|mlb|world\s+series|home\s+runs?|innings?)\b/i },
  { sport: 'rugby', label: 'Rugby', pattern: /\b(rugby|six\s+nations|nrl|super\s+rugby)\b/i },
  { sport: 'volleyball', label: 'Volleyball', pattern: /\b(volleyball|cev|vnl)\b/i },
  { sport: 'handball', label: 'Handball', pattern: /\b(handball|ehf)\b/i },
  { sport: 'mma', label: 'MMA / UFC', pattern: /\b(ufc|mma|bellator|pfl|octagon)\b/i },
  { sport: 'boxing', label: 'Boxing', pattern: /\b(boxing|heavyweight\s+bout|knockout\s+round)\b/i },
  { sport: 'esports', label: 'Esports', pattern: /\b(esports?|e-?sports?|dota\s*2|cs2|cs:go|counter-?strike|league\s+of\s+legends|valorant|call\s+of\s+duty|fifa\s+esports|e-?football)\b/i },
  { sport: 'virtuals', label: 'Virtuals / Simulated Reality', pattern: /\b(virtuals?|virtual\s+football|simulated\s+reality|srl|instant\s+virtuals?)\b/i },
  { sport: 'motorsport', label: 'Motorsport', pattern: /\b(formula\s*1|f1\s+race|motogp|nascar)\b/i },
  { sport: 'golf', label: 'Golf', pattern: /\b(golf|pga\s+tour|liv\s+golf|masters\s+golf)\b/i },
  { sport: 'darts', label: 'Darts', pattern: /\b(darts|pdc\s+darts)\b/i },
  { sport: 'snooker', label: 'Snooker', pattern: /\b(snooker|world\s+snooker)\b/i },
  { sport: 'horse_racing', label: 'Horse Racing', pattern: /\b(horse\s+racing|cheltenham|grand\s+national|derby\s+horses?)\b/i },
]

export const LEAGUE_ALIAS_MAP = [
  { pattern: /\b(turkish|turkey|s[uü]per\s*lig|tff)\b/i, tokens: ['turkey', 'super lig', '1. lig'] },
  { pattern: /\b(epl|english\s+premier|premier\s+league)\b/i, tokens: ['england', 'premier league'] },
  { pattern: /\b(championship|efl\s+championship)\b/i, tokens: ['england', 'championship'] },
  { pattern: /\b(la\s*liga|spanish\s+league|spain)\b/i, tokens: ['spain', 'laliga', 'la liga'] },
  { pattern: /\b(serie\s*a|italian\s+league|italy)\b/i, tokens: ['italy', 'serie a'] },
  { pattern: /\b(bundesliga|german\s+league|germany)\b/i, tokens: ['germany', 'bundesliga'] },
  { pattern: /\b(ligue\s*1|french\s+league|france)\b/i, tokens: ['france', 'ligue 1'] },
  { pattern: /\b(champions\s+league|ucl)\b/i, tokens: ['champions league'] },
  { pattern: /\b(europa\s+league|uel)\b/i, tokens: ['europa league'] },
  { pattern: /\b(conference\s+league|uecl)\b/i, tokens: ['conference league'] },
  { pattern: /\b(saudi|roshn)\b/i, tokens: ['saudi'] },
  { pattern: /\b(nigeria|nigerian|npfl)\b/i, tokens: ['nigeria', 'npfl'] },
  { pattern: /\b(eredivisie|dutch|netherlands|holland)\b/i, tokens: ['netherlands', 'eredivisie'] },
  { pattern: /\b(portugal|portuguese|primeira\s*liga)\b/i, tokens: ['portugal', 'primeira'] },
  { pattern: /\b(scotland|scottish|spfl)\b/i, tokens: ['scotland'] },
  { pattern: /\b(belgium|belgian|jupiler)\b/i, tokens: ['belgium', 'pro league'] },
  { pattern: /\b(brazil|brazilian|brasileir[aã]o)\b/i, tokens: ['brazil'] },
  { pattern: /\b(mls|american\s+league)\b/i, tokens: ['usa', 'mls'] },
  { pattern: /\b(norway|norwegian|eliteserien)\b/i, tokens: ['norway', 'eliteserien'] },
  { pattern: /\b(sweden|swedish|allsvenskan)\b/i, tokens: ['sweden', 'allsvenskan'] },
  { pattern: /\b(japan|japanese|j-?league)\b/i, tokens: ['japan'] },
  { pattern: /\b(south\s+africa|psl)\b/i, tokens: ['south africa'] },
  { pattern: /\b(egypt|egyptian)\b/i, tokens: ['egypt'] },
  { pattern: /\b(morocco|moroccan|botola)\b/i, tokens: ['morocco'] },
  { pattern: /\b(ghana|ghanaian)\b/i, tokens: ['ghana'] },
  { pattern: /\b(austria|austrian)\b/i, tokens: ['austria'] },
  { pattern: /\b(switzerland|swiss)\b/i, tokens: ['switzerland'] },
  { pattern: /\b(denmark|danish|superliga)\b/i, tokens: ['denmark'] },
  { pattern: /\b(greece|greek)\b/i, tokens: ['greece'] },
  { pattern: /\b(poland|polish|ekstraklasa)\b/i, tokens: ['poland'] },
  { pattern: /\b(romania|romanian)\b/i, tokens: ['romania'] },
  { pattern: /\b(argentina|argentine)\b/i, tokens: ['argentina'] },
  { pattern: /\b(mexico|mexican|liga\s*mx)\b/i, tokens: ['mexico'] },
  { pattern: /\b(colombia|colombian)\b/i, tokens: ['colombia'] },
  { pattern: /\b(china|chinese)\b/i, tokens: ['china'] },
  { pattern: /\b(korea|korean|k-?league)\b/i, tokens: ['korea'] },
  { pattern: /\b(euroleague)\b/i, tokens: ['euroleague'] },
]

export function detectSport(text = '') {
  const raw = String(text || '').trim()
  if (!raw) {
    return {
      sport: 'football',
      sports: ['football'],
      isSupported: true,
      isFootball: true,
      label: 'Football',
      matchedTerm: null,
    }
  }

  for (const entry of UNSUPPORTED_SPORTS) {
    const m = raw.match(entry.pattern)
    if (m) {
      return {
        sport: entry.sport,
        sports: [],
        isSupported: false,
        isFootball: false,
        label: entry.label,
        matchedTerm: m[0],
        reply: `Odds Factory covers Football, Basketball, and Ice Hockey right now — ${entry.label} isn't supported yet. Send a Football, Basketball, or Ice Hockey request (like "10 odds football today" or "50 odds NBA and NHL midnight overs") and I'll build it for you.`,
      }
    }
  }

  if (/\ball\s+(?:3\s+)?sports\b|\bmulti[- ]?sport\b/i.test(raw)) {
    return {
      sport: 'all',
      sports: ['football', 'basketball', 'ice_hockey'],
      isSupported: true,
      isFootball: false,
      label: 'Football, Basketball & Ice Hockey',
      matchedTerm: 'all sports',
    }
  }

  const matched = []
  let firstTerm = null
  for (const entry of SUPPORTED_SPORT_PATTERNS) {
    const m = raw.match(entry.pattern)
    if (m) {
      matched.push(entry)
      if (!firstTerm) firstTerm = m[0]
    }
  }

  // Also treat explicit "ncaa" without another sport as basketball
  if (matched.length === 0 && /\bncaa\b/i.test(raw)) {
    matched.push(SUPPORTED_SPORT_PATTERNS[0])
    firstTerm = 'ncaa'
  }

  if (matched.length === 0) {
    return {
      sport: 'football',
      sports: ['football'],
      isSupported: true,
      isFootball: true,
      label: 'Football',
      matchedTerm: null,
    }
  }

  if (matched.length === 1) {
    return {
      sport: matched[0].sport,
      sports: [matched[0].sport],
      isSupported: true,
      isFootball: matched[0].sport === 'football',
      label: matched[0].label,
      matchedTerm: firstTerm,
    }
  }

  const sports = matched.map((m) => m.sport)
  const label = matched.map((m) => m.label).join(' + ')
  return {
    sport: sports.length === 3 ? 'all' : 'mixed',
    sports,
    isSupported: true,
    isFootball: false,
    label,
    matchedTerm: firstTerm,
  }
}

export function extractRequestedLeagues(text = '') {
  const tokens = []
  for (const entry of LEAGUE_ALIAS_MAP) {
    if (entry.pattern.test(text)) {
      for (const tok of entry.tokens) {
        if (!tokens.includes(tok)) tokens.push(tok)
      }
    }
  }
  return tokens
}

export function parseTargetOddsFromText(text = '') {
  const lower = String(text || '').toLowerCase().replace(/,/g, '')
  // Strip market line numbers so "over 2.5", "under 3.5", "1st half", "1x2", "2up", "5 games" are never read as odds
  const scrubbed = lower
    .replace(/\b(?:over|under|o|u)\s*\d+(?:\.\d+)?\b/g, ' ')
    .replace(/\b\d+\s*(?:games?|legs?|matches?|picks?|cards?|corners?|goals?|shots?)\b/g, ' ')
    .replace(/\b(?:1st|2nd|first|second)\s+half\b/g, ' ')
    .replace(/\b[12]h\b/g, ' ')
    .replace(/\b(?:[123]\s*-?\s*up|to\s+up|two\s+up)\b/g, ' ')
    .replace(/\b1\s*[*×x]\s*2\b/g, ' ')
    .replace(/\b(?:1x|x2|12)\b/g, ' ')
    .replace(/[+-]\d+(?:\.\d+)?/g, ' ')

  const kMatch = scrubbed.match(/(\d+(?:\.\d+)?)\s*k\b(?:\s*(?:odds?|x|multiplier|acca|ticket))?/)
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000)

  const stdMatch = scrubbed.match(/(\d+(?:\.\d+)?)\s*(?:odds?|x|multiplier)\b/)
  if (stdMatch) return parseFloat(stdMatch[1])

  const targetMatch = scrubbed.match(/\b(?:target|around|about|roughly|up\s+to)\s+(\d+(?:\.\d+)?)\b/)
  if (targetMatch) return parseFloat(targetMatch[1])

  const actionNumMatch = scrubbed.match(/\b(?:book|build|give(?:\s+me)?|make(?:\s+it)?|drop|generate|create|need|want|get(?:\s+me)?|send(?:\s+me)?)\s+(?:me\s+)?(\d+(?:\.\d+)?)\b/)
  if (actionNumMatch) return parseFloat(actionNumMatch[1])

  if (/\b(?:two|2)\s*thousand\b/.test(scrubbed)) return 2000
  if (/\b(?:one|1)\s*thousand\b/.test(scrubbed)) return 1000
  if (/\bfive\s*hundred\b/.test(scrubbed)) return 500
  return null
}

const BOTH_TEAMS_CARD_RE =
  /\bboth\s+teams?\s+(?:to\s+)?(?:rec[ei]{1,2}ve|get|have|pick\s+up|see|be\s+shown|collect)\s+(?:a\s+|at\s+least\s+(?:a\s+|1\s+|one\s+)?)?(?:yellow\s+|red\s+)?cards?\b|\bboth\s+teams?\s+(?:card|cards|booked|booking|bookings)\b/i

const EXCLUSION_RULES = [
  { pattern: /\b(?:asian\s+handicaps?|handicaps?|hcp|ah)\b/i, markets: ['handicap'], groups: [] },
  { pattern: /\b(?:1st\s+half|first\s+half|half\s*time|halftime|1h|ht)\b/i, markets: [], groups: ['first_half'] },
  { pattern: /\b(?:2nd\s+half|second\s+half|2h)\b/i, markets: [], groups: ['second_half'] },
  { pattern: /\b(?:halves|half\s+markets?)\b/i, markets: ['halves'], groups: ['first_half', 'second_half'] },
  { pattern: /\b(?:corners?)\b/i, markets: ['corners'], groups: [] },
  { pattern: /\b(?:cards?|bookings?)\b/i, markets: ['cards'], groups: [] },
  { pattern: /\b(?:shots?|sot)\b/i, markets: ['shots'], groups: [] },
  { pattern: /\b(?:gg|ng|btts|both\s+teams?(?:\s+to\s+score)?)\b/i, markets: ['btts'], groups: [] },
  { pattern: /\b(?:double\s+chance|dc)\b/i, markets: ['double_chance'], groups: [] },
  { pattern: /\b(?:1x2|straight\s+wins?|match\s+results?)\b/i, markets: ['match_result'], groups: [] },
  { pattern: /\b(?:over\/?under|overs?|unders?|goals?)\b/i, markets: ['goals'], groups: [] },
  { pattern: /\b(?:dnb|draw\s+no\s+bet)\b/i, markets: ['dnb'], groups: [] },
  { pattern: /\b(?:1up|2up|3up|to\s+up|draw\s*save|never\s+down|early\s+payout)\b/i, markets: ['early_payout'], groups: [] },
  { pattern: /\b(?:combos?|combinations?)\b/i, markets: ['combos'], groups: [] },
  { pattern: /\b(?:clean\s+sheets?)\b/i, markets: ['clean_sheet'], groups: [] },
  { pattern: /\b(?:team\s+goals?|team\s+totals?)\b/i, markets: ['team_goals'], groups: [] },
]

/**
 * Extracts explicit market exclusions ("no handicap", "without 1st half", "exclude corners",
 * "avoid cards", "don't add 1x2") and strips those phrases so positive market detection
 * never misreads them as requested markets.
 */
export function parseExcludedMarketsFromText(raw = '') {
  let cleanedText = String(raw || '')
    .toLowerCase()
    .replace(/1\s*[*×x]\s*2/g, '1x2')
  const excludedMarkets = []
  const excludedBalanceGroups = []
  const addUnique = (arr, val) => { if (!arr.includes(val)) arr.push(val) }

  // Match negation clause ONLY within the same line (never cross newlines!),
  // never treat leading conversational "No, ..." or trailing outcome "2UP No" as a market exclusion.
  const negRe = /\b(?:no|without|exclude|excluding|avoid|skip|minus|don'?t\s+(?:add|include|use|put))([ \t]+)(?:any[ \t]+)?([a-z0-9/ \t]{2,42}?)(?=[ \t]*(?:,|;|\.|\n|and[ \t]+(?:no|without|exclude|avoid)|without\b|\bno\b|\bwith\b|\bfor\b|\btoday\b|\btomorrow\b|\bweekend\b|\b\d+[ \t]*(?:odds?|x|games?|legs?)|$))/gi

  cleanedText = cleanedText.replace(negRe, (full, _sp, phrase, offset, wholeStr) => {
    const p = String(phrase || '').trim()
    // Preserve valid non-exclusion phrases like "draw no bet", "home no bet", "away no bet", and "no gg" (NG slang)
    if (/^bet\b/i.test(p)) return full
    if (/^\bno\b/i.test(full) && /^gg\b/i.test(p)) return full
    // Preserve outcome-polarity "No" after Yes/No markets (e.g. "home team 2up no", "2UP. No", "clean sheet no")
    const before = wholeStr.slice(Math.max(0, offset - 32), offset)
    if (/(?:1\s*-?\s*up|2\s*-?\s*up|3\s*-?\s*up|to\s+up|two\s+up|clean\s+sheet|win\s+to\s+nil|in\s+a\s+row|both\s+halves|sending\s+off|btts|gg|penalty|any\s+team\s+over)\s*[.,:;\-–]?\s*$/i.test(before)) {
      return full
    }
    // Preserve conversational disagreement at sentence start: "no, the option is...", "no I want..."
    if (/^\bno\b/i.test(full) && /^(?:the\s+option|i\s+want|i\s+mean|it'?s|its|that'?s|eg\b|e\.g\b|depends\b|not\s+that|actually\b)/i.test(p)) {
      return full
    }
    let matchedAny = false
    for (const rule of EXCLUSION_RULES) {
      if (rule.pattern.test(p)) {
        matchedAny = true
        for (const m of rule.markets) addUnique(excludedMarkets, m)
        for (const g of rule.groups) addUnique(excludedBalanceGroups, g)
      }
    }
    return matchedAny ? ' ' : full
  })

  cleanedText = cleanedText.replace(/\s+/g, ' ').trim()
  return { excludedMarkets, excludedBalanceGroups, cleanedText }
}

export function extractRequestedMarkets(text = '') {
  const rawLower = String(text || '').toLowerCase()
  const { excludedMarkets, excludedBalanceGroups, cleanedText } = parseExcludedMarketsFromText(text)
  const normalized = cleanedText
    .replace(/1\s*[*×x]\s*2/g, '1x2')
    .replace(/\bover\s+goals\b/g, 'goals over')

  // Dynamic team side selector: underdog vs favorite vs home vs away vs any
  let teamSideRule = null
  if (/\b(underdog|under\s*dog|outsider|weaker\s+(?:team|side)|smaller\s+(?:team|side)|non[\s-]*favou?rite)\b/i.test(rawLower)) {
    teamSideRule = 'underdog'
  } else if (/\b(favou?rite|stronger\s+(?:team|side)|bigger\s+(?:team|side))\b/i.test(rawLower)) {
    teamSideRule = 'favorite'
  } else if (/\bany\s+team\b/i.test(rawLower)) {
    teamSideRule = 'any'
  } else if (/\bhome\s+team\b/i.test(rawLower) && !/\baway\s+team\b/i.test(rawLower)) {
    teamSideRule = 'home'
  } else if (/\baway\s+team\b/i.test(rawLower) && !/\bhome\s+team\b/i.test(rawLower)) {
    teamSideRule = 'away'
  }

  // Explicit Yes / No outcome polarity for 2-way Yes/No markets (e.g. "2UP No", "Home Team 2UP No", "Clean Sheet No", "Goals in a Row No")
  let outcomePolarity = null
  const yesNoMarketAfterNoRe =
    /(?:1\s*-?\s*up|2\s*-?\s*up|3\s*-?\s*up|to\s+up|two\s+up|clean\s+sheet|win\s+to\s+nil|in\s+a\s+row|both\s+halves|sending\s+off|btts|gg|penalty\s+awarded|any\s+team\s+over(?:\s*\d+(?:\.\d+)?)?)\s*[.,:;\-–(]*\s*no\b/i
  const yesNoMarketAfterYesRe =
    /(?:1\s*-?\s*up|2\s*-?\s*up|3\s*-?\s*up|to\s+up|two\s+up|clean\s+sheet|win\s+to\s+nil|in\s+a\s+row|both\s+halves|sending\s+off|btts|gg|penalty\s+awarded|any\s+team\s+over(?:\s*\d+(?:\.\d+)?)?)\s*[.,:;\-–(]*\s*yes\b/i
  if (yesNoMarketAfterNoRe.test(rawLower) || /\bng\b|\bno\s+gg\b|\bone\s+side\s+score\b/.test(normalized)) {
    outcomePolarity = 'no'
  } else if (yesNoMarketAfterYesRe.test(rawLower) || /\bboth\s+(?:teams|sides)\s+score\b/.test(normalized)) {
    outcomePolarity = 'yes'
  }

  const markets = []
  const addMarket = (m) => {
    if (!markets.includes(m)) markets.push(m)
  }
  let exactMarketPhrase = ''
  const strictMarketIds = []

  const isBothTeamsCard = BOTH_TEAMS_CARD_RE.test(normalized)
  const isCards = isBothTeamsCard || /\b(card|cards|booking|bookings|yellow\s+card|red\s+card)\b/.test(normalized)
  const isHighestScoringHalf = /\bhighest\s+scoring\s+half\b/.test(normalized)
  const isGoalBothHalves = /\bgoals?\s+in\s+both\s+halves\b/.test(normalized)
  const isBttsBothHalves = /\b(btts|gg|both\s+teams?\s+to\s+score)\s+in\s+both\s+halves\b/.test(normalized)
  const isNoDrawBtts = /\bno\s+draw\s*(?:&|and)\s*(?:btts|gg)\b/.test(normalized)
  const isAnyTeamOver15 = /\bany\s+team\s+(?:over\s*[12]\.?5|to\s+score\s+2\+|2\+\s+goals?)\b/.test(normalized)
  const isGoalsInARow = /\b(?:2\+|3\+|[23])\s+goals?\s+in\s+a\s+row\b|\bgoals?\s+in\s+a\s+row\b/.test(normalized)
  const isPenaltyAwarded = /\bpenalty\s+(?:awarded|to\s+be\s+awarded|in\s+(?:the\s+)?match)\b/.test(normalized)
  const isGoalkeeperSave = /\b(?:goalkeeper|keeper)\s+saves?\b/.test(normalized)
  const isGoalRush = /\bgoal\s*rush\b/.test(normalized)
  const isWinEitherHalfSlang = /\b(?:weh|win\s+either\s+half)\b/.test(normalized)
  const isScoreBothHalvesSlang = /\b(?:sbh|score\s+both\s+halves)\b/.test(normalized)
  const isFhgSlang = /\b(?:fhg|1h\s+ov\s*0\.?5|ht\s+over\s*0\.?5|first\s+half\s+goal|1st\s+half\s+goal)\b/.test(normalized)
  const isShgSlang = /\b(?:shg|2h\s+ov\s*0\.?5|second\s+half\s+goal|2nd\s+half\s+goal)\b/.test(normalized)
  const isEarlyPayoutContext =
    isGoalRush ||
    /\b(?:any\s+team\s+(?:[123]\s*-?\s*up|to\s+up|two\s+up|leads?\s+by\s+[123])|home\s+(?:team\s+)?[123]\s*-?\s*up|away\s+(?:team\s+)?[123]\s*-?\s*up|underdog\s+(?:team\s+)?[123]\s*-?\s*up|favou?rite\s+(?:team\s+)?[123]\s*-?\s*up|1\s*-?\s*up|2\s*-?\s*up|3\s*-?\s*up|draw\s*save|never\s+down|early\s+payout|early\s*goals?)\b/.test(normalized)
  const isHalfContext = !isGoalBothHalves && !isBttsBothHalves && (isHighestScoringHalf || isWinEitherHalfSlang || isScoreBothHalvesSlang || isFhgSlang || isShgSlang || /\b(1st\s+half|first\s+half|2nd\s+half|second\s+half|half\s*time|halftime|1h|2h|halves)\b/.test(normalized))
  const isTeamGoalContext = !isAnyTeamOver15 && !isEarlyPayoutContext && /\b(team\s+goals?|team\s+totals?|team\s+(?:overs?|unders?)|individual\s+(?:overs?|unders?|totals?)|home\s+team\s+(?:goals?|overs?|unders?)|away\s+team\s+(?:goals?|overs?|unders?)|home\s+(?:over|under)\s+\d|away\s+(?:over|under)\s+\d)\b/.test(normalized)
  const isCornerContext = normalized.includes('corner')
  const isShotContext = /\b(shot|shots|sot|shots\s+on\s+target)\b/.test(normalized)
  const isOrComboContext =
    /\b(home|draw|away|gg|btts)\b[^,.]*\bor\b[^,.]*\b(gg|btts|over\s*2\.5|under\s*2\.5|any\s*clean\s*sheet|clean\s*sheet)\b/.test(normalized) ||
    /\bany\s+(?:team\s+)?clean\s+sheet\b/.test(normalized)
  const isComboContext =
    isOrComboContext ||
    isNoDrawBtts ||
    /\b(combo|combos|1x2\s*&\s*|dc\s*&\s*|double\s+chance\s*&\s*|win\s*&\s*over|win\s*&\s*gg|btts\s*&\s*over|gg\s*&\s*over|and\s+over\s+\d|clean\s+sheet|win\s+to\s+nil)\b/.test(normalized)

  if (isCards) {
    addMarket('cards')
    strictMarketIds.push('136', '137', '138', '800063', '800064', '800065', '900304', '900305', '900306', '900307')
    if (isBothTeamsCard) {
      exactMarketPhrase = 'Both Teams to Receive a Card'
    }
  }

  const strippedForGameTotals = normalized
    .replace(/\b(?:individual|team|home\s+team|away\s+team|any\s+team)\s+(?:overs?|unders?|totals?|goals?)\b/g, ' ')
    .replace(/\b(?:home|away)\s+(?:over|under)\s+\d+(?:\.\d+)?\b/g, ' ')

  if (!isHalfContext && !isCornerContext && !isCards && !isShotContext && !isComboContext && !isAnyTeamOver15 && !isGoalsInARow && !isEarlyPayoutContext && !isGoalBothHalves && !isBttsBothHalves) {
    if (!isTeamGoalContext && (normalized.includes('over 1.5') || /\bo1\.?5\b|\bov\s*1\.?5\b|\b2\+\s+goals?\b|\bat\s+least\s+(?:2|two)\s+goals?\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Over 1.5'
    } else if (!isTeamGoalContext && (normalized.includes('over 2.5') || /\bo2\.?5\b|\bov\s*2\.?5\b|\b3\+\s+goals?\b|\bat\s+least\s+(?:3|three)\s+goals?\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Over 2.5'
    } else if (!isTeamGoalContext && (normalized.includes('over 0.5') || /\bo0\.?5\b|\bov\s*0\.?5\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Over 0.5'
    } else if (!isTeamGoalContext && (normalized.includes('over 3.5') || /\bo3\.?5\b|\bov\s*3\.?5\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Over 3.5'
    } else if (!isTeamGoalContext && (normalized.includes('under 2.5') || /\bu2\.?5\b|\bun\s*2\.?5\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Under 2.5'
    } else if (!isTeamGoalContext && (normalized.includes('under 3.5') || /\bu3\.?5\b|\bun\s*3\.?5\b|\bbelow\s+3\.?5\b|\bmax\s+3\s+goals?\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Under 3.5'
    } else if (!isTeamGoalContext && (normalized.includes('under 4.5') || /\bu4\.?5\b|\bun\s*4\.?5\b/.test(normalized))) {
      addMarket('goals')
      if (!exactMarketPhrase) exactMarketPhrase = 'Under 4.5'
    } else if (/\b(overs?|unders?|o\/u|totals?|points?\s+(?:over|under)|goals?)\b/.test(strippedForGameTotals) && !/\b(multigoal|goal\s+streak|both\s+teams?\s+to\s+score|goal\s*goal)\b/.test(strippedForGameTotals)) {
      addMarket('goals')
    }
  }

  if (isHalfContext && !isCornerContext) {
    addMarket('halves')
    if (isHighestScoringHalf) {
      strictMarketIds.push('52', '53', '54')
      exactMarketPhrase = 'Highest Scoring Half'
    } else if (isWinEitherHalfSlang) {
      strictMarketIds.push('50', '51')
      exactMarketPhrase = 'Win Either Half'
    } else if (isScoreBothHalvesSlang) {
      strictMarketIds.push('56', '57')
      exactMarketPhrase = 'Score Both Halves'
    } else if (isFhgSlang) {
      strictMarketIds.push('68')
      exactMarketPhrase = '1st Half Over 0.5'
    } else if (isShgSlang) {
      strictMarketIds.push('90')
      exactMarketPhrase = '2nd Half Over 0.5'
    } else if (normalized.includes('1h 1x2') || normalized.includes('1st half 1x2') || normalized.includes('first half 1x2')) {
      strictMarketIds.push('60')
    } else if (normalized.includes('2h 1x2') || normalized.includes('2nd half 1x2') || normalized.includes('second half 1x2')) {
      strictMarketIds.push('83')
    } else if (/\b(1st\s+half|first\s+half|1h)\b/.test(normalized) && /\b(over|under)\b/.test(normalized)) {
      strictMarketIds.push('68')
    } else if (/\b(2nd\s+half|second\s+half|2h)\b/.test(normalized) && /\b(over|under)\b/.test(normalized)) {
      strictMarketIds.push('90')
    } else {
      strictMarketIds.push('52', '60', '63', '68', '75', '83', '85', '90')
    }
  }
  const dcCheckText = normalized.replace(/\b\d+(?:\.\d+)?\s*(?:odds?|x|games?|legs?|matches?|picks?)\b/g, ' ')
  if (!isComboContext && !isEarlyPayoutContext && (dcCheckText.includes('double chance') || /\b(1x|x2|12|dc|home or draw|draw or away|away or draw|home or away|no draw|anybody win|either team to win|either side win)\b/.test(dcCheckText))) {
    addMarket('double_chance')
    strictMarketIds.push('10')
    if (/\b(home or away|12|no draw|anybody win|either team to win|either side win)\b/.test(dcCheckText)) {
      exactMarketPhrase = 'Home or Away'
    } else if (/\b(home or draw|1x)\b/.test(dcCheckText)) {
      exactMarketPhrase = 'Home or Draw'
    } else if (/\b(draw or away|away or draw|x2)\b/.test(dcCheckText)) {
      exactMarketPhrase = 'Draw or Away'
    }
  }
  if (
    !isComboContext &&
    !isEarlyPayoutContext &&
    ((normalized.includes('1x2') && !normalized.includes('1h 1x2') && !normalized.includes('2h 1x2') && !normalized.includes('1up') && !normalized.includes('2up')) ||
    /\b(straight win|win straight|home straight|away straight|home win|away win|match result|full time result|win only|direct win|moneyline|\bml\b|winners?)\b/.test(normalized) ||
    (/\bcarry\b/.test(normalized) && /\b(\d+|odds?|team|home|away)\b/.test(normalized)))
  ) {
    addMarket('match_result')
    strictMarketIds.push('1', '219', '406')
  }
  if (isEarlyPayoutContext) {
    addMarket('early_payout')
    const hasHome2up = /\bhome\s+(?:team\s+)?(?:2\s*-?\s*up|to\s+up)\b/.test(normalized)
    const hasAway2up = /\baway\s+(?:team\s+)?(?:2\s*-?\s*up|to\s+up)\b/.test(normalized)
    const hasHome1up = /\bhome\s+(?:team\s+)?1\s*-?\s*up\b/.test(normalized)
    const hasAway1up = /\baway\s+(?:team\s+)?1\s*-?\s*up\b/.test(normalized)
    const hasHome3up = /\bhome\s+(?:team\s+)?3\s*-?\s*up\b/.test(normalized)
    const hasAway3up = /\baway\s+(?:team\s+)?3\s*-?\s*up\b/.test(normalized)
    const wantsTeamSide = teamSideRule === 'underdog' || teamSideRule === 'favorite' || Boolean(outcomePolarity)

    if (isGoalRush) {
      strictMarketIds.push('61180', '61181', '61182')
      exactMarketPhrase = 'GoalRush'
    } else if (/\bany\s+team\s+(?:2\s*-?\s*up|to\s+up|two\s+up|leads?\s+by\s+2)\b/.test(normalized)) {
      strictMarketIds.push('60301')
      exactMarketPhrase = outcomePolarity === 'no' ? 'Any Team 2UP No' : 'Any Team 2UP'
    } else if (/\bany\s+team\s+(?:1\s*-?\s*up|leads?\s+by\s+1)\b/.test(normalized)) {
      strictMarketIds.push('60300')
      exactMarketPhrase = outcomePolarity === 'no' ? 'Any Team 1UP No' : 'Any Team 1UP'
    } else if (/\bany\s+team\s+(?:3\s*-?\s*up|leads?\s+by\s+3)\b/.test(normalized)) {
      strictMarketIds.push('60302')
      exactMarketPhrase = outcomePolarity === 'no' ? 'Any Team 3UP No' : 'Any Team 3UP'
    } else if ((hasHome2up && hasAway2up) || ((teamSideRule === 'underdog' || teamSideRule === 'favorite') && /\b(?:2\s*-?\s*up|to\s+up|two\s+up)\b/.test(normalized))) {
      strictMarketIds.push('60304', '60307')
      exactMarketPhrase = `${teamSideRule === 'underdog' ? 'Underdog' : teamSideRule === 'favorite' ? 'Favorite' : 'Team'} 2UP${outcomePolarity ? ` ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : ''}`
    } else if ((hasHome1up && hasAway1up) || ((teamSideRule === 'underdog' || teamSideRule === 'favorite') && /\b1\s*-?\s*up\b/.test(normalized))) {
      strictMarketIds.push('60303', '60306')
      exactMarketPhrase = `${teamSideRule === 'underdog' ? 'Underdog' : teamSideRule === 'favorite' ? 'Favorite' : 'Team'} 1UP${outcomePolarity ? ` ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : ''}`
    } else if ((hasHome3up && hasAway3up) || ((teamSideRule === 'underdog' || teamSideRule === 'favorite') && /\b3\s*-?\s*up\b/.test(normalized))) {
      strictMarketIds.push('60305', '60308')
      exactMarketPhrase = `${teamSideRule === 'underdog' ? 'Underdog' : teamSideRule === 'favorite' ? 'Favorite' : 'Team'} 3UP${outcomePolarity ? ` ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : ''}`
    } else if (hasHome2up) {
      strictMarketIds.push(...(wantsTeamSide ? ['60304'] : ['60304', '60100']))
      exactMarketPhrase = outcomePolarity ? `Home Team 2UP ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : 'Home Team 2UP'
    } else if (hasAway2up) {
      strictMarketIds.push(...(wantsTeamSide ? ['60307'] : ['60307', '60100']))
      exactMarketPhrase = outcomePolarity ? `Away Team 2UP ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : 'Away Team 2UP'
    } else if (hasHome1up) {
      strictMarketIds.push('60303')
      exactMarketPhrase = outcomePolarity ? `Home Team 1UP ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : 'Home Team 1UP'
    } else if (hasAway1up) {
      strictMarketIds.push('60306')
      exactMarketPhrase = outcomePolarity ? `Away Team 1UP ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : 'Away Team 1UP'
    } else if (hasHome3up) {
      strictMarketIds.push('60305')
      exactMarketPhrase = outcomePolarity ? `Home Team 3UP ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : 'Home Team 3UP'
    } else if (hasAway3up) {
      strictMarketIds.push('60308')
      exactMarketPhrase = outcomePolarity ? `Away Team 3UP ${outcomePolarity === 'no' ? 'No' : 'Yes'}` : 'Away Team 3UP'
    } else if (/\bdraw\s*save\b/.test(normalized)) {
      strictMarketIds.push('60101')
      exactMarketPhrase = 'DrawSave'
    } else if (/\bnever\s+down\b/.test(normalized)) {
      strictMarketIds.push('60210')
      exactMarketPhrase = 'Never Down'
    } else if (/\bearly\s*goals?\b/.test(normalized)) {
      strictMarketIds.push('60180', '60181', '60182')
      exactMarketPhrase = 'EarlyGoals'
    } else if (/\b(?:dc|double\s+chance)\s*1\s*-?\s*up\b/.test(normalized)) {
      strictMarketIds.push('60110')
    } else if (/\b1\s*-?\s*up\b/.test(normalized)) {
      strictMarketIds.push(...(outcomePolarity ? ['60300', '60303', '60306'] : ['60200', '60110', '60300', '60303', '60306']))
    } else if (/\b(?:2\s*-?\s*up|to\s+up|two\s+up)\b/.test(normalized)) {
      strictMarketIds.push(...(outcomePolarity ? ['60301', '60304', '60307'] : ['60100', '60301', '60304', '60307']))
    } else if (/\b3\s*-?\s*up\b/.test(normalized)) {
      strictMarketIds.push('60302', '60305', '60308')
    } else {
      strictMarketIds.push('60100', '60101', '60110', '60200', '60210', '60301', '60304', '60307')
    }
  }
  if (isCornerContext) {
    addMarket('corners')
    if (/\b(1st half|first half|1h)\b/.test(normalized)) {
      strictMarketIds.push('177', '900302', '900303')
    } else if (/\bcorners?\s*1x2\b/.test(normalized)) {
      strictMarketIds.push('162')
    } else if (/\bcorner\s+handicap\b/.test(normalized)) {
      strictMarketIds.push('165')
    } else {
      strictMarketIds.push('162', '165', '166', '177', '900300', '900301', '900302', '900303')
    }
  }
  if (
    !isBothTeamsCard &&
    !isComboContext &&
    !isBttsBothHalves &&
    /\b(btts|gg|ng|both\s+teams?\s+to\s+score|goal\s*goal)\b/.test(normalized)
  ) {
    addMarket('btts')
    strictMarketIds.push('29', '30')
  }
  if (/\b(dnb|draw\s+no\s+bet|draw\s+refund|draw\s+cancel)\b/.test(normalized)) {
    addMarket('dnb')
    strictMarketIds.push('11')
  }
  if (!isCornerContext && /\b(handicaps?|asian\s+handicaps?|hcp|spreads?)\b/.test(normalized)) {
    addMarket('handicap')
    strictMarketIds.push('14', '16', '223')
  }
  if (isShotContext) {
    addMarket('shots')
    strictMarketIds.push('900393', '900394', '900546', '900547', '900552', '900553')
  }
  if (isComboContext) {
    addMarket('combos')
    if (isNoDrawBtts) {
      strictMarketIds.push('900041')
      exactMarketPhrase = 'No Draw & BTTS'
    } else if (isOrComboContext) {
      if (normalized.includes('clean sheet')) {
        if (/\bhome\b/.test(normalized) && !/\bdraw\b|\baway\b/.test(normalized)) strictMarketIds.push('863')
        else if (/\bdraw\b/.test(normalized) && !/\bhome\b|\baway\b/.test(normalized)) strictMarketIds.push('864')
        else if (/\baway\b/.test(normalized) && !/\bhome\b|\bdraw\b/.test(normalized)) strictMarketIds.push('865')
        else strictMarketIds.push('863', '864', '865', '31', '32')
      } else if ((/\bgg\b|\bbtts\b/.test(normalized)) && normalized.includes('over')) {
        strictMarketIds.push('800833')
      } else if (/\bgg\b|\bbtts\b/.test(normalized)) {
        if (/\bhome\b/.test(normalized) && !/\bdraw\b|\baway\b/.test(normalized)) strictMarketIds.push('860')
        else if (/\bdraw\b/.test(normalized) && !/\bhome\b|\baway\b/.test(normalized)) strictMarketIds.push('861')
        else if (/\baway\b/.test(normalized) && !/\bhome\b|\bdraw\b/.test(normalized)) strictMarketIds.push('862')
        else strictMarketIds.push('860', '861', '862')
      } else if (normalized.includes('under')) {
        if (/\bhome\b/.test(normalized) && !/\bdraw\b|\baway\b/.test(normalized)) strictMarketIds.push('855')
        else if (/\bdraw\b/.test(normalized) && !/\bhome\b|\baway\b/.test(normalized)) strictMarketIds.push('857')
        else if (/\baway\b/.test(normalized) && !/\bhome\b|\bdraw\b/.test(normalized)) strictMarketIds.push('859')
        else strictMarketIds.push('855', '857', '859')
      } else if (normalized.includes('over')) {
        if (/\bhome\b/.test(normalized) && !/\bdraw\b|\baway\b/.test(normalized)) strictMarketIds.push('854')
        else if (/\bdraw\b/.test(normalized) && !/\bhome\b|\baway\b/.test(normalized)) strictMarketIds.push('856')
        else if (/\baway\b/.test(normalized) && !/\bhome\b|\bdraw\b/.test(normalized)) strictMarketIds.push('858')
        else strictMarketIds.push('854', '856', '858')
      }
    } else if (normalized.includes('clean sheet')) {
      strictMarketIds.push('31', '32', '863', '864', '865')
    } else if (normalized.includes('win to nil')) {
      strictMarketIds.push('33', '34', '900036', '900037', '900038', '900052')
    }
  }
  if (isTeamGoalContext) {
    addMarket('team_goals')
    strictMarketIds.push('19', '20', '69', '70', '91', '92', '227', '228')
  }
  if (isAnyTeamOver15) {
    addMarket('specials')
    strictMarketIds.push('60045')
    exactMarketPhrase = 'Any Team Over 1.5'
  } else if (isGoalsInARow) {
    addMarket('specials')
    strictMarketIds.push('60010', '60011', '60012', '60020', '60021', '60022')
    exactMarketPhrase = 'Goals in a Row'
  } else if (isGoalBothHalves) {
    addMarket('specials')
    strictMarketIds.push('900984')
    exactMarketPhrase = 'Goal in Both Halves'
  } else if (isBttsBothHalves) {
    addMarket('specials')
    strictMarketIds.push('900027')
    exactMarketPhrase = 'BTTS in Both Halves'
  } else if (isPenaltyAwarded) {
    addMarket('specials')
    strictMarketIds.push('900987')
    exactMarketPhrase = 'Penalty Awarded'
  } else if (isGoalkeeperSave) {
    addMarket('specials')
    strictMarketIds.push('800829')
    exactMarketPhrase = 'Goalkeeper Save'
  } else if (!isComboContext && /\b(specials?|goal\s+streak|in\s+a\s+row|correct\s+score|winning\s+margin|multigoals?|odd\/?even|both\s+halves|ht\/?ft)\b/.test(normalized)) {
    addMarket('specials')
    if (/\bwinning\s+margin\b/.test(normalized)) strictMarketIds.push('15')
  }

  const openEndedMixed = /\b(etc|options|market options|mixed|variety|others|or more|and more|any safe|combine)\b/.test(normalized)
  const explicitStrict = /\bonly\b|\bjust\b|\bstrict(?:ly)?\b|\bdon'?t\s+add\b|\bdon'?t\s+change\s+(?:the\s+)?(?:market|options?)\b|\bkeep\s+(?:the\s+)?(?:same\s+)?(?:market|options?)\b|\bnothing else\b/.test(normalized)

  const strictMarketsOnly =
    markets.length > 0 && (explicitStrict || (markets.length === 1 && !openEndedMixed))

  // Conflict guard: never exclude a market family that the user explicitly requested
  const requestedSet = new Set(markets.map((m) => String(m).toLowerCase()))
  const cleanExcludedMarkets = excludedMarkets.filter((m) => !requestedSet.has(String(m).toLowerCase()))

  return {
    markets: markets.length > 0 ? markets : ['ALL'],
    exactMarketPhrase: markets.length === 1 ? exactMarketPhrase : '',
    strictMarketIds: strictMarketsOnly && markets.length === 1 ? [...new Set(strictMarketIds)] : [],
    strictMarketsOnly,
    excludedMarkets: cleanExcludedMarkets,
    excludedBalanceGroups,
    teamSideRule,
    outcomePolarity,
  }
}

const NON_TEAM_TOKENS = new Set([
  'i', 'me', 'my', 'mine', 'we', 'us', 'our', 'you', 'your', 'they', 'them', 'it', 'this', 'that', 'these', 'those',
  'a', 'an', 'the', 'to', 'of', 'for', 'with', 'without', 'from', 'in', 'on', 'at', 'by', 'and', 'or', 'but', 'if', 'as',
  'need', 'want', 'give', 'build', 'book', 'make', 'create', 'generate', 'find', 'get', 'send', 'drop', 'show', 'tell',
  'please', 'pls', 'plz', 'kindly', 'can', 'could', 'would', 'should', 'will', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'be',
  'how', 'why', 'what', 'when', 'where', 'which', 'who',
  'both', 'team', 'teams', 'receive', 'recieve', 'receve', 'recive', 'score', 'scored', 'card', 'cards', 'booking', 'bookings',
  'odd', 'odds', 'acca', 'ticket', 'slip', 'code', 'game', 'games', 'match', 'matches', 'leg', 'legs', 'pick', 'picks',
  'market', 'markets', 'option', 'options', 'safe', 'sure', 'risky', 'conservative', 'rollover', 'banker', 'today', 'tomorrow', 'weekend',
  'remove', 'delete', 'swap', 'replace', 'change', 'switch', 'convert', 'edit', 'modify', 'update', 'adjust', 'keep', 'only', 'just',
  'over', 'under', 'goals', 'goal', 'corners', 'corner', 'btts', 'gg', 'ng', 'dnb', 'handicap', 'double', 'chance', 'draw', 'win', 'home', 'away',
  'half', 'first', 'second', 'full', 'time', 'bet', 'bets', 'betting', 'football', 'soccer', 'basketball', 'tennis', 'nba', 'nfl',
  'no', 'not', 'non', 'none', 'nothing', 'yes', 'any', 'anybody', 'anyone', 'either', 'neither', 'all', 'every', 'never', 'zero',
  'smart', 'punter', 'punters', 'sleep', 'goodnight', 'night', 'midnight', 'hockey', 'ice', 'hoops', 'baskets', 'puck',
  'underdog', 'favorite', 'favourite', 'streak', 'straight',
])

const SENTENCE_REQUEST_RE =
  /\b(i\s+(?:need|want|would\s+like)|give\s+me|build\s+(?:me|a)|book\s+(?:me|a|\d)|can\s+you|could\s+you|please\s+(?:give|build|book|make|send|remove|swap|change)|both\s+teams?\s+to\b|how\s+(?:many|much|do|to)|why\s+(?:is|are|did)|what\s+(?:is|are))\b/i

export function isLikelyTeamName(raw = '') {
  const cleaned = String(raw || '')
    .replace(/^\d+[.)]\s*/, '')
    .replace(/[?!.,:;()[\]"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned || cleaned.length < 2 || cleaned.length > 36) return false
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) return false
  if (SENTENCE_REQUEST_RE.test(cleaned)) return false

  const words = cleaned.split(' ').filter(Boolean)
  if (words.length === 0 || words.length > 4) return false

  const lowerWords = words.map((w) => w.toLowerCase())
  // Reject if every word is a stop-word / market word / pronoun / verb
  const meaningful = lowerWords.filter((w) => !NON_TEAM_TOKENS.has(w) && !/^\d+(?:\.\d+)?$/.test(w))
  if (meaningful.length === 0) return false

  // Reject if the first word is a pronoun or request/command verb
  if (['i', 'me', 'my', 'we', 'you', 'please', 'pls', 'can', 'could', 'give', 'need', 'want', 'build', 'book', 'make', 'both', 'remove', 'swap', 'replace', 'change', 'switch', 'delete', 'drop', 'keep', 'edit', 'why', 'what', 'how', 'when', 'where', 'no', 'not', 'any', 'anybody', 'either', 'neither', 'never', 'zero', 'smart'].includes(lowerWords[0])) {
    return false
  }

  // Reject if more than half the words are non-team stop words (typical of a sentence clause)
  if (words.length >= 3 && meaningful.length < Math.ceil(words.length / 2)) {
    return false
  }

  return true
}

const EXPLICIT_LEG_MARKET_RE =
  /\b(over\s*\d+(?:\.\d+)?|under\s*\d+(?:\.\d+)?|o\d\.?5|u\d\.?5|1x2|1x|x2|12|gg|ng|btts|dnb|draw\s+no\s+bet|1up|2up|corners?|cards?|bookings?|handicap|home\s+win|away\s+win|straight\s+win|double\s+chance|home\s+or\s+draw|draw\s+or\s+away|home\s+or\s+away|win|draw)\b/i

export function extractPastedSlipLegs(text = '') {
  const raw = String(text || '').trim()
  if (!raw) return []

  // If the entire message is a natural-language build/QA request without explicit "TeamA vs TeamB", never parse as pasted slip
  const hasVs = /\bvs\.?\b/i.test(raw)
  if (!hasVs && SENTENCE_REQUEST_RE.test(raw)) return []
  if (!hasVs && parseTargetOddsFromText(raw) !== null) return []
  if (/^(why|what|how|explain|can\s+you|is\s+there|do\s+you|are\s+you)\b/i.test(raw)) return []

  const rawLines = raw
    .split(/[\n,;]+/)
    .map((s) => s.replace(/^\s*[-*•]?\s*\d*[.)]?\s*/, '').trim())
    .filter((s) => s.length >= 4)

  const legs = []
  for (const line of rawLines) {
    if (SENTENCE_REQUEST_RE.test(line)) continue

    // Pattern 1: "Home Team vs Away Team [optional market]"
    const vsMatch = line.match(/^(.+?)\s+(?:vs\.?|v\.?)\s+(.+)$/i)
    if (vsMatch) {
      const homePart = vsMatch[1].trim()
      const rightSide = vsMatch[2].trim()
      // Split away team from trailing market phrase if present
      const mIdx = rightSide.search(
        /\s+(?:[-–—:]\s*)?(?:over\s*\d|under\s*\d|o\d\.?5|u\d\.?5|1x2|1x|x2|12|gg\b|ng\b|btts\b|dnb\b|draw\s+no\s+bet|1up|2up|corners?|cards?|bookings?|handicap|home\s+win|away\s+win|straight\s+win|double\s+chance|home\s+or\s+draw|draw\s+or\s+away|home\s+or\s+away|win\b|draw\b)/i
      )
      const awayPart = (mIdx > 0 ? rightSide.slice(0, mIdx) : rightSide).replace(/[-–—:]+$/, '').trim()
      const marketPart = mIdx > 0 ? rightSide.slice(mIdx).replace(/^[\s\-–—:]+/, '').trim() : line

      if (isLikelyTeamName(homePart) && isLikelyTeamName(awayPart)) {
        legs.push({ homeTeam: homePart, awayTeam: awayPart, wantedMarket: marketPart || line })
      }
      continue
    }

    // Pattern 2: "Team Name <explicit market>" (e.g. "Arsenal Over 1.5", "Real Madrid 1X", "Chelsea win")
    const mMatch = line.match(EXPLICIT_LEG_MARKET_RE)
    if (mMatch && typeof mMatch.index === 'number' && mMatch.index > 1) {
      const teamPart = line.slice(0, mMatch.index).replace(/[-–—:]+$/, '').trim()
      const marketPart = line.slice(mMatch.index).trim()
      if (isLikelyTeamName(teamPart) && marketPart.length >= 2) {
        legs.push({ homeTeam: teamPart, awayTeam: '', wantedMarket: marketPart })
      }
    }
  }

  return legs
}

export function sanitizeParsedLegs(legs = []) {
  if (!Array.isArray(legs)) return []
  return legs
    .filter((leg) => leg && typeof leg === 'object')
    .map((leg) => ({
      homeTeam: String(leg.homeTeam || '').trim(),
      awayTeam: String(leg.awayTeam || '').trim(),
      wantedMarket: String(leg.wantedMarket || leg.rawQuery || '').trim(),
    }))
    .filter((leg) => {
      if (leg.homeTeam && leg.awayTeam) {
        return isLikelyTeamName(leg.homeTeam) && isLikelyTeamName(leg.awayTeam)
      }
      return isLikelyTeamName(leg.homeTeam)
    })
}

function extractEditTarget(text = '', action = '') {
  const lower = String(text || '').toLowerCase()

  // 1. Leg index: "leg 2", "game 3", "pick 1", "#2", "2nd leg", "first game", "last leg"
  if (/\b(?:last|final)\s+(?:leg|game|match|pick)\b/i.test(lower)) {
    return { targetLegIndex: 'last', targetTeam: null }
  }
  if (/\b(?:first|1st)\s+(?:leg|game|match|pick)\b/i.test(lower)) {
    return { targetLegIndex: 1, targetTeam: null }
  }
  if (/\b(?:second|2nd)\s+(?:leg|game|match|pick)\b/i.test(lower)) {
    return { targetLegIndex: 2, targetTeam: null }
  }
  if (/\b(?:third|3rd)\s+(?:leg|game|match|pick)\b/i.test(lower)) {
    return { targetLegIndex: 3, targetTeam: null }
  }
  const idxMatch = lower.match(/\b(?:leg|game|match|pick|number|no\.?|#)\s*#?(\d{1,2})\b/i)
  if (idxMatch) {
    return { targetLegIndex: parseInt(idxMatch[1], 10), targetTeam: null }
  }

  // 2. Team target for remove/swap/change_market: e.g. "remove Arsenal", "swap Chelsea for another game", "change Arsenal to over 1.5"
  let candidate = ''
  if (action === 'remove') {
    const m = text.match(/\b(?:remove|delete|drop|take\s+out|cut)\s+(?:the\s+)?(.+?)(?:\s+(?:from\s+(?:the\s+)?slip|leg|game|match|pick|and\b|please\b|pls\b)|$)/i)
    candidate = m ? m[1].trim() : ''
  } else if (action === 'swap') {
    const m = text.match(/\b(?:swap|replace)\s+(?:the\s+)?(.+?)(?:\s+(?:for|with|to|out|and\b|please\b|pls\b)|$)/i)
    candidate = m ? m[1].trim() : ''
  } else if (action === 'change_market') {
    const m = text.match(/\b(?:change|switch|convert|make)\s+(?:the\s+)?(.+?)\s+(?:to|into)\s+/i)
    candidate = m ? m[1].trim() : ''
  }

  candidate = candidate
    .replace(/\b(?:risky|red|bad|weak|unsafe|all|every|the|this|my|slip|ticket|picks?|legs?|games?|matches?|market|markets|options?)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (candidate && isLikelyTeamName(candidate)) {
    return { targetLegIndex: null, targetTeam: candidate }
  }

  return { targetLegIndex: null, targetTeam: null }
}

export function parseEditCommand(message = '', hasCurrentPicks = false) {
  const text = String(message || '').trim()
  const lower = text.toLowerCase()

  const keepGreenOnly = /\b(remove\s+(?:all\s+)?risky|drop\s+(?:all\s+)?risky|delete\s+(?:all\s+)?risky|keep\s+(?:only\s+)?(?:safe|green)|only\s+green|green\s+only)\b/i.test(lower)
  const isRemove =
    keepGreenOnly ||
    /\b(remove|delete|drop|take\s+out|cut)\s+(?:the\s+)?(?:leg|game|match|pick|#?\d+|first|second|third|last|final|[a-z]{3,})/i.test(lower)
  const isSwap =
    /\b(swap|replace)\b/i.test(lower)
  // Avoid treating "drop me 10 odds" / "drop 5 odds today" as a remove-leg edit command!
  const isDropOddsBuild =
    /\bdrop\s+(?:me\s+)?(?:\d+|some|a|safe|conservative|today|weekend|fresh|new|hot|nice)\b/i.test(lower) &&
    !keepGreenOnly &&
    !/\bdrop\s+(?:the\s+)?(?:leg|game|match|pick)\s*#?\d+\b/i.test(lower) &&
    !/\bdrop\s+(?:risky|red|weak)\b/i.test(lower)
  const effectiveRemove = isRemove && !isDropOddsBuild

  const { markets, exactMarketPhrase, strictMarketIds, excludedMarkets, excludedBalanceGroups } = extractRequestedMarkets(lower)
  const removeTargetAsExclusion =
    effectiveRemove
      ? parseExcludedMarketsFromText(lower.replace(/\b(?:remove|delete|drop|take\s+out|cut)\b/gi, 'exclude'))
      : { excludedMarkets: [], excludedBalanceGroups: [] }
  const mergedEditExcludedMarkets = [...new Set([...(excludedMarkets || []), ...(removeTargetAsExclusion.excludedMarkets || [])])]
  const mergedEditExcludedGroups = [...new Set([...(excludedBalanceGroups || []), ...(removeTargetAsExclusion.excludedBalanceGroups || [])])]
  const hasExplicitMarket = markets[0] !== 'ALL' || Boolean(exactMarketPhrase)
  const isChangeMarket =
    /\b(change|switch|convert)\s+(?:the\s+)?(?:all\s+)?(?:market|markets|options?|leg\s*\d+|game\s*\d+|pick\s*\d+|.+?\s+to\b)/i.test(lower) ||
    (/\b(change|switch|convert|make)\b/i.test(lower) && hasExplicitMarket && (hasCurrentPicks || /\b(all|legs?|games?|slip|ticket|market|options?)\b/i.test(lower)))
  const isGeneralSlipEdit =
    hasCurrentPicks &&
    /\b(edit|modify|adjust|update|don'?t\s+change\s+(?:the\s+)?(?:market|options?)|keep\s+(?:the\s+)?(?:same\s+)?(?:market|options?)|this\s+slip|game\s+i\s+sent|code\s+i\s+sent)\b/i.test(lower)

  // Without an active slip, only trigger edit_slip on unmistakable edit verbs targeting a leg/swap/market-change
  const isExplicitEditWithoutSlip =
    !hasCurrentPicks &&
    (keepGreenOnly ||
      isSwap ||
      /\b(remove|delete|drop|take\s+out)\s+(?:the\s+)?(?:leg|game|match|pick|#?\d+|first|second|third|last|final)\b/i.test(lower) ||
      /\b(remove|delete|take\s+out)\s+[a-z]{3,}/i.test(lower) ||
      /\b(change|switch|convert)\s+(?:all\s+|the\s+)?(?:market|markets|options?|leg\s*\d+|game\s*\d+|slip|ticket)\b/i.test(lower))

  if (!hasCurrentPicks && !isExplicitEditWithoutSlip) {
    return null
  }
  if (!effectiveRemove && !isSwap && !isChangeMarket && !isGeneralSlipEdit) {
    return null
  }

  let editAction = 'adjust_slip'
  if (keepGreenOnly && !isSwap && !isChangeMarket) {
    editAction = 'remove'
  } else if (isSwap) {
    editAction = 'swap'
  } else if (isChangeMarket) {
    editAction = 'change_market'
  } else if (effectiveRemove) {
    editAction = 'remove'
  }

  const { targetLegIndex, targetTeam } = extractEditTarget(text, editAction)
  const keepSameMarket =
    /\b(don'?t\s+change\s+(?:the\s+)?(?:market|options?)|keep\s+(?:the\s+)?(?:same\s+)?(?:market|options?)|same\s+(?:market|options?))\b/i.test(lower) &&
    markets[0] === 'ALL'

  return {
    mode: 'edit_slip',
    sport: 'football',
    editAction,
    targetLegIndex,
    targetTeam: mergedEditExcludedMarkets.length > 0 || mergedEditExcludedGroups.length > 0 ? null : targetTeam,
    needsActiveSlip: !hasCurrentPicks,
    targetOdds: parseTargetOddsFromText(lower),
    keepGreenOnly,
    keepSameMarket,
    markets,
    strictMarketIds,
    strictMarketsOnly: true,
    exactMarketPhrase,
    excludedMarkets: mergedEditExcludedMarkets,
    excludedBalanceGroups: mergedEditExcludedGroups,
    leagueFilters: extractRequestedLeagues(text),
  }
}

export function parseBotIntent(message = '', options = {}) {
  const hasCurrentPicks = Boolean(options?.hasCurrentPicks)
  const text = String(message || '').trim()
  const lower = text.toLowerCase()

  // 1. Sport detection FIRST — support Football, Basketball, Ice Hockey; reject unsupported sports cleanly
  const sportInfo = detectSport(text)
  if (!sportInfo.isSupported) {
    return {
      mode: 'unsupported_sport',
      sport: sportInfo.sport,
      sports: [],
      sportLabel: sportInfo.label,
      matchedTerm: sportInfo.matchedTerm,
      reply: sportInfo.reply,
    }
  }

  // 2. Edit command detection (remove, swap, change market, keep safe, adjust slip)
  const editIntent = parseEditCommand(text, hasCurrentPicks)
  if (editIntent) {
    return {
      ...editIntent,
      sport: sportInfo.sport,
      sports: sportInfo.sports,
      sportLabel: sportInfo.label,
    }
  }

  // 3. Extract markets, exclusions, target odds, leg count, leagues
  const parsedTargetOdds = parseTargetOddsFromText(lower)
  const gamesMatch = lower.match(/(\d+)\s*(?:games|legs|matches|picks)\b/)
  const {
    markets,
    exactMarketPhrase,
    strictMarketIds,
    strictMarketsOnly,
    excludedMarkets,
    excludedBalanceGroups,
    teamSideRule,
    outcomePolarity,
  } = extractRequestedMarkets(lower)
  const leagueFilters = extractRequestedLeagues(text)
  const wantsBookingCode = detectBookingCodePreference(lower)
  const autoBookRequested = wantsBookingCode === true

  // 4. Pasted slip detection — ONLY when lines genuinely contain team names
  const pastedLegs = extractPastedSlipLegs(text)
  const isExplicitBuildRequest =
    /\b(give\s+me|build|generate|create|suggest|find|book|i\s+need|i\s+want|drop\s+me|send\s+me)\b/i.test(lower) &&
    (parsedTargetOdds !== null || /\b(odds?|games?|acca|picks?|slip|ticket|rollover|football\.?com|sporty(?:bet)?)\b/i.test(lower) || markets[0] !== 'ALL')

  if (pastedLegs.length > 0 && !isExplicitBuildRequest) {
    return {
      mode: 'parse_slip',
      sport: sportInfo.sport,
      sports: sportInfo.sports,
      sportLabel: sportInfo.label,
      wantsBookingCode,
      autoBookRequested,
      legs: pastedLegs,
    }
  }

  // 5. Build-ticket vs conversational QA detection
  // Prevent quotes, casual banter, loss venting, or opinion/learning questions from hijacking into build_ticket!
  const hasExplicitBuildVerb =
    /\b(give\s+me|build(?:\s+me)?|generate(?:\s+me)?|create(?:\s+me)?|book(?:\s+me|\s+on)?|drop(?:\s+me)?|send(?:\s+me)?|make(?:\s+me|\s+it)?|i\s+need|i\s+want|get\s+me|find\s+me)\b/i.test(lower)
  const textWithoutQuotes = text.replace(/["'“”‘’][^"'“”‘’]{3,}["'“”‘’]/g, ' ').trim()
  const isQuotedMessage =
    (/^["'“‘].+["'”’][.!?]*$/s.test(text) || (/["“].{5,}["”]/.test(text) && !/\b(give\s+me|build|book|send\s+me|generate)\b/i.test(textWithoutQuotes))) &&
    !(/\b(give\s+me|build|book|send\s+me|generate)\b/i.test(textWithoutQuotes))
  const isLossVenting =
    !hasExplicitBuildVerb &&
    parsedTargetOdds === null &&
    /\b(e\s+don\s+cut|don\s+cut|no\s+sabi|always\s+losing|never\s+win|not\s+winning|haven'?t\s+been\s+winning|why\s+do\s+my\s+slips?\s+cut|keep\s+losing|slip\s+cut|ticket\s+cut|lose\s+again|lost\s+again)\b/i.test(lower)
  const isQuestionOrBanter =
    isQuotedMessage ||
    isLossVenting ||
    /\b(what\s+do\s+you\s+think|what\s+are\s+your\s+thoughts|do\s+you\s+think|should\s+i|would\s+you|how\s+does|how\s+do|why\s+did|why\s+do|why\s+is|explain|tell\s+me\s+about|do\s+you\s+support|do\s+you\s+cover|do\s+you\s+do|how\s+are\s+you|what\s+have\s+you\s+learned|how\s+are\s+your\s+picks?\s+performing|what\s+does\s+(?:a\s+)?(?:good\s+)?punter\s+slip|look\s+like)\b/i.test(lower) ||
    /^(why|what|how|explain|is\s+|are\s+|can\s+you\s+explain|should\s+i|do\s+you)\b/i.test(lower) ||
    (lower.endsWith('?') && !hasExplicitBuildVerb && parsedTargetOdds === null)
  const isCasualReaction =
    !hasExplicitBuildVerb &&
    parsedTargetOdds === null &&
    !gamesMatch &&
    /\b(haha|lol|lmao|bro|mate|buddy|honestly|yesterday|last\s+night|lost\s+my|won\s+my|crazy|wild|insane|thanks|thank\s+you|nice\s+one|appreciate|cheers)\b/i.test(lower)

  const hasBuildNoun =
    /\b(acca|accumulator|ticket|slip|odds?|picks?|games?|matches?|legs?|rollover|banker|midnight|overnight|sleep\s+game|good\s*night|safe|booming|sure|option|punter|disciplined|steady|football\.?com|sporty(?:bet)?)\b/i.test(lower)
  const isStandaloneBuildPhrase =
    /^(rollover|safe\s+banker|banker|punter'?s?\s+slip|disciplined\s+slip|steady\s+slip|midnight\s+games?|overnight\s+games?|sleep\s+games?|good\s*night\s+(?:games?|odds?|slip)|today'?s?\s+picks?|sure\s+picks?|acca|accumulator|booming\s+odds?|only\s+\S+)\b/i.test(lower)

  const isAskForSlip =
    !(isQuestionOrBanter && !hasExplicitBuildVerb && parsedTargetOdds === null) &&
    !isQuotedMessage &&
    !isCasualReaction &&
    (parsedTargetOdds !== null ||
      autoBookRequested ||
      (hasExplicitBuildVerb && (hasBuildNoun || markets[0] !== 'ALL' || leagueFilters.length > 0)) ||
      isStandaloneBuildPhrase ||
      (markets[0] !== 'ALL' && (Boolean(gamesMatch) || Boolean(teamSideRule) || Boolean(outcomePolarity) || /\b(today|tomorrow|midnight|overnight|weekend|games?|picks?|slip|ticket|only|strictly|option)\b/i.test(lower))))

  if (!isAskForSlip) {
    return {
      mode: 'qa',
      conversationalQa: Boolean(isQuestionOrBanter || isCasualReaction),
      sport: sportInfo.sport,
      sports: sportInfo.sports,
      sportLabel: sportInfo.label,
      wantsBookingCode,
    }
  }

  const isMidnightPrompt =
    /\b(midnight|overnight|late\s+night|sleep\s+games?|good\s*night\s+(?:games?|odds?|slip)|wake\s+up\s+to\s+win|till\s+(?:i\s+wake|morning)|until\s+(?:i\s+wake|morning)|while\s+i\s+sleep|after\s*(?:12|midnight)|12\s*am|run\s+till\s+(?:i\s+wake|morning))\b/i.test(lower)

  const isPunterSlip =
    /\b(punter'?s?\s+slip|punters\s+slip|disciplined\s+slip|banker\s+slip|steady\s+slip|sure\s+2\s+odds?|safe\s+2\s+odds?)\b/i.test(lower)

  const duration = isMidnightPrompt
    ? 'midnight'
    : lower.includes('weekend')
      ? 'weekend'
      : lower.includes('today only') || /\btoday\b/.test(lower)
        ? 'today'
        : lower.includes('tomorrow')
          ? 'today_tomorrow'
          : lower.includes('3 days') || lower.includes('72h')
            ? '3days'
            : lower.includes('week')
              ? '1week'
              : 'today_tomorrow'

  return {
    mode: 'build_ticket',
    sport: sportInfo.sport,
    sports: sportInfo.sports,
    sportLabel: sportInfo.label,
    targetOdds: parsedTargetOdds,
    numGames: gamesMatch ? parseInt(gamesMatch[1], 10) : null,
    duration,
    markets,
    strictMarketIds,
    strictMarketsOnly,
    exactMarketPhrase,
    teamSideRule,
    outcomePolarity,
    wantsBookingCode,
    autoBookRequested,
    excludedMarkets,
    excludedBalanceGroups,
    leagueFilters,
    top10Only: /top\s*10|major\s*leagues?/i.test(lower),
    isPunterSlip,
    riskProfile:
      isPunterSlip ||
      lower.includes('safe') ||
      lower.includes('banker') ||
      lower.includes('rollover') ||
      lower.includes('low risk') ||
      lower.includes('conservative') ||
      lower.includes('lower-odds')
        ? 'safe'
        : lower.includes('risky') || lower.includes('boom') || lower.includes('high risk') || (parsedTargetOdds && parsedTargetOdds >= 30)
          ? 'booming'
          : 'balanced',
  }
}

/**
 * Detects whether the user explicitly asked FOR a booking code (true),
 * explicitly asked for NO booking code (false), or left it unspecified (null).
 */
export function detectBookingCodePreference(rawText = '') {
  const lower = String(rawText || '').toLowerCase()
  if (!lower.trim()) return null

  const explicitlyNoCode =
    /\b(?:no\s+(?:booking\s+)?code|without\s+(?:a\s+)?(?:booking\s+)?code|don'?t\s+(?:book|generate\s+(?:a\s+)?code|give\s+(?:me\s+)?(?:a\s+)?code)|do\s+not\s+(?:book|generate\s+(?:a\s+)?code)|no\s+booking|not\s+book(?:ed)?\s+yet|just\s+(?:list|show|give|tell|explain)\s+(?:me\s+)?(?:the\s+)?(?:games?|picks?|matches?|options?)(?:\s+first|\s+only)?\b(?!.*\b(?:code|book)\b))/i.test(lower)
  if (explicitlyNoCode) return false

  const explicitlyWantsCode =
    /\bbook\s+(?:on\s+)?(?:football\.?com|sporty(?:bet)?|it|this|for\s+me|me|now)\b/i.test(lower) ||
    /\b(?:booking\s+code|share\s*code|give\s+me\s+(?:the\s+|a\s+)?code|send\s+(?:me\s+)?(?:the\s+|a\s+)?code|generate\s+(?:the\s+|a\s+)?code|football\.?com\s+code|sporty(?:bet)?\s+code|with\s+(?:a\s+)?code)\b/i.test(lower)
  if (explicitlyWantsCode) return true

  return null
}

function normalizeAiSports(aiSports, fallbackSportInfo) {
  const allowed = new Set(['football', 'basketball', 'ice_hockey'])
  if (Array.isArray(aiSports) && aiSports.length > 0) {
    const clean = [...new Set(aiSports.map((s) => String(s || '').toLowerCase().trim()).filter((s) => allowed.has(s)))]
    if (clean.length > 0) {
      const sport = clean.length >= 3 ? 'all' : clean.length === 1 ? clean[0] : 'mixed'
      const sportLabel = clean.map((s) => (s === 'ice_hockey' ? 'Ice Hockey' : s === 'basketball' ? 'Basketball' : 'Football')).join(' + ')
      return { sport, sports: clean, sportLabel }
    }
  }
  return fallbackSportInfo
}

export function mergeDeterministicAndAiIntent(heurIntent, aiIntent, userText = '') {
  const fallbackSport = {
    sport: heurIntent.sport || 'football',
    sports: Array.isArray(heurIntent.sports) && heurIntent.sports.length > 0 ? heurIntent.sports : ['football'],
    sportLabel: heurIntent.sportLabel || 'Football',
  }

  // Always block explicitly unsupported sports (tennis, cricket, virtuals, etc.)
  if (heurIntent.mode === 'unsupported_sport' && (!aiIntent || aiIntent.mode !== 'cannot_fulfill')) {
    return heurIntent
  }

  // Offline / timeout / unit-test fallback when AI intent is unavailable
  if (!aiIntent || !aiIntent.mode) {
    if (heurIntent.mode === 'edit_slip') return heurIntent
    return { ...heurIntent, ...fallbackSport }
  }

  const aiMode = String(aiIntent.mode || '').toLowerCase().trim()

  // 1. AI explicitly says Odds Factory CANNOT fulfill this request -> NEVER silently substitute a random slip!
  if (aiMode === 'cannot_fulfill' || aiMode === 'unsupported_sport') {
    return {
      mode: 'cannot_fulfill',
      reason: String(aiIntent.cannotFulfillReason || aiIntent.reply || '').trim(),
      ...normalizeAiSports(aiIntent.sports, fallbackSport),
    }
  }

  // 2. AI explicitly recognizes conversational QA / question / complaint / advice -> NEVER hijack into build_ticket!
  if (aiMode === 'qa') {
    return {
      mode: 'qa',
      conversationalQa: true,
      wantsBookingCode: aiIntent.wantsBookingCode ?? heurIntent.wantsBookingCode ?? null,
      ...normalizeAiSports(aiIntent.sports, fallbackSport),
    }
  }

  // 3. AI or deterministic edit_slip
  if (aiMode === 'edit_slip') {
    const baseEdit = heurIntent.mode === 'edit_slip' ? heurIntent : {}
    const aiEditAction = String(aiIntent.editAction || baseEdit.editAction || 'adjust_slip').toLowerCase()
    const normalizedAction =
      aiEditAction === 'remove_leg' || aiEditAction === 'remove'
        ? 'remove'
        : aiEditAction === 'swap_leg' || aiEditAction === 'swap'
          ? 'swap'
          : aiEditAction === 'change_market'
            ? 'change_market'
            : aiEditAction === 'keep_safe'
              ? 'remove'
              : baseEdit.editAction || 'adjust_slip'
    const resolvedWantsCode =
      typeof aiIntent.wantsBookingCode === 'boolean'
        ? aiIntent.wantsBookingCode
        : (heurIntent.wantsBookingCode ?? null)
    return {
      ...baseEdit,
      mode: 'edit_slip',
      ...normalizeAiSports(aiIntent.sports, fallbackSport),
      editAction: normalizedAction,
      targetLegIndex: Number.isInteger(aiIntent.targetLegIndex) ? aiIntent.targetLegIndex : (baseEdit.targetLegIndex ?? null),
      targetTeam: aiIntent.targetTeam || baseEdit.targetTeam || null,
      keepGreenOnly: Boolean(aiIntent.keepGreenOnly || aiEditAction === 'keep_safe' || baseEdit.keepGreenOnly),
      keepSameMarket: Boolean(aiIntent.keepSameMarket || baseEdit.keepSameMarket),
      targetOdds: aiIntent.targetOdds ?? baseEdit.targetOdds ?? heurIntent.targetOdds ?? null,
      markets: Array.isArray(aiIntent.markets) && aiIntent.markets.length > 0 ? aiIntent.markets : (baseEdit.markets || ['ALL']),
      strictMarketIds: Array.isArray(aiIntent.strictMarketIds) && aiIntent.strictMarketIds.length > 0 ? aiIntent.strictMarketIds : (baseEdit.strictMarketIds || []),
      strictMarketsOnly: true,
      exactMarketPhrase: aiIntent.exactMarketPhrase || baseEdit.exactMarketPhrase || '',
      excludedMarkets: [...new Set([...(baseEdit.excludedMarkets || []), ...(Array.isArray(aiIntent.excludedMarkets) ? aiIntent.excludedMarkets : [])])],
      excludedBalanceGroups: [...new Set([...(baseEdit.excludedBalanceGroups || []), ...(Array.isArray(aiIntent.excludedBalanceGroups) ? aiIntent.excludedBalanceGroups : [])])],
      leagueFilters: [...new Set([...(baseEdit.leagueFilters || []), ...(Array.isArray(aiIntent.leagueFilters) ? aiIntent.leagueFilters : [])])],
      wantsBookingCode: resolvedWantsCode,
      autoBookRequested: resolvedWantsCode === true,
      bookmaker: aiIntent.bookmaker || undefined,
    }
  }

  // 4. Pasted slip parsing (never allow sentences as fake team names)
  if (aiMode === 'parse_slip') {
    const cleanAiLegs = sanitizeParsedLegs(aiIntent.legs)
    const cleanHeurLegs = sanitizeParsedLegs(heurIntent.legs)
    const finalLegs = cleanAiLegs.length > 0 ? cleanAiLegs : cleanHeurLegs
    if (finalLegs.length > 0) {
      const resolvedWantsCode =
        typeof aiIntent.wantsBookingCode === 'boolean'
          ? aiIntent.wantsBookingCode
          : (heurIntent.wantsBookingCode ?? null)
      return {
        mode: 'parse_slip',
        ...normalizeAiSports(aiIntent.sports, fallbackSport),
        legs: finalLegs,
        wantsBookingCode: resolvedWantsCode,
        autoBookRequested: resolvedWantsCode === true,
        bookmaker: aiIntent.bookmaker || undefined,
      }
    }
    return { ...heurIntent, ...fallbackSport }
  }

  // 5. build_ticket — AI is primary, enriched with exact SportyBet/Football.com IDs and explicit guardrails
  const resolvedSport = normalizeAiSports(aiIntent.sports, fallbackSport)
  // If user text explicitly named basketball/ice hockey, never let AI drop it
  const finalSport =
    heurIntent.sport && heurIntent.sport !== 'football' && resolvedSport.sport === 'football'
      ? fallbackSport
      : resolvedSport

  const detCodePref = detectBookingCodePreference(userText)
  // Explicit "no code" ALWAYS wins; otherwise trust AI's wantsBookingCode, then deterministic preference
  const resolvedWantsCode =
    detCodePref === false
      ? false
      : typeof aiIntent.wantsBookingCode === 'boolean'
        ? aiIntent.wantsBookingCode
        : detCodePref

  const intent = {
    ...heurIntent,
    ...aiIntent,
    mode: 'build_ticket',
    ...finalSport,
    wantsBookingCode: resolvedWantsCode,
    autoBookRequested: resolvedWantsCode === true,
  }

  if (heurIntent.duration === 'midnight' || aiIntent.duration === 'midnight') {
    intent.duration = 'midnight'
  }
  if (!intent.targetOdds && heurIntent.targetOdds) intent.targetOdds = heurIntent.targetOdds
  if (!intent.numGames && heurIntent.numGames) intent.numGames = heurIntent.numGames
  if (!intent.teamSideRule && heurIntent.teamSideRule) intent.teamSideRule = heurIntent.teamSideRule
  if (!intent.outcomePolarity && heurIntent.outcomePolarity) intent.outcomePolarity = heurIntent.outcomePolarity
  if (heurIntent.isPunterSlip || aiIntent.isPunterSlip) {
    intent.isPunterSlip = true
    if (!intent.targetOdds || intent.targetOdds <= 8) {
      intent.riskProfile = 'safe'
    }
  }

  const heurExM = Array.isArray(heurIntent.excludedMarkets) ? heurIntent.excludedMarkets : []
  const heurExG = Array.isArray(heurIntent.excludedBalanceGroups) ? heurIntent.excludedBalanceGroups : []
  const aiExM = Array.isArray(aiIntent.excludedMarkets) ? aiIntent.excludedMarkets : []
  intent.excludedMarkets = [...new Set([...heurExM, ...aiExM])]
  intent.excludedBalanceGroups = [...new Set([...heurExG, ...(Array.isArray(aiIntent.excludedBalanceGroups) ? aiIntent.excludedBalanceGroups : [])])]

  const aiMarkets = Array.isArray(aiIntent.markets) && aiIntent.markets.length > 0 ? aiIntent.markets : null
  const heurMarkets = Array.isArray(heurIntent.markets) && heurIntent.markets[0] !== 'ALL' ? heurIntent.markets : null

  if (aiMarkets && aiMarkets[0] !== 'ALL') {
    const filteredAi = heurMarkets?.includes('cards') && BOTH_TEAMS_CARD_RE.test(userText)
      ? aiMarkets.filter((m) => m !== 'btts')
      : aiMarkets
    intent.markets = [...new Set([...filteredAi, ...(heurMarkets || [])])]
  } else if (heurMarkets) {
    intent.markets = heurMarkets
  } else {
    intent.markets = ['ALL']
  }

  // Conflict guard: never leave an explicitly requested market inside excludedMarkets
  if (intent.markets[0] !== 'ALL') {
    const reqSet = new Set(intent.markets.map((m) => String(m).toLowerCase()))
    intent.excludedMarkets = intent.excludedMarkets.filter((m) => !reqSet.has(String(m).toLowerCase()))
  } else if (intent.excludedMarkets.length > 0 || intent.excludedBalanceGroups.length > 0) {
    intent.strictMarketsOnly = false
    intent.strictMarketIds = []
  }

  // Preserve exact SportyBet/Football.com ID mappings for strict single-market requests (2UP, Underdog 2UP No, 1X2, Corners, Cards, GoalRush, etc.)
  if (heurIntent.strictMarketIds?.length && (!intent.strictMarketIds || intent.strictMarketIds.length === 0)) {
    if (aiIntent.strictMarketsOnly === true || heurIntent.strictMarketsOnly === true || intent.teamSideRule || intent.outcomePolarity) {
      intent.strictMarketIds = heurIntent.strictMarketIds
      intent.strictMarketsOnly = true
    }
  }
  if (!intent.exactMarketPhrase && heurIntent.exactMarketPhrase && intent.markets.length === 1) {
    intent.exactMarketPhrase = heurIntent.exactMarketPhrase
  }
  if (intent.markets.length > 1 || /\b(etc|options|mixed|variety)\b/i.test(userText)) {
    if (aiIntent.strictMarketsOnly !== true) {
      intent.strictMarketsOnly = false
      intent.strictMarketIds = []
    }
  }

  const aiLeagues = Array.isArray(aiIntent.leagueFilters) ? aiIntent.leagueFilters : []
  const heurLeagues = Array.isArray(heurIntent.leagueFilters) ? heurIntent.leagueFilters : []
  intent.leagueFilters = [...new Set([...aiLeagues, ...heurLeagues])]

  return intent
}

const UNSUPPORTED_BOOKMAKER_RE = /\b(bet9ja|1xbet|betking|msport|betway|nairabet|bet365)\b/i
const SUPPORTED_BOOKMAKER_RE = /\b(sporty\s*bet|sporty\.bet|sporty|football\s*\.?\s*com|football\s*com)\b/i
const CODE_STOP_TOKENS_RE = /^(?:\d+(?:odds?|x|up|games?|legs?|picks?|k)|1x2|2up|1up|3up|o\d+|u\d+|over\d+|under\d+|1h|2h|htft|btts|ggng|202\d|bet9ja|1xbet|betking|msport|betway|sportybet|sporty|nairabet|bet365|livescore|football|basketball|hockey|thanks|rollover|corners|please|banker|punter|today|audit|hello|sorry|basket|tomorrow|weekend|midnight|overnight|remove|change|check|verify|inspect|booking|share|cards|goals)$/i

function cleanCodeRestText(rawText = '', code = '', matchedUrl = '') {
  let rest = String(rawText || '')
  if (matchedUrl) rest = rest.replace(matchedUrl, ' ')
  rest = rest.replace(/https?:\/\/\S*share[_-]?code=[A-Za-z0-9]{4,12}\S*/gi, ' ')
  if (code) {
    rest = rest.replace(new RegExp(`\\b${code}\\b`, 'gi'), ' ')
  }
  const strippedFiller = rest
    .replace(/\b(?:audit|check|verify|inspect|load|open|here|is|this|my|the|please|pls|plz|kindly|booking\s+codes?|book\s+codes?|share\s*codes?|codes?|booking|book|on|from|for|sporty\s*bet|sporty|football\.com|football\s+com)\b/gi, ' ')
    .replace(/[.,:;!?\-–—()[\]"'`/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!strippedFiller) return ''
  return rest.replace(/\s+/g, ' ').trim()
}

/**
 * Parses a SportyBet / Football.com booking (share) code AND any accompanying instruction
 * (e.g. "KXQXY3 remove leg 2", "Football.com code: X92013A9", share URLs).
 * Returns `{ code, bookmaker, restText }` or `null`.
 * Explicitly returns `null` for unsupported bookmakers (Bet9ja, 1xBet, BetKing, etc.)
 * unless SportyBet or Football.com is also named, and never matches pure English words or jargon.
 */
export function parseBookingCodeAndInstruction(rawText = '') {
  const text = String(rawText || '').trim()
  if (!text) return null

  const hasUnsupportedBm = UNSUPPORTED_BOOKMAKER_RE.test(text)
  const hasSupportedBm = SUPPORTED_BOOKMAKER_RE.test(text)
  if (hasUnsupportedBm && !hasSupportedBm) return null

  const bookmaker = /football\s*\.?\s*com|\bfootball\s*com\b/i.test(text)
    ? 'football'
    : /sporty/i.test(text)
      ? 'sportybet'
      : null

  // 1. Share URLs (sportybet.com, football.com, sporty.bet)
  const urlFullMatch = text.match(/https?:\/\/\S*share[_-]?code=([A-Za-z0-9]{4,12})\S*/i)
  if (urlFullMatch) {
    const urlBookmaker = /football\.com/i.test(urlFullMatch[0])
      ? 'football'
      : /sporty/i.test(urlFullMatch[0])
        ? 'sportybet'
        : bookmaker
    const code = urlFullMatch[1].toUpperCase()
    return {
      code,
      bookmaker: urlBookmaker,
      restText: cleanCodeRestText(text, code, urlFullMatch[0]),
    }
  }
  const urlParamMatch = text.match(/share[_-]?code=([A-Za-z0-9]{4,12})/i)
  if (urlParamMatch) {
    const code = urlParamMatch[1].toUpperCase()
    return {
      code,
      bookmaker,
      restText: cleanCodeRestText(text, code, urlParamMatch[0]),
    }
  }

  // 2. Standalone bare code (must contain BOTH letter and digit, 5-9 alphanum chars)
  const bareOnly = /^[A-Za-z0-9]{5,9}$/.test(text)
  if (bareOnly) {
    if (CODE_STOP_TOKENS_RE.test(text) || !(/[A-Za-z]/.test(text) && /\d/.test(text))) {
      return null
    }
    return { code: text.toUpperCase(), bookmaker, restText: '' }
  }

  // 3. Leading uppercase code + edit/build instruction (e.g. "KXQXY3 remove leg 2" or "X60VQ9\nEdit...")
  const leadingMatch = text.match(/^([A-Z0-9]{5,10})(?=[\s\n,:;]|$)/)
  if (leadingMatch) {
    const tok = leadingMatch[1]
    if (!CODE_STOP_TOKENS_RE.test(tok) && /[A-Z]/.test(tok) && /\d/.test(tok)) {
      return {
        code: tok.toUpperCase(),
        bookmaker,
        restText: cleanCodeRestText(text, tok, ''),
      }
    }
  }

  // 4. Labeled / keyword-contextual code in single- or multi-line messages
  const hasKeyword = /\b(code|codes|booking|book\s?code|bookingcode|sharecode|share|load|check|audit|open|verify|sporty\s?bet|sporty\.bet|sporty|football\.com|football\s+com)\b/i.test(text)
  if (!hasKeyword) return null

  const candidates = [...text.matchAll(/\b[A-Za-z0-9]{5,10}\b/g)]
    .map((m) => m[0])
    .filter((tok) => !CODE_STOP_TOKENS_RE.test(tok))
    .filter((tok) => /\d/.test(tok) && /[A-Za-z]/.test(tok))
    .filter((tok) => {
      if (tok === tok.toUpperCase()) return true
      return new RegExp(`\\b(?:codes?|booking\\s+code|book\\s+code|load|check|audit|verify)\\s*(?:is|:|-|=)?\\s*${tok}\\b`, 'i').test(text)
    })

  if (candidates.length > 0) {
    const code = candidates[0].toUpperCase()
    return {
      code,
      bookmaker,
      restText: cleanCodeRestText(text, candidates[0], ''),
    }
  }

  // Rare all-letter uppercase code (6-8 chars) ONLY when explicitly preceded by "code" / "booking code"
  const labeledLetters = text.match(/\b(?:booking\s+codes?|book\s+codes?|codes?)\s*(?:is|:|-|=)?\s*([A-Z]{6,8})\b/)
  if (labeledLetters && !CODE_STOP_TOKENS_RE.test(labeledLetters[1])) {
    const code = labeledLetters[1].toUpperCase()
    return {
      code,
      bookmaker,
      restText: cleanCodeRestText(text, labeledLetters[1], ''),
    }
  }

  return null
}

/**
 * Detects a SportyBet / Football.com booking (share) code typed or pasted as text.
 * Returns `{ code, bookmaker }` (bookmaker: 'sportybet' | 'football' | null when unknown) or `null`.
 */
export function extractBookingCodeFromText(rawText = '') {
  const parsed = parseBookingCodeAndInstruction(rawText)
  if (!parsed) return null
  return { code: parsed.code, bookmaker: parsed.bookmaker }
}
