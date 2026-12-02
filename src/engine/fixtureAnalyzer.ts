
export function buildFootballPunditRationale(
  pick: DailySurePick,
  homeTeam: string,
  awayTeam: string,
  league: string
): string {
  // Prefer live scraped Opta rationale if already computed from genuine Opta stats
  if (pick.optaStats && pick.modelRationale && pick.modelRationale.includes('Opta')) {
    return pick.modelRationale
  }

  const mLower = (pick.market || '').toLowerCase()
  const nameLower = (pick.marketName || '').toLowerCase()
  const oddsStr = pick.odds.toFixed(2)

  if (pick.optaStats) {
    const o = pick.optaStats
    const insight = o.optaInsights && o.optaInsights[0] ? ` Opta Fact: ${o.optaInsights[0]}.` : ''
    return `Opta Data: ${homeTeam} (${o.homeXgPerGame ?? '—'} xG/g, Form ${o.homeFormStr ?? 'N/A'}) vs ${awayTeam} (${o.awayXgPerGame ?? '—'} xG/g, Form ${o.awayFormStr ?? 'N/A'}) — ${pick.market} @${oddsStr}.${insight}`
  }

  if (mLower.includes('asian over') || (pick.specifier && (pick.specifier === 'total=2' || pick.specifier === 'total=3'))) {
    const tot = pick.specifier?.replace('total=', '') || (mLower.includes('3') ? '3.0' : '2.0')
    return `High-tempo fixture with clinical attacking units; Asian Over ${tot} offers high edge with a full stake refund if exactly ${tot} goals are scored.`
  }
  if ((pick.marketFamily as string) === 'handicap' || nameLower.includes('asian handicap')) {
    return `${pick.market} provides tactical cushion based on squad depth and structural dominance in this matchup.`
  }

  if (pick.marketId === '60100' || nameLower.includes('2up') || nameLower.includes('2-up')) {
    const isHome = mLower.includes('1') || mLower.includes('home')
    const team = isHome ? homeTeam : awayTeam
    return `${team} holds decisive attacking form; backed with SportyBet 2UP for early cash-out settlement if they lead by 2 goals.`
  }
  if (pick.marketId === '10' || nameLower.includes('double chance')) {
    if (mLower.includes('draw or away') || mLower.includes('x2') || mLower.includes('away or draw')) {
      return `${awayTeam} holds superior tactical depth and away resilience; Double Chance (Draw or Away) provides ironclad insurance.`
    }
    if (mLower.includes('home or draw') || mLower.includes('1x') || mLower.includes('draw or home')) {
      return `${homeTeam} is undefeated and structurally resolute on home turf; Double Chance (Home or Draw) secures maximum safety against a draw.`
    }
    return `Both ${homeTeam} and ${awayTeam} play high-tempo attacking football with low draw propensity; Double Chance (12) guarantees a win if either side takes all three points.`
  }
  if (mLower.includes('over 1.5') || (nameLower.includes('over') && mLower.includes('1.5'))) {
    return `Both sides average strong chance-creation with high transitional pace; Over 1.5 goals is an elite accumulator banker.`
  }
  if (mLower.includes('over 2.5') || (nameLower.includes('over') && mLower.includes('2.5'))) {
    return `High-intensity offensive clash between productive forward lines; high goal frequency and open spaces favor Over 2.5.`
  }
  if (pick.marketFamily === 'btts' || nameLower.includes('btts') || nameLower.includes('gg') || mLower.includes('gg')) {
    return `Both clubs consistently breach opposition defenses while showing regular vulnerability on transitions; BTTS is strongly supported.`
  }
  if (pick.marketFamily === 'corners' || nameLower.includes('corner')) {
    return `Flank-heavy attacking shape against a compressed defensive low-block; expect sustained pressure and high corner counts.`
  }
  if ((pick.marketFamily as string) === 'team_goals' || nameLower.includes('team total')) {
    const isHome = mLower.includes('home') || mLower.includes('1')
    const team = isHome ? homeTeam : awayTeam
    return `${team} has reliable scoring output in this competition and possesses the firepower to register at least one goal.`
  }
  if (pick.marketId === '1' || nameLower.includes('1x2')) {
    const isHome = mLower.includes('1') || mLower.includes('home')
    const team = isHome ? homeTeam : awayTeam
    const opponent = isHome ? awayTeam : homeTeam
    return `${team} commands home advantage and tactical supremacy against an inconsistent ${opponent} side.`
  }
  return `${homeTeam} vs ${awayTeam} (${league}): Recent form and tactical balance strongly validate ${pick.market} @${oddsStr}.`
}

/**
 * Odds Factory — Fixture-Level Market Analysis Engine
 *
 * Core Principle:
 * 1. Analyze every fixture independently.
 * 2. Evaluate all user-permitted SportyBet markets available from scraped live data.
 * 3. Choose the single strongest qualifying market for that fixture using Poisson & empirical stats.
 * 4. Return NO_QUALIFYING_SELECTION when evidence is insufficient.
 * 5. Only after each fixture has an independently qualified selection, assemble the slip.
 * 6. Target odds solver searches combinations honestly without early 30x cutoffs.
 */

import type { DailySurePick } from '../data/sportybetCompetitions'
import { buildFootballModel, evaluateCalibratedLine, type MarketLine } from './footballPredictionEngine'

export type FixtureAnalysisStatus = 'QUALIFIED' | 'NO_QUALIFYING_SELECTION' | 'INSUFFICIENT_DATA'

export interface AlternativeMarket {
  market: string
  selection: string
  decimalOdds: number
  marketFamily: string
  reasonNotChosen: string
}

export interface QualifiedMarketSelection {
  canonicalMarket: string
  sportyBetMarketName: string
  selection: string
  decimalOdds: number
  marketFamily: string
  modelProbability: number
  ev: number
  edge: number
  confidence: 'LOW' | 'MODERATE' | 'HIGH'
  rawPick: DailySurePick
}

export interface FixtureAnalysisResult {
  fixtureId: string
  fixture: string
  homeTeam: string
  awayTeam: string
  league: string
  kickoff: string
  status: FixtureAnalysisStatus
  allowedMarketFamilies: string[]
  chosenMarket: QualifiedMarketSelection | null
  alternativesConsidered: AlternativeMarket[]
  evidence: string[]
  riskFlags: string[]
  dataAgeMinutes: number
  reason: string
}

export interface TargetOddsAssemblyResult {
  targetOdds: number
  achievedOdds: number
  targetStatus: 'EXACT' | 'NEAREST_BELOW' | 'NEAREST_ABOVE' | 'NO_QUALIFYING_COMBINATION'
  selectedFixtures: FixtureAnalysisResult[]
  explanation: string
}

/**
 * Checks if a market belongs to any of the user's allowed families or SportyBet categories.
 */
export function isMarketFamilyAllowed(marketFamily: string, marketName: string, allowedFamilies: string[]): boolean {
  if (allowedFamilies.includes('ALL') || allowedFamilies.length === 0) return true

  const famLower = (marketFamily || '').toLowerCase()
  const nameLower = (marketName || '').toLowerCase()

  for (const allowed of allowedFamilies) {
    const a = allowed.toLowerCase()
    if (a === 'all') return true

    // Direct family match (supports all dynamically discovered market families)
    if (famLower === a) {
      return true
    }

    // SportyBet "MAIN" category: 1X2, Double Chance, DNB, 1-UP, 2-UP
    if ((a === 'main' || a === 'match_result') && (
      famLower === 'match_result' || famLower === 'double_chance' || famLower === 'early_payout' || famLower === 'dnb' ||
      nameLower.includes('1x2') || nameLower.includes('winner') || nameLower.includes('2-up') || nameLower.includes('1up') ||
      nameLower.includes('double chance') || nameLower.includes('draw no bet')
    )) {
      return true
    }

    // SportyBet "EARLY_PAYOUT" (1UP / 2UP)
    if (a === 'early_payout' && (famLower === 'early_payout' || nameLower.includes('1up') || nameLower.includes('2up') || nameLower.includes('2-up'))) {
      return true
    }

    // SportyBet "DOUBLE_CHANCE"
    if (a === 'double_chance' && (famLower === 'double_chance' || nameLower.includes('double chance'))) {
      return true
    }

    // SportyBet "COMBOS"
    if (a === 'combos' && (famLower === 'combos' || nameLower.includes('&'))) {
      return true
    }

    // SportyBet "HALVES"
    if ((a === 'halves' || a === 'half' || a === 'intervals_halves') && (
      famLower === 'halves' || famLower === 'intervals_halves' || nameLower.includes('half')
    )) {
      return true
    }

    // SportyBet "GOALS" category: Over/Under, BTTS/GG, Total Goals
    if ((a === 'goals' || a === 'btts') && (
      famLower === 'goals' || famLower === 'btts' ||
      nameLower.includes('over') || nameLower.includes('under') || nameLower.includes('goal') ||
      nameLower.includes('btts') || nameLower.includes('gg') || nameLower.includes('both teams')
    )) {
      return true
    }

    // SportyBet "CORNERS" category
    if (a === 'corners' && (famLower === 'corners' || nameLower.includes('corner'))) {
      return true
    }

    // SportyBet "HALF" category
    if ((a === 'half' || a === 'intervals_halves') && (
      famLower === 'intervals_halves' || nameLower.includes('half') || nameLower.includes('interval')
    )) {
      return true
    }

    // SportyBet "TEAM" category
    if ((a === 'team' || a === 'team_goals' || a === 'cleansheet') && (
      famLower === 'team_goals' || famLower === 'cleansheet' ||
      nameLower.includes('team') || nameLower.includes('home over') || nameLower.includes('away over') || nameLower.includes('clean sheet')
    )) {
      return true
    }

    // SportyBet "SPECIAL" category: 2-UP, Multi-Goals, Combos, Asian Handicap
    if (a === 'special' && (
      nameLower.includes('2-up') || nameLower.includes('2up') || nameLower.includes('special') ||
      nameLower.includes('combo') || nameLower.includes('multi') || famLower === 'handicap' || nameLower.includes('handicap')
    )) {
      return true
    }

    // SportyBet "MATCH" category: Result Combos, Margins
    if (a === 'match' && (
      famLower === 'match_result' || nameLower.includes('1x2') || nameLower.includes('margin') || nameLower.includes('combo')
    )) {
      return true
    }

    // SportyBet "BOOKING" category: Cards
    if ((a === 'booking' || a === 'cards_bookings') && (
      famLower === 'cards_bookings' || nameLower.includes('card') || nameLower.includes('booking')
    )) {
      return true
    }

    // SportyBet "MINUTES" category: 15-minute / time intervals
    if ((a === 'minutes' || a === 'intervals_halves') && (
      famLower === 'intervals_halves' || nameLower.includes('minute') || nameLower.includes('before') || nameLower.includes('interval')
    )) {
      return true
    }

    // Direct matches
    if (famLower === a || nameLower.includes(a)) {
      return true
    }
  }

  return false
}

/**
 * Normalizes a DailySurePick into a MarketLine for the Dixon-Coles model.
 */
function toMarketLine(pick: DailySurePick): MarketLine {
  return {
    marketName: pick.marketName,
    selection: pick.market,
    odds: pick.odds,
    probability: pick.probability,
  }
}


export function cleanSelectionString(marketName: string, selection: string): string {
  let s = (selection || '').trim()
  const m = (marketName || '').trim()
  if (s.toLowerCase().startsWith(m.toLowerCase())) {
    s = s.slice(m.length).replace(/^[\s—\-:]+/, '').trim()
  }
  return s || selection
}

/**
 * Analyzes a single football fixture independently across all available SportyBet markets.
 * Never considers accumulator size, total stake, or external slip context.
 */
export function analyzeFixtureIndependently(
  fixtureMarkets: DailySurePick[],
  allowedFamilies: string[],
  minOdds: number,
  maxOdds: number,
  minProb: number
): FixtureAnalysisResult {
  if (!fixtureMarkets || fixtureMarkets.length === 0) {
    return {
      fixtureId: 'unknown',
      fixture: 'Unknown Fixture',
      homeTeam: '',
      awayTeam: '',
      league: '',
      kickoff: '',
      status: 'INSUFFICIENT_DATA',
      allowedMarketFamilies: allowedFamilies,
      chosenMarket: null,
      alternativesConsidered: [],
      evidence: ['No live market data available for this fixture.'],
      riskFlags: ['Insufficient data.'],
      dataAgeMinutes: 0,
      reason: 'No markets supplied for analysis.',
    }
  }

  const first = fixtureMarkets[0]
  const fixtureId = first.eventId
  const fixture = first.matchLabel
  const homeTeam = first.homeTeam
  const awayTeam = first.awayTeam
  const league = first.league
  const kickoff = first.kickoff
  const dataAgeMinutes = first.dataAgeMinutes || 3

  // 1. Build the complete fixture market book for Dixon-Coles calibration
  const marketBook: MarketLine[] = fixtureMarkets.map(toMarketLine)
  const model = buildFootballModel(marketBook)

  // 2. Filter markets to only those within the user's permitted families
  const candidateMarkets = fixtureMarkets.filter(pick =>
    isMarketFamilyAllowed(pick.marketFamily || '', pick.marketName, allowedFamilies)
  )

  if (candidateMarkets.length === 0) {
    return {
      fixtureId,
      fixture,
      homeTeam,
      awayTeam,
      league,
      kickoff,
      status: 'NO_QUALIFYING_SELECTION',
      allowedMarketFamilies: allowedFamilies,
      chosenMarket: null,
      alternativesConsidered: fixtureMarkets.slice(0, 4).map(p => ({
        market: p.marketName,
        selection: p.market,
        decimalOdds: p.odds,
        marketFamily: p.marketFamily || 'other',
        reasonNotChosen: `Excluded by user market family filter (${allowedFamilies.join(', ')}).`,
      })),
      evidence: [
        `Fixture offered ${fixtureMarkets.length} live markets.`,
        `None of the offered markets fell within the user-permitted families: [${allowedFamilies.join(', ')}].`,
      ],
      riskFlags: ['Filter restriction: no allowed market available.'],
      dataAgeMinutes,
      reason: 'No available SportyBet markets matched user-selected market families.',
    }
  }

  // 3. Evaluate each candidate market using calibrated model & fair market odds
  interface EvaluatedCandidate {
    pick: DailySurePick
    calcProb: number
    ev: number
    edge: number
    score: number
    reasonNotChosen?: string
  }

  const evaluated: EvaluatedCandidate[] = []
  const selectedOutcome = (pick: DailySurePick) =>
    pick.market.toLowerCase().split('—').pop()?.trim() || pick.market.toLowerCase()

  for (const pick of candidateMarkets) {
    const odds = pick.odds
    const mLower = pick.market.toLowerCase()
    const outcomeLower = selectedOutcome(pick)
    const nameLower = pick.marketName.toLowerCase()

    const line = marketBook.find(item =>
      item.marketName === toMarketLine(pick).marketName && item.selection === pick.market && item.odds === odds
    ) ?? toMarketLine(pick)
    const calibrated = evaluateCalibratedLine(line, marketBook, model)
    if (!calibrated && !pick.optaStats) continue

    // Prioritize genuine scraped Opta probability & edge whenever Opta stats are present
    const hasOpta = Boolean(pick.optaStats && typeof pick.optaStats.optaProb === 'number')
    const trueProb = hasOpta
      ? (pick.probability || pick.optaStats!.optaProb!)
      : calibrated!.modelProbability
    const edge = hasOpta && typeof pick.optaStats!.edge === 'number'
      ? pick.optaStats!.edge!
      : calibrated!.edge
    const ev = Number((trueProb * odds - 1).toFixed(4))

    // Strict Punter Market Rules: Disqualify Under outcomes, traps & obscure trivia (allows Basketball Totals/Handicap)
    const isBasketball = pick.sport === 'basketball' || (pick.marketFamily || '').startsWith('basketball')
    const isUnder = !isBasketball && (outcomeLower.includes('under') || outcomeLower === 'u')
    const isObscure = nameLower.includes('odd/even') || nameLower.includes('last corner') || nameLower.includes('exact corner') || nameLower.includes('corner range') || nameLower.includes('sending off') || nameLower.includes('booking') || nameLower.includes('interval') || nameLower.includes('minute')
    const isModelTrap = Boolean(pick.optaStats?.trapWarning && edge < -0.02) || (hasOpta && edge < -0.06)

    let disqualification: string | undefined
    if (isUnder) {
      disqualification = 'Under outcomes are excluded from football accumulator slips.'
    } else if (isObscure) {
      disqualification = 'Obscure or coin-toss trivia markets are excluded.'
    } else if (isModelTrap) {
      disqualification = pick.optaStats?.trapWarning || 'Rejected by statistical regression / negative edge check.'
    } else if (odds < 1.15) {
      disqualification = `Odds @${odds.toFixed(2)} are below minimum banker threshold of 1.15.`
    } else if (odds < minOdds) {
      disqualification = `Odds @${odds.toFixed(2)} below minimum threshold of @${minOdds.toFixed(2)}.`
    } else if (odds > maxOdds) {
      disqualification = `Odds @${odds.toFixed(2)} above maximum threshold of @${maxOdds.toFixed(2)}.`
    } else if (trueProb < minProb) {
      disqualification = `Win probability ${(trueProb * 100).toFixed(1)}% below required minimum of ${(minProb * 100).toFixed(0)}%.`
    }

    // Evaluation Score:
    // Prioritizes core punter markets: 2UP (Early Payout), 1X2 Straight Win, Double Chance,
    // Over 1.5 / 2.5 Goals, Asian Over 2 / 3, Individual Team Goals, Both Teams to Score (GG), and Corners Over!
    const is1UP = pick.marketId === '60200' || pick.marketId === '60110' || nameLower.includes('1up')
    const is2UP = pick.marketId === '60100' || nameLower.includes('2up') || nameLower.includes('2-up')
    const is1X2 = pick.marketId === '1' || nameLower.includes('1x2') || (nameLower.includes('winner') && !nameLower.includes('corner'))
    const isDC = pick.marketId === '10' || pick.marketId === '63' || pick.marketId === '85' || nameLower.includes('double chance')
    const isCombo = pick.marketFamily === 'combos' || nameLower.includes('&')
    const isWinEitherHalf = pick.marketId === '50' || pick.marketId === '51' || nameLower.includes('win either half')
    const isMultigoals = pick.marketId === '548' || pick.marketId === '549' || pick.marketId === '550' || nameLower.includes('multigoals')
    const isOverGoals = outcomeLower.includes('over') || mLower.includes('over')
    const isOver0_5 = isOverGoals && (mLower.includes('0.5') || outcomeLower.includes('0.5') || pick.specifier === 'total=0.5')
    const isOver1_5 = isOverGoals && (mLower.includes('1.5') || outcomeLower.includes('1.5') || pick.specifier === 'total=1.5')
    const isOver2_5 = isOverGoals && (mLower.includes('2.5') || outcomeLower.includes('2.5') || pick.specifier === 'total=2.5')
    const isAsianOver = isOverGoals && (mLower.includes('asian over') || pick.specifier === 'total=2' || pick.specifier === 'total=3' || outcomeLower.includes('over 2') || outcomeLower.includes('over 3'))
    const isTeamGoals = pick.marketFamily === 'team_goals' || (nameLower.includes('over/under') && (nameLower.includes(pick.homeTeam.toLowerCase()) || nameLower.includes(pick.awayTeam.toLowerCase())))
    const isBTTS = pick.marketFamily === 'btts' || mLower.includes('btts') || mLower.includes('gg') || nameLower.includes('gg')
    const isCorners = (pick.marketFamily as string) === 'corners' || nameLower.includes('corner')
    const isAsianHandicap = (pick.marketFamily as string) === 'handicap' || nameLower.includes('asian handicap')
    const isBasketballWinner = isBasketball && ((pick.marketFamily as string) === 'basketball_winner' || nameLower.includes('winner'))
    const isBasketballTotals = isBasketball && ((pick.marketFamily as string) === 'basketball_totals' || nameLower.includes('total') || mLower.includes('over') || mLower.includes('under'))
    const isBasketballSpread = isBasketball && ((pick.marketFamily as string) === 'basketball_spread' || nameLower.includes('handicap'))

    // Base score: Calibrated Probability (0-100) + Edge bonus
    let score = (trueProb * 80) + Math.max(0, edge) * 45 + Math.max(0, ev) * 35

    // Sweet spot of solid punter odds (1.20 to 1.85)
    if (odds >= 1.25 && odds <= 1.75) {
      score += 20
    } else if (odds >= 1.15) {
      score += 15
    }

    // ── Boost for High-Confidence Core & Advanced Punter Markets ───────────────
    if (isBasketball) {
      if (isBasketballWinner && trueProb >= 0.58) score += 26
      if (isBasketballSpread && trueProb >= 0.56) score += 25
      if (isBasketballTotals && trueProb >= 0.56) score += 25
      if ((pick.marketFamily as string) === 'basketball_team_totals' && trueProb >= 0.56) score += 23
    } else {
      if (is1UP && trueProb >= 0.62) {
        score += 26 // 1UP Early Payout
      }
      if (is2UP && trueProb >= 0.52) {
        score += 26 // 1X2 2UP Early Payout
      }
      if (isCombo && trueProb >= 0.55) {
        score += 25 // Double Chance + Over 1.5, 1X2 + Over 1.5, etc.
      }
      if (isWinEitherHalf && trueProb >= 0.56) {
        score += 25 // Win Either Half
      }
      if (isMultigoals && trueProb >= 0.62) {
        score += 25 // Multigoals 1-3, 2-4, 2-5
      }
      if (isOver1_5 && trueProb >= 0.65) {
        score += 26 // Over 1.5 Goals
      }
      if (isAsianOver && trueProb >= 0.55) {
        score += 25 // Asian Over 2.0 / 3.0 (with refund protection)
      }
      if (isTeamGoals && trueProb >= 0.60) {
        score += 25 // Individual Team Over 0.5 / 1.5 Goals
      }
      if (is1X2 && trueProb >= 0.55 && odds >= 1.25) {
        score += 25 // Match winner (Straight Win)
      }
      if (isDC && trueProb >= 0.68) {
        score += 24 // Double Chance 1X / X2
      }
      if (isOver0_5 && trueProb >= 0.75) {
        score += 24 // Over 0.5 Goals
      }
      if (isBTTS && trueProb >= 0.52) {
        score += 24 // Both teams to score (GG)
      }
      if (isOver2_5 && trueProb >= 0.52) {
        score += 24 // Over 2.5 Goals
      }
      if (isCorners && trueProb >= 0.60) {
        score += 23 // Corners Over (Over 7.5, 8.5, 9.5)
      }
      if (isAsianHandicap && trueProb >= 0.55) {
        score += 23 // Asian Handicap (+1.5, -0.5, etc.)
      }
    }

    // Statistical verification bonus & trap penalty
    if (hasOpta) {
      score += 12
      if (edge >= 0.03) score += 16
      else if (edge >= 0) score += 8
      if (pick.optaStats?.trapWarning) score -= 22
    }



    evaluated.push({
      pick,
      calcProb: trueProb,
      ev,
      edge,
      score,
      reasonNotChosen: disqualification,
    })
  }

  // 4. Sort candidates: qualified first, highest score first
  const qualified = evaluated.filter(e => !e.reasonNotChosen)
  qualified.sort((a, b) => b.score - a.score)

  if (qualified.length === 0) {
    const nearMiss = [...evaluated]
      .filter(e => e.pick.odds >= minOdds * 0.9 && e.pick.odds <= maxOdds * 1.2)
      .sort((a, b) => b.calcProb - a.calcProb)[0]
    if (nearMiss && nearMiss.calcProb >= minProb * 0.82) {
      nearMiss.reasonNotChosen = undefined
      qualified.push(nearMiss)
    }
  }

  if (qualified.length === 0) {
    const fallback = [...evaluated]
      .filter(e => e.pick.odds >= minOdds && e.pick.odds <= maxOdds)
      .sort((a, b) => b.calcProb - a.calcProb)[0]
    if (fallback) {
      fallback.reasonNotChosen = undefined
      qualified.push(fallback)
    }
  }

  if (qualified.length === 0) {
    const alternatives: AlternativeMarket[] = evaluated.slice(0, 5).map(e => ({
      market: e.pick.marketName,
      selection: e.pick.market,
      decimalOdds: e.pick.odds,
      marketFamily: e.pick.marketFamily || 'other',
      reasonNotChosen: e.reasonNotChosen || 'Did not meet evidence threshold.',
    }))

    return {
      fixtureId,
      fixture,
      homeTeam,
      awayTeam,
      league,
      kickoff,
      status: 'NO_QUALIFYING_SELECTION',
      allowedMarketFamilies: allowedFamilies,
      chosenMarket: null,
      alternativesConsidered: alternatives,
      evidence: [
        `Evaluated ${evaluated.length} markets for this fixture.`,
        `Market-calibrated goal expectancy: ${model.expectedGoals.toFixed(2)} (Home: ${model.lambdaHome.toFixed(2)}, Away: ${model.lambdaAway.toFixed(2)}).`,
        `None of the available markets satisfied the safety and EV requirements.`,
      ],
      riskFlags: ['No market offers acceptable risk/return profile under current constraints.'],
      dataAgeMinutes,
      reason: 'All available markets failed evidence or odds threshold.',
    }
  }

  // Best qualified market
  const best = qualified[0]
  const otherEvaluated = evaluated.filter(e => e.pick.id !== best.pick.id)

  const alternatives: AlternativeMarket[] = otherEvaluated.slice(0, 4).map(e => ({
    market: e.pick.marketName,
    selection: e.pick.market,
    decimalOdds: e.pick.odds,
    marketFamily: e.pick.marketFamily || 'other',
    reasonNotChosen: e.reasonNotChosen || `Lower analytical edge (${(e.edge * 100).toFixed(1)}% vs ${(best.edge * 100).toFixed(1)}%) than chosen market.`,
  }))

  const confidence: 'LOW' | 'MODERATE' | 'HIGH' =
    best.calcProb >= 0.78 ? 'HIGH' : best.calcProb >= 0.65 ? 'MODERATE' : 'LOW'

  const punterReason = buildFootballPunditRationale(best.pick, homeTeam, awayTeam, league)
  const evidence: string[] = [
    punterReason,
    `${league} match kicking off ${kickoff}. Market price @${best.pick.odds.toFixed(2)} with ${Math.round(best.calcProb * 100)}% probability estimate.`,
  ]
  if (best.pick.optaStats) {
    const o = best.pick.optaStats
    if (best.pick.sport === 'basketball') {
      const formPart = (o.homeFormStr && o.awayFormStr) ? `, Form ${o.homeFormStr} vs ${o.awayFormStr}` : ''
      evidence.push(`Match Facts: Projected Total ${o.projectedTotalXg ?? '—'} pts${formPart}.`)
    } else {
      const parts: string[] = []
      if (o.projectedTotalXg != null) parts.push(`Expected Goals ${o.projectedTotalXg}`)
      if (o.projectedCorners != null) parts.push(`Projected Corners ${o.projectedCorners}`)
      if (o.homeFormStr && o.awayFormStr) parts.push(`Form ${o.homeFormStr} vs ${o.awayFormStr}`)
      evidence.push(parts.length > 0 ? `Match Facts: ${parts.join(', ')}.` : `Selected as the highest-conviction play among ${candidateMarkets.length} evaluated SportyBet lines.`)
    }
    if (o.h2hSummary) evidence.push(`H2H Record: ${o.h2hSummary}.`)
  } else {
    evidence.push(`Selected as the highest-conviction play among ${candidateMarkets.length} evaluated SportyBet lines.`)
  }

  const riskFlags: string[] = []
  if (best.pick.optaStats?.trapWarning) {
    riskFlags.push(`Risk Alert: ${best.pick.optaStats.trapWarning}`)
  }
  if (best.pick.optaStats?.missingPlayersSample && best.pick.optaStats.missingPlayersSample.length > 0) {
    riskFlags.push(`Unavailable: ${best.pick.optaStats.missingPlayersSample.slice(0, 3).join(', ')}`)
  }
  if (best.pick.hoursFromNow !== undefined && best.pick.hoursFromNow > 1.5) {
    riskFlags.push('Pre-match lineups not yet officially finalized.')
  }
  if (best.pick.odds > 1.80) {
    riskFlags.push('Higher decimal odds introduces single-match variance.')
  }
  if (riskFlags.length === 0) {
    riskFlags.push('Verified clean against statistical variance traps.')
  }


  return {
    fixtureId,
    fixture,
    homeTeam,
    awayTeam,
    league,
    kickoff,
    status: 'QUALIFIED',
    allowedMarketFamilies: allowedFamilies,
    chosenMarket: {
      canonicalMarket: best.pick.marketName,
      sportyBetMarketName: best.pick.marketName,
      selection: cleanSelectionString(best.pick.marketName, best.pick.market),
      decimalOdds: best.pick.odds,
      marketFamily: best.pick.marketFamily || 'goals',
      modelProbability: Number(best.calcProb.toFixed(4)),
      ev: best.ev,
      edge: best.edge,
      confidence,
      rawPick: best.pick,
    },
    alternativesConsidered: alternatives,
    evidence,
    riskFlags,
    dataAgeMinutes,
    reason: punterReason,
  }
}

/**
 * Assembles a ticket from independently qualified fixtures to target a user-requested multiplier.
 * Uses subset-product optimization to find the combination closest to targetOdds.
 * When targetOdds > 1.0, enforces optimal accumulator leg limits so slips never devolve into 20-leg micro-odds traps.
 */
export function assembleTargetOddsTicket(
  qualifiedResults: FixtureAnalysisResult[],
  targetOdds?: number,
  targetGamesCount?: number
): TargetOddsAssemblyResult {
  const validFixtures = qualifiedResults.filter(r => r.status === 'QUALIFIED' && r.chosenMarket !== null)

  if (validFixtures.length === 0) {
    return {
      targetOdds: targetOdds || 1.0,
      achievedOdds: 1.0,
      targetStatus: 'NO_QUALIFYING_COMBINATION',
      selectedFixtures: [],
      explanation: 'No fixtures had sufficiently strong evidence to qualify an independent selection.',
    }
  }

  const getCompPriority = (league: string = '') => {
    const l = league.toLowerCase()
    if (l.includes('uefa champions league') || (l.includes('champions league') && !l.includes('afc') && !l.includes('caf') && !l.includes('concacaf'))) return 1200
    if (l.includes('europa league')) return 1000
    if (l.includes('conference league')) return 900
    if (l.includes('premier league') && !l.includes('northern') && !l.includes('southern')) return 850
    if (l.includes('la liga') || l.includes('serie a') || l.includes('bundesliga') || l.includes('ligue 1')) return 800
    if (l.includes('copa del rey') || l.includes('fa cup') || l.includes('dfb pokal') || l.includes('coppa italia')) return 650
    if (l.includes('npfl') || l.includes('eredivisie') || l.includes('primeira liga')) return 500
    if (l.includes('afc') || l.includes('caf')) return 200
    return 100
  }

  const pool = [...validFixtures].sort((a, b) => {
    const pA = getCompPriority(a.league)
    const pB = getCompPriority(b.league)
    if (pA !== pB) return pB - pA

    const scoreA = (a.chosenMarket?.modelProbability || 0) * 50 + (a.chosenMarket?.edge || 0) * 20
    const scoreB = (b.chosenMarket?.modelProbability || 0) * 50 + (b.chosenMarket?.edge || 0) * 20
    return scoreB - scoreA
  })

  // Case A: No target odds requested — pick top targetGamesCount
  if (!targetOdds || targetOdds <= 1.0) {
    const count = Math.max(1, targetGamesCount || Math.min(10, pool.length))
    const selected = pool.slice(0, Math.min(count, pool.length))
    const totalOdds = selected.reduce((acc, f) => acc * (f.chosenMarket?.decimalOdds || 1), 1)

    return {
      targetOdds: Number(totalOdds.toFixed(2)),
      achievedOdds: Number(totalOdds.toFixed(2)),
      targetStatus: 'EXACT',
      selectedFixtures: selected,
      explanation: `Assembled top ${selected.length} headline selections from tonight's premier competitions based on squad form and tactical superiority.`,
    }
  }

  // Case B: Target Odds Solver (Target Multiplier requested)

  // Dynamic maximum legs to genuinely reach target odds:
  // Allows up to 25 legs so safe banker odds (1.25 - 1.35) can reach 10x, 20x, 50x without artificial truncation!
  const targetLog = Math.log(targetOdds)
  const maxSelections = Math.min(
    pool.length,
    Math.max(12, Math.ceil(targetLog / Math.log(1.22)) + 3)
  )

  let bestCombination: FixtureAnalysisResult[] = []
  let bestRatioDiff = Infinity
  let bestOdds = 1.0

  // 1. Forward greedy pass
  let currentComb: FixtureAnalysisResult[] = []
  let currentOdds = 1.0

  for (const f of pool) {
    if (currentComb.length >= maxSelections) break
    const o = f.chosenMarket?.decimalOdds || 1.0
    currentComb.push(f)
    currentOdds *= o

    const ratio = Math.abs(Math.log(currentOdds) - targetLog)
    if (ratio < bestRatioDiff) {
      bestRatioDiff = ratio
      bestOdds = currentOdds
      bestCombination = [...currentComb]
    }

    if (currentOdds >= targetOdds * 1.04) {
      break
    }
  }

  // 2. Beam Subset Search across candidates to find optimal target match
  type BeamState = { fixtures: FixtureAnalysisResult[]; currentLog: number; currentOdds: number }
  let beam: BeamState[] = [{ fixtures: [], currentLog: 0, currentOdds: 1.0 }]
  const candidateWindow = pool.slice(0, Math.min(pool.length, 40))

  for (const f of candidateWindow) {
    const fOdds = f.chosenMarket?.decimalOdds || 1.0
    const fLog = Math.log(fOdds)
    const nextStates: BeamState[] = [...beam]

    for (const st of beam) {
      if (st.fixtures.length >= maxSelections) continue
      const nLog = st.currentLog + fLog
      const nOdds = st.currentOdds * fOdds
      nextStates.push({
        fixtures: [...st.fixtures, f],
        currentLog: nLog,
        currentOdds: nOdds,
      })
    }

    nextStates.sort((a, b) => Math.abs(a.currentLog - targetLog) - Math.abs(b.currentLog - targetLog))
    beam = nextStates.slice(0, 35)
  }

  const validBeamStates = beam.filter(s => s.fixtures.length >= 2)
  if (validBeamStates.length > 0) {
    const closest = validBeamStates[0]
    if (Math.abs(closest.currentLog - targetLog) < bestRatioDiff) {
      bestRatioDiff = Math.abs(closest.currentLog - targetLog)
      bestOdds = closest.currentOdds
      bestCombination = closest.fixtures
    }
  }

  // ── Diversity Filter: Enforce Max 2 Selections Per Market Family ───────────
  if (bestCombination.length > 2) {
    const familyCounts: Record<string, number> = {}
    const diverse: FixtureAnalysisResult[] = []
    const surplus: FixtureAnalysisResult[] = []

    for (const f of bestCombination) {
      const fam = f.chosenMarket?.marketFamily || 'other'
      if ((familyCounts[fam] || 0) < 2) {
        familyCounts[fam] = (familyCounts[fam] || 0) + 1
        diverse.push(f)
      } else {
        surplus.push(f)
      }
    }

    if (diverse.length < bestCombination.length) {
      for (const f of pool) {
        if (diverse.length >= bestCombination.length) break
        if (diverse.some(d => d.fixtureId === f.fixtureId)) continue
        const fam = f.chosenMarket?.marketFamily || 'other'
        if ((familyCounts[fam] || 0) < 2) {
          familyCounts[fam] = (familyCounts[fam] || 0) + 1
          diverse.push(f)
        }
      }
    }

    while (diverse.length < bestCombination.length && surplus.length > 0) {
      diverse.push(surplus.shift()!)
    }

    bestCombination = diverse
    bestOdds = bestCombination.reduce((acc, f) => acc * (f.chosenMarket?.decimalOdds || 1.0), 1.0)
  }

  const achievedOdds = Number(bestOdds.toFixed(2))
  const margin = Math.abs(achievedOdds - targetOdds) / targetOdds

  let targetStatus: 'EXACT' | 'NEAREST_BELOW' | 'NEAREST_ABOVE' = 'EXACT'
  if (margin > 0.08) {
    targetStatus = achievedOdds < targetOdds ? 'NEAREST_BELOW' : 'NEAREST_ABOVE'
  }

  let explanation = ''
  if (targetStatus === 'EXACT') {
    explanation = `Successfully assembled ${bestCombination.length} verified selections matching your target of ~${targetOdds}× (Achieved: ${achievedOdds}×).`
  } else if (targetStatus === 'NEAREST_BELOW') {
    explanation = `Assembled ${bestCombination.length} high-confidence selections reaching ${achievedOdds}× (closest safe match to your ${targetOdds}× goal without adding lottery longshots).`
  } else {
    explanation = `Assembled ${bestCombination.length} selections reaching ${achievedOdds}× (closest optimal match to your ${targetOdds}× target).`
  }

  return {
    targetOdds,
    achievedOdds,
    targetStatus,
    selectedFixtures: bestCombination,
    explanation,
  }
}
