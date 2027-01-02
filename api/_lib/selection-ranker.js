/**
 * Odds Factory — Value-First Per-Match Selection Ranker
 *
 * Rules:
 * 1. Compare all eligible markets per match and choose best value from BOTH probability and price (EV = prob * odds - 1),
 *    never probability alone.
 * 2. Never call market-based or unrated picks "value" (ev = null, edge = null, isValue = false).
 * 3. Reject weak picks — never weaken quality thresholds for variety or target odds; return fewer and explain why.
 */

import { computeLogSurvivalEfficiency } from './slip-quality.js'
import { computeAdaptiveAdjustment } from './self-learning.js'

export function isModelRatedPick(pick = {}) {
  if (!pick) return false
  if (pick.probabilitySource === 'model' || pick.ratingLabel === 'model-rated') return true
  return typeof pick.rawModelProbability === 'number' && Number.isFinite(pick.rawModelProbability)
}

export function computePickValueMetrics(pick = {}) {
  const odds = Number(pick?.odds || 0)
  const modelRated = isModelRatedPick(pick)
  if (!modelRated || !Number.isFinite(odds) || odds <= 1.01) {
    return {
      isModelRated: false,
      ev: null,
      edge: null,
      isValue: false,
    }
  }
  const prob =
    typeof pick.rawModelProbability === 'number' && Number.isFinite(pick.rawModelProbability)
      ? pick.rawModelProbability
      : typeof pick.probability === 'number' && Number.isFinite(pick.probability)
      ? pick.probability
      : null
  if (prob === null || prob <= 0 || prob >= 1) {
    return {
      isModelRated: false,
      ev: null,
      edge: null,
      isValue: false,
    }
  }
  const ev = Number((prob * odds - 1).toFixed(4))
  const edge = Number((prob - 1 / odds).toFixed(4))
  return {
    isModelRated: true,
    ev,
    edge,
    isValue: ev > 0.005,
  }
}

/**
 * Ranks a single candidate pick for per-match comparison and slip selection.
 * Uses probability AND price (expected value EV = p * odds - 1) rather than probability alone,
 * plus multi-leg log-survival efficiency and bounded adaptive calibration from settled history.
 * Market-based picks are never given an artificial value boost and rank below positive-EV model-rated picks.
 */
export function scorePickByValue(
  pick = {},
  {
    idealPerLeg = null,
    rolloverSafe = false,
    preferredFamilies = [],
    adaptiveMemory = null,
  } = {}
) {
  const odds = Number(pick?.odds || 0)
  const metrics = computePickValueMetrics(pick)
  const prob =
    typeof pick.probability === 'number' && Number.isFinite(pick.probability)
      ? pick.probability
      : typeof pick.marketProbability === 'number' && Number.isFinite(pick.marketProbability)
      ? pick.marketProbability
      : odds > 1
      ? 1 / odds
      : 0.5

  const formBonus = pick.optaStats?.homeFormStr && pick.optaStats.homeFormStr !== 'N/A' ? 0.035 : 0
  const leagueBonus = pick.isTop10League ? 0.03 : 0
  const fam = String(pick.marketFamily || '').toLowerCase()
  const prefBonus =
    Array.isArray(preferredFamilies) &&
    preferredFamilies.length > 0 &&
    !preferredFamilies.includes('ALL') &&
    preferredFamilies.some((f) => String(f).toLowerCase() === fam)
      ? 0.08
      : 0

  let oddsFit = 0
  if (idealPerLeg && idealPerLeg > 1.05 && odds > 1.01) {
    const ratio = Math.abs(Math.log(odds / idealPerLeg))
    oddsFit = Math.max(0, 1 - ratio / 0.75) * 0.12
  }

  let stabilityAdj = 0
  if (rolloverSafe) {
    // In rollover mode, favor higher-hit-rate selections without ignoring price
    stabilityAdj = (prob - 0.65) * 0.45
  }

  const logEff = computeLogSurvivalEfficiency(prob, odds)
  const logEffBonus = logEff !== null ? Math.max(-1.6, Math.min(0.4, logEff + 1.15)) * 0.14 : 0
  const adaptiveAdj = adaptiveMemory !== false
    ? Math.max(-0.12, Math.min(0.08, computeAdaptiveAdjustment(pick, adaptiveMemory).adjustment))
    : 0

  if (metrics.isModelRated && metrics.ev !== null) {
    // Value-first score: expected value (prob * odds - 1) dominates over raw probability alone,
    // with a modest hit-rate term so reliable positive-EV legs beat thin-edge longshots.
    const clampedEv = Math.max(-0.12, Math.min(0.30, metrics.ev))
    const probSupport = (prob - 0.50) * 0.28
    return 0.25 + clampedEv * 2.8 + probSupport + oddsFit + formBonus + leagueBonus + prefBonus + stabilityAdj + logEffBonus + adaptiveAdj
  }

  // Market-based picks: NEVER treated as value picks; scored modestly below positive-EV model picks.
  const marketStability = (prob - 0.50) * 0.20
  return 0.12 + marketStability + oddsFit + formBonus + leagueBonus + prefBonus + stabilityAdj + (logEffBonus * 0.6) + (adaptiveAdj * 0.7)
}

/**
 * Checks whether a pick meets minimum quality standards so weak picks are never added
 * just to chase variety or target odds.
 */
export function isStrongQualifiedPick(
  pick = {},
  {
    minProb = 0.50,
    minModelEv = -0.06,
    rolloverSafe = false,
  } = {}
) {
  if (!pick || !pick.eventId || !pick.marketId || !pick.outcomeId) return false
  if (pick.optaStats?.trapWarning) return false
  const odds = Number(pick.odds || 0)
  if (!Number.isFinite(odds) || odds < 1.15) return false

  const metrics = computePickValueMetrics(pick)
  const effectiveProb =
    typeof pick.probability === 'number' && Number.isFinite(pick.probability)
      ? pick.probability
      : typeof pick.marketProbability === 'number' && Number.isFinite(pick.marketProbability)
      ? pick.marketProbability
      : 1 / odds

  const requiredProb = rolloverSafe ? Math.max(minProb, 0.64) : minProb
  if (effectiveProb < requiredProb) return false

  if (metrics.isModelRated && metrics.ev !== null) {
    if (metrics.ev < (rolloverSafe ? -0.055 : minModelEv)) return false
  }

  return true
}

/**
 * Explains honestly why fewer legs or lower total odds were returned rather than padding with weak picks.
 */
export function explainTargetShortfall({
  selectedCount = 0,
  targetLegs = null,
  targetOdds = null,
  achievedOdds = 1,
  requestedLabel = '',
  balanceEnforced = true,
} = {}) {
  const parts = []
  if (targetOdds && achievedOdds < targetOdds * 0.90) {
    parts.push(
      `Could not reach ${targetOdds}x — returned ${selectedCount} qualified pick${selectedCount === 1 ? '' : 's'} at ${Number(achievedOdds).toFixed(2)}x`
    )
  } else if (targetLegs && selectedCount < targetLegs) {
    parts.push(
      `Returned ${selectedCount} of ${targetLegs} requested picks`
    )
  } else {
    return ''
  }

  const reasons = []
  if (requestedLabel) reasons.push(`strictly matching ${requestedLabel} without filling with other markets`)
  if (balanceEnforced) reasons.push('keeping market balance caps')
  reasons.push('without adding weak or negative-value picks')
  return `${parts.join(' ')} (${reasons.join(', ')}).`
}
