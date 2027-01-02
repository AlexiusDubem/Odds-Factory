
export function buildFootballPunditRationale(
  pick: DailySurePick,
  homeTeam: string,
  awayTeam: string,
  _league: string
): string {
  const existing = String(pick.modelRationale || '').replace(/\s+/g, ' ').trim()
  if (
    existing &&
    !/opta|fotmob|n\/a|matchup profile:|goal expectancy:|unbeaten cushion:|matched directly from live sportybet/i.test(existing)
  ) {
    const first = existing.match(/^.+?[.!](?=\s|$)/)?.[0] || `${existing}.`
    if (first.split(/\s+/).filter(Boolean).length < 20) return first
  }

  const o = pick.optaStats
  if (!o) return ''
  if (o.h2hSummary && o.h2hSummary.split(/\s+/).length < 18) {
    return `${o.h2hSummary.replace(/\.$/, '')}.`
  }
  if (typeof o.homeXgPerGame === 'number' && typeof o.awayXgPerGame === 'number') {
    const sentence = `${homeTeam} averages ${o.homeXgPerGame} goals while ${awayTeam} averages ${o.awayXgPerGame}.`
    return sentence.split(/\s+/).length < 20 ? sentence : ''
  }
  return ''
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
import { isAllowedMarket } from './allowedMarkets'
import {
  getBalanceGroup,
  getMaxPerBalanceGroup,
  orderItemsWithoutConsecutiveRepeats,
} from './slipBalance'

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
  qualifiedAlternatives?: QualifiedMarketSelection[]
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
/**
 * Checks if a market belongs to any of the user's allowed football market families.
 * Never allows unselected markets when explicit families are requested.
 */
export function isMarketFamilyAllowed(marketFamily: string, marketName: string, allowedFamilies: string[], marketId?: string | number | null, selectionText?: string | null): boolean {
  if (!isAllowedMarket(marketName, marketId, marketFamily, selectionText)) {
    return false
  }
  if (allowedFamilies.includes('ALL') || allowedFamilies.includes('all') || allowedFamilies.length === 0) return true

  const normalizeFam = (f: string) => {
    const low = (f || '').toLowerCase().trim()
    if (low === 'cards_bookings' || low === 'bookings') return 'cards'
    if (low === 'half' || low === 'intervals_halves') return 'halves'
    return low
  }

  const famLower = normalizeFam(marketFamily)
  const nameLower = `${marketName || ''} ${selectionText || ''}`.toLowerCase()

  for (const allowed of allowedFamilies) {
    const a = normalizeFam(allowed)
    if (a === 'all') return true

    if (famLower) {
      if (famLower === a) return true
      if (a === 'main' && (famLower === 'match_result' || famLower === 'double_chance' || famLower === 'early_payout')) return true
      continue
    }

    // Fallback keyword matching only when marketFamily is unlabelled
    if (a === 'match_result' && (nameLower === '1x2' || nameLower.includes('match result')) && !nameLower.includes('half') && !nameLower.includes('1h')) return true
    if (a === 'early_payout' && (nameLower.includes('1up') || nameLower.includes('2up') || nameLower.includes('2-up'))) return true
    if (a === 'double_chance' && nameLower.includes('double chance')) return true
    if (a === 'halves' && (nameLower.includes('1h') || nameLower.includes('2h') || nameLower.includes('1st half') || nameLower.includes('first half') || nameLower.includes('2nd half'))) return true
    if (a === 'goals' && (nameLower.includes('over/under') || nameLower.includes('total goals')) && !nameLower.includes('corner') && !nameLower.includes('card')) return true
    if (a === 'corners' && nameLower.includes('corner')) return true
    if (a === 'btts' && (nameLower.includes('btts') || nameLower.includes('gg/ng') || nameLower.includes('both teams to score'))) return true
    if (a === 'dnb' && (nameLower.includes('draw no bet') || /\bdnb\b/.test(nameLower))) return true
    if (a === 'handicap' && (nameLower.includes('handicap') || nameLower.includes('spread'))) return true
    if (a === 'cards' && (nameLower.includes('card') || nameLower.includes('booking'))) return true
    if (a === 'team_goals' && (nameLower.includes('team total') || nameLower.includes('team goals') || nameLower.includes('home over') || nameLower.includes('away over'))) return true
    if (a === 'shots' && (nameLower.includes('shot') || nameLower.includes('sot'))) return true
    if (
      a === 'combos' &&
      (nameLower.includes('&') ||
        nameLower.includes('combo') ||
        nameLower.includes('clean sheet') ||
        nameLower.includes('win to nil') ||
        /\b(home|draw|away|gg|btts)\b.*\bor\b.*\b(gg|btts|over|under|clean sheet)\b/.test(nameLower))
    ) return true
    if (a === 'specials' && (nameLower.includes('streak') || nameLower.includes('multigoal') || nameLower.includes('winning margin'))) return true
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

  const isNonFootballFixture =
    first.sport === 'basketball' || first.sport === 'ice_hockey'

  // 1. Build the complete fixture market book for Dixon-Coles calibration (Football only)
  const marketBook: MarketLine[] = fixtureMarkets.map(toMarketLine)
  const model = isNonFootballFixture ? null : buildFootballModel(marketBook)

  // 2. Filter markets to only those strictly within allowed policy AND user's permitted families
  const candidateMarkets = fixtureMarkets.filter(pick =>
    isMarketFamilyAllowed(pick.marketFamily || '', pick.marketName, allowedFamilies, pick.marketId, pick.market)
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

  // 3. Evaluate each candidate market using calibrated model (Football) or vig-free live odds (Basketball / Ice Hockey)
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
    const pickIsNonFootball = isNonFootballFixture || pick.sport === 'basketball' || pick.sport === 'ice_hockey'

    if (pickIsNonFootball) {
      const trueProb =
        typeof pick.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0
          ? pick.probability
          : typeof pick.marketProbability === 'number' && Number.isFinite(pick.marketProbability) && pick.marketProbability > 0
            ? pick.marketProbability
            : (odds > 1 ? Math.min(0.95, 1 / odds) : 0)
      const edge = 0
      const ev = Number((trueProb * odds - 1).toFixed(4))

      let disqualification: string | undefined
      if (odds < minOdds) {
        disqualification = `Odds @${odds.toFixed(2)} below minimum threshold of @${minOdds.toFixed(2)}.`
      } else if (odds > maxOdds) {
        disqualification = `Odds @${odds.toFixed(2)} above maximum threshold of @${maxOdds.toFixed(2)}.`
      } else if (trueProb < minProb) {
        disqualification = `Implied probability ${(trueProb * 100).toFixed(1)}% below required minimum of ${(minProb * 100).toFixed(0)}%.`
      }

      // Score cleanly across all Basketball / Ice Hockey families (Winner, Spread/Handicap, Over/Under, Team Totals)
      // plus log-survival efficiency so less-juiced lines rank higher.
      const logEff = odds > 1.01 && trueProb > 0.01 && trueProb < 1
        ? Math.log(trueProb) / Math.log(odds)
        : -2.0
      let score = trueProb * 85 + Math.max(-10, Math.min(10, (logEff + 1.15) * 14))
      if (odds >= 1.25 && odds <= 2.15) score += 18
      else if (odds >= 1.12 && odds < 1.25) score += 10
      else if (odds > 2.15 && odds <= 3.10) score += 12
      if (pick.marketFamily === 'match_result') score += 6
      else if (pick.marketFamily === 'goals' || pick.marketFamily === 'team_goals' || pick.marketFamily === 'handicap') score += 5

      evaluated.push({
        pick,
        calcProb: trueProb,
        ev,
        edge,
        score,
        reasonNotChosen: disqualification,
      })
      continue
    }

    const line = marketBook.find(item =>
      item.marketName === toMarketLine(pick).marketName && item.selection === pick.market && item.odds === odds
    ) ?? toMarketLine(pick)
    const calibrated = evaluateCalibratedLine(line, marketBook, model!)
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

    // Strict Punter Market Rules: Allow both Over & Under for Over/Unders and Corners; reject traps & obscure trivia
    const isObscure = nameLower.includes('odd/even') || nameLower.includes('last corner') || nameLower.includes('exact corner') || nameLower.includes('corner range') || nameLower.includes('interval') || nameLower.includes('minute')
    const isModelTrap = Boolean(pick.optaStats?.trapWarning && edge < -0.02) || (hasOpta && edge < -0.06)

    let disqualification: string | undefined
    if (isObscure) {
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
    const isCards = (pick.marketFamily as string) === 'cards' || (pick.marketFamily as string) === 'cards_bookings' || nameLower.includes('card') || nameLower.includes('booking')
    const isHighTeamGoals = isTeamGoals && (nameLower.includes('2.5') || outcomeLower.includes('2.5') || nameLower.includes('3.5') || outcomeLower.includes('3.5') || (pick.specifier || '').includes('2.5') || (pick.specifier || '').includes('3.5'))
    const isSafeTeamGoals = isTeamGoals && !isHighTeamGoals && !nameLower.includes('1h') && !nameLower.includes('2h') && !mLower.includes('1st half') && !mLower.includes('2nd half')
    const is1HOrTeamCorners = isCorners && (nameLower.includes('1h') || nameLower.includes('1st half') || nameLower.includes('team corner') || pick.marketId === '177' || pick.marketId === '900300' || pick.marketId === '900301' || pick.marketId === '900302' || pick.marketId === '900303')
    const isWeirdCombo = pick.marketId === '860' || pick.marketId === '862' || pick.marketId === '1179' || nameLower.includes(' or gg') || nameLower.includes('1st half result or')
    const isHalfProp = pick.marketFamily === 'halves' || nameLower.includes('1st half') || nameLower.includes('2nd half') || mLower.includes('1h ') || mLower.includes('2h ')
    const isAsianHandicap = (pick.marketFamily as string) === 'handicap' || nameLower.includes('asian handicap')

    // Reject micro-odds full-time Over 0.5 Goals spamming unless user explicitly drops minOdds below 1.15
    if (isOver0_5 && !isHalfProp && !isTeamGoals && (minOdds >= 1.15 || odds < 1.18)) {
      disqualification = disqualification || 'Micro-odds full-time Over 0.5 Goals excluded for higher-value football markets.'
    }
    if (!disqualification && hasOpta && edge < -0.025) {
      disqualification = 'Model probability is below market-implied probability threshold.'
    }

    // Base score: Calibrated Probability + Edge + EV
    let score = (trueProb * 82) + Math.max(0, edge) * 44 + Math.max(0, ev) * 30

    // Sweet spot of solid punter odds (1.22 to 1.85)
    if (odds >= 1.24 && odds <= 1.78) {
      score += 18
    } else if (odds >= 1.16 && odds < 1.24) {
      score += 8
    } else if (odds > 2.25) {
      score -= 10
    }

    // ── Balanced Multi-Market Conviction Scoring (prevents single-market spam) ─
    if (trueProb >= 0.48) {
      if (is1UP && trueProb >= 0.64) {
        score += 24 // 1UP Early Payout
      }
      if (isOver1_5 && trueProb >= 0.68) {
        score += 23 // Over 1.5 Goals
      }
      if (isDC && trueProb >= 0.70) {
        score += 23 // Double Chance 1X / X2
      }
      if (is2UP && trueProb >= 0.56) {
        score += 22 // 1X2 2UP Early Payout
      }
      if (is1X2 && trueProb >= 0.58 && odds >= 1.24 && odds <= 2.15) {
        score += 23 // Clear Favorite Straight Win
      }
      if (isSafeTeamGoals && trueProb >= 0.62) {
        score += 22 // Team Over 0.5 / 1.5 Goals
      }
      if (isAsianOver && trueProb >= 0.58) {
        score += 21 // Asian Over 2.0 (refund protection)
      }
      if (isBTTS && trueProb >= 0.55) {
        score += 22 // Both teams to score (GG)
      }
      if (isOver2_5 && trueProb >= 0.55) {
        score += 21 // Over 2.5 Goals
      }
      if (isCombo && !isWeirdCombo && trueProb >= 0.58) {
        score += 19 // Clean Double Chance + Over 1.5, etc.
      }
      if (isAsianHandicap && trueProb >= 0.58) {
        score += 19 // Asian Handicap / DNB
      }
      if (isOver0_5 && !isHalfProp && !isTeamGoals) {
        score -= 32 // Penalize FT Over 0.5 so stronger football markets surface
      }
      if (isMultigoals && !isHalfProp && trueProb >= 0.64) {
        score += 18 // Full-match Multigoals
      }
      if (isCorners && !is1HOrTeamCorners && trueProb >= 0.62) {
        score += 19 // Full-Match Total Corners
      }
      if (isCards && trueProb >= 0.62) {
        score += 16 // Total Cards / Bookings
      }

      // Deprioritize noisy/high-variance niche props unless explicitly requested via market filter
      if (is1HOrTeamCorners) score -= 18
      if (isWeirdCombo) score -= 20
      if (isHalfProp) score -= 12
      if (isWinEitherHalf) score -= 8
      if (isHighTeamGoals) score -= 24 // Never spam Team Over 2.5+ inside Banker / Balanced slips
    }

    // Statistical verification bonus & trap penalty
    if (hasOpta) {
      score += 12
      if (edge >= 0.03) score += 14
      else if (edge >= 0) score += 6
      if (pick.optaStats?.trapWarning) score -= 28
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

  // 4. Sort candidates: strictly qualified only — NEVER silently lower risk limits
  const qualified = evaluated.filter(e => !e.reasonNotChosen)
  qualified.sort((a, b) => b.score - a.score)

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
        model
          ? `Market-calibrated goal expectancy: ${model.expectedGoals.toFixed(2)} (Home: ${model.lambdaHome.toFixed(2)}, Away: ${model.lambdaAway.toFixed(2)}).`
          : 'Market-based evaluation (no goal model for this sport).',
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

  const punterReason = buildFootballPunditRationale(best.pick, homeTeam, awayTeam, league)
  const evidence: string[] = [
    punterReason,
    `${league} match kicking off ${kickoff}. Market price @${best.pick.odds.toFixed(2)} with ${Math.round(best.calcProb * 100)}% probability estimate.`,
  ]
  if (best.pick.optaStats) {
    const o = best.pick.optaStats
    const parts: string[] = []
    if (o.projectedTotalXg != null) parts.push(`Expected Goals ${o.projectedTotalXg}`)
    if (o.projectedCorners != null) parts.push(`Projected Corners ${o.projectedCorners}`)
    if (o.homeFormStr && o.awayFormStr) parts.push(`Form ${o.homeFormStr} vs ${o.awayFormStr}`)
    evidence.push(parts.length > 0 ? `Match Facts: ${parts.join(', ')}.` : `Selected as the highest-conviction play among ${candidateMarkets.length} evaluated SportyBet lines.`)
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


  const toQualifiedSelection = (item: typeof best): QualifiedMarketSelection => ({
    canonicalMarket: item.pick.marketName,
    sportyBetMarketName: item.pick.marketName,
    selection: cleanSelectionString(item.pick.marketName, item.pick.market),
    decimalOdds: item.pick.odds,
    marketFamily: item.pick.marketFamily || 'goals',
    modelProbability: Number(item.calcProb.toFixed(4)),
    ev: item.ev,
    edge: item.edge,
    confidence: item.calcProb >= 0.78 ? 'HIGH' : item.calcProb >= 0.65 ? 'MODERATE' : 'LOW',
    rawPick: item.pick,
  })

  return {
    fixtureId,
    fixture,
    homeTeam,
    awayTeam,
    league,
    kickoff,
    status: 'QUALIFIED',
    allowedMarketFamilies: allowedFamilies,
    chosenMarket: toQualifiedSelection(best),
    qualifiedAlternatives: qualified.slice(1, 7).map(toQualifiedSelection),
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
    if (/\bnba\b/.test(l)) return 1100
    if (/\bnhl\b/.test(l)) return 1050
    if (l.includes('europa league')) return 1000
    if (/\beuroleague\b/.test(l)) return 960
    if (l.includes('conference league')) return 900
    if (/\bncaa\b/.test(l)) return 880
    if (l.includes('premier league') && !l.includes('northern') && !l.includes('southern')) return 850
    if (l.includes('la liga') || l.includes('serie a') || l.includes('bundesliga') || l.includes('ligue 1')) return 800
    if (/\bkhl\b|\bnbl\b|\bacb\b|\bbleague\b|\bahl\b/.test(l)) return 700
    if (l.includes('copa del rey') || l.includes('fa cup') || l.includes('dfb pokal') || l.includes('coppa italia')) return 650
    if (l.includes('npfl') || l.includes('eredivisie') || l.includes('primeira liga')) return 500
    if (l.includes('afc') || l.includes('caf')) return 200
    return 100
  }

  const pool = [...validFixtures].sort((a, b) => {
    const pA = getCompPriority(a.league)
    const pB = getCompPriority(b.league)
    if (pA !== pB) return pB - pA

    const isModelA = a.chosenMarket?.rawPick?.probabilitySource === 'model'
    const isModelB = b.chosenMarket?.rawPick?.probabilitySource === 'model'
    const evA = isModelA ? (a.chosenMarket?.ev || 0) : 0
    const evB = isModelB ? (b.chosenMarket?.ev || 0) : 0
    const scoreA = (isModelA ? 15 : 5) + evA * 60 + (a.chosenMarket?.modelProbability || 0) * 18
    const scoreB = (isModelB ? 15 : 5) + evB * 60 + (b.chosenMarket?.modelProbability || 0) * 18
    return scoreB - scoreA
  })

  const getFixtureGroup = (f: FixtureAnalysisResult): string => {
    const cm = f.chosenMarket
    if (!cm) return 'other'
    return getBalanceGroup({
      marketId: cm.rawPick?.marketId,
      marketName: cm.sportyBetMarketName,
      market: cm.selection,
      marketFamily: cm.marketFamily,
      badgeLabel: cm.rawPick?.badgeLabel,
    })
  }

  const getAltGroup = (a: QualifiedMarketSelection): string =>
    getBalanceGroup({
      marketId: a.rawPick?.marketId,
      marketName: a.sportyBetMarketName,
      market: a.selection,
      marketFamily: a.marketFamily,
      badgeLabel: a.rawPick?.badgeLabel,
    })

  // Detect limited-family non-football pools (Basketball = 4 families, Ice Hockey = 5 families)
  // so they scale cleanly to 100x+ instead of capping at 4-8 games!
  const poolDistinctGroups = new Set<string>()
  let poolHasNonFootball = false
  let poolHasFootball = false
  for (const f of pool) {
    const sp = f.chosenMarket?.rawPick?.sport
    if (sp === 'basketball' || sp === 'ice_hockey') poolHasNonFootball = true
    else poolHasFootball = true
    poolDistinctGroups.add(getFixtureGroup(f))
    for (const alt of f.qualifiedAlternatives || []) {
      poolDistinctGroups.add(getAltGroup(alt))
    }
  }
  const limitedSportGroupCount =
    poolHasNonFootball && !poolHasFootball && poolDistinctGroups.size > 0 && poolDistinctGroups.size <= 5
      ? poolDistinctGroups.size
      : undefined

  const diversifySelectionList = (fixtures: FixtureAnalysisResult[]): FixtureAnalysisResult[] => {
    if (fixtures.length <= 1) return fixtures
    const anyAllowedAll = fixtures[0]?.allowedMarketFamilies?.includes('ALL')
    if (!anyAllowedAll) return fixtures

    const applyWithCap = (list: FixtureAnalysisResult[], cap: number): FixtureAnalysisResult[] => {
      const groupCounts: Record<string, number> = {}
      const seenEvents = new Set<string>()
      const kept: FixtureAnalysisResult[] = []

      for (const f of list) {
        if (!f.chosenMarket) continue
        if (seenEvents.has(f.fixtureId)) continue
        const curGrp = getFixtureGroup(f)
        if ((groupCounts[curGrp] || 0) < cap) {
          groupCounts[curGrp] = (groupCounts[curGrp] || 0) + 1
          seenEvents.add(f.fixtureId)
          kept.push(f)
          continue
        }
        // Rotate saturated group to best qualified alternative from a group under cap
        const alt = (f.qualifiedAlternatives || []).find((a) => {
          const aGrp = getAltGroup(a)
          return (groupCounts[aGrp] || 0) < cap
        })
        if (alt) {
          const aGrp = getAltGroup(alt)
          groupCounts[aGrp] = (groupCounts[aGrp] || 0) + 1
          seenEvents.add(f.fixtureId)
          kept.push({ ...f, chosenMarket: alt })
        }
      }
      return kept
    }

    let cap = getMaxPerBalanceGroup(fixtures.length, limitedSportGroupCount)
    let balanced = applyWithCap(fixtures, cap)
    const actualCap = getMaxPerBalanceGroup(balanced.length, limitedSportGroupCount)
    if (actualCap < cap) {
      balanced = applyWithCap(balanced, actualCap)
    }

    const ordered = orderItemsWithoutConsecutiveRepeats(balanced, getFixtureGroup)
    const noB2B: FixtureAnalysisResult[] = []
    for (const f of ordered) {
      if (limitedSportGroupCount === undefined && !poolHasNonFootball && noB2B.length > 0 && getFixtureGroup(noB2B[noB2B.length - 1]) === getFixtureGroup(f)) {
        continue
      }
      noB2B.push(f)
    }
    return noB2B
  }

  // Case A: No target odds requested — pick top targetGamesCount with multi-market diversity
  if (!targetOdds || targetOdds <= 1.0) {
    const count = Math.max(1, targetGamesCount || Math.min(10, pool.length))
    const selected = diversifySelectionList(pool.slice(0, Math.min(count * 2, pool.length))).slice(0, count)
    const totalOdds = selected.reduce((acc, f) => acc * (f.chosenMarket?.decimalOdds || 1), 1)

    return {
      targetOdds: Number(totalOdds.toFixed(2)),
      achievedOdds: Number(totalOdds.toFixed(2)),
      targetStatus: 'EXACT',
      selectedFixtures: selected,
      explanation: `Assembled ${selected.length} diversified high-conviction selections across headline competitions.`,
    }
  }

  // Case B: Target Odds Solver (Target Multiplier requested)
  const targetLog = Math.log(targetOdds)
  const maxSelections = Math.min(
    pool.length,
    Math.min(35, Math.max(12, Math.ceil(targetLog / Math.log(1.18)) + 4))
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
  const candidateWindow = pool.slice(0, Math.min(pool.length, 120))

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

  // ── Market Balance Filter (Football: max 2 up to 12 legs, 20% above 12; Basketball/Hockey: proportional across all available families) ──
  const explicitOverride = Boolean(bestCombination[0]?.allowedMarketFamilies && !bestCombination[0].allowedMarketFamilies.includes('ALL'))
  if (bestCombination.length > 1 && !explicitOverride) {
    const desiredCount = bestCombination.length
    const cap = getMaxPerBalanceGroup(desiredCount, limitedSportGroupCount)
    const groupCounts: Record<string, number> = {}
    const diverse: FixtureAnalysisResult[] = []
    const seenIds = new Set<string>()

    const tryAdd = (f: FixtureAnalysisResult): boolean => {
      if (!f.chosenMarket || seenIds.has(f.fixtureId)) return false
      const grp = getFixtureGroup(f)
      if ((groupCounts[grp] || 0) < cap) {
        groupCounts[grp] = (groupCounts[grp] || 0) + 1
        seenIds.add(f.fixtureId)
        diverse.push(f)
        return true
      }
      const alt = (f.qualifiedAlternatives || []).find((a) => (groupCounts[getAltGroup(a)] || 0) < cap)
      if (alt) {
        const aGrp = getAltGroup(alt)
        groupCounts[aGrp] = (groupCounts[aGrp] || 0) + 1
        seenIds.add(f.fixtureId)
        diverse.push({ ...f, chosenMarket: alt })
        return true
      }
      return false
    }

    for (const f of bestCombination) tryAdd(f)
    if (diverse.length < desiredCount) {
      for (const f of pool) {
        if (diverse.length >= desiredCount) break
        tryAdd(f)
      }
    }

    bestCombination = diversifySelectionList(diverse)
    bestOdds = bestCombination.reduce((acc, f) => acc * (f.chosenMarket?.decimalOdds || 1.0), 1.0)

    // Backfill pass: if balancing left total odds materially below targetOdds and unused qualified fixtures remain
    // (critical for Basketball/Hockey 100x+ targets), keep adding balanced legs until target is reached!
    if (limitedSportGroupCount !== undefined && bestOdds < targetOdds * 0.88) {
      const used = new Set(bestCombination.map(f => f.fixtureId))
      const counts: Record<string, number> = {}
      for (const f of bestCombination) {
        const g = getFixtureGroup(f)
        counts[g] = (counts[g] || 0) + 1
      }
      for (const f of pool) {
        if (bestCombination.length >= maxSelections || bestOdds >= targetOdds * 0.96) break
        if (!f.chosenMarket || used.has(f.fixtureId)) continue
        const allOpts = [f.chosenMarket, ...(f.qualifiedAlternatives || [])]
        const prevGrp = bestCombination.length > 0 ? getFixtureGroup(bestCombination[bestCombination.length - 1]) : null
        // Pick an under-represented / non-repeating option on this match
        const chosenAlt =
          allOpts.find((a) => getAltGroup(a) !== prevGrp && (counts[getAltGroup(a)] || 0) <= Math.ceil(bestCombination.length / limitedSportGroupCount)) ||
          allOpts.find((a) => getAltGroup(a) !== prevGrp) ||
          f.chosenMarket
        used.add(f.fixtureId)
        const g = getAltGroup(chosenAlt)
        counts[g] = (counts[g] || 0) + 1
        bestCombination.push({ ...f, chosenMarket: chosenAlt })
        bestOdds *= chosenAlt.decimalOdds || 1.0
      }
      bestCombination = orderItemsWithoutConsecutiveRepeats(bestCombination, getFixtureGroup)
      bestOdds = bestCombination.reduce((acc, f) => acc * (f.chosenMarket?.decimalOdds || 1.0), 1.0)
    }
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

export interface RiskLimitSpec {
  level: 1 | 2 | 3
  label: string
  minOdds: number
  maxOdds: number
  minProb: number
}

export interface EmptyFilterDiagnosis {
  reason: string
  canWidenLeagues: boolean
  recommendedRiskLevel: 1 | 2 | 3 | null
  recommendedRiskLabel: string | null
  counts: {
    totalFeedPicks: number
    matchingFamilyAllLeagues: number
    matchingFamilyInScope: number
    qualifiedAtCurrentRisk: number
  }
}

/**
 * Diagnoses honestly why 0 selections qualified for the user's selected markets, league scope, and risk level.
 * Never mutates filters or silently relaxes thresholds — instead returns actionable suggestions for the UI.
 */
export function diagnoseEmptyAccaFilter(params: {
  allLivePicks: DailySurePick[]
  selectedMarketFamilies: string[]
  leagueScopeMode: 'top10' | 'all'
  selectedCompetitions: string[]
  currentRisk: RiskLimitSpec
  allRiskConfigs: RiskLimitSpec[]
  isCompetitionSelected: (leagueName: string, tournamentId?: string) => boolean
}): EmptyFilterDiagnosis {
  const {
    allLivePicks,
    selectedMarketFamilies,
    leagueScopeMode,
    selectedCompetitions,
    currentRisk,
    allRiskConfigs,
    isCompetitionSelected,
  } = params

  const familyLabel = selectedMarketFamilies.includes('ALL')
    ? 'All Markets'
    : selectedMarketFamilies.map((f) => f.replace(/_/g, ' ')).join(', ')

  const applyTop10 = leagueScopeMode === 'top10' && selectedCompetitions.includes('ALL')

  const matchingFamilyAllLeagues = allLivePicks.filter((p) =>
    isMarketFamilyAllowed(p.marketFamily || '', p.marketName, selectedMarketFamilies, p.marketId, p.market)
  )

  const matchingFamilyInScope = matchingFamilyAllLeagues.filter((p) => {
    if (applyTop10 && !p.isTop10League) return false
    if (!isCompetitionSelected(p.league, p.tournamentId)) return false
    return true
  })

  const countQualifiedAtRisk = (picks: DailySurePick[], risk: RiskLimitSpec) => {
    const byEvent = new Map<string, DailySurePick[]>()
    for (const p of picks) {
      if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
      byEvent.get(p.eventId)!.push(p)
    }
    let qualified = 0
    for (const group of byEvent.values()) {
      const res = analyzeFixtureIndependently(group, selectedMarketFamilies, risk.minOdds, risk.maxOdds, risk.minProb)
      if (res.status === 'QUALIFIED') qualified++
    }
    return qualified
  }

  const qualifiedAtCurrentRisk = countQualifiedAtRisk(matchingFamilyInScope, currentRisk)
  const canWidenLeagues =
    (applyTop10 || !selectedCompetitions.includes('ALL')) &&
    matchingFamilyAllLeagues.length > matchingFamilyInScope.length

  let recommendedRiskLevel: 1 | 2 | 3 | null = null
  let recommendedRiskLabel: string | null = null
  const scopeForRiskCheck = matchingFamilyInScope.length > 0 ? matchingFamilyInScope : matchingFamilyAllLeagues
  for (const candidateRisk of allRiskConfigs) {
    if (candidateRisk.level === currentRisk.level) continue
    if (countQualifiedAtRisk(scopeForRiskCheck, candidateRisk) > 0) {
      recommendedRiskLevel = candidateRisk.level
      recommendedRiskLabel = candidateRisk.label
      break
    }
  }

  let reason = ''
  if (allLivePicks.length === 0) {
    reason = 'The live feed currently has no upcoming football matches for this timeframe.'
  } else if (matchingFamilyAllLeagues.length === 0) {
    reason = `No upcoming fixtures in this timeframe currently offer ${familyLabel}. No other markets were added.`
  } else if (matchingFamilyInScope.length === 0 && canWidenLeagues) {
    const allFixtureCount = new Set(matchingFamilyAllLeagues.map((p) => p.eventId)).size
    reason = `0 matches in ${applyTop10 ? 'Top 10 Leagues' : 'your selected competitions'} have ${familyLabel} lines right now, while ${allFixtureCount} match${allFixtureCount === 1 ? '' : 'es'} exist across All Leagues.`
  } else {
    const inScopeFixtures = new Set(matchingFamilyInScope.map((p) => p.eventId)).size
    reason = `${inScopeFixtures} match${inScopeFixtures === 1 ? '' : 'es'} offered ${familyLabel}, but none met ${currentRisk.label} risk limits (odds ${currentRisk.minOdds.toFixed(2)}–${currentRisk.maxOdds.toFixed(2)}, win chance ≥ ${Math.round(currentRisk.minProb * 100)}%).`
    if (recommendedRiskLabel) {
      reason += ` Switching to ${recommendedRiskLabel} risk unlocks qualifying selections.`
    }
  }

  return {
    reason,
    canWidenLeagues,
    recommendedRiskLevel,
    recommendedRiskLabel,
    counts: {
      totalFeedPicks: allLivePicks.length,
      matchingFamilyAllLeagues: matchingFamilyAllLeagues.length,
      matchingFamilyInScope: matchingFamilyInScope.length,
      qualifiedAtCurrentRisk,
    },
  }
}
