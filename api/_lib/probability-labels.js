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
  'early_payout',
  'handicap',
  'team_goals',
])

const UNMODELLED_MARKET_IDS = new Set([
  '14', '15', '16',
  '19', '20', '69', '70', '91', '92',
  '31', '32', '33', '34', '35', '36', '37', '47', '50', '51', '52', '53', '54', '56', '57', '58', '78', '79',
  '60', '63', '75', '76', '77', '83', '85', '90', '95', '96', '97',
  '136', '137', '138', '800063', '800064', '800065', '900304', '900305', '900306', '900307',
  '162', '165', '166', '177', '900300', '900301', '900302', '900303',
  '540', '541', '542', '543', '544', '545', '546', '547', '548', '549', '550', '552', '553',
  '854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833', '1179',
  '900027', '900036', '900037', '900038', '900041', '900042', '900043', '900052', '900984', '900987',
  '60000', '60010', '60011', '60012', '60020', '60021', '60022', '60045',
  '60100', '60101', '60110', '60180', '60181', '60182', '60200', '60210',
  '60300', '60301', '60302', '60303', '60304', '60305', '60306', '60307', '60308',
  '800829', '900393', '900394', '900546', '900547', '900552', '900553',
])

export function isUnmodelledMarket(pick = {}) {
  const sport = String(pick?.sport || '').toLowerCase().trim()
  if (sport === 'basketball' || sport === 'ice_hockey') return true
  const fam = String(pick?.marketFamily || '').toLowerCase().trim()
  if (UNMODELLED_FAMILIES.has(fam)) return true
  const mId = String(pick?.marketId ?? '').trim()
  if (mId && UNMODELLED_MARKET_IDS.has(mId)) return true
  const txt = `${pick?.marketName || ''} ${pick?.market || ''}`.toLowerCase()
  return /\b(corner|corners|card|cards|booking|bookings|shot|shots|sot|multigoal|streak|1up|2up|3up|drawsave|draw\s*save|never\s*down|early\s*goals?|in\s+a\s+row|any\s+team\s+over|highest\s+scoring\s+half|winning\s+margin|penalty|goalkeeper\s+save|handicap|asian\s+handicap|team\s+goals?|win\s+to\s+nil|clean\s+sheet)\b/.test(txt)
}

export function getPickRatingSource(pick = {}) {
  if (typeof pick?.rawModelProbability === 'number' && Number.isFinite(pick.rawModelProbability) && pick.rawModelProbability > 0) {
    return 'model'
  }
  if (pick?.ratingSource === 'model' || pick?.probabilitySource === 'model') {
    return 'model'
  }
  if (isUnmodelledMarket(pick)) {
    return 'market-based'
  }
  if (pick?.ratingSource === 'market-based' || pick?.probabilitySource === 'market-based') {
    return 'market-based'
  }
  if (typeof pick?.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0 && pick?.probabilitySource !== 'market-based') {
    return pick?.ofiVersion ? 'model' : 'market-based'
  }
  return 'not rated'
}

export function getPickRatingLabel(pick = {}) {
  const src = getPickRatingSource(pick)
  if (src === 'model') return 'model-rated'
  if (src === 'market-based') return 'market-based'
  return 'not rated'
}

export function formatPickProbabilityLabel(pick = {}) {
  const hasProb = typeof pick?.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0 && pick.probability <= 1
  if (isUnmodelledMarket(pick) && !(typeof pick?.rawModelProbability === 'number' && pick.rawModelProbability > 0)) {
    return hasProb ? `${Math.round(pick.probability * 100)}% (market-based)` : 'market-based'
  }
  if (!hasProb) return 'not rated'
  const pct = `${Math.round(pick.probability * 100)}%`
  return pick?.probabilitySource === 'market-based' || pick?.ratingSource === 'market-based' ? `${pct} (market-based)` : pct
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

/**
 * Computes slip-level total odds, all-win probability, expected return per 1 unit staked,
 * and a single negative-EV warning ONLY when expected return < 1.00.
 * Never fabricates probabilities when any leg is unrated.
 */
export function computeSlipMetrics(picks = []) {
  if (!Array.isArray(picks) || picks.length === 0) {
    return {
      combinedOdds: 0,
      allWinProb: null,
      allWinChancePct: null,
      expectedReturnPerUnit: null,
      isNegativeExpectedReturn: false,
      warning: null,
    }
  }

  let combinedOdds = 1.0
  let validOddsCount = 0
  let allRated = true
  let allWinProb = 1.0

  for (const p of picks) {
    const o = Number(p?.odds || 0)
    if (Number.isFinite(o) && o > 1.0) {
      combinedOdds *= o
      validOddsCount += 1
    }
    const rawProb = p?.probability
    if (typeof rawProb === 'number' && Number.isFinite(rawProb) && rawProb > 0) {
      const normalized = rawProb > 1 && rawProb <= 100 ? rawProb / 100 : rawProb
      if (normalized > 0 && normalized <= 1) {
        allWinProb *= normalized
      } else {
        allRated = false
      }
    } else {
      allRated = false
    }
  }

  const roundedOdds = validOddsCount > 0 ? Number(combinedOdds.toFixed(2)) : 0
  const probOut = allRated ? Number(allWinProb.toFixed(6)) : null
  const pctOut = probOut !== null ? Number((probOut * 100).toFixed(2)) : null
  const expectedReturnPerUnit =
    probOut !== null && roundedOdds > 1
      ? Number((probOut * roundedOdds).toFixed(2))
      : null
  const isNegativeExpectedReturn =
    expectedReturnPerUnit !== null && expectedReturnPerUnit < 1.0
  const warning = isNegativeExpectedReturn
    ? `Heads up: negative expected return — over the long run this averages about ${expectedReturnPerUnit.toFixed(2)}x back per 1.00 staked (bookmaker margin), so keep your stake light.`
    : null

  return {
    combinedOdds: roundedOdds,
    allWinProb: probOut,
    allWinChancePct: pctOut,
    expectedReturnPerUnit,
    isNegativeExpectedReturn,
    warning,
  }
}

export function formatSlipMetricsSummary(picks = []) {
  const m = computeSlipMetrics(picks)
  return {
    totalOddsLabel: m.combinedOdds > 0 ? `@${m.combinedOdds.toFixed(2)}x` : '—',
    allWinChanceLabel: m.allWinChancePct !== null ? `${m.allWinChancePct}%` : 'not rated',
    expectedReturnLabel: m.expectedReturnPerUnit !== null ? `${m.expectedReturnPerUnit.toFixed(2)} back per 1 staked` : 'not rated',
    warning: m.warning,
  }
}
