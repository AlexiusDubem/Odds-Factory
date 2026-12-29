/**
 * Honest Probability Labelling & Slip Win-Chance Helpers (Zero Fake/Default Percentages).
 *
 * Rules:
 * - Never default missing probabilities to 65%, 75%, 78%, or 0.94/odds.
 * - Unmodelled markets (corners, cards/bookings, shots, combos, specials) -> "market-based".
 * - Unknown / unrated probabilities -> "not rated".
 */

const UNMODELLED_FAMILIES = new Set([
  'corners',
  'cards',
  'cards_bookings',
  'bookings',
  'shots',
  'combos',
  'specials',
])

const UNMODELLED_MARKET_IDS = new Set([
  '136', '137', '138',
  '166', '177', '900300', '900301', '900302', '900303',
  '900393', '900394', '900546', '900547', '900552', '900553',
])

export function isUnmodelledMarket(pick = {}) {
  const fam = String(pick?.marketFamily || '').toLowerCase().trim()
  if (UNMODELLED_FAMILIES.has(fam)) return true
  const mId = String(pick?.marketId ?? '').trim()
  if (mId && UNMODELLED_MARKET_IDS.has(mId)) return true
  const txt = `${pick?.marketName || ''} ${pick?.market || ''}`.toLowerCase()
  return /\b(corner|corners|card|cards|booking|bookings|shot|shots|sot|multigoal|streak)\b/.test(txt)
}

export function getPickRatingSource(pick = {}) {
  if (typeof pick?.rawModelProbability === 'number' && Number.isFinite(pick.rawModelProbability) && pick.rawModelProbability > 0) {
    return 'model'
  }
  if (isUnmodelledMarket(pick)) {
    return 'market-based'
  }
  if (typeof pick?.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0 && pick?.probabilitySource !== 'market-based') {
    return pick?.ofiVersion ? 'model' : 'market-based'
  }
  return 'not rated'
}

export function formatPickProbabilityLabel(pick = {}) {
  const hasProb = typeof pick?.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0 && pick.probability <= 1
  if (isUnmodelledMarket(pick) && !(typeof pick?.rawModelProbability === 'number' && pick.rawModelProbability > 0)) {
    return hasProb ? `${Math.round(pick.probability * 100)}% (market-based)` : 'market-based'
  }
  if (!hasProb) return 'not rated'
  const pct = `${Math.round(pick.probability * 100)}%`
  return pick?.probabilitySource === 'market-based' ? `${pct} (market-based)` : pct
}

export function computeSlipWinChancePct(picks = []) {
  if (!Array.isArray(picks) || picks.length === 0) return null
  const validProbs = picks.map((p) =>
    typeof p?.probability === 'number' && Number.isFinite(p.probability) && p.probability > 0 && p.probability <= 1
      ? p.probability
      : null
  )
  if (validProbs.some((v) => v === null)) return null
  const product = validProbs.reduce((acc, v) => acc * v, 1)
  return Number((product * 100).toFixed(1))
}

export function formatSlipWinChanceLabel(picksOrPct) {
  if (typeof picksOrPct === 'number' && Number.isFinite(picksOrPct) && picksOrPct > 0) {
    return `${picksOrPct}%`
  }
  if (Array.isArray(picksOrPct)) {
    const pct = computeSlipWinChancePct(picksOrPct)
    return pct !== null ? `${pct}%` : 'not rated'
  }
  return 'not rated'
}
