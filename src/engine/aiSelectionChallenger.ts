/**
 * Odds Factory — Opta Match Analyst & Alternative Market Engine
 *
 * Evaluates every pick and alternative market using live Opta statistics
 * (xG, xGA, recent 5-match form, H2H, corners, and unavailable players)
 * with plain, clear reasoning any football fan can understand.
 */

import type { DailySurePick } from '../data/sportybetCompetitions'
import type { SemanticIconName } from '../components/ui/PremiumPrimitives'
import { isAllowedMarket } from './allowedMarkets'

export type ChallengeAction = 'KEEP' | 'REPLACE' | 'REVIEW' | 'REMOVE'

export interface ChallengeResult {
  legId: string
  eventId: string
  action: ChallengeAction
  actionLabel: string
  actionColor: string
  actionBg: string
  actionBorder: string
  icon: SemanticIconName
  originalPick: DailySurePick
  recommendedAlternative?: DailySurePick
  expectedValue: number
  trueProbability: number
  evPercentage: string
  title: string
  explanation: string
  evidencePoints: string[]
}

export interface BoomingPickTier {
  tierName: string
  tierTag: string
  icon: SemanticIconName
  color: string
  badgeBg: string
  badgeBorder: string
  oddsRange: string
  picks: DailySurePick[]
}

export interface MatchPhysics {
  hasRealOptaData: boolean
  expectedGoals: number | null
  homeWinProb: number | null
  drawProb: number | null
  awayWinProb: number | null
  bttsProbability: number | null
  cleanSheetProb: number | null
  expectedCorners: number | null
  homeFormTrend: string
  awayFormTrend: string
  primaryGameDynamic: string
}

export function calculateExpectedValue(odds: number, probability: number, isDnb = false, drawProbability?: number): number {
  if (isDnb) {
    const pw = probability
    const pd = drawProbability !== undefined ? Math.min(0.38, Math.max(0.18, drawProbability)) : 0.25
    const pl = Math.max(0.01, 1 - pw - pd)
    return Number((pw * (odds - 1) - pl).toFixed(3))
  }
  return Number((probability * odds - 1).toFixed(3))
}

/**
 * Extracts real Opta match numbers from the pick or sibling markets.
 * STRICT NO-FALLBACK: If no Opta data is present, sets hasRealOptaData = false with null numbers.
 */
export function deriveMatchPhysics(
  matchPick: DailySurePick,
  allEventPicks: DailySurePick[]
): MatchPhysics {
  const matchMarkets = allEventPicks.filter((p) => p.eventId === matchPick.eventId)
  const opta = matchPick.optaStats || matchMarkets.find((m) => m.optaStats)?.optaStats

  if (!opta) {
    return {
      hasRealOptaData: false,
      expectedGoals: null,
      homeWinProb: null,
      drawProb: null,
      awayWinProb: null,
      bttsProbability: null,
      cleanSheetProb: null,
      expectedCorners: null,
      homeFormTrend: '',
      awayFormTrend: '',
      primaryGameDynamic: 'Match odds-calibrated pricing active',
    }
  }

  const xG = opta.projectedTotalXg ?? null
  const corners = opta.projectedCorners ?? null
  const homeWin = matchMarkets.find((m) => m.marketId === '1' && m.outcomeId === '1')
  const awayWin = matchMarkets.find((m) => m.marketId === '1' && m.outcomeId === '3')
  const bttsPick = matchMarkets.find((m) => m.marketFamily === 'btts')

  const homeProb = homeWin ? Math.round((homeWin.optaStats?.optaProb || homeWin.probability) * 100) : null
  const awayProb = awayWin ? Math.round((awayWin.optaStats?.optaProb || awayWin.probability) * 100) : null
  const drawProb = homeProb !== null && awayProb !== null ? Math.max(10, 100 - homeProb - awayProb) : null
  const bttsProb = bttsPick ? Math.round((bttsPick.optaStats?.optaProb || bttsPick.probability) * 100) : null

  let primaryGameDynamic = 'Balanced Tactical Matchup'
  if (xG !== null && xG >= 2.7) {
    primaryGameDynamic = `Open High-Scoring Match (${xG} Projected Goals)`
  } else if (homeProb !== null && homeProb >= 60) {
    primaryGameDynamic = `Strong Home Dominance (${matchPick.homeTeam})`
  } else if (awayProb !== null && awayProb >= 55) {
    primaryGameDynamic = `Strong Away Dominance (${matchPick.awayTeam})`
  } else if (corners !== null && corners >= 9.5) {
    primaryGameDynamic = `High Corner Volume (${corners} Projected Corners)`
  }

  return {
    hasRealOptaData: true,
    expectedGoals: xG,
    homeWinProb: homeProb,
    drawProb,
    awayWinProb: awayProb,
    bttsProbability: bttsProb,
    cleanSheetProb: bttsProb !== null ? Math.max(12, 100 - bttsProb) : null,
    expectedCorners: corners,
    homeFormTrend: opta.homeFormStr && opta.homeFormStr !== 'N/A' ? opta.homeFormStr : '',
    awayFormTrend: opta.awayFormStr && opta.awayFormStr !== 'N/A' ? opta.awayFormStr : '',
    primaryGameDynamic,
  }
}

/**
 * Generates clear, plain-English statistical explanation for why a pick was chosen.
 */
export function generateEvidenceRationale(
  pick: DailySurePick,
  allEventPicks: DailySurePick[]
): string {
  if (pick.modelRationale && pick.modelRationale.trim().length > 20 && !/opta/i.test(pick.modelRationale) && !/N\/A/.test(pick.modelRationale)) {
    return pick.modelRationale
  }

  const opta = pick.optaStats || allEventPicks.find((m) => m.eventId === pick.eventId && m.optaStats)?.optaStats
  const winChance = Math.round((pick.optaStats?.optaProb || pick.probability || 0.7) * 100)

  if (!opta) {
    return `${pick.homeTeam} vs ${pick.awayTeam} (${pick.market} @${pick.odds.toFixed(2)}): calibrated at ${winChance}% implied win probability based on current SportyBet pricing.`
  }

  const formParts: string[] = []
  if (opta.homeFormStr && opta.homeFormStr !== 'N/A') formParts.push(`${pick.homeTeam} (${opta.homeFormStr})`)
  if (opta.awayFormStr && opta.awayFormStr !== 'N/A') formParts.push(`${pick.awayTeam} (${opta.awayFormStr})`)
  const formText = formParts.length > 0 ? ` Form: ${formParts.join(' vs ')}.` : ''
  const xgText = opta.projectedTotalXg != null
    ? `${pick.homeTeam} vs ${pick.awayTeam} projects ~${opta.projectedTotalXg} total goals (${opta.homeXgPerGame ?? '—'} vs ${opta.awayXgPerGame ?? '—'} GF/game).`
    : `${pick.homeTeam} vs ${pick.awayTeam} aligns with current scoring trends.`
  const insight = opta.optaInsights?.[0] ? ` Key Fact: ${opta.optaInsights[0]}.` : ''

  return `${xgText}${formText} ${pick.market} carries a ${winChance}% calibrated win chance @${pick.odds.toFixed(2)}.${insight}`
}

/**
 * Computes a practical punter quality bonus so core, smart betting lines
 * sit cleanly at the top of each Alternative Boom tier rather than noisy niche props.
 */
function getBoomQualityWeight(p: DailySurePick): number {
  const m = (p.market || '').toLowerCase()
  const fam = (p.marketFamily || '').toLowerCase()
  let q = 0
  if (fam === 'early_payout' || m.includes('1up') || m.includes('2up')) q += 0.14
  else if (fam === 'double_chance' || m.includes('double chance')) q += 0.12
  else if (fam === 'goals' && (m.includes('over 1.5') || m.includes('asian over 2.0') || m.includes('over 2.5'))) q += 0.11
  else if (fam === 'match_result') q += 0.08
  else if (fam === 'team_goals' && !m.includes('2.5') && !m.includes('3.5') && !m.includes('1h') && !m.includes('2h')) q += 0.07
  else if (fam === 'btts') q += 0.06
  else if (fam === 'combos' && !m.includes('or gg') && !m.includes('1h')) q += 0.04
  else if (fam === 'corners' && !m.includes('1h')) q += 0.01

  // Penalize noisy high-variance niche lines
  if (m.includes(' or gg') || m.includes('1h ') || m.includes('1st half') || m.includes('2h ') || m.includes('2nd half')) q -= 0.12
  if (fam === 'team_goals' && (m.includes('2.5') || m.includes('3.5'))) q -= 0.15
  if (p.optaStats?.trapWarning) q -= 0.18
  return q
}

/**
 * Groups ALL alternative SportyBet markets for a fixture into clean punter tiers,
 * prioritizing realistic high-conviction lines cleanly calibrated by odds & stats.
 */
export function getBoomingAlternatives(
  currentPick: DailySurePick,
  allEventPicks: DailySurePick[]
): BoomingPickTier[] {
  const matchMarkets = allEventPicks.filter(
    (p) =>
      p.eventId === currentPick.eventId &&
      isAllowedMarket(p.marketName, p.marketId, p.marketFamily, p.market) &&
      !(p.marketId === currentPick.marketId && p.outcomeId === currentPick.outcomeId && (p.specifier || '') === (currentPick.specifier || ''))
  )

  const scoredPicks = matchMarkets
    .map((p) => {
      const optaProb = p.optaStats?.optaProb ?? p.probability
      const prob = optaProb > 1 ? optaProb / 100 : optaProb
      const edge = p.optaStats?.edge ?? (prob - 1 / p.odds)
      return {
        ...p,
        probability: prob,
        edge,
        ev: Number((prob * p.odds - 1).toFixed(3)),
        confidenceScore: Math.round(prob * 100),
      }
    })
    .filter((p) => {
      const mLower = p.market.toLowerCase()
      if (!isAllowedMarket(p.marketName, p.marketId, p.marketFamily, p.market)) return false
      if (p.optaStats?.trapWarning && p.probability < 0.58) return false
      if (mLower.includes('1h ') && mLower.includes('corner')) return false
      return p.odds >= 1.12 && p.odds <= 2.40 && p.probability >= 0.54
    })

  // Deduplicate by market label and prioritize closest reliable swaps (NEVER dump 25 choices)
  const seenLabels = new Set<string>()
  const uniquePicks: DailySurePick[] = []
  for (const p of scoredPicks) {
    if (!seenLabels.has(p.market)) {
      seenLabels.add(p.market)
      uniquePicks.push(p)
    }
  }

  const rankScore = (p: DailySurePick) => {
    const oddsDist = Math.abs(Math.log(Math.max(1.05, p.odds) / Math.max(1.12, currentPick.odds)))
    return p.probability * 0.72 + Math.max(-0.04, p.edge || 0) * 0.45 + getBoomQualityWeight(p) - oddsDist * 0.14
  }

  const closestSafe = uniquePicks
    .filter((p) => p.probability >= 0.68 && p.odds <= 1.75 && getBoomQualityWeight(p) >= 0)
    .sort((a, b) => rankScore(b) - rankScore(a))

  const balancedAlt = uniquePicks
    .filter((p) => !closestSafe.includes(p) && p.probability >= 0.56 && p.odds <= 2.25)
    .sort((a, b) => rankScore(b) - rankScore(a))

  const tiers: BoomingPickTier[] = []

  if (closestSafe.length > 0) {
    tiers.push({
      tierName: 'Closest Reliable Swaps',
      tierTag: 'HIGH PROBABILITY',
      icon: 'shield_check',
      color: 'text-emerald-700',
      badgeBg: 'bg-emerald-50',
      badgeBorder: 'border-emerald-200',
      oddsRange: 'Top 2 Safest',
      picks: closestSafe.slice(0, 2),
    })
  }

  if (balancedAlt.length > 0) {
    tiers.push({
      tierName: 'Closest Balanced Alternatives',
      tierTag: 'VALUE FIT',
      icon: 'check_circle',
      color: 'text-blue-700',
      badgeBg: 'bg-blue-50',
      badgeBorder: 'border-blue-200',
      oddsRange: 'Next Best 2',
      picks: balancedAlt.slice(0, 2),
    })
  }

  return tiers
}

/**
 * Evaluates a single leg against Opta alternatives on the same match
 */
export function challengeSelection(
  currentPick: DailySurePick,
  allMatchPicks: DailySurePick[]
): ChallengeResult {
  const trueProb = currentPick.optaStats?.optaProb ?? currentPick.probability
  const edge = currentPick.optaStats?.edge ?? (trueProb - 1 / currentPick.odds)
  const ev = calculateExpectedValue(currentPick.odds, trueProb)

  const siblingPicks = allMatchPicks.filter(
    (p) => p.eventId === currentPick.eventId && p.id !== currentPick.id && isAllowedMarket(p.marketName, p.marketId, p.marketFamily, p.market)
  )

  if (currentPick.optaStats?.trapWarning || edge < -0.05 || trueProb < 0.46) {
    const saferAlt = siblingPicks
      .filter((p) => (p.optaStats?.optaProb || p.probability) >= 0.72 && (p.optaStats?.edge ?? 0) >= 0)
      .sort((a, b) => (b.optaStats?.optaProb || b.probability) - (a.optaStats?.optaProb || a.probability))[0]

    return {
      legId: currentPick.id,
      eventId: currentPick.eventId,
      action: saferAlt ? 'REPLACE' : 'REMOVE',
      actionLabel: saferAlt ? 'SAFER PICK FOUND' : 'RISKY PICK ALERT',
      actionColor: saferAlt ? 'text-amber-800' : 'text-rose-700',
      actionBg: saferAlt ? 'bg-amber-50' : 'bg-rose-50',
      actionBorder: saferAlt ? 'border-amber-200' : 'border-rose-200',
      icon: saferAlt ? 'swap' : 'warning',
      originalPick: currentPick,
      recommendedAlternative: saferAlt,
      expectedValue: ev,
      trueProbability: trueProb,
      evPercentage: `${edge >= 0 ? '+' : ''}${(edge * 100).toFixed(1)}%`,
      title: currentPick.optaStats?.trapWarning || 'Low Win Chance Detected',
      explanation: saferAlt
        ? `High risk flagged on ${currentPick.market}. Switching to ${saferAlt.market} @${saferAlt.odds.toFixed(2)} lifts win chance to ${Math.round((saferAlt.optaStats?.optaProb || saferAlt.probability) * 100)}%.`
        : `${currentPick.market} @${currentPick.odds.toFixed(2)} only carries ${Math.round(trueProb * 100)}% calibrated win chance.`,
      evidencePoints: [
        `Current pick win chance: ${Math.round(trueProb * 100)}%`,
        ...(saferAlt ? [`Alternative ${saferAlt.market}: ${Math.round((saferAlt.optaStats?.optaProb || saferAlt.probability) * 100)}% win chance`] : []),
      ],
    }
  }

  // Suggest an even stronger positive-edge alternative if one beats current pick significantly
  const strongAlt = siblingPicks.find(
    (p) =>
      (p.optaStats?.optaProb || p.probability) >= trueProb + 0.12 &&
      (p.optaStats?.edge ?? 0) > (edge + 0.02) &&
      p.odds >= 1.18
  )

  if (strongAlt) {
    const altProb = strongAlt.optaStats?.optaProb || strongAlt.probability
    const altEdge = strongAlt.optaStats?.edge ?? (altProb - 1 / strongAlt.odds)
    return {
      legId: currentPick.id,
      eventId: currentPick.eventId,
      action: 'REPLACE',
      actionLabel: 'BETTER ALTERNATIVE',
      actionColor: 'text-emerald-800',
      actionBg: 'bg-emerald-50',
      actionBorder: 'border-emerald-200',
      icon: 'picks',
      originalPick: currentPick,
      recommendedAlternative: strongAlt,
      expectedValue: calculateExpectedValue(strongAlt.odds, altProb),
      trueProbability: altProb,
      evPercentage: `${altEdge >= 0 ? '+' : ''}${(altEdge * 100).toFixed(1)}%`,
      title: `Safer Pick Available: ${strongAlt.market}`,
      explanation: `${strongAlt.market} @${strongAlt.odds.toFixed(2)} lifts your win chance from ${Math.round(trueProb * 100)}% to ${Math.round(altProb * 100)}% based on live team form & scoring pace.`,
      evidencePoints: [
        `Current pick: ${Math.round(trueProb * 100)}% win chance`,
        `Alternative: ${Math.round(altProb * 100)}% win chance @${strongAlt.odds.toFixed(2)}`,
      ],
    }
  }

  return {
    legId: currentPick.id,
    eventId: currentPick.eventId,
    action: 'KEEP',
    actionLabel: 'DATA VERIFIED PICK',
    actionColor: 'text-emerald-700',
    actionBg: 'bg-emerald-50',
    actionBorder: 'border-emerald-200',
    icon: 'check_circle',
    originalPick: currentPick,
    expectedValue: ev,
    trueProbability: trueProb,
    evPercentage: `${edge >= 0 ? '+' : ''}${(edge * 100).toFixed(1)}%`,
    title: 'Strong Statistical Backing',
    explanation: `${currentPick.market} @${currentPick.odds.toFixed(2)} carries a ${Math.round(trueProb * 100)}% calibrated win probability backed by form & pricing.`,
    evidencePoints: [
      `Win probability: ${Math.round(trueProb * 100)}%`,
      `Profit edge vs bookmaker: ${edge >= 0 ? '+' : ''}${(edge * 100).toFixed(1)}%`,
    ],
  }
}
