/**
 * Odds Factory — Meta WhatsApp Cloud API Webhook Handler (100% Serverless on Vercel)
 *
 * Routed at: GET / POST https://oddsfactorybetsai.vercel.app/api/whatsapp/webhook
 * Implements UBA LEO-style numbered menu (Hi -> 1..6, 0) + direct SportyBet code audit
 * + AI Analyst natural language, backed by OFI engine & SportyBet booking.
 */

import todaySurePicksHandler from '../today-sure-picks.js'
import chatHandler from '../chat.js'
import bookHandler from '../book.js'
import loadHandler from '../load.js'
import evalLegsHandler from '../eval-legs.js'
import { invokeLocalHandler } from './telegram-client.js'
import { logPicksToLedger } from './prediction-ledger.js'
import { getBotSession, saveBotSession } from './bot-state-store.js'
import { computeSlipMetrics, formatPickProbabilityLabel, formatSlipMetricsSummary, formatSlipWinChanceLabel } from './probability-labels.js'
import {
  WEB_ROUTES,
  buildMainMenuText,
  buildOpenWebAppMessage,
  buildSmootherExperienceMessage,
  getDetailedTaskLink,
  isUserFrustrated,
} from './bot-ux.js'

const GRAPH_VERSION = 'v21.0'
const DEFAULT_VERIFY_TOKEN = 'odds_factory_wa_verify_2026'
const SESSION_TTL_MS = 20 * 60 * 1000

async function getSession(waId) {
  const stored = await getBotSession('wa_cloud', waId)
  if (stored && typeof stored === 'object') return stored
  return { step: 'idle', lastPicks: [], lastCommand: null, failCount: 0, updatedAt: Date.now() }
}

async function setSession(waId, patch) {
  const cur = await getSession(waId)
  const next = { ...cur, ...patch, updatedAt: Date.now() }
  await saveBotSession('wa_cloud', waId, next, { ttlMs: SESSION_TTL_MS })
  return next
}

function buildMainMenu(pushName = '') {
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
    return lines.join('\n')
  } else if (slip.bookingError) {
    lines.push('', `⚠️ Booking note: ${slip.bookingError}`)
  }

  lines.push('', showNextHint ? '_Reply *N* for a fresh slip, or *0* for Menu._' : '_Reply *0* for Menu._')
  return lines.join('\n')
}

async function handleTodayPicks(waId) {
  const res = await invokeLocalHandler(todaySurePicksHandler, { method: 'GET', query: { duration: 'today' } })
  const data = res.data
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

  await logPicksToLedger(top, 'whatsapp-picks').catch(() => {})

  await setSession(waId, { step: 'viewed_picks', lastPicks: top, lastCommand: '1' })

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

async function handleBookCachedPicks(waId) {
  const session = await getSession(waId)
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

  const res = await invokeLocalHandler(bookHandler, {
    method: 'POST',
    body: { selections, device: 'web', source: 'betslip' },
  })
  const booked = res.data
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
      await setSession(waId, {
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

async function attachCloudBookingCode(res) {
  const picks = res?.slip?.picks
  if (!Array.isArray(picks) || picks.length === 0 || res.slip.bookingCode) return res
  const selections = picks
    .map((p) => ({
      eventId: String(p.eventId || '').trim(),
      marketId: String(p.marketId || '').trim(),
      outcomeId: String(p.outcomeId || '').trim(),
      ...(p.specifier ? { specifier: String(p.specifier) } : {}),
      ...(p.estimateStartTime ?? p.rawSelection?.estimateStartTime ? { estimateStartTime: p.estimateStartTime ?? p.rawSelection?.estimateStartTime } : {}),
      ...(p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus ? { matchStatus: p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus } : {}),
    }))
    .filter((s) => s.eventId && s.marketId && s.outcomeId)
  if (selections.length === 0) return res

  try {
    const bookedRes = await invokeLocalHandler(bookHandler, {
      method: 'POST',
      body: { selections, device: 'web', source: 'betslip' },
    })
    const booked = bookedRes.data
    if (booked?.shareCode) {
      res.slip.bookingCode = booked.shareCode
      res.slip.bookingError = null
      res.slip.failedLegIndices = []
    } else if (Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0) {
      res.slip.failedLegIndices = booked.failedLegIndices
      res.slip.bookingError = booked?.error || 'SportyBet rejected one or more legs.'
    } else if (booked?.error) {
      res.slip.bookingError = booked.error
    }
  } catch (err) {
    res.slip.bookingError = err?.message || 'Booking service unavailable.'
  }
  return res
}

async function handleAuditCode(waId, rawCode) {
  const urlMatch = String(rawCode || '').match(/shareCode=([A-Za-z0-9]{4,10})/i)
  const code = (urlMatch?.[1] || String(rawCode || '')).trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!code || code.length < 4 || code.length > 10) {
    return `⚠️ Please send a valid SportyBet booking code (e.g. *X60VQ9*).\n\nReply *0* for Menu.`
  }

  const loadedRes = await invokeLocalHandler(loadHandler, { method: 'GET', query: { code } })
  const loaded = loadedRes.data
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
    return `⚠️ Could not load SportyBet code *${code}* (it may be expired or invalid).\n\nReply *0* for Menu.`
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
    return `⚠️ No football legs found in code *${code}*.\n\nReply *0* for Menu.`
  }

  if (waId) {
    await setSession(waId, { step: 'idle', lastPicks: legs, lastCommand: '4', failCount: 0 })
  }

  const auditRes = await invokeLocalHandler(evalLegsHandler, { method: 'POST', body: { legs } })
  const evals = auditRes.data?.evals || []
  const lines = [
    `*🔍 AUDIT REPORT · ${code}* (${legs.length} legs)`,
    '━━━━━━━━━━━━━━━',
  ]

  let riskyCount = 0
  legs.forEach((leg, idx) => {
    const ev = evals.find((e) => e.legId === leg.id)
    const icon = ev?.status === 'RISKY' ? '⚠️' : ev?.status === 'VERIFIED' ? '✅' : 'ℹ️'
    if (ev?.status === 'RISKY') riskyCount++
    const probLabel = formatPickProbabilityLabel({
      ...leg,
      probability: typeof ev?.trueProbability === 'number' ? ev.trueProbability : null,
      rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
      ofiVersion: ev?.ofiVersion || null,
    })
    lines.push(
      `${icon} *${idx + 1}. ${leg.matchLabel}*`,
      `   ▸ ${leg.market} *@${leg.odds.toFixed(2)}* · ${probLabel}`
    )
    if (ev?.closestSwap?.market) {
      const swapOdds = Number(ev.closestSwap.odds)
      const swapOddsStr = Number.isFinite(swapOdds) && swapOdds > 1 ? ` (@${swapOdds.toFixed(2)})` : ''
      lines.push(`   💡 Lower-odds option: *${ev.closestSwap.market}*${swapOddsStr}`)
    }
  })

  lines.push(
    '',
    riskyCount > 0
      ? `⚠️ *${riskyCount} risky leg(s)* detected. Consider swapping above.`
      : '✅ All legs look solid against OFI stats.',
    '',
    '_Reply with an edit (e.g. "remove leg 2"), *B* to rebook, or *0* for Menu._'
  )
  return lines.join('\n')
}

async function runAnalyst(message, currentPicks = []) {
  const res = await invokeLocalHandler(chatHandler, {
    method: 'POST',
    body: { message, history: [], currentPicks: Array.isArray(currentPicks) ? currentPicks : [] },
  })
  return res.data
}

export async function routeLeoMessage(waId, rawText, pushName = '') {
  const text = String(rawText || '').trim()
  if (!text) return null

  const lower = text.toLowerCase()
  const session = await getSession(waId)

  if (/^(hi|hello|hey|menu|start|help|leo|0)$/i.test(lower)) {
    await setSession(waId, { step: 'idle', lastCommand: '0', failCount: 0 })
    return buildMainMenu(pushName)
  }

  if (isUserFrustrated(text)) {
    await setSession(waId, { step: 'idle', failCount: 0 })
    return buildSmootherExperienceMessage(text, session.lastCommand || '')
  }

  const urlCode = text.match(/shareCode=([A-Za-z0-9]{4,10})/i)?.[1]
  const bareCode = !text.includes(' ') && /^[A-Za-z0-9]{5,8}$/.test(text) && !/^\d+$/.test(text) ? text : null
  if (urlCode || bareCode) {
    await setSession(waId, { step: 'idle' })
    const out = await handleAuditCode(waId, urlCode || bareCode)
    if (/could not load|no football legs|valid sportybet booking code/i.test(out)) {
      const nextFails = (session.failCount || 0) + 1
      if (nextFails >= 2) {
        await setSession(waId, { failCount: 0 })
        return buildSmootherExperienceMessage(text, 'audit')
      }
      await setSession(waId, { failCount: nextFails })
    } else {
      await setSession(waId, { failCount: 0 })
    }
    return out
  }

  if (session.step === 'awaiting_booking_recovery' && Array.isArray(session.failedLegIndices) && session.failedLegIndices.length > 0) {
    if (/^(r|remove|drop)$/i.test(lower)) {
      const failedSet = new Set(session.failedLegIndices)
      const kept = (session.lastPicks || []).filter((_, idx) => !failedSet.has(idx))
      if (kept.length === 0) {
        await setSession(waId, { step: 'idle', failedLegIndices: [] })
        return 'No legs remained after removing the failed leg(s). Reply *0* for Menu.'
      }
      const newOdds = Number(kept.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2))
      await setSession(waId, { step: 'idle', lastPicks: kept, failedLegIndices: [] })
      const lines = [
        `✅ *Updated Slip (${kept.length} games · @${newOdds.toFixed(2)}x)*`,
        ...kept.map((p, i) => `*${i + 1}. ${p.matchLabel}* — ${p.market} @${Number(p.odds).toFixed(2)}`),
        '',
        await handleBookCachedPicks(waId),
      ]
      return lines.join('\n')
    }
    if (/^(s|swap|replace)$/i.test(lower)) {
      const firstIdx = session.failedLegIndices[0] + 1
      await setSession(waId, { step: 'idle', failedLegIndices: [] })
      const res = await runAnalyst(`swap leg ${firstIdx}`, session.lastPicks || [])
      if (res?.slip?.picks?.length) {
        await attachCloudBookingCode(res)
        const hasFailed = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
        await setSession(waId, {
          step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
          lastPicks: res.slip.picks,
          failedLegIndices: hasFailed ? res.slip.failedLegIndices : [],
        })
        return formatAnalystSlipResponse(res, '🔄 REPLACED FAILED LEG SLIP', false)
      }
      return `${res?.reply || 'Could not replace that leg right now.'}\n\nReply *0* for Menu.`
    }
  }

  if (session.step === 'awaiting_audit_code') {
    await setSession(waId, { step: 'idle' })
    const out = await handleAuditCode(waId, text)
    if (/could not load|no football legs|valid sportybet booking code/i.test(out)) {
      const nextFails = (session.failCount || 0) + 1
      if (nextFails >= 2) {
        await setSession(waId, { failCount: 0 })
        return buildSmootherExperienceMessage(text, 'audit')
      }
      await setSession(waId, { failCount: nextFails })
    } else {
      await setSession(waId, { failCount: 0 })
    }
    return out
  }

  if (session.step === 'awaiting_build_prompt') {
    const res = await runAnalyst(text, session.lastPicks || [])
    if (res?.slip?.picks?.length) {
      await attachCloudBookingCode(res)
      const hasFailed = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
      await setSession(waId, {
        step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
        lastCommand: '2',
        lastPicks: res.slip.picks,
        failedLegIndices: hasFailed ? res.slip.failedLegIndices : [],
        failCount: 0,
      })
      return formatAnalystSlipResponse(res, '⚡ CUSTOM SLIP', false)
    }
    const nextFails = (session.failCount || 0) + 1
    if (nextFails >= 2) {
      await setSession(waId, { step: 'idle', failCount: 0 })
      return buildSmootherExperienceMessage(text, 'build')
    }
    await setSession(waId, { step: 'idle', failCount: nextFails })
    return formatAnalystSlipResponse(res, '⚡ CUSTOM SLIP', false)
  }

  if (session.step === 'awaiting_rollover_odds') {
    const prompt = /^\d+(?:\.\d+)?$/.test(text) ? `Give me ${text} odds safe rollover today` : `rollover ${text}`
    const res = await runAnalyst(prompt, session.lastPicks || [])
    if (res?.slip?.picks?.length) {
      await attachCloudBookingCode(res)
      const hasFailed = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
      await setSession(waId, {
        step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
        lastCommand: '3',
        lastPicks: res.slip.picks,
        failedLegIndices: hasFailed ? res.slip.failedLegIndices : [],
        failCount: 0,
      })
      return `${formatAnalystSlipResponse(res, '📈 DAILY ROLLOVER', true)}\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
    }
    const nextFails = (session.failCount || 0) + 1
    if (nextFails >= 2) {
      await setSession(waId, { step: 'idle', failCount: 0 })
      return buildSmootherExperienceMessage(text, 'rollover')
    }
    await setSession(waId, { step: 'idle', failCount: nextFails })
    return `${formatAnalystSlipResponse(res, '📈 DAILY ROLLOVER', false)}\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
  }

  if (/^(b|book|c|code|book\s*(?:it|this|slip)?)$/i.test(lower) && (session.step === 'viewed_picks' || (Array.isArray(session.lastPicks) && session.lastPicks.length > 0))) {
    await setSession(waId, { step: 'idle' })
    return handleBookCachedPicks(waId)
  }

  if (/^(n|next)$/i.test(lower) && session.lastCommand === '3') {
    const res = await runAnalyst('Give me 2 odds safe rollover today', session.lastPicks || [])
    if (res?.slip?.picks?.length) {
      await attachCloudBookingCode(res)
      const hasFailed = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
      await setSession(waId, {
        step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
        lastCommand: '3',
        lastPicks: res.slip.picks,
        failedLegIndices: hasFailed ? res.slip.failedLegIndices : [],
        failCount: 0,
      })
    }
    return `${formatAnalystSlipResponse(res, '📈 DAILY ROLLOVER (2 ODDS)', true)}\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
  }

  // 5-Option Menu
  if (text === '1') {
    await setSession(waId, { step: 'idle', lastCommand: '1', failCount: 0 })
    return handleTodayPicks(waId)
  }
  if (text === '2') {
    await setSession(waId, { step: 'awaiting_build_prompt', lastCommand: '2' })
    return '⚡ *Build a Slip*\n\nTell me your odds & markets (e.g. *"5 odds over 1.5"*, *"10 odds corners & 1X2"*).\n\n_Reply *0* or *menu* to return._'
  }
  if (text === '3') {
    await setSession(waId, { step: 'awaiting_rollover_odds', lastCommand: '3' })
    return `📈 *Daily Rollover*\n\nEnter your Rollover target odds _(e.g. *2*, *3*, *5*)_:\nTrack your rollover on the web: ${WEB_ROUTES.rollover}\n\n_Reply *0* or *menu* to return._`
  }
  if (text === '4') {
    await setSession(waId, { step: 'awaiting_audit_code', lastCommand: '4' })
    return '🔍 *Check or Edit a Code*\n\nReply with your SportyBet booking code (e.g. *X60VQ9*) or share link.\n\n_Reply *0* or *menu* to return._'
  }
  if (text === '5') {
    await setSession(waId, { step: 'idle', lastCommand: '5', failCount: 0 })
    return buildOpenWebAppMessage()
  }

  const res = await runAnalyst(text, session.lastPicks || [])
  const detailedLink = getDetailedTaskLink(text)
  const isRolloverAsk = /\brollover\b/i.test(text)

  if (res?.slip?.picks?.length) {
    await attachCloudBookingCode(res)
    const hasFailed = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
    await setSession(waId, {
      step: hasFailed ? 'awaiting_booking_recovery' : 'idle',
      lastPicks: res.slip.picks,
      failedLegIndices: hasFailed ? res.slip.failedLegIndices : [],
      failCount: 0,
    })
    let out = formatAnalystSlipResponse(res, isRolloverAsk ? '📈 DAILY ROLLOVER' : '🤖 AI ANALYST SLIP', false)
    if (isRolloverAsk) out += `\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
    else if (detailedLink) out += `\n\n${detailedLink.label}: ${detailedLink.url}`
    return out
  }

  const isFailure = !res?.success || res?.targetReached === false || res?.mode === 'unsupported_sport' || (res?.mode === 'parse_slip' && !res?.slip) || (res?.mode === 'build_ticket' && !res?.slip)
  if (isFailure) {
    const nextFails = (session.failCount || 0) + 1
    if (nextFails >= 2) {
      await setSession(waId, { step: 'idle', failCount: 0 })
      return buildSmootherExperienceMessage(text, session.lastCommand || '')
    }
    await setSession(waId, { step: 'idle', failCount: nextFails })
  } else {
    await setSession(waId, { step: 'idle', failCount: 0 })
  }

  let out = formatAnalystSlipResponse(res, '🤖 AI ANALYST SLIP', false)
  if (isRolloverAsk) out += `\n\nTrack your daily rollover here: ${WEB_ROUTES.rollover}`
  else if (detailedLink) out += `\n\n${detailedLink.label}: ${detailedLink.url}`
  return out
}

async function sendWhatsAppCloudMessage(phoneNumberId, to, bodyText) {
  const token = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim()
  const pid = String(phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  if (!token || !pid || !to || !bodyText) return

  const resp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${pid}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: String(bodyText).slice(0, 4000) },
    }),
    signal: AbortSignal.timeout(10000),
  })

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    console.warn('[WhatsApp Cloud API] Send failed:', resp.status, errText)
  }
}

export async function handleWhatsAppWebhook(req, res) {
  // 1. Meta Webhook Verification Handshake
  if (req.method === 'GET') {
    const mode = String(req.query?.['hub.mode'] || '')
    const token = String(req.query?.['hub.verify_token'] || '')
    const challenge = String(req.query?.['hub.challenge'] || '')
    const expected = String(process.env.WHATSAPP_VERIFY_TOKEN || DEFAULT_VERIFY_TOKEN).trim()

    if (mode === 'subscribe' && token === expected && challenge) {
      res.setHeader('Content-Type', 'text/plain')
      return res.status(200).send(challenge)
    }
    return res.status(403).json({ error: 'Verification failed' })
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    let body = req.body || {}
    if (typeof body === 'string') {
      try { body = JSON.parse(body) } catch { body = {} }
    }

    const entries = Array.isArray(body.entry) ? body.entry : []
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : []
      for (const change of changes) {
        const value = change?.value || {}
        const phoneNumberId = value?.metadata?.phone_number_id
        const contacts = Array.isArray(value?.contacts) ? value.contacts : []
        const messages = Array.isArray(value?.messages) ? value.messages : []

        for (const msg of messages) {
          const from = String(msg?.from || '').trim()
          const msgType = msg?.type
          if (!from) continue

          const text =
            msgType === 'text'
              ? msg?.text?.body
              : msgType === 'interactive'
                ? msg?.interactive?.button_reply?.id || msg?.interactive?.list_reply?.id || msg?.interactive?.button_reply?.title
                : msgType === 'button'
                  ? msg?.button?.text
                  : ''

          if (!text) continue

          const pushName = contacts.find((c) => c?.wa_id === from)?.profile?.name || ''
          const reply = await routeLeoMessage(from, text, pushName)
          if (reply) {
            await sendWhatsAppCloudMessage(phoneNumberId, from, reply)
          }
        }
      }
    }
  } catch (err) {
    console.error('[WhatsApp Cloud Webhook] Error:', err)
  }

  return res.status(200).json({ status: 'ok' })
}
