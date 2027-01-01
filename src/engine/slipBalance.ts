/**
 * Odds Factory — Frontend Slip Market Balance Enforcer (Parity with api/_lib/slip-balance.js)
 *
 * Enforces:
 * - Mix markets by default (unless explicit user market selection overrides).
 * - Max 2 per balance group up to 12 games; max 20% above 12 games (floor(n * 0.20)).
 * - All first-half markets grouped together as 'first_half'.
 * - No same balance group back to back.
 * - One pick per match (unique eventId / fixtureId).
 * - No blanket ban on handicap.
 */

const FIRST_HALF_MARKET_IDS = new Set([
  '60', '61', '62', '63', '64', '65', '66', '68', '69', '70', '71', '74',
  '75', '76', '77', '78', '79', '81', '173', '174', '175', '176', '177',
  '180', '181', '182', '183', '540', '542', '552', '819', '800064',
  '800238', '800285', '810001', '900031', '900032', '900036', '900037',
  '900039', '900042', '900054', '900302', '900303',
])

export interface BalanceableItem {
  marketId?: string | number | null
  marketName?: string | null
  market?: string | null
  marketFamily?: string | null
  badgeLabel?: string | null
  eventId?: string | null
  fixtureId?: string | null
}

export function isFirstHalfItem(item: BalanceableItem): boolean {
  const mId = String(item.marketId ?? '').trim()
  if (FIRST_HALF_MARKET_IDS.has(mId)) return true
  const text = `${item.marketName || ''} ${item.market || ''} ${item.badgeLabel || ''}`.toLowerCase()
  return (
    /\b1st\s*half\b/.test(text) ||
    /\bfirst\s*half\b/.test(text) ||
    /\b1h\b/.test(text) ||
    /\bht\b/.test(text) ||
    /\bhalf[-\s]?time\b/.test(text)
  )
}

export function getBalanceGroup(item: BalanceableItem): string {
  if (isFirstHalfItem(item)) return 'first_half'
  const fam = String(item.marketFamily || '').trim().toLowerCase()
  if (fam) return fam
  const text = `${item.marketName || ''} ${item.market || ''}`.toLowerCase()
  if (text.includes('handicap')) return 'handicap'
  if (text.includes('corner')) return 'corners'
  if (text.includes('double chance')) return 'double_chance'
  if (text.includes('draw no bet') || /\bdnb\b/.test(text)) return 'dnb'
  if (text.includes('1up') || text.includes('2up')) return 'early_payout'
  if (text.includes('card') || text.includes('booking')) return 'cards'
  if (text.includes('shot')) return 'shots'
  if (text.includes('&') || /\bor\s+(gg|over|under|any clean sheet)\b/.test(text) || text.includes('clean sheet')) return 'combos'
  if (text.includes('gg') || text.includes('btts')) return 'btts'
  if (text.includes('over') || text.includes('under')) return 'goals'
  if (text.includes('1x2') || text.includes('straight win')) return 'match_result'
  return 'specials'
}

export function getMaxPerBalanceGroup(totalLegs: number, availableGroups?: number): number {
  const n = Math.max(1, Math.floor(Number(totalLegs) || 1))
  // Sports with few market families (e.g. Basketball has 4, Ice Hockey has 5) cannot physically
  // reach 10-30 legs under a flat cap of 2 — scale proportionally while still rotating every family.
  if (typeof availableGroups === 'number' && availableGroups > 0 && availableGroups <= 5) {
    return Math.max(2, Math.ceil(n / availableGroups) + 1)
  }
  if (n <= 12) return 2
  return Math.max(2, Math.floor(n * 0.2))
}

export function orderItemsWithoutConsecutiveRepeats<T>(
  items: T[],
  getGroup: (item: T) => string
): T[] {
  if (items.length <= 1) return [...items]
  const queues = new Map<string, T[]>()
  for (const item of items) {
    const grp = getGroup(item)
    if (!queues.has(grp)) queues.set(grp, [])
    queues.get(grp)!.push(item)
  }

  const ordered: T[] = []
  let prevGroup: string | null = null

  while (ordered.length < items.length) {
    let bestGroup: string | null = null
    let bestLen = -1
    let bestOrigIdx = Infinity

    for (const [grp, q] of queues.entries()) {
      if (q.length === 0 || grp === prevGroup) continue
      const origIdx = items.indexOf(q[0])
      if (q.length > bestLen || (q.length === bestLen && origIdx < bestOrigIdx)) {
        bestLen = q.length
        bestOrigIdx = origIdx
        bestGroup = grp
      }
    }

    if (!bestGroup) {
      for (const [grp, q] of queues.entries()) {
        if (q.length > 0) {
          bestGroup = grp
          break
        }
      }
    }

    if (!bestGroup) break
    ordered.push(queues.get(bestGroup)!.shift()!)
    prevGroup = bestGroup
  }

  return ordered
}
