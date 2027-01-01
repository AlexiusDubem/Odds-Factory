/**
 * Honest Probability Labelling for Web UI (Zero Fake/Default Percentages).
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
  '14', '16',
  '19', '20', '69', '70', '91', '92',
  '31', '32', '33', '34', '35', '36', '37', '47', '50', '51', '56', '57', '58', '78', '79',
  '60', '63', '75', '76', '77', '83', '85', '90', '95', '96', '97',
  '136', '137', '138',
  '166', '177', '900300', '900301', '900302', '900303',
  '540', '541', '542', '543', '544', '545', '546', '547', '548', '549', '550', '552', '553',
  '854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833', '1179', '900042', '900043', '900984',
  '60000', '60100', '60110', '60180', '60200', '60210', '60300', '60301', '60303', '60304', '60306', '60307',
  '900393', '900394', '900546', '900547', '900552', '900553',
])

export function isUnmodelledMarket(pick?: {
  marketFamily?: string
  marketName?: string
  market?: string
  marketId?: string | number
}): boolean {
  const fam = String(pick?.marketFamily || '').toLowerCase().trim()
  if (UNMODELLED_FAMILIES.has(fam)) return true
  const mId = String(pick?.marketId ?? '').trim()
  if (mId && UNMODELLED_MARKET_IDS.has(mId)) return true
  const txt = `${pick?.marketName || ''} ${pick?.market || ''}`.toLowerCase()
  return /\b(corner|corners|card|cards|booking|bookings|shot|shots|sot|multigoal|streak|1up|2up|handicap|asian\s+handicap|team\s+goals?|win\s+to\s+nil|clean\s+sheet)\b/.test(txt)
}

export function getPickRatingLabel(pick?: {
  probability?: number | null
  rawModelProbability?: number | null
  marketFamily?: string
  marketName?: string
  market?: string
  marketId?: string | number
  probabilitySource?: string
  ofiVersion?: string | null
}): 'model-rated' | 'market-based' | 'not rated' {
  if (typeof pick?.rawModelProbability === 'number' && Number.isFinite(pick.rawModelProbability) && pick.rawModelProbability > 0) {
    return 'model-rated'
  }
  if (isUnmodelledMarket(pick)) return 'market-based'
  if (pick?.probabilitySource === 'market-based') return 'market-based'
  if (typeof pick?.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0) {
    return pick?.ofiVersion ? 'model-rated' : 'market-based'
  }
  return 'not rated'
}

export function formatPickProbabilityLabel(pick?: {
  probability?: number | null
  rawModelProbability?: number | null
  marketFamily?: string
  marketName?: string
  market?: string
  marketId?: string | number
  probabilitySource?: string
}): string {
  const hasProb =
    typeof pick?.probability === 'number' &&
    Number.isFinite(pick.probability) &&
    pick.probability > 0 &&
    pick.probability <= 1

  if (isUnmodelledMarket(pick) && !(typeof pick?.rawModelProbability === 'number' && pick.rawModelProbability > 0)) {
    return hasProb ? `${Math.round(pick!.probability! * 100)}% · market-based` : 'market-based'
  }
  if (!hasProb) return 'not rated'
  return pick?.probabilitySource === 'market-based' ? `${Math.round(pick!.probability! * 100)}% · market-based` : `${Math.round(pick!.probability! * 100)}%`
}

export function computeSlipWinChancePct(picks: Array<{ probability?: number | null }> = []): number | null {
  if (!Array.isArray(picks) || picks.length === 0) return null
  let prod = 1
  for (const p of picks) {
    const raw = p?.probability
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return null
    }
    const prob = raw > 1 && raw <= 100 ? raw / 100 : raw
    if (prob <= 0 || prob > 1) return null
    prod *= prob
  }
  return Number((prod * 100).toFixed(1))
}

export function formatSlipWinChanceLabel(
  survivalPctOrPicks: number | null | undefined | Array<{ probability?: number | null }>
): string {
  const pct = Array.isArray(survivalPctOrPicks)
    ? computeSlipWinChancePct(survivalPctOrPicks)
    : typeof survivalPctOrPicks === 'number' && Number.isFinite(survivalPctOrPicks) && survivalPctOrPicks > 0
      ? survivalPctOrPicks
      : null
  return pct != null ? `${Math.round(pct)}%` : 'not rated'
}

export interface SlipMetrics {
  combinedOdds: number
  allWinProb: number | null
  allWinChancePct: number | null
  expectedReturnPerUnit: number | null
  isNegativeExpectedReturn: boolean
  warning: string | null
}

export function computeSlipMetrics(
  picks: Array<{ odds?: number | null; probability?: number | null }> = []
): SlipMetrics {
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

export function formatSlipMetricsSummary(
  picks: Array<{ odds?: number | null; probability?: number | null }> = []
) {
  const m = computeSlipMetrics(picks)
  return {
    totalOddsLabel: m.combinedOdds > 0 ? `@${m.combinedOdds.toFixed(2)}x` : '—',
    allWinChanceLabel: m.allWinChancePct !== null ? `${m.allWinChancePct}%` : 'not rated',
    expectedReturnLabel: m.expectedReturnPerUnit !== null ? `${m.expectedReturnPerUnit.toFixed(2)} back per 1 staked` : 'not rated',
    warning: m.warning,
  }
}

