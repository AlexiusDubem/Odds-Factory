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
])

export function isUnmodelledMarket(pick?: {
  marketFamily?: string
  marketName?: string
  market?: string
  marketId?: string | number
}): boolean {
  const fam = String(pick?.marketFamily || '').toLowerCase().trim()
  if (UNMODELLED_FAMILIES.has(fam)) return true
  const txt = `${pick?.marketName || ''} ${pick?.market || ''}`.toLowerCase()
  return /\b(corner|corners|card|cards|booking|bookings|shot|shots|sot|multigoal|streak)\b/.test(txt)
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
  return `${Math.round(pick!.probability! * 100)}%`
}

export function computeSlipWinChancePct(picks: Array<{ probability?: number | null }> = []): number | null {
  if (!Array.isArray(picks) || picks.length === 0) return null
  let prod = 1
  for (const p of picks) {
    if (typeof p?.probability !== 'number' || !Number.isFinite(p.probability) || p.probability <= 0 || p.probability > 1) {
      return null
    }
    prod *= p.probability
  }
  return Number((prod * 100).toFixed(1))
}
