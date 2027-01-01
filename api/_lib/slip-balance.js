/**
 * Odds Factory — Canonical Slip Market Balance Enforcer
 *
 * Enforced in code across Web Chat, Telegram, WhatsApp Cloud, and WhatsApp Gateway:
 * 1. Mix markets by default (unless user explicitly requests specific market(s)).
 * 2. Max 2 picks per balance group up to 12 games; max 20% above 12 games (floor(n * 0.20)).
 * 3. Count ALL first-half markets (1H 1X2, 1H O/U, 1H GG/NG, 1H DC, 1H Corners, etc.) as their own group ('first_half').
 * 4. No same balance group back to back (consecutive legs must differ in group).
 * 5. Strictly one pick per match (unique eventId).
 * 6. No blanket ban on handicap — handicap participates under the exact same cap as every other group.
 * 7. Explicit user market requests override the balance caps and consecutive-group rule.
 */

import { getAuditBalanceGroup, isFirstHalfMarket } from './market-audit.js'

export function getBalanceGroup(pick = {}) {
  return getAuditBalanceGroup(pick)
}

export { isFirstHalfMarket }

/**
 * Max picks allowed per balance group for a slip of `totalLegs` games:
 * - Up to 12 games: max 2 per group.
 * - Above 12 games: max 20% of games (floor(n * 0.20), minimum 2).
 */
export function getMaxPerBalanceGroup(totalLegs = 10, availableGroups = null) {
  const n = Math.max(1, Math.floor(Number(totalLegs) || 1))
  // Sports with few market families (Basketball = 4, Ice Hockey = 5) cannot reach 12-30 legs
  // if capped at 2 per group — scale proportionally so they mix all families without blocking target odds.
  if (typeof availableGroups === 'number' && availableGroups > 0 && availableGroups <= 5) {
    return Math.max(2, Math.ceil(n / availableGroups) + 1)
  }
  if (n <= 12) return 2
  return Math.max(2, Math.floor(n * 0.20))
}

/**
 * Reorders `legs` so no two consecutive legs share the same balance group whenever feasible,
 * preserving relative quality order inside each balance group.
 */
export function orderWithoutConsecutiveRepeats(legs = []) {
  if (!Array.isArray(legs) || legs.length <= 1) return [...(legs || [])]

  const queues = new Map()
  for (const leg of legs) {
    const grp = getBalanceGroup(leg)
    if (!queues.has(grp)) queues.set(grp, [])
    queues.get(grp).push(leg)
  }

  const ordered = []
  let prevGroup = null

  while (ordered.length < legs.length) {
    // Pick from the remaining group with the largest backlog that differs from prevGroup.
    // Tie-break by earliest original order (first element index in input).
    let bestGroup = null
    let bestLen = -1
    let bestOrigIdx = Infinity

    for (const [grp, q] of queues.entries()) {
      if (q.length === 0) continue
      if (grp === prevGroup) continue
      const origIdx = legs.indexOf(q[0])
      if (q.length > bestLen || (q.length === bestLen && origIdx < bestOrigIdx)) {
        bestLen = q.length
        bestOrigIdx = origIdx
        bestGroup = grp
      }
    }

    if (!bestGroup) {
      // Only happens if one group has > ceil(N/2) legs (e.g. explicit override)
      for (const [grp, q] of queues.entries()) {
        if (q.length > 0) {
          bestGroup = grp
          break
        }
      }
    }

    const nextLeg = queues.get(bestGroup).shift()
    ordered.push(nextLeg)
    prevGroup = bestGroup
  }

  return ordered
}

/**
 * Enforces strict balance caps and one-pick-per-match on a candidate list of per-event option arrays.
 * Each element of `eventOptionLists` is an array of qualified picks for ONE distinct event,
 * already ordered best-first for that event.
 *
 * Never adds unguarded fallback legs that violate the cap or duplicate an event.
 */
export function selectBalancedSlipLegs(
  eventOptionLists = [],
  {
    targetOdds = null,
    targetLegs = null,
    maxLegs = 12,
    explicitMarketOverride = false,
    stopRatio = 0.94,
    minLegsWhenTarget = 2,
  } = {}
) {
  const safeMaxLegs = Math.max(1, Math.floor(Number(maxLegs) || 12))
  const safeTargetOdds = targetOdds && Number(targetOdds) > 1 ? Number(targetOdds) : null
  const safeTargetLegs = targetLegs && Number(targetLegs) >= 1 ? Math.floor(Number(targetLegs)) : null
  const legLimit = safeTargetLegs ? Math.min(safeMaxLegs, safeTargetLegs) : safeMaxLegs

  // Determine the final cap dynamically so final count[g] <= getMaxPerBalanceGroup(finalN) ALWAYS holds.
  // We start with an initial cap based on planned leg count, then trim/verify against actual selected.length.
  const plannedN = safeTargetLegs || Math.min(legLimit, eventOptionLists.length || legLimit)
  const optionsByEventId = new Map()
  const distinctGroups = new Set()
  let hasNonFootball = false
  let hasFootball = false
  for (const options of eventOptionLists) {
    if (!Array.isArray(options) || options.length === 0) continue
    const evId = String(options[0].eventId || options[0].matchId || '').trim()
    if (evId && !optionsByEventId.has(evId)) optionsByEventId.set(evId, options)
    for (const opt of options) {
      distinctGroups.add(getBalanceGroup(opt))
      const sp = String(opt?.sport || '').toLowerCase()
      if (sp === 'basketball' || sp === 'ice_hockey') hasNonFootball = true
      else hasFootball = true
    }
  }
  // Only relax flat max-2 cap for non-football sports (Basketball = 4 families, Ice Hockey = 5 families)
  // so Football's strict max-2 / 20% rule stays untouched.
  const limitedSportGroupCount =
    hasNonFootball && !hasFootball && distinctGroups.size > 0 && distinctGroups.size <= 5
      ? distinctGroups.size
      : null

  const runPassWithCap = (cap) => {
    const selected = []
    const usedEventIds = new Set()
    const groupCounts = Object.create(null)
    let combinedOdds = 1.0

    for (const options of eventOptionLists) {
      if (selected.length >= legLimit) break
      if (!Array.isArray(options) || options.length === 0) continue

      const eventId = String(options[0].eventId || options[0].matchId || '').trim()
      if (eventId && usedEventIds.has(eventId)) continue

      let chosen = null
      if (explicitMarketOverride) {
        chosen = options[0]
      } else {
        // Prefer an option from a balance group that is still under cap,
        // while never crossing into weak/unqualified picks (all `options` are pre-qualified).
        const underCap = options.filter((opt) => (groupCounts[getBalanceGroup(opt)] || 0) < cap)
        if (underCap.length === 0) continue

        // On small slates (<= 4 events) or limited-family sports, prefer a non-repeating qualified option
        // so interleaving mixes Winner / Spread / Totals / Team Totals evenly.
        const prevGroup = selected.length > 0 ? getBalanceGroup(selected[selected.length - 1]) : null
        if ((eventOptionLists.length <= 4 || limitedSportGroupCount !== null) && prevGroup && getBalanceGroup(underCap[0]) === prevGroup) {
          const nonRepeating = underCap.find((opt) => getBalanceGroup(opt) !== prevGroup)
          chosen = nonRepeating || underCap[0]
        } else {
          // Pick the highest-ranked qualified option under cap (preserving per-match best-value order)
          chosen = underCap[0]
        }
      }

      if (!chosen) continue
      const grp = getBalanceGroup(chosen)
      selected.push(chosen)
      if (eventId) usedEventIds.add(eventId)
      groupCounts[grp] = (groupCounts[grp] || 0) + 1
      combinedOdds *= Number(chosen.odds || 1)

      if (
        safeTargetOdds &&
        !safeTargetLegs &&
        combinedOdds >= safeTargetOdds * stopRatio &&
        selected.length >= (safeTargetOdds <= 1.65 ? 1 : minLegsWhenTarget)
      ) {
        break
      }
    }

    return { selected, groupCounts, combinedOdds }
  }

  let effectiveCap = explicitMarketOverride ? legLimit : getMaxPerBalanceGroup(plannedN, limitedSportGroupCount)
  let pass = runPassWithCap(effectiveCap)

  // Re-verify cap against ACTUAL selected length (critical when plannedN > 12 gave cap=3..4
  // but actual selected legs ended up <= 12 where strict cap MUST be 2 for Football).
  if (!explicitMarketOverride && pass.selected.length > 0) {
    const actualCap = getMaxPerBalanceGroup(pass.selected.length, limitedSportGroupCount)
    if (actualCap < effectiveCap) {
      effectiveCap = actualCap
      pass = runPassWithCap(effectiveCap)
    }
    const finalCap = getMaxPerBalanceGroup(pass.selected.length, limitedSportGroupCount)
    if (finalCap < effectiveCap) {
      effectiveCap = finalCap
      pass = runPassWithCap(effectiveCap)
    }
  }

  const orderedLegs = explicitMarketOverride
    ? pass.selected
    : orderWithoutConsecutiveRepeats(pass.selected)

  // If even after optimal interleaving a non-override slip has back-to-back repeats,
  // try swapping to another qualified under-cap group for that same match before dropping.
  let finalLegs = orderedLegs
  if (!explicitMarketOverride && finalLegs.length >= 2) {
    const cleaned = []
    const cleanedCounts = Object.create(null)
    const cleanupCap = getMaxPerBalanceGroup(finalLegs.length, limitedSportGroupCount)
    for (const leg of finalLegs) {
      const grp = getBalanceGroup(leg)
      const prevGrp = cleaned.length > 0 ? getBalanceGroup(cleaned[cleaned.length - 1]) : null
      if (prevGrp && prevGrp === grp) {
        const evId = String(leg.eventId || leg.matchId || '').trim()
        const alts = optionsByEventId.get(evId) || []
        const swap = alts.find((opt) => {
          const og = getBalanceGroup(opt)
          return og !== prevGrp && (cleanedCounts[og] || 0) < cleanupCap
        })
        if (swap) {
          const sg = getBalanceGroup(swap)
          cleaned.push(swap)
          cleanedCounts[sg] = (cleanedCounts[sg] || 0) + 1
        } else if (limitedSportGroupCount !== null) {
          // For Basketball / Ice Hockey, never drop a valid leg just because all other families hit cap
          cleaned.push(leg)
          cleanedCounts[grp] = (cleanedCounts[grp] || 0) + 1
        }
      } else {
        cleaned.push(leg)
        cleanedCounts[grp] = (cleanedCounts[grp] || 0) + 1
      }
    }
    finalLegs = cleaned
  }

  const finalOdds = finalLegs.reduce((acc, l) => acc * Number(l.odds || 1), 1.0)
  const balanceGroupCounts = {}
  for (const leg of finalLegs) {
    const g = getBalanceGroup(leg)
    balanceGroupCounts[g] = (balanceGroupCounts[g] || 0) + 1
  }

  return {
    legs: finalLegs,
    combinedOdds: Number(finalOdds.toFixed(2)),
    balanceGroupCounts,
    maxPerGroupApplied: explicitMarketOverride ? null : getMaxPerBalanceGroup(finalLegs.length, limitedSportGroupCount),
    explicitMarketOverride: Boolean(explicitMarketOverride),
  }
}

export function validateSlipBalance(legs = [], { explicitMarketOverride = false } = {}) {
  const seenEvents = new Set()
  const duplicateEvents = []
  const groupCounts = {}
  let backToBackRepeats = 0
  let prevGroup = null

  for (const leg of (legs || [])) {
    const evId = String(leg.eventId || leg.matchId || '').trim()
    if (evId) {
      if (seenEvents.has(evId)) duplicateEvents.push(evId)
      seenEvents.add(evId)
    }
    const grp = getBalanceGroup(leg)
    groupCounts[grp] = (groupCounts[grp] || 0) + 1
    if (prevGroup && prevGroup === grp) backToBackRepeats += 1
    prevGroup = grp
  }

  const maxAllowed = getMaxPerBalanceGroup((legs || []).length)
  const capViolations = explicitMarketOverride
    ? []
    : Object.entries(groupCounts)
        .filter(([, c]) => c > maxAllowed)
        .map(([group, count]) => ({ group, count, maxAllowed }))

  const ok =
    duplicateEvents.length === 0 &&
    (explicitMarketOverride || (capViolations.length === 0 && backToBackRepeats === 0))

  return {
    ok,
    maxAllowed,
    groupCounts,
    duplicateEvents,
    capViolations,
    backToBackRepeats,
  }
}
