/**
 * Odds Factory — UBA LEO-Style Numbered WhatsApp Menu & Full Feature Router
 *
 * Parity with Telegram Bot + Full Custom Odds & Conditions:
 * - "Hi" / "Menu" / "0" -> UBA LEO numbered menu
 * - "1" -> Today's Top Picks (reply "B" to book on SportyBet)
 * - "2" -> Safe Banker (user chooses ANY target odds, e.g. 2, 3, 5)
 * - "3" -> Daily Rollover (user chooses ANY target odds + "N" to rotate fresh matches)
 * - "4" -> Build Custom Slip (any odds, timeframe, & market conditions)
 * - "5" -> Audit a SportyBet Code (leg-by-leg risk + safer swaps)
 * - "6" -> AI Analyst (ask anything, paste matches, or natural language)
 * - Direct shortcuts anytime: send any number ("15"), natural language ("20 odds corners & 1X2"),
 *   or any 5-8 char SportyBet code ("X60VQ9")!
 */

import {
  askVercelAnalyst,
  auditSlipLegs,
  bookSelections,
  fetchTodayPicks,
  loadBookingCode,
} from './vercel-client.js'
import {
  WEB_ROUTES,
  buildMainMenuText,
  buildOpenWebAppMessage,
  buildSmootherExperienceMessage,
  getDetailedTaskLink,
  isUserFrustrated,
} from '../../../api/_lib/bot-ux.js'
import { computeSlipMetrics, computeSlipWinChancePct, formatPickProbabilityLabel, formatSlipMetricsSummary, formatSlipWinChanceLabel } from '../../../api/_lib/probability-labels.js'

const SESSION_TTL_MS = 25 * 60 * 1000
const userSessions = new Map()

function getSession(jid) {
  const now = Date.now()
  const existing = userSessions.get(jid)
  if (existing && now - existing.updatedAt < SESSION_TTL_MS) {
    return existing
  }
  const fresh = {
    step: 'idle',
    lastPicks: [],
    lastAuditedCode: null,
    lastAuditedLegs: [],
    lastCommand: null,
    lastPrompt: null,
    lastHeading: null,
    usedEventIds: [],
    failCount: 0,
    updatedAt: now,
  }
  userSessions.set(jid, fresh)
  return fresh
}

function setSession(jid, patch) {
  const cur = getSession(jid)
  const next = { ...cur, ...patch, updatedAt: Date.now() }
  userSessions.set(jid, next)
  return next
}

export function buildMainMenu(pushName = '') {
  return buildMainMenuText(pushName)
}

function formatAnalystSlipResponse(data, heading, showNextHint = true) {
  if (!data?.success) {
    return `⚠️ ${data?.error || 'Could not generate a slip right now. Reply *0* for Menu.'}`
  }

  const slip = data.slip
  if (!slip || !Array.isArray(slip.picks) || slip.picks.length === 0) {
    return `${data.reply || 'No qualifying matches found right now.'}\n\nReply *0* for Menu.`
  }

  const metrics = slip.slipMetrics || computeSlipMetrics(slip.picks)
  const summary = formatSlipMetricsSummary(slip.picks)
  const hitText = metrics.allWinChancePct !== null ? `${metrics.allWinChancePct}%` : formatSlipWinChanceLabel(slip.survivalProbability ?? slip.survivalProb ?? slip.picks)
  const expText = metrics.expectedReturnPerUnit !== null ? `${metrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit` : summary.expectedReturnLabel
  const lines = [
    `*${heading}*`,
    `Odds: *@${Number(slip.combinedOdds || metrics.combinedOdds || 1).toFixed(2)}x* · All-legs win chance: *${hitText}*`,
    `Expected return: *${expText}*`,
    ...(metrics.warning ? [metrics.warning] : []),
    '━━━━━━━━━━━━━━━',
  ]

  slip.picks.forEach((p, idx) => {
    const probText = formatPickProbabilityLabel(p)
    lines.push(
      `*${idx + 1}. ${p.matchLabel}*`,
      `   ▸ ${p.market} *@${Number(p.odds).toFixed(2)}* (${probText})`
    )
    if (p.modelRationale) {
      lines.push(`   _${String(p.modelRationale).slice(0, 120)}_`)
    }
  })

  if (slip.bookingCode) {
    const openUrl = `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(slip.bookingCode)}`
    lines.push(
      '',
      `🎟️ *SportyBet Code:* \`${slip.bookingCode}\``,
      `🔗 Open: ${openUrl}`
    )
  } else if (Array.isArray(slip.failedLegIndices) && slip.failedLegIndices.length > 0) {
    const failedLabels = slip.failedLegIndices
      .map((i) => {
        const leg = slip.picks[i]
        return leg ? `#${i + 1} ${leg.matchLabel} (${leg.market} @${Number(leg.odds).toFixed(2)})` : `#${i + 1}`
      })
      .join('; ')
    const remaining = slip.picks.filter((_, i) => !slip.failedLegIndices.includes(i))
    const newOdds = remaining.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2)
    lines.push(
      '',
      `⚠️ *Booking failed on:* ${failedLabels}`,
      remaining.length > 0
        ? `No leg was dropped automatically. If removed: *${remaining.length} games* at *@${newOdds}x*.`
        : 'No leg was dropped automatically.',
      'Reply *R* to remove the failed leg(s), *S* to replace them, or *0* for Menu.'
    )
  } else if (slip.bookingError) {
    lines.push('', `⚠️ Booking note: ${slip.bookingError}`, '_Reply *C* to retry booking code._')
  } else {
    lines.push('', '_Reply *C* to get SportyBet code._')
  }

  lines.push('', showNextHint ? '_Reply *N* for a fresh slip, *C* for code, or *0* for Menu._' : '_Reply *C* for code, or *0* for Menu._')
  return lines.join('\n')
}

async function handleTodayPicks(jid) {
  const data = await fetchTodayPicks('today')
  const picks = data?.picks || []
  if (!data?.success || picks.length === 0) {
    return '⚠️ No qualifying matches found right now. Reply *0* for Menu.'
  }

  const seen = new Set()
  const top = []
  for (const p of picks) {
    if (seen.has(p.eventId)) continue
    seen.add(p.eventId)
    top.push(p)
    if (top.length >= 6) break
  }

  setSession(jid, { step: 'viewed_picks', lastPicks: top, lastCommand: '1' })

  const lines = [
    `*🎯 TODAY'S TOP PICKS* (${picks.length} lines)`,
    '━━━━━━━━━━━━━━━',
  ]

  top.forEach((p, idx) => {
    const probText = formatPickProbabilityLabel(p)
    lines.push(
      `*${idx + 1}. ${p.matchLabel}*`,
      `   ▸ *${p.market}* @*${Number(p.odds).toFixed(2)}* · ${probText}`,
      `   _${p.league} · ${p.kickoff || 'Today'}_`
    )
  })

  lines.push('', 'Reply *B* to book these on SportyBet, or *0* for Menu.')
  return lines.join('\n')
}

async function handleBookCachedPicks(jid) {
  const session = getSession(jid)
  if (!session.lastPicks || session.lastPicks.length === 0) {
    return 'No picks cached yet. Reply *1* for Today\'s Picks or *0* for Menu.'
  }

  const selections = session.lastPicks
    .map((p) => ({
      eventId: String(p.eventId || '').trim(),
      marketId: String(p.marketId || '').trim(),
      outcomeId: String(p.outcomeId || '').trim(),
      ...(p.specifier ? { specifier: String(p.specifier) } : {}),
      ...(p.estimateStartTime ?? p.rawSelection?.estimateStartTime ? { estimateStartTime: p.estimateStartTime ?? p.rawSelection?.estimateStartTime } : {}),
      ...(p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus ? { matchStatus: p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus } : {}),
    }))
    .filter((s) => s.eventId && s.marketId && s.outcomeId)

  const booked = await bookSelections(selections)
  if (!booked?.shareCode) {
    if (Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0) {
      const failedLabels = booked.failedLegIndices
        .map((i) => {
          const leg = session.lastPicks[i]
          return leg ? `#${i + 1} ${leg.matchLabel} (${leg.market} @${Number(leg.odds).toFixed(2)})` : `#${i + 1}`
        })
        .join('; ')
      const remaining = session.lastPicks.filter((_, i) => !booked.failedLegIndices.includes(i))
      const newOdds = remaining.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2)
      setSession(jid, {
        step: 'awaiting_booking_recovery',
        failedLegIndices: booked.failedLegIndices,
      })
      return [
        `⚠️ *Booking failed on:* ${failedLabels}`,
        remaining.length > 0
          ? `No leg was dropped automatically. If removed: *${remaining.length} games* at *@${newOdds}x*.`
          : 'No leg was dropped automatically.',
        'Reply *R* to remove the failed leg(s), *S* to replace them, or *0* for Menu.',
      ].join('\n')
    }
    return `⚠️ Could not book: ${booked?.error || 'SportyBet rejected selections.'}\n\nReply *0* for Menu.`
  }

  const openUrl = booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
  return [
    `🎟️ *SportyBet Code:* \`${booked.shareCode}\``,
    `🔗 Open: ${openUrl}`,
    '',
    '_Reply *0* for Menu._',
  ].join('\n')
}

async function loadAndAuditCodeData(rawCode) {
  const urlMatch = String(rawCode || '').match(/shareCode=([A-Za-z0-9]{4,10})/i)
  const code = (urlMatch?.[1] || String(rawCode || '')).trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!code || code.length < 4 || code.length > 10) {
    return { error: `⚠️ Please send a valid SportyBet booking code (e.g. *X60VQ9*).\n\nReply *0* for Menu.` }
  }

  let loaded
  try {
    loaded = await loadBookingCode(code)
  } catch (err) {
    console.warn('[WA] loadBookingCode failed:', code, err?.message || err)
    loaded = null
  }
  const data = loaded?.data || loaded
  const outcomes = Array.isArray(data?.outcomes) ? data.outcomes : []
  const selections = Array.isArray(data?.ticket?.selections)
    ? data.ticket.selections
    : Array.isArray(data?.selections)
      ? data.selections
      : []

  const hasError =
    !loaded ||
    Boolean(loaded.error) ||
    (loaded.bizCode !== undefined && loaded.bizCode !== 10000 && !loaded.success)

  if (hasError || (outcomes.length === 0 && selections.length === 0)) {
    return { error: `⚠️ Could not load SportyBet code *${code}* (it may be expired or invalid).\n\nReply *0* for Menu.` }
  }

  const byEvent = new Map()
  for (const o of outcomes) {
    if (o?.eventId) byEvent.set(String(o.eventId), o)
  }

  const legs = []
  const items = selections.length > 0 ? selections : outcomes
  for (let i = 0; i < items.length; i++) {
    const sel = items[i] || {}
    const eventId = String(sel.eventId || sel.matchId || '')
    const ev = byEvent.get(eventId) || sel
    const homeTeam = ev.homeTeamName || ev.homeTeam || sel.homeTeamName || sel.homeTeam || ''
    const awayTeam = ev.awayTeamName || ev.awayTeam || sel.awayTeamName || sel.awayTeam || ''
    if (!homeTeam || !awayTeam) continue

    const targetMktId = String(sel.marketId ?? '')
    const targetOutId = String(sel.outcomeId ?? '')
    const targetSpec = String(sel.specifier ?? '')
    const markets = Array.isArray(ev.markets) ? ev.markets : []
    const matchedMkt =
      markets.find((m) => String(m.id ?? '') === targetMktId && (!targetSpec || String(m.specifier ?? '') === targetSpec)) ||
      markets.find((m) => String(m.id ?? '') === targetMktId) ||
      markets[0]
    const matchedOut = matchedMkt?.outcomes?.find((o) => String(o.id ?? '') === targetOutId) || matchedMkt?.outcomes?.[0]

    const mDesc = matchedMkt?.desc || sel.marketName || 'Market'
    const oDesc = matchedOut?.desc || sel.outcomeName || ''
    const odds = parseFloat(matchedOut?.odds ?? sel.odds ?? '1.5') || 1.5

    legs.push({
      id: `wa-leg-${i}-${eventId}`,
      eventId,
      matchLabel: `${homeTeam} vs ${awayTeam}`,
      homeTeam,
      awayTeam,
      league: ev.sport?.category?.tournament?.name || sel.league || 'Football',
      market: oDesc ? `${mDesc}: ${oDesc}` : mDesc,
      marketId: targetMktId || String(matchedMkt?.id || '1'),
      outcomeId: targetOutId || String(matchedOut?.id || '1'),
      specifier: targetSpec || String(matchedMkt?.specifier || ''),
      odds,
      estimateStartTime: ev.estimateStartTime ?? sel.estimateStartTime ?? null,
      matchStatus: ev.matchStatus ?? ev.status ?? sel.matchStatus ?? null,
      rawSelection: {
        eventId,
        marketId: targetMktId || String(matchedMkt?.id || '1'),
        outcomeId: targetOutId || String(matchedOut?.id || '1'),
        specifier: targetSpec || String(matchedMkt?.specifier || ''),
        ...(ev.estimateStartTime ?? sel.estimateStartTime ? { estimateStartTime: ev.estimateStartTime ?? sel.estimateStartTime } : {}),
        ...(ev.matchStatus ?? ev.status ?? sel.matchStatus ? { matchStatus: ev.matchStatus ?? ev.status ?? sel.matchStatus } : {}),
      },
    })
  }

  if (legs.length === 0) {
    return { error: `⚠️ No football legs found in code *${code}*.\n\nReply *0* for Menu.` }
  }

  const auditRes = await auditSlipLegs(legs)
  const evals = auditRes?.evals || []
  const enrichedLegs = legs.map((leg) => {
    const ev = evals.find((e) => e.legId === leg.id)
    const isRisky = Boolean(ev?.shouldDrop || ev?.status === 'RISKY')
    const status = ev?.status || (isRisky ? 'RISKY' : 'SAFE')
    return {
      ...leg,
      status,
      isRisky,
      probability: typeof ev?.trueProbability === 'number' ? ev.trueProbability : null,
      rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
      marketProbability: typeof ev?.marketProbability === 'number' ? ev.marketProbability : (leg.odds > 1 ? Number((1 / leg.odds).toFixed(6)) : null),
      ofiVersion: ev?.ofiVersion || null,
      closestSwap: ev?.closestSwap || null,
    }
  })

  return { code, legs: enrichedLegs }
}

async function handleAuditCode(jid, rawCode) {
  const res = await loadAndAuditCodeData(rawCode)
  if (res.error) return res.error

  const { code, legs } = res
  setSession(jid, {
    step: 'idle',
    lastAuditedCode: code,
    lastAuditedLegs: legs,
    lastPicks: legs,
  })

  const lines = [
    `*🔍 AUDIT REPORT · ${code}* (${legs.length} legs)`,
    '━━━━━━━━━━━━━━━',
  ]

  let riskyCount = 0
  let safeCount = 0
  let swapCount = 0
  legs.forEach((leg, idx) => {
    const icon = leg.status === 'NO_DATA' ? '⚪' : leg.isRisky ? '⚠️' : '✅'
    if (leg.isRisky) riskyCount++
    else if (leg.status !== 'NO_DATA') safeCount++
    if (leg.closestSwap?.market) swapCount++
    const probText = ` · ${formatPickProbabilityLabel(leg)}`
    lines.push(
      `${icon} *${idx + 1}. ${leg.matchLabel}*`,
      `   ▸ ${leg.market} *@${leg.odds.toFixed(2)}*${probText}`
    )
    if (leg.closestSwap?.market) {
      lines.push(`   💡 Lower-odds option: *${leg.closestSwap.market}* (@${Number(leg.closestSwap.odds).toFixed(2)})`)
    }
  })

  lines.push(
    '',
    riskyCount > 0
      ? `⚠️ *${riskyCount} risky leg(s)* detected.`
      : '✅ All legs look solid against OFI stats.',
    '',
    '*What next?*',
    ...(safeCount > 0 && safeCount < legs.length ? ['• Reply *K* to remove flagged/unrated legs & book remaining'] : ['• Reply *B* to book these legs']),
    ...(swapCount > 0 ? ['• Reply *S* to apply lower-odds swaps & book'] : []),
    '• Or tell me how to edit it _(e.g. "edit to 200 odds, Home or Away")_',
    '• Reply *0* for Menu.'
  )
  return lines.join('\n')
}

async function handleKeepSafeAndBook(jid) {
  const session = getSession(jid)
  const source = session.lastAuditedLegs?.length ? session.lastAuditedLegs : session.lastPicks
  if (!source || source.length === 0) {
    return 'No audited slip cached yet. Paste a SportyBet code first or reply *0* for Menu.'
  }

  const safeOnly = source.filter((l) => !l.isRisky && l.status !== 'NO_DATA')
  const finalLegs = safeOnly.length > 0 ? safeOnly : source.filter((l) => !l.isRisky)
  if (finalLegs.length === 0) {
    return '⚠️ No unflagged (✅) legs remained after filtering. Try *S* to apply lower-odds swaps or ask AI Analyst to rebuild.'
  }

  const combinedOdds = Number(finalLegs.reduce((a, p) => a * Number(p.odds || 1), 1).toFixed(2))
  const selections = finalLegs
    .map((p) => ({
      eventId: String(p.eventId || '').trim(),
      marketId: String(p.marketId || '').trim(),
      outcomeId: String(p.outcomeId || '').trim(),
      ...(p.specifier ? { specifier: String(p.specifier) } : {}),
      ...(p.estimateStartTime ?? p.rawSelection?.estimateStartTime ? { estimateStartTime: p.estimateStartTime ?? p.rawSelection?.estimateStartTime } : {}),
      ...(p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus ? { matchStatus: p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus } : {}),
    }))
    .filter((s) => s.eventId && s.marketId && s.outcomeId)

  const booked = await bookSelections(selections)
  const hasFailed = !booked?.shareCode && Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0
  setSession(jid, {
    step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
    lastPicks: finalLegs,
    lastAuditedLegs: finalLegs,
    failedLegIndices: hasFailed ? booked.failedLegIndices : [],
  })

  const filteredMetrics = computeSlipMetrics(finalLegs)
  const lines = [
    `*✅ FILTERED SLIP* (${finalLegs.length} legs · *@${combinedOdds}x*)`,
    `All-win chance: *${filteredMetrics.allWinChancePct !== null ? `${filteredMetrics.allWinChancePct}%` : 'not rated'}* · Expected return: *${filteredMetrics.expectedReturnPerUnit !== null ? `${filteredMetrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit` : 'not rated'}*`,
    ...(filteredMetrics.warning ? [filteredMetrics.warning] : []),
    '━━━━━━━━━━━━━━━',
  ]
  finalLegs.forEach((p, idx) => {
    lines.push(`*${idx + 1}. ${p.matchLabel}* — ${p.market} *@${Number(p.odds).toFixed(2)}*`)
  })
  if (booked?.shareCode) {
    const openUrl = booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
    lines.push('', `🎟️ *SportyBet Code:* \`${booked.shareCode}\``, `🔗 Open: ${openUrl}`)
  } else if (hasFailed) {
    const failedLabels = booked.failedLegIndices.map((i) => {
      const leg = finalLegs[i]
      return leg ? `#${i + 1} ${leg.matchLabel}` : `#${i + 1}`
    }).join('; ')
    lines.push('', `⚠️ *Booking blocked on:* ${failedLabels}`, `${booked?.error || 'No leg was dropped automatically.'}`, 'Reply *R* to remove the flagged leg(s), *S* to replace them, or *0* for Menu.')
  } else {
    lines.push('', `⚠️ Booking note: ${booked?.error || 'Could not book on SportyBet right now.'}`)
  }
  lines.push('', '_Reply *0* for Menu._')
  return lines.join('\n')
}

async function handleSwapAndBook(jid) {
  const session = getSession(jid)
  const source = session.lastAuditedLegs?.length ? session.lastAuditedLegs : session.lastPicks
  if (!source || source.length === 0) {
    return 'No audited slip cached yet. Paste a SportyBet code first or reply *0* for Menu.'
  }

  const swappedLegs = source.map((leg) => {
    if ((leg.isRisky || leg.status === 'NO_DATA') && leg.closestSwap?.marketId && leg.closestSwap?.outcomeId) {
      return {
        ...leg,
        market: leg.closestSwap.market,
        marketId: String(leg.closestSwap.marketId),
        outcomeId: String(leg.closestSwap.outcomeId),
        specifier: String(leg.closestSwap.specifier || ''),
        odds: Number(leg.closestSwap.odds || leg.odds),
        isRisky: false,
        status: 'SAFE',
      }
    }
    return leg
  })

  const combinedOdds = Number(swappedLegs.reduce((a, p) => a * Number(p.odds || 1), 1).toFixed(2))
  const selections = swappedLegs
    .map((p) => ({
      eventId: String(p.eventId || '').trim(),
      marketId: String(p.marketId || '').trim(),
      outcomeId: String(p.outcomeId || '').trim(),
      ...(p.specifier ? { specifier: String(p.specifier) } : {}),
      ...(p.estimateStartTime ?? p.rawSelection?.estimateStartTime ? { estimateStartTime: p.estimateStartTime ?? p.rawSelection?.estimateStartTime } : {}),
      ...(p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus ? { matchStatus: p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus } : {}),
    }))
    .filter((s) => s.eventId && s.marketId && s.outcomeId)

  const booked = await bookSelections(selections)
  const hasFailed = !booked?.shareCode && Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0
  setSession(jid, {
    step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
    lastPicks: swappedLegs,
    lastAuditedLegs: swappedLegs,
    failedLegIndices: hasFailed ? booked.failedLegIndices : [],
  })

  const swappedMetrics = computeSlipMetrics(swappedLegs)
  const lines = [
    `*💡 SWAPPED SLIP* (${swappedLegs.length} legs · *@${combinedOdds}x*)`,
    `All-win chance: *${swappedMetrics.allWinChancePct !== null ? `${swappedMetrics.allWinChancePct}%` : 'not rated'}* · Expected return: *${swappedMetrics.expectedReturnPerUnit !== null ? `${swappedMetrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit` : 'not rated'}*`,
    ...(swappedMetrics.warning ? [swappedMetrics.warning] : []),
    '━━━━━━━━━━━━━━━',
  ]
  swappedLegs.forEach((p, idx) => {
    lines.push(`*${idx + 1}. ${p.matchLabel}* — ${p.market} *@${Number(p.odds).toFixed(2)}*`)
  })
  if (booked?.shareCode) {
    const openUrl = booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
    lines.push('', `🎟️ *SportyBet Code:* \`${booked.shareCode}\``, `🔗 Open: ${openUrl}`)
  } else if (hasFailed) {
    const failedLabels = booked.failedLegIndices.map((i) => {
      const leg = swappedLegs[i]
      return leg ? `#${i + 1} ${leg.matchLabel}` : `#${i + 1}`
    }).join('; ')
    lines.push('', `⚠️ *Booking blocked on:* ${failedLabels}`, `${booked?.error || 'No leg was dropped automatically.'}`, 'Reply *R* to remove the flagged leg(s), *S* to replace them, or *0* for Menu.')
  } else {
    lines.push('', `⚠️ Booking note: ${booked?.error || 'Could not book on SportyBet right now.'}`)
  }
  lines.push('', '_Reply *0* for Menu._')
  return lines.join('\n')
}

async function attachBookingCodeToSlip(data) {
  const picks = data?.slip?.picks
  if (!data?.success || !Array.isArray(picks) || picks.length === 0) return data
  if (data.slip.bookingCode) return data

  const selections = picks
    .map((p) => ({
      eventId: String(p.eventId || p.matchId || p.rawSelection?.eventId || '').trim(),
      marketId: String(p.marketId || p.rawSelection?.marketId || '').trim(),
      outcomeId: String(p.outcomeId || p.rawSelection?.outcomeId || '').trim(),
      ...(p.specifier || p.rawSelection?.specifier ? { specifier: String(p.specifier || p.rawSelection?.specifier) } : {}),
      ...(p.estimateStartTime ?? p.rawSelection?.estimateStartTime ? { estimateStartTime: p.estimateStartTime ?? p.rawSelection?.estimateStartTime } : {}),
      ...(p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus ? { matchStatus: p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus } : {}),
    }))
    .filter((s) => s.eventId && s.marketId && s.outcomeId)

  if (selections.length === 0) {
    data.slip.bookingError = 'Missing market selection IDs for SportyBet booking.'
    return data
  }

  try {
    const booked = await bookSelections(selections)
    if (booked?.shareCode) {
      data.slip.bookingCode = booked.shareCode
    } else {
      data.slip.bookingError = booked?.error || 'SportyBet could not book these selections.'
      if (Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0) {
        data.slip.failedLegIndices = booked.failedLegIndices
        data.slip.failedLegs = booked.failedLegs || []
      }
    }
  } catch (err) {
    data.slip.bookingError = err?.message || 'Booking request timed out.'
  }
  return data
}

async function runAndRememberSlip(jid, prompt, heading, options = {}) {
  const isRollover = Boolean(options?.isRollover)
  const res = await askVercelAnalyst(prompt)
  if (res?.slip?.picks?.length) {
    await attachBookingCodeToSlip(res)
    const hasFailedLegs = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
    setSession(jid, {
      step: hasFailedLegs ? 'awaiting_booking_recovery' : 'idle',
      lastPicks: res.slip.picks,
      lastAuditedLegs: [],
      failedLegIndices: hasFailedLegs ? res.slip.failedLegIndices : [],
      lastPrompt: prompt,
      lastHeading: heading,
      failCount: 0,
    })
    let formatted = formatAnalystSlipResponse(res, heading, true)
    if (isRollover) {
      formatted += `\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
    }
    return formatted
  }
  const cur = getSession(jid)
  const nextFails = (cur.failCount || 0) + 1
  if (nextFails >= 2) {
    setSession(jid, { step: 'idle', failCount: 0 })
    return buildSmootherExperienceMessage(prompt, isRollover ? 'rollover' : 'build')
  }
  setSession(jid, { step: 'idle', failCount: nextFails })
  return formatAnalystSlipResponse(res, heading, true)
}

function parseOddsInput(raw) {
  const cleaned = String(raw || '').toLowerCase().replace(/,/g, '').trim()
  const kMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*k$/)
  if (kMatch) return Math.min(2500, Math.max(1.2, parseFloat(kMatch[1]) * 1000))
  const numMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*(?:x|odds?)?$/)
  if (numMatch) return Math.min(2500, Math.max(1.2, parseFloat(numMatch[1])))
  return null
}

export async function handleIncomingWhatsAppText(jid, rawText, pushName = '') {
  const text = String(rawText || '').trim()
  if (!text) return null

  const lower = text.toLowerCase()
  const session = getSession(jid)

  // 0. Greetings / Menu reset
  if (/^(hi+|hello+|hey+|yo+|sup|good\s*(?:morning|afternoon|evening)|menu|start|help|leo|0)[!.,\s]*$/i.test(lower)) {
    setSession(jid, { step: 'idle', lastCommand: '0', failCount: 0 })
    return buildMainMenu(pushName)
  }

  // Frustration detection -> apologise briefly, offer matching web link, and still offer to help in chat
  if (isUserFrustrated(text)) {
    setSession(jid, { step: 'idle', failCount: 0 })
    return buildSmootherExperienceMessage(text, session.lastCommand || '')
  }

  // Natural-language Audit Code (e.g. "audit X60VQ9", "check code X60VQ9")
  const auditPhrase = text.match(/^(?:audit|check|verify|inspect)\s+(?:code\s+)?([A-Za-z0-9]{4,10})$/i)?.[1]
  if (auditPhrase && !/^\d+$/.test(auditPhrase)) {
    setSession(jid, { step: 'idle' })
    return handleAuditCode(jid, auditPhrase)
  }

  // Natural-language Today's Picks shortcut
  if (/^(?:today'?s?\s*picks?|picks?\s*today|top\s*picks?)[!.,\s]*$/i.test(lower)) {
    return handleTodayPicks(jid)
  }

  // Direct SportyBet shareCode or URL (standalone OR combined with an edit/build instruction!)
  const urlCode = text.match(/shareCode=([A-Za-z0-9]{4,10})/i)?.[1]
  const bareCode = !text.includes(' ') && !text.includes('\n') && /^[A-Za-z0-9]{5,8}$/.test(text) && !/^\d+$/.test(text) ? text : null
  const embeddedCodeMatch = text.match(/\b([A-Z0-9]{6,8})\b/)
  const detectedCode = urlCode || bareCode || (embeddedCodeMatch && /[A-Z]/.test(embeddedCodeMatch[1]) && /\d/.test(embeddedCodeMatch[1]) ? embeddedCodeMatch[1] : null)

  if (detectedCode) {
    const restText = text
      .replace(/https?:\/\/\S*shareCode=[A-Za-z0-9]{4,10}\S*/gi, '')
      .replace(new RegExp(`\\b${detectedCode}\\b`, 'g'), '')
      .trim()

    if (!restText || /^(audit|check|verify|inspect)?\s*(?:code)?$/i.test(restText)) {
      const auditOut = await handleAuditCode(jid, detectedCode)
      if (/could not load|no football legs|valid sportybet booking code/i.test(auditOut)) {
        const nextFails = (getSession(jid).failCount || 0) + 1
        if (nextFails >= 2) {
          setSession(jid, { step: 'idle', failCount: 0 })
          return buildSmootherExperienceMessage(text, 'audit')
        }
        setSession(jid, { step: 'idle', failCount: nextFails })
      } else {
        setSession(jid, { step: 'idle', failCount: 0 })
      }
      return auditOut
    }

    // Combined code + command (e.g. "X60VQ9\nEdit the game I sent, 200 odds, home or away")
    const loaded = await loadAndAuditCodeData(detectedCode)
    if (loaded.error) return loaded.error
    setSession(jid, { step: 'idle', lastAuditedCode: loaded.code, lastAuditedLegs: loaded.legs, lastPicks: loaded.legs })
    const res = await askVercelAnalyst(restText, [], loaded.legs)
    if (res?.slip?.picks?.length) {
      await attachBookingCodeToSlip(res)
      setSession(jid, { step: 'idle', lastPicks: res.slip.picks, lastAuditedLegs: [], lastPrompt: restText, lastHeading: '✏️ EDITED SLIP' })
      return formatAnalystSlipResponse(res, '✏️ EDITED SLIP', true)
    }
    return `${res?.reply || 'Could not edit that slip.'}\n\n_Reply *0* for Menu._`
  }

  // Explicit user confirmation for failed booking leg recovery (NEVER drop silently)
  if (session.step === 'awaiting_booking_recovery' && Array.isArray(session.failedLegIndices) && session.failedLegIndices.length > 0) {
    if (/^(r|remove|drop)$/i.test(lower)) {
      const failedSet = new Set(session.failedLegIndices)
      const kept = (session.lastPicks || []).filter((_, idx) => !failedSet.has(idx))
      if (kept.length === 0) {
        setSession(jid, { step: 'idle', failedLegIndices: [] })
        return 'No legs remained after removing the failed leg(s). Reply with your target odds to build a fresh slip, or *0* for Menu.'
      }
      const newOdds = Number(kept.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2))
      const newProb = computeSlipWinChancePct(kept)
      const updatedRes = {
        success: true,
        slip: { combinedOdds: newOdds, survivalProb: newProb, picks: kept },
      }
      await attachBookingCodeToSlip(updatedRes)
      setSession(jid, { step: 'idle', lastPicks: kept, failedLegIndices: [] })
      return formatAnalystSlipResponse(updatedRes, `✅ UPDATED SLIP (${kept.length} GAMES · @${newOdds.toFixed(2)}x)`, true)
    }
    if (/^(s|swap|replace)$/i.test(lower)) {
      const firstFailedIdx = session.failedLegIndices[0] + 1
      const res = await askVercelAnalyst(`swap leg ${firstFailedIdx}`, [], session.lastPicks || [])
      if (res?.slip?.picks?.length) {
        await attachBookingCodeToSlip(res)
        setSession(jid, { step: 'idle', lastPicks: res.slip.picks, failedLegIndices: [] })
        return formatAnalystSlipResponse(res, '🔄 REPLACED FAILED LEG SLIP', true)
      }
      setSession(jid, { step: 'idle', failedLegIndices: [] })
      return `${res?.reply || 'Could not find a replacement fixture right now.'}\n\n_Reply *0* for Menu._`
    }
  }

  // Keep only safe (green) legs & book
  if (/^(k|keep\s*(?:safe|green)|remove\s*risky|only\s*(?:safe|green)|book\s*(?:safe|green))$/i.test(lower)) {
    return handleKeepSafeAndBook(jid)
  }

  // Apply safer swaps & book
  if (/^(s|swap|apply\s*swaps?|safer\s*swaps?)$/i.test(lower)) {
    return handleSwapAndBook(jid)
  }

  // Stateful follow-ups
  if (session.step === 'awaiting_rollover_odds') {
    const oddsVal = parseOddsInput(text)
    if (oddsVal) {
      return runAndRememberSlip(jid, `Give me ${oddsVal} odds safe rollover today`, `📈 ROLLOVER (${oddsVal} ODDS)`, { isRollover: true })
    }
    return runAndRememberSlip(jid, `rollover ${text}`, '📈 ROLLOVER SLIP', { isRollover: true })
  }

  if (session.step === 'awaiting_custom_slip') {
    const oddsVal = parseOddsInput(text)
    const prompt = oddsVal ? `Give me ${oddsVal} odds today` : text
    return runAndRememberSlip(jid, prompt, '⚡ CUSTOM SLIP')
  }

  if (session.step === 'awaiting_audit_code') {
    setSession(jid, { step: 'idle' })
    const auditOut = await handleAuditCode(jid, text)
    if (/could not load|no football legs/i.test(auditOut)) {
      const nextFails = (getSession(jid).failCount || 0) + 1
      if (nextFails >= 2) {
        setSession(jid, { failCount: 0 })
        return buildSmootherExperienceMessage(text, 'audit')
      }
      setSession(jid, { failCount: nextFails })
    } else {
      setSession(jid, { failCount: 0 })
    }
    return auditOut
  }

  // Book cached picks from Option 1 OR any recently generated slip (B / Book / C / Code / Generate code)
  if (/^(b|book|c|code|get\s*code|generate\s*(?:the\s*)?code|book\s*(?:it|this|slip)?)$/i.test(lower)) {
    setSession(jid, { step: 'idle' })
    return handleBookCachedPicks(jid)
  }

  // Rotate / Next fresh slip
  if (/^(n|next)$/i.test(lower) && session.lastPrompt) {
    return runAndRememberSlip(jid, session.lastPrompt, session.lastHeading || '⚡ FRESH SLIP', {
      isRollover: /rollover/i.test(session.lastPrompt),
    })
  }

  // 5-Option Menu
  if (text === '1') {
    setSession(jid, { step: 'idle', lastCommand: '1', failCount: 0 })
    return handleTodayPicks(jid)
  }
  if (text === '2') {
    setSession(jid, { step: 'awaiting_custom_slip', lastCommand: '2' })
    return [
      '⚡ *Build a Slip*',
      '',
      'Tell me your target odds & markets (e.g. *"5 odds over 1.5"*, *"10 odds corners & 1X2"*, or just *"15"*).',
      '',
      '_Reply *0* or *menu* to return._',
    ].join('\n')
  }
  if (text === '3') {
    setSession(jid, { step: 'awaiting_rollover_odds', lastCommand: '3' })
    return [
      '📈 *Daily Rollover*',
      '',
      'Enter your Rollover target odds _(e.g. *2*, *3*, *5*)_:',
      `Track your rollover on the web: ${WEB_ROUTES.rollover}`,
      '',
      '_Reply *0* or *menu* to return._',
    ].join('\n')
  }
  if (text === '4') {
    setSession(jid, { step: 'awaiting_audit_code', lastCommand: '4' })
    return [
      '🔍 *Check or Edit a Code*',
      '',
      'Reply with your SportyBet booking code (e.g. *X60VQ9*) or share link.',
      'You can also send a code with an edit instruction (e.g. *"X60VQ9 remove leg 2"*).',
      '',
      '_Reply *0* or *menu* to return._',
    ].join('\n')
  }
  if (text === '5') {
    setSession(jid, { step: 'idle', lastCommand: '5', failCount: 0 })
    return buildOpenWebAppMessage()
  }

  // Direct number shortcut when idle (e.g. user sends "15" or "100")
  const directOdds = parseOddsInput(text)
  if (directOdds) {
    return runAndRememberSlip(jid, `Give me ${directOdds} odds today`, `⚡ ${directOdds} ODDS SLIP`)
  }

  // Direct natural-language request / pasted matches / slip edit -> AI Analyst
  const ctxPicks = session.lastAuditedLegs?.length ? session.lastAuditedLegs : (session.lastPicks || [])
  const res = await askVercelAnalyst(text, [], ctxPicks)
  const detailedLink = getDetailedTaskLink(text)
  const isRolloverAsk = /\brollover\b/i.test(text)

  if (res?.slip?.picks?.length) {
    await attachBookingCodeToSlip(res)
    const hasFailedLegs = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
    setSession(jid, {
      step: hasFailedLegs ? 'awaiting_booking_recovery' : 'idle',
      lastPicks: res.slip.picks,
      lastAuditedLegs: [],
      failedLegIndices: hasFailedLegs ? res.slip.failedLegIndices : [],
      lastPrompt: text,
      lastHeading: '🤖 AI ANALYST SLIP',
      failCount: 0,
    })
    let out = formatAnalystSlipResponse(res, isRolloverAsk ? '📈 DAILY ROLLOVER' : '🤖 AI ANALYST SLIP', true)
    if (isRolloverAsk) {
      out += `\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
    } else if (detailedLink) {
      out += `\n\n${detailedLink.label}: ${detailedLink.url}`
    }
    return out
  }

  const isFailure = !res?.success || res?.targetReached === false || res?.mode === 'unsupported_sport' || (res?.mode === 'parse_slip' && !res?.slip) || (res?.mode === 'build_ticket' && !res?.slip)
  if (isFailure) {
    const nextFails = (session.failCount || 0) + 1
    if (nextFails >= 2) {
      setSession(jid, { step: 'idle', failCount: 0 })
      return buildSmootherExperienceMessage(text, session.lastCommand || '')
    }
    setSession(jid, { step: 'idle', failCount: nextFails })
  } else {
    setSession(jid, { step: 'idle', failCount: 0 })
  }

  const baseReply = res?.reply || 'Ask me for any football odds, markets, or paste a SportyBet code!'
  const linkLine = isRolloverAsk
    ? `\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
    : detailedLink
      ? `\n\n${detailedLink.label}: ${detailedLink.url}`
      : ''
  return `${baseReply}${linkLine}\n\n_Reply *0* or *menu* for options._`
}
