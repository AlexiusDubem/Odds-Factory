/**
 * Odds Factory — Market Funnel & Slip Balance Audit Utilities
 *
 * Tracks exact available (raw SportyBet outcomes), qualified (post-scoring),
 * and selected (in assembled slips) counts per market family and specific market,
 * plus slip-level repetition diagnostics (handicap, first-half, consecutive repeats).
 */

import { getSportyMarketFamily } from './opta-engine.js'

const FIRST_HALF_MARKET_IDS = new Set([
  '60', '61', '62', '63', '64', '65', '66', '68', '69', '70', '71', '74',
  '75', '76', '77', '78', '79', '81', '173', '174', '175', '176', '177',
  '180', '181', '182', '183', '540', '542', '552', '819', '800064',
  '800238', '800285', '810001', '900031', '900032', '900036', '900037',
  '900039', '900042', '900054', '900302', '900303',
])

export function isFirstHalfMarket(pickOrMeta = {}) {
  const mId = String(pickOrMeta.marketId ?? pickOrMeta.id ?? '').trim()
  if (FIRST_HALF_MARKET_IDS.has(mId)) return true
  const text = `${pickOrMeta.marketName || ''} ${pickOrMeta.market || ''} ${pickOrMeta.badgeLabel || ''}`.toLowerCase()
  return (
    /\b1st\s*half\b/.test(text) ||
    /\bfirst\s*half\b/.test(text) ||
    /\b1h\b/.test(text) ||
    /\bht\b/.test(text) ||
    /\bhalf[-\s]?time\b/.test(text)
  )
}

export function getAuditBalanceGroup(pickOrMeta = {}) {
  if (isFirstHalfMarket(pickOrMeta)) return 'first_half'
  const rawFam = String(pickOrMeta.marketFamily || '').trim().toLowerCase()
  if (rawFam) return rawFam
  return getSportyMarketFamily(
    String(pickOrMeta.marketId ?? pickOrMeta.id ?? ''),
    String(pickOrMeta.marketName || pickOrMeta.market || '')
  )
}

export function createMarketAuditCollector() {
  return {
    availableByFamily: Object.create(null),
    availableByMarket: Object.create(null),
    qualifiedByFamily: Object.create(null),
    qualifiedByMarket: Object.create(null),
    totalAvailable: 0,
    totalQualified: 0,
  }
}

export function recordAvailableOutcome(collector, { marketId, marketName = '', marketFamily = '', odds } = {}) {
  if (!collector) return
  const numOdds = Number(odds)
  if (!Number.isFinite(numOdds) || numOdds <= 1.01) return
  const mId = String(marketId ?? '').trim()
  const fam = marketFamily || getSportyMarketFamily(mId, marketName)
  const mKey = `${mId}:${String(marketName || 'Unknown').trim()}`
  collector.totalAvailable += 1
  collector.availableByFamily[fam] = (collector.availableByFamily[fam] || 0) + 1
  collector.availableByMarket[mKey] = (collector.availableByMarket[mKey] || 0) + 1
}

export function recordQualifiedPick(collector, pick = {}) {
  if (!collector || !pick) return
  const mId = String(pick.marketId ?? '').trim()
  const mName = String(pick.marketName || pick.market || 'Unknown').trim()
  const fam = pick.marketFamily || getSportyMarketFamily(mId, mName)
  const mKey = `${mId}:${mName}`
  collector.totalQualified += 1
  collector.qualifiedByFamily[fam] = (collector.qualifiedByFamily[fam] || 0) + 1
  collector.qualifiedByMarket[mKey] = (collector.qualifiedByMarket[mKey] || 0) + 1
}

export function summarizeMarketAudit(collector, selectedPicks = []) {
  const selectedByFamily = Object.create(null)
  const selectedByMarket = Object.create(null)
  const selectedByGroup = Object.create(null)

  for (const p of (selectedPicks || [])) {
    if (!p) continue
    const mId = String(p.marketId ?? '').trim()
    const mName = String(p.marketName || p.market || 'Unknown').trim()
    const fam = p.marketFamily || getSportyMarketFamily(mId, mName)
    const grp = getAuditBalanceGroup(p)
    const mKey = `${mId}:${mName}`
    selectedByFamily[fam] = (selectedByFamily[fam] || 0) + 1
    selectedByMarket[mKey] = (selectedByMarket[mKey] || 0) + 1
    selectedByGroup[grp] = (selectedByGroup[grp] || 0) + 1
  }

  const allFamilies = new Set([
    ...Object.keys(collector?.availableByFamily || {}),
    ...Object.keys(collector?.qualifiedByFamily || {}),
    ...Object.keys(selectedByFamily),
  ])

  const byFamily = {}
  for (const fam of [...allFamilies].sort()) {
    const available = collector?.availableByFamily?.[fam] || 0
    const qualified = collector?.qualifiedByFamily?.[fam] || 0
    const selected = selectedByFamily[fam] || 0
    byFamily[fam] = {
      available,
      qualified,
      selected,
      qualificationRatePct: available > 0 ? Number(((qualified / available) * 100).toFixed(1)) : 0,
    }
  }

  const allMarkets = new Set([
    ...Object.keys(collector?.availableByMarket || {}),
    ...Object.keys(collector?.qualifiedByMarket || {}),
    ...Object.keys(selectedByMarket),
  ])

  const byMarket = [...allMarkets]
    .map((key) => {
      const [marketId, ...rest] = key.split(':')
      const marketName = rest.join(':')
      const available = collector?.availableByMarket?.[key] || 0
      const qualified = collector?.qualifiedByMarket?.[key] || 0
      const selected = selectedByMarket[key] || 0
      return {
        key,
        marketId,
        marketName,
        marketFamily: getSportyMarketFamily(marketId, marketName),
        balanceGroup: getAuditBalanceGroup({ marketId, marketName }),
        available,
        qualified,
        selected,
        qualificationRatePct: available > 0 ? Number(((qualified / available) * 100).toFixed(1)) : 0,
      }
    })
    .sort((a, b) => (b.selected - a.selected) || (b.qualified - a.qualified) || (b.available - a.available))

  return {
    totals: {
      available: collector?.totalAvailable || 0,
      qualified: collector?.totalQualified || 0,
      selected: (selectedPicks || []).length,
    },
    byFamily,
    selectedByGroup,
    byMarket,
  }
}

export function auditSlipBreakdown(legs = []) {
  const familyCounts = {}
  const balanceGroupCounts = {}
  const marketCounts = {}
  const eventCounts = {}
  let backToBackRepeats = 0
  let prevGroup = null

  for (const leg of (legs || [])) {
    const mId = String(leg.marketId ?? '').trim()
    const mName = String(leg.marketName || leg.market || 'Unknown').trim()
    const fam = leg.marketFamily || getSportyMarketFamily(mId, mName)
    const grp = getAuditBalanceGroup({ ...leg, marketId: mId, marketName: mName, marketFamily: fam })
    const mKey = `${mId}:${mName}`
    const evId = String(leg.eventId || leg.matchId || `${leg.homeTeam || ''}_${leg.awayTeam || ''}`)

    familyCounts[fam] = (familyCounts[fam] || 0) + 1
    balanceGroupCounts[grp] = (balanceGroupCounts[grp] || 0) + 1
    marketCounts[mKey] = (marketCounts[mKey] || 0) + 1
    eventCounts[evId] = (eventCounts[evId] || 0) + 1

    if (prevGroup && prevGroup === grp) {
      backToBackRepeats += 1
    }
    prevGroup = grp
  }

  const duplicateEvents = Object.entries(eventCounts)
    .filter(([, count]) => count > 1)
    .map(([eventId, count]) => ({ eventId, count }))

  const maxAllowedPerGroup = (legs || []).length <= 12
    ? 2
    : Math.max(2, Math.floor((legs || []).length * 0.2))

  const balanceViolations = Object.entries(balanceGroupCounts)
    .filter(([, count]) => count > maxAllowedPerGroup)
    .map(([group, count]) => ({ group, count, maxAllowed: maxAllowedPerGroup }))

  return {
    totalLegs: (legs || []).length,
    maxAllowedPerGroup,
    familyCounts,
    balanceGroupCounts,
    marketCounts,
    backToBackRepeats,
    duplicateEvents,
    balanceViolations,
    isBalanced: backToBackRepeats === 0 && duplicateEvents.length === 0 && balanceViolations.length === 0,
  }
}
