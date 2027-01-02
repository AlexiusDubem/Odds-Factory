/**
 * Odds Factory Bets AI — Telegram Bot Webhook Handler
 * Route: POST /api/telegram/webhook (GET returns health status)
 *
 * Commands:
 * - /start, /help
 * - /picks [today|today_tomorrow|3days|weekend]
 * - /rollover [targetOdds]
 * - /audit <SPORTYBET_CODE> (or paste any 5-8 char booking code directly)
 * - /book [targetOdds]
 * - /ask <question or custom slip> (or send any plain text message)
 */

import todaySurePicksHandler from '../today-sure-picks.js'
import loadHandler from '../load.js'
import evalLegsHandler from '../eval-legs.js'
import bookHandler from '../book.js'
import chatHandler from '../chat.js'
import { loadAdminApp } from '../_lib/firebase-admin-app.js'
import { handleTelegramSetup, handleTelegramStats } from '../_lib/telegram-admin.js'
import { handleWhatsAppWebhook } from '../_lib/whatsapp-cloud.js'
import { logPicksToLedger } from '../_lib/prediction-ledger.js'
import {
  WEB_ROUTES,
  buildOpenWebAppMessage,
  buildSmootherExperienceMessage,
  buildTelegramMainKeyboard,
  buildTelegramMenuHtml,
  getDetailedTaskLink,
  isUserFrustrated,
} from '../_lib/bot-ux.js'
import { getBotSession, saveBotSession } from '../_lib/bot-state-store.js'
import { computeSlipMetrics, formatPickProbabilityLabel, formatSlipMetricsSummary, formatSlipWinChanceLabel } from '../_lib/probability-labels.js'
import {
  appendTurnHistory,
  buildBookingSelections,
  extractAuditedLegsFromShareData,
  formatNaturalSlipMessage,
} from '../_lib/bot-brain.js'
import { parseBookingCodeAndInstruction } from '../_lib/bot-parser.js'
import {
  answerTelegramCallback,
  assembleSlipNearTarget,
  cacheSelectionsForBooking,
  escapeHtml,
  getCachedSelections,
  getRecentChatEvents,
  getWarmTelemetrySummary,
  invokeLocalHandler,
  recordBotTelemetry,
  rememberChatEvents,
  sendTelegramMessage,
  sendTelegramTyping,
  toBookSelection,
} from '../_lib/telegram-client.js'

const SITE_URL = process.env.URL || 'https://oddsfactorybetsai.vercel.app'

const START_KEYBOARD = buildTelegramMainKeyboard()
const PENDING_TTL_MS = 15 * 60 * 1000

async function getTelegramSession(chatId) {
  const stored = await getBotSession('telegram', chatId)
  if (stored && typeof stored === 'object') return stored
  return { step: null, failCount: 0, lastPicks: [], history: [] }
}

async function patchTelegramSession(chatId, patch) {
  const cur = await getTelegramSession(chatId)
  const next = { ...cur, ...patch }
  await saveBotSession('telegram', chatId, next, { ttlMs: PENDING_TTL_MS })
  return next
}

async function bumpChatFail(chatId) {
  const cur = await getTelegramSession(chatId)
  const next = (cur.failCount || 0) + 1
  await patchTelegramSession(chatId, { failCount: next })
  return next
}

async function resetChatFail(chatId) {
  await patchTelegramSession(chatId, { failCount: 0 })
}

async function setPendingAction(chatId, step) {
  await patchTelegramSession(chatId, { step: step || null })
}

async function getPendingAction(chatId) {
  const cur = await getTelegramSession(chatId)
  return cur?.step || null
}

function parseTelegramOdds(raw = '') {
  const cleaned = String(raw || '').toLowerCase().replace(/,/g, '').trim()
  const kMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*k$/)
  if (kMatch) return Math.min(2500, Math.max(1.2, parseFloat(kMatch[1]) * 1000))
  const numMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*(?:x|odds?)?$/)
  if (numMatch) return Math.min(2500, Math.max(1.2, parseFloat(numMatch[1])))
  return null
}

function extractLegsFromShareData(shareJson = {}) {
  return extractAuditedLegsFromShareData(shareJson, 'tg-leg')
}

function buildDualBookmakerButtons(shareCode, booked = {}) {
  const code = encodeURIComponent(String(shareCode || '').trim())
  const sportyUrl = booked?.sportybetUrl || booked?.shareURL || `https://www.sportybet.com/ng/?shareCode=${code}`
  const footballUrl = booked?.footballComUrl || `https://www.football.com/ng/?shareCode=${code}`
  return [
    { text: 'Open on SportyBet ↗', url: sportyUrl },
    { text: 'Open on Football.com ↗', url: footballUrl },
  ]
}

async function bookSelectionsList(selections = [], bookmaker = 'sportybet') {
  const valid = selections.map(toBookSelection).filter((s) => s.eventId && s.marketId && s.outcomeId)
  if (valid.length === 0) {
    return { success: false, error: 'No bookable selections found.' }
  }
  const res = await invokeLocalHandler(bookHandler, {
    method: 'POST',
    body: { selections: valid, bookmaker, device: 'web', source: 'betslip' },
  })
  return res.data || { success: false, error: 'Booking failed.' }
}

async function handleHelp(chatId, fromUser = null, command = '/start') {
  await setPendingAction(chatId, null)
  await resetChatFail(chatId)
  const firstName = fromUser?.first_name || ''
  const msg = buildTelegramMenuHtml(firstName)
  await sendTelegramMessage(chatId, msg, { reply_markup: START_KEYBOARD })
  await recordBotTelemetry({ chatId, fromUser, command })
}

async function handlePicks(chatId, durationArg = 'today', fromUser = null) {
  await sendTelegramTyping(chatId)
  const allowedDurations = new Set(['today', 'today_tomorrow', 'midnight', '3days', 'weekend', '1week'])
  const duration = allowedDurations.has(durationArg) ? durationArg : 'today'

  const res = await invokeLocalHandler(todaySurePicksHandler, {
    method: 'GET',
    query: { duration },
  })
  const picks = res.data?.picks || []
  if (!res.data?.success || picks.length === 0) {
    await sendTelegramMessage(chatId, 'Unable to reach the live SportyBet &amp; stats feed right now. Try again shortly.')
    await recordBotTelemetry({ chatId, fromUser, command: '/picks', detail: `${duration} (empty)` })
    return
  }

  // Pick top 6 distinct fixtures sorted by probability + edge
  const seenEvents = new Set()
  const top = []
  for (const p of picks) {
    if (seenEvents.has(p.eventId)) continue
    seenEvents.add(p.eventId)
    top.push(p)
    if (top.length >= 6) break
  }

  const lines = [
    `<b>🎯 TODAY'S TOP PICKS</b> (${picks.length} lines)`,
    '━━━━━━━━━━━━━━━━━━━━',
  ]
  top.forEach((p, idx) => {
    const probText = formatPickProbabilityLabel(p)
    lines.push(
      `<b>${idx + 1}. ${escapeHtml(p.matchLabel)}</b>`,
      `   ▸ <b>${escapeHtml(p.market)}</b> @<b>${Number(p.odds).toFixed(2)}</b> · ${escapeHtml(probText)}`,
      `   <i>${escapeHtml(p.league)} · ${escapeHtml(p.kickoff || 'Today')}</i>`
    )
  })

  await logPicksToLedger(top, 'telegram-picks').catch(() => {})
  await patchTelegramSession(chatId, { lastPicks: top, failedLegIndices: [] })

  const cacheId = await cacheSelectionsForBooking(top.map(toBookSelection))
  await sendTelegramMessage(chatId, lines.join('\n'), {
    reply_markup: {
      inline_keyboard: [
        [
          { text: `🎟️ Book Top ${top.length} on SportyBet`, callback_data: `bcache:${cacheId}` },
          { text: '📈 2.0x Rollover', callback_data: 'cmd:rollover:2' },
        ],
      ],
    },
  })
  await recordBotTelemetry({ chatId, fromUser, command: '/picks', detail: duration, legsCount: top.length })
}

async function handleBuildAndBook(
  chatId,
  targetOdds = 2.0,
  { modeLabel = 'Rollover', minProb = 0.71, rolloverSafe = true, rotateFresh = true, fromUser = null, command = '/rollover' } = {}
) {
  await sendTelegramTyping(chatId)
  const target = Math.max(1.25, Math.min(2500, Number(targetOdds) || 2.0))
  const excludeSet = rotateFresh ? getRecentChatEvents(chatId) : new Set()

  const res = await invokeLocalHandler(todaySurePicksHandler, {
    method: 'GET',
    query: { duration: 'today' },
  })
  const picks = res.data?.picks || []
  let assembled = assembleSlipNearTarget(picks, target, {
    minProb,
    maxLegs: target >= 10 ? 14 : rolloverSafe ? 6 : 10,
    excludeEventIds: excludeSet,
    rolloverSafe,
  })

  if (assembled.legs.length === 0 || assembled.combinedOdds < target * 0.85) {
    const wider = await invokeLocalHandler(todaySurePicksHandler, {
      method: 'GET',
      query: { duration: 'today_tomorrow' },
    })
    const widerPicks = wider.data?.picks || []
    if (widerPicks.length > 0) {
      const candidate = assembleSlipNearTarget(widerPicks, target, {
        minProb: Math.max(0.58, minProb - 0.06),
        maxLegs: target >= 10 ? 16 : rolloverSafe ? 7 : 11,
        excludeEventIds: excludeSet,
        rolloverSafe,
      })
      if (candidate.legs.length > 0 && candidate.combinedOdds >= assembled.combinedOdds) {
        assembled = candidate
      }
    }
  }

  if (assembled.legs.length === 0) {
    await sendTelegramMessage(
      chatId,
      `No qualifying football fixtures currently hit <b>@${target.toFixed(2)}x</b> safely. Try <code>/rollover 1.8</code> or <code>/picks</code>.`
    )
    return
  }

  rememberChatEvents(
    chatId,
    assembled.legs.map((l) => l.eventId)
  )

  await logPicksToLedger(assembled.legs, 'telegram-slip').catch(() => {})

  const booked = await bookSelectionsList(assembled.legs.map(toBookSelection))
  const slipMetrics = computeSlipMetrics(assembled.legs)
  const summary = formatSlipMetricsSummary(assembled.legs)
  const lines = [
    `<b>${modeLabel === 'Rollover' ? '📈' : modeLabel === 'Lower-Odds' ? '🛡️' : '⚡'} ${escapeHtml(modeLabel.toUpperCase())} SLIP</b>`,
    `Odds: <b>@${assembled.combinedOdds.toFixed(2)}x</b> · All-Win Chance: <b>${escapeHtml(slipMetrics.allWinChancePct !== null ? `${slipMetrics.allWinChancePct}%` : formatSlipWinChanceLabel(assembled.survivalPct))}</b>`,
    ...(summary.expectedReturnLabel !== 'not rated' ? [`Avg. Payback: <b>${escapeHtml(summary.expectedReturnLabel)}</b>`] : []),
    ...(slipMetrics.warning ? [escapeHtml(slipMetrics.warning)] : []),
    '━━━━━━━━━━━━━━━━━━━━',
  ]

  assembled.legs.forEach((p, idx) => {
    const probText = formatPickProbabilityLabel(p)
    lines.push(
      `<b>${idx + 1}. ${escapeHtml(p.matchLabel)}</b>`,
      `   ▸ ${escapeHtml(p.market)} @<b>${Number(p.odds).toFixed(2)}</b> (${escapeHtml(probText)})${p.league ? ` · <i>${escapeHtml(p.league)}</i>` : ''}`
    )
  })

  const buttons = []
  if (booked?.shareCode) {
    await patchTelegramSession(chatId, { step: null, lastPicks: assembled.legs, failedLegIndices: [] })
    lines.push('', `🎟️ <b>Booking Code:</b> <code>${escapeHtml(booked.shareCode)}</code>`)
    buttons.push(buildDualBookmakerButtons(booked.shareCode, booked))
  } else if (Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0) {
    const failedLabels = booked.failedLegIndices
      .map((i) => {
        const leg = assembled.legs[i]
        return leg ? `#${i + 1} ${escapeHtml(leg.matchLabel)} (${escapeHtml(leg.market)} @${Number(leg.odds).toFixed(2)})` : `#${i + 1}`
      })
      .join('; ')
    const remaining = assembled.legs.filter((_, i) => !booked.failedLegIndices.includes(i))
    const newOdds = remaining.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2)
    await patchTelegramSession(chatId, {
      step: 'awaiting_booking_recovery',
      lastPicks: assembled.legs,
      failedLegIndices: booked.failedLegIndices,
    })
    lines.push(
      '',
      `⚠️ <b>Booking failed on:</b> ${failedLabels}`,
      remaining.length > 0
        ? `No leg was dropped automatically. If removed: <b>${remaining.length} games</b> at <b>@${newOdds}x</b>.`
        : 'No leg was dropped automatically.'
    )
    buttons.push([
      { text: '🗑️ Remove Failed Leg(s)', callback_data: 'brec:remove' },
      { text: '🔄 Replace Failed Leg(s)', callback_data: 'brec:replace' },
    ])
  } else {
    await patchTelegramSession(chatId, { step: null, lastPicks: assembled.legs, failedLegIndices: [] })
    if (booked?.error) {
      lines.push('', `⚠️ Booking note: ${escapeHtml(booked.error)}`)
    }
  }

  const nextCb = modeLabel === 'Lower-Odds' ? `safenext:${target}` : `rollnext:${target}`
  buttons.push([{ text: '🔄 Fresh Different Matches', callback_data: nextCb }])

  if (command === '/rollover' || /rollover/i.test(modeLabel)) {
    lines.push('', `Track your daily rollover here: ${WEB_ROUTES.rollover}`)
  }

  await resetChatFail(chatId)
  await sendTelegramMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: buttons } })
  await recordBotTelemetry({
    chatId,
    fromUser,
    command,
    detail: `@${target.toFixed(2)}x target`,
    shareCode: booked?.shareCode || null,
    legsCount: assembled.legs.length,
    combinedOdds: assembled.combinedOdds,
  })
}

async function handleToggleAlerts(chatId, fromUser = {}, argText = '') {
  const modeArg = String(argText || '').trim().toLowerCase()
  try {
    const app = await loadAdminApp()
    const { getFirestore, FieldValue } = await import('firebase-admin/firestore')
    const db = getFirestore(app)
    const ref = db.collection('telegram_subscribers').doc(String(chatId))
    const snap = await ref.get()
    const currentlyActive = snap.exists && snap.data()?.active !== false
    const nextActive = modeArg === 'on' ? true : modeArg === 'off' ? false : !currentlyActive

    await ref.set(
      {
        chatId: String(chatId),
        username: fromUser?.username || null,
        firstName: fromUser?.first_name || null,
        active: nextActive,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    )

    await sendTelegramMessage(
      chatId,
      nextActive
        ? '🔔 <b>Telegram Alerts Enabled!</b>\nYou will receive daily top picks and admin push broadcasts directly here.\n\nSend <code>/alerts off</code> anytime to pause.'
        : '🔕 <b>Telegram Alerts Paused.</b>\nSend <code>/alerts on</code> anytime to resume alerts.'
    )
    await recordBotTelemetry({ chatId, fromUser, command: '/alerts', detail: nextActive ? 'enabled' : 'paused' })
  } catch (err) {
    await sendTelegramMessage(
      chatId,
      `⚠️ Alert subscription requires Firebase Admin credentials on the server (${escapeHtml(err?.message || 'not configured')}). You can still run <code>/picks</code>, <code>/safe</code>, and <code>/rollover</code> anytime!`
    )
    await recordBotTelemetry({ chatId, fromUser, command: '/alerts', detail: 'unconfigured' })
  }
}

async function auditAndReportCode(chatId, rawCode = '', { autoBookSafe = false, fromUser = null, bookmakerHint = null } = {}) {
  const parsed = parseBookingCodeAndInstruction(rawCode)
  const urlMatch = String(rawCode || '').match(/share[_-]?code=([A-Za-z0-9]{4,12})/i)
  const code = (parsed?.code || urlMatch?.[1] || String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')).toUpperCase()
  const bmHint = bookmakerHint || parsed?.bookmaker || ''
  if (!code || code.length < 4 || code.length > 10 || !(/[A-Z]/.test(code) && /\d/.test(code))) {
    await sendTelegramMessage(chatId, 'Send a valid SportyBet or Football.com booking code, e.g. <code>/audit XGJSW3</code>.')
    return
  }

  await sendTelegramTyping(chatId)
  const loadRes = await invokeLocalHandler(loadHandler, {
    method: 'GET',
    query: bmHint ? { code, bookmaker: bmHint } : { code },
  })
  const shareJson = loadRes.data
  if (!shareJson || shareJson.error || (shareJson.bizCode !== undefined && shareJson.bizCode !== 10000)) {
    const fails = await bumpChatFail(chatId)
    if (fails >= 2) {
      await resetChatFail(chatId)
      await sendTelegramMessage(chatId, escapeHtml(buildSmootherExperienceMessage(code, 'audit')), { reply_markup: START_KEYBOARD })
      return
    }
    const bmLabel = bmHint === 'football' ? 'Football.com' : 'SportyBet'
    await sendTelegramMessage(
      chatId,
      `Could not load booking code <code>${escapeHtml(code)}</code> on ${bmLabel} (also checked the other bookmaker). Verify it is active.`
    )
    return
  }

  const legs = extractLegsFromShareData(shareJson)
  if (legs.length === 0) {
    const fails = await bumpChatFail(chatId)
    if (fails >= 2) {
      await resetChatFail(chatId)
      await sendTelegramMessage(chatId, escapeHtml(buildSmootherExperienceMessage(code, 'audit')), { reply_markup: START_KEYBOARD })
      return
    }
    await sendTelegramMessage(
      chatId,
      `No real-sport selections found in <code>${escapeHtml(code)}</code> (simulated/ended slips are excluded).`
    )
    return
  }

  await resetChatFail(chatId)
  await patchTelegramSession(chatId, { lastPicks: legs, failedLegIndices: [] })

  const evalRes = await invokeLocalHandler(evalLegsHandler, {
    method: 'POST',
    body: { legs, goal: { mode: 'balanced' } },
  })
  const evals = evalRes.data?.evals || []
  const evalById = new Map(evals.map((e) => [e.legId, e]))

  if (autoBookSafe) {
    const safeSelections = []
    let upgradedCount = 0
    for (const leg of legs) {
      const ev = evalById.get(leg.id)
      const isRisky = Boolean(ev?.shouldDrop || ev?.status === 'RISKY' || (ev?.trueProbability != null && ev.trueProbability < 0.54))
      if (!isRisky) {
        safeSelections.push(leg.rawSelection)
      } else if (ev?.closestSwap?.marketId && ev?.closestSwap?.outcomeId) {
        upgradedCount++
        safeSelections.push({
          eventId: leg.eventId,
          marketId: ev.closestSwap.marketId,
          outcomeId: ev.closestSwap.outcomeId,
          specifier: ev.closestSwap.specifier || '',
          ...(leg.estimateStartTime != null ? { estimateStartTime: leg.estimateStartTime } : {}),
          ...(leg.matchStatus ? { matchStatus: leg.matchStatus } : {}),
        })
      }
    }

    if (safeSelections.length === 0) {
      await sendTelegramMessage(chatId, `All legs in <code>${escapeHtml(code)}</code> were flagged too risky to re-book.`)
      return
    }

    const booked = await bookSelectionsList(safeSelections)
    if (booked?.shareCode) {
      await sendTelegramMessage(
        chatId,
        `<b>🛡️ Filtered Audited Version Ready</b>\nKept/swapped <b>${safeSelections.length}/${legs.length}</b> legs (${upgradedCount} swapped).\n\n🎟️ <b>New Booking Code:</b> <code>${escapeHtml(booked.shareCode)}</code>`,
        { reply_markup: { inline_keyboard: [buildDualBookmakerButtons(booked.shareCode, booked)] } }
      )
      await recordBotTelemetry({ chatId, fromUser, command: '/audit_rebook', detail: code, shareCode: booked.shareCode, legsCount: safeSelections.length })
    } else {
      await sendTelegramMessage(chatId, `Could not re-book audited slip: ${escapeHtml(booked?.error || 'SportyBet rejected selections')}`)
    }
    return
  }

  const combinedOdds = Number(legs.reduce((a, l) => a * l.odds, 1).toFixed(2))
  let riskyCount = 0
  let swappableCount = 0
  const lines = [
    `<b>🔍 OFI Audit: <code>${escapeHtml(code)}</code></b> (${legs.length} games · @${combinedOdds.toFixed(2)}x)`,
    '',
  ]

  legs.slice(0, 14).forEach((leg, idx) => {
    const ev = evalById.get(leg.id)
    const isRisky = Boolean(ev?.shouldDrop || ev?.status === 'RISKY')
    if (isRisky) riskyCount++
    const icon = ev?.status === 'NO_DATA' ? '⚪' : isRisky ? '⚠️' : '✅'
    const probLabel = formatPickProbabilityLabel({
      ...leg,
      probability: typeof ev?.trueProbability === 'number' ? ev.trueProbability : null,
      rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
      ofiVersion: ev?.ofiVersion || null,
    })
    lines.push(
      `${icon} <b>${idx + 1}. ${escapeHtml(leg.matchLabel)}</b>`,
      `   ${escapeHtml(leg.market)} @${leg.odds.toFixed(2)} · <b>${escapeHtml(probLabel)}</b>`
    )
    if (isRisky && ev?.closestSwap) {
      swappableCount++
      const swapProbText = formatPickProbabilityLabel({
        market: ev.closestSwap.market,
        marketId: ev.closestSwap.marketId,
        probability: typeof ev.closestSwap.probability === 'number' ? ev.closestSwap.probability : null,
      })
      const swapOddsNum = Number(ev.closestSwap.odds)
      const swapOddsStr = Number.isFinite(swapOddsNum) && swapOddsNum > 1 ? ` @${swapOddsNum.toFixed(2)}` : ''
      lines.push(
        `   ↳ Swap: <b>${escapeHtml(ev.closestSwap.market)}</b> (${escapeHtml(swapProbText)}${swapOddsStr})`
      )
    }
  })

  if (legs.length > 14) {
    lines.push('', `<i>+ ${legs.length - 14} more legs audited. Open the web Audit tab for the full slip.</i>`)
  }
  lines.push(
    '',
    riskyCount > 0
      ? `Summary: <b>${riskyCount} risky leg(s)</b> flagged${swappableCount > 0 ? ` (${swappableCount} swap options ready)` : ''}.`
      : 'Summary: <b>Every audited leg looks solid!</b>'
  )

  const keyboard = []
  if (riskyCount > 0 && legs.length - riskyCount + swappableCount > 0) {
    keyboard.push([{ text: '🛡️ Book Filtered Version', callback_data: `auditbook:${code}` }])
  }
  await sendTelegramMessage(chatId, lines.join('\n'), keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {})
  await recordBotTelemetry({ chatId, fromUser, command: '/audit', detail: code, legsCount: legs.length, combinedOdds })
}

async function downloadTelegramImageAsBase64(fileId, fallbackMime = 'image/jpeg') {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim()
  if (!token || !fileId) return null
  try {
    const metaResp = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { signal: AbortSignal.timeout(8000) }
    )
    if (!metaResp.ok) return null
    const meta = await metaResp.json().catch(() => null)
    const filePath = meta?.result?.file_path
    if (!filePath) return null
    const binResp = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
      signal: AbortSignal.timeout(12000),
    })
    if (!binResp.ok) return null
    const buf = Buffer.from(await binResp.arrayBuffer())
    if (!buf.length || buf.length > 5.5 * 1024 * 1024) return null
    const ext = String(filePath).split('.').pop()?.toLowerCase() || ''
    const inferredMime =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : fallbackMime
    return {
      imageBase64: buf.toString('base64'),
      imageMimeType: inferredMime,
    }
  } catch {
    return null
  }
}

async function handleChatPrompt(
  chatId,
  promptText,
  { autoBook = false, fromUser = null, command = '/ask', imageBase64 = '', imageMimeType = 'image/jpeg' } = {}
) {
  const clean = String(promptText || '').trim()
  if (!clean && !imageBase64) {
    await sendTelegramMessage(chatId, 'Send a question, a bet slip screenshot, or a request like <code>/book 100 odds over goals, 1x2, double chance</code>.')
    return
  }

  await sendTelegramTyping(chatId)
  const sess = await getTelegramSession(chatId)
  const currentPicks = Array.isArray(sess.lastPicks) ? sess.lastPicks : []
  const currentHistory = Array.isArray(sess.history) ? sess.history : []
  const effectivePrompt = clean || 'Scan and audit this bet slip screenshot'
  const chatRes = await invokeLocalHandler(chatHandler, {
    method: 'POST',
    body: {
      message: effectivePrompt,
      history: currentHistory,
      currentPicks,
      ...(imageBase64 ? { imageBase64, imageMimeType } : {}),
    },
  })
  const data = chatRes.data || {}
  const nextHistory = appendTurnHistory(
    appendTurnHistory(currentHistory, 'user', imageBase64 ? `[Screenshot] ${effectivePrompt}` : effectivePrompt),
    'assistant',
    data?.reply || (data?.slip?.picks?.length ? `Built ${data.slip.picks.length}-leg slip at ${data.slip.combinedOdds}x.` : '')
  )
  await patchTelegramSession(chatId, { history: nextHistory })
  const isFailure = !data.success || data.targetReached === false || data.mode === 'unsupported_sport' || (data.mode === 'build_ticket' && !data.slip) || (data.mode === 'parse_slip' && !data.slip)
  if (isFailure) {
    const fails = await bumpChatFail(chatId)
    if (fails >= 2) {
      await resetChatFail(chatId)
      await sendTelegramMessage(chatId, escapeHtml(buildSmootherExperienceMessage(clean, command)), { reply_markup: START_KEYBOARD })
      return
    }
    if (!data.success) {
      await sendTelegramMessage(chatId, `Analyst hit an error: ${escapeHtml(data.error || 'Please try again.')}`)
      return
    }
  } else {
    await resetChatFail(chatId)
  }

  const lines = [escapeHtml(data.reply || 'Done.')]
  const slipPicks = Array.isArray(data.slip?.picks) ? data.slip.picks : []
  const isRolloverAsk = command === '/rollover' || /\brollover\b/i.test(clean)
  const detailedLink = getDetailedTaskLink(clean)

  if (slipPicks.length > 0) {
    const slipMetrics = data.slip.slipMetrics || computeSlipMetrics(slipPicks)
    const expLabel = slipMetrics.expectedReturnPerUnit !== null ? `${slipMetrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit` : 'not rated'
    const winLabel = slipMetrics.allWinChancePct !== null ? `${slipMetrics.allWinChancePct}%` : formatSlipWinChanceLabel(data.slip.survivalProb ?? slipPicks)
    await patchTelegramSession(chatId, { lastPicks: slipPicks, failedLegIndices: [] })
    lines.push(
      '',
      `<b>${escapeHtml(data.slip.title || 'Generated Slip')}</b>`,
      `Odds: <b>@${Number(data.slip.combinedOdds || slipMetrics.combinedOdds || 1).toFixed(2)}x</b> · All-Win Chance: <b>${escapeHtml(winLabel)}</b> · Expected Return: <b>${escapeHtml(expLabel)}</b>`,
      ...(slipMetrics.warning && !String(data.reply || '').includes('Negative expected return') ? [escapeHtml(slipMetrics.warning)] : [])
    )
    slipPicks.slice(0, 20).forEach((p, idx) => {
      const probText = formatPickProbabilityLabel(p)
      lines.push(
        `${idx + 1}. <b>${escapeHtml(p.matchLabel)}</b> — ${escapeHtml(p.market)} @<b>${Number(p.odds).toFixed(2)}</b> (${escapeHtml(probText)})`
      )
    })
    if (slipPicks.length > 20) {
      lines.push(`<i>+ ${slipPicks.length - 20} more legs booked in SportyBet code.</i>`)
    }
  }

  const bookable = slipPicks.map(toBookSelection).filter((s) => s.eventId && s.marketId && s.outcomeId)
  let markup = {}

  let bookedShareCode = null
  const isExplicitBookCmd = command === '/book' || command === '/safe' || command === '/rollover' || command === '/swap'
  const shouldAutoBook =
    autoBook &&
    data.wantsBookingCode !== false &&
    (isExplicitBookCmd || data.wantsBookingCode === true)
  const targetBookmaker = data.bookmaker || data.slip?.bookmaker || 'sportybet'
  if (data.slip?.bookingCode) {
    bookedShareCode = data.slip.bookingCode
    if (!String(data.reply || '').includes(bookedShareCode)) {
      lines.push('', `🎟️ <b>Booking Code:</b> <code>${escapeHtml(bookedShareCode)}</code>`)
    }
    markup = {
      reply_markup: {
        inline_keyboard: [buildDualBookmakerButtons(bookedShareCode, data.slip)],
      },
    }
  } else if (bookable.length > 0 && shouldAutoBook) {
    const booked = await bookSelectionsList(bookable, targetBookmaker)
    if (booked?.shareCode) {
      bookedShareCode = booked.shareCode
      lines.push('', `🎟️ <b>Booking Code:</b> <code>${escapeHtml(booked.shareCode)}</code>`)
      markup = {
        reply_markup: {
          inline_keyboard: [buildDualBookmakerButtons(booked.shareCode, booked)],
        },
      }
    } else if (Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0) {
      const failedLabels = booked.failedLegIndices
        .map((i) => {
          const leg = slipPicks[i]
          return leg ? `#${i + 1} ${escapeHtml(leg.matchLabel)} (${escapeHtml(leg.market)} @${Number(leg.odds).toFixed(2)})` : `#${i + 1}`
        })
        .join('; ')
      const remaining = slipPicks.filter((_, i) => !booked.failedLegIndices.includes(i))
      const newOdds = remaining.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2)
      await patchTelegramSession(chatId, {
        step: 'awaiting_booking_recovery',
        lastPicks: slipPicks,
        failedLegIndices: booked.failedLegIndices,
      })
      lines.push(
        '',
        `⚠️ <b>Booking failed on:</b> ${failedLabels}`,
        remaining.length > 0
          ? `No leg was dropped automatically. If removed: <b>${remaining.length} games</b> at <b>@${newOdds}x</b>.`
          : 'No leg was dropped automatically.'
      )
      markup = {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🗑️ Remove Failed Leg(s)', callback_data: 'brec:remove' },
              { text: '🔄 Replace Failed Leg(s)', callback_data: 'brec:replace' },
            ],
          ],
        },
      }
    } else {
      const retryCacheId = await cacheSelectionsForBooking(bookable)
      markup = {
        reply_markup: {
          inline_keyboard: [[{ text: `🎟️ Retry Booking ${bookable.length} Picks`, callback_data: `bcache:${retryCacheId}` }]],
        },
      }
    }
  } else if (bookable.length > 0) {
    const bookCacheId = await cacheSelectionsForBooking(bookable)
    markup = {
      reply_markup: {
        inline_keyboard: [[{ text: `🎟️ Book ${bookable.length} Picks (SportyBet / Football.com)`, callback_data: `bcache:${bookCacheId}` }]],
      },
    }
  }

  if (isRolloverAsk) {
    lines.push('', `Track your daily rollover here: ${WEB_ROUTES.rollover}`)
  } else if (detailedLink) {
    lines.push('', `${escapeHtml(detailedLink.label)}: ${detailedLink.url}`)
  }

  await sendTelegramMessage(chatId, lines.join('\n'), markup)
  await recordBotTelemetry({
    chatId,
    fromUser,
    command,
    detail: clean,
    shareCode: bookedShareCode,
    legsCount: slipPicks.length,
    combinedOdds: data.slip?.combinedOdds || null,
  })
}

async function handleBookingFromCache(chatId, cacheId, fromUser = null) {
  await sendTelegramTyping(chatId)
  const cached = await getCachedSelections(cacheId)
  if (!cached || cached.length === 0) {
    await sendTelegramMessage(chatId, 'That slip button expired — run /picks or /rollover again for a fresh code.')
    return
  }
  const booked = await bookSelectionsList(cached)
  if (booked?.shareCode) {
    await sendTelegramMessage(
      chatId,
      `🎟️ <b>Booking Code Ready:</b> <code>${escapeHtml(booked.shareCode)}</code>`,
      { reply_markup: { inline_keyboard: [buildDualBookmakerButtons(booked.shareCode, booked)] } }
    )
    await recordBotTelemetry({ chatId, fromUser, command: '/book_button', detail: `cached ${cached.length} legs`, shareCode: booked.shareCode, legsCount: cached.length })
  } else if (Array.isArray(booked?.failedLegIndices) && booked.failedLegIndices.length > 0) {
    const sess = await getTelegramSession(chatId)
    const picks = Array.isArray(sess.lastPicks) && sess.lastPicks.length === cached.length
      ? sess.lastPicks
      : cached.map((sel, idx) => ({
          eventId: sel.eventId,
          marketId: sel.marketId,
          outcomeId: sel.outcomeId,
          specifier: sel.specifier || '',
          matchLabel: `Selection #${idx + 1}`,
          market: `Market ${sel.marketId}`,
          odds: 1,
        }))
    const failedLabels = booked.failedLegIndices
      .map((i) => {
        const leg = picks[i]
        return leg ? `#${i + 1} ${escapeHtml(leg.matchLabel)} (${escapeHtml(leg.market)}${Number(leg.odds) > 1 ? ` @${Number(leg.odds).toFixed(2)}` : ''})` : `#${i + 1}`
      })
      .join('; ')
    const remaining = picks.filter((_, i) => !booked.failedLegIndices.includes(i))
    const newOdds = remaining.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2)
    await patchTelegramSession(chatId, {
      step: 'awaiting_booking_recovery',
      lastPicks: picks,
      failedLegIndices: booked.failedLegIndices,
    })
    const lines = [
      `⚠️ <b>Booking failed on:</b> ${failedLabels}`,
      remaining.length > 0
        ? `No leg was dropped automatically. If removed: <b>${remaining.length} games</b>${Number(newOdds) > 1 ? ` at <b>@${newOdds}x</b>` : ''}.`
        : 'No leg was dropped automatically.',
    ]
    await sendTelegramMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🗑️ Remove Failed Leg(s)', callback_data: 'brec:remove' },
            { text: '🔄 Replace Failed Leg(s)', callback_data: 'brec:replace' },
          ],
        ],
      },
    })
  } else {
    await sendTelegramMessage(chatId, `Could not book selections: ${escapeHtml(booked?.error || 'SportyBet rejected one or more legs.')}`)
  }
}

export default async function handler(req, res) {
  const action = String(req.query?.__action || '').toLowerCase()
  if (action === 'setup') return handleTelegramSetup(req, res)
  if (action === 'stats') return handleTelegramStats(req, res)
  if (action === 'whatsapp') return handleWhatsAppWebhook(req, res)

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      service: 'Odds Factory Telegram Bot Webhook',
      botConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      secretProtected: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
      botLink: 'https://t.me/OddsFactoryBetsBot',
      warmStats: getWarmTelemetrySummary(),
    })
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const expectedSecret = String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim()
  if (expectedSecret) {
    const incomingSecret = String(req.headers?.['x-telegram-bot-api-secret-token'] || '').trim()
    if (incomingSecret !== expectedSecret) {
      return res.status(401).json({ ok: false, error: 'Unauthorized webhook secret' })
    }
  }

  if (!process.env.TELEGRAM_BOT_TOKEN) {
    return res.status(200).json({ ok: false, warning: 'TELEGRAM_BOT_TOKEN is missing.' })
  }

  let update = req.body || {}
  if (typeof update === 'string') {
    try { update = JSON.parse(update) } catch { update = {} }
  }

  try {
    if (update.callback_query) {
      const cq = update.callback_query
      const chatId = cq.message?.chat?.id
      const data = String(cq.data || '')
      await answerTelegramCallback(cq.id)

      if (chatId) {
        const cqUser = cq.from || null
        if (data === 'cmd:menu') {
          await handleHelp(chatId, cqUser, '/menu')
        } else if (data === 'ask:safe') {
          await setPendingAction(chatId, 'awaiting_safe_odds')
          await sendTelegramMessage(chatId, '🛡️ <b>Lower-Odds Slip</b>\n\nHow many odds do you want? <i>(e.g. <code>2</code>, <code>3</code>, <code>5</code>, or any number)</i>')
        } else if (data === 'ask:rollover') {
          await setPendingAction(chatId, 'awaiting_rollover_odds')
          await sendTelegramMessage(chatId, `📈 <b>Daily Rollover</b>\n\nReply with your target Rollover odds <i>(e.g. <code>2</code>, <code>3</code>, <code>5</code>)</i>:\nTrack on the web: ${WEB_ROUTES.rollover}`)
        } else if (data === 'ask:custom') {
          await setPendingAction(chatId, 'awaiting_custom_slip')
          await sendTelegramMessage(chatId, '⚡ <b>Build a Slip</b>\n\nTell me your odds &amp; markets (e.g. <code>5 odds over 1.5</code> or <code>10 odds corners &amp; 1X2</code>):')
        } else if (data === 'ask:audit') {
          await setPendingAction(chatId, 'awaiting_audit_code')
          await sendTelegramMessage(chatId, '🔍 <b>Audit a SportyBet Code</b>\n\nReply with your booking code (e.g. <code>X60VQ9</code>) or share link:')
        } else if (data === 'ask:ai') {
          await setPendingAction(chatId, 'awaiting_ai_analyst')
          await sendTelegramMessage(chatId, '🤖 <b>AI Analyst</b>\n\nAsk any football question, request a custom slip, or paste matches to audit &amp; book:')
        } else if (data.startsWith('cmd:picks:')) {
          await handlePicks(chatId, data.slice('cmd:picks:'.length), cqUser)
        } else if (data.startsWith('cmd:safe:') || data.startsWith('safenext:')) {
          const val = parseFloat(data.split(':')[1]) || 1.8
          await handleBuildAndBook(chatId, val, {
            modeLabel: 'Lower-Odds',
            minProb: 0.72,
            rolloverSafe: true,
            rotateFresh: true,
            fromUser: cqUser,
            command: '/safe',
          })
        } else if (data.startsWith('cmd:rollover:') || data.startsWith('rollnext:')) {
          const val = parseFloat(data.split(':')[1]) || 2.0
          await handleBuildAndBook(chatId, val, {
            modeLabel: 'Rollover',
            minProb: 0.71,
            rolloverSafe: true,
            rotateFresh: true,
            fromUser: cqUser,
            command: '/rollover',
          })
        } else if (data.startsWith('cmd:book:')) {
          await handleBuildAndBook(chatId, parseFloat(data.slice('cmd:book:'.length)) || 5.0, {
            modeLabel: 'Accumulator',
            minProb: 0.62,
            rolloverSafe: false,
            rotateFresh: true,
            fromUser: cqUser,
            command: '/book',
          })
        } else if (data === 'cmd:alerts:toggle') {
          await handleToggleAlerts(chatId, cqUser)
        } else if (data.startsWith('auditbook:')) {
          await auditAndReportCode(chatId, data.slice('auditbook:'.length), { autoBookSafe: true, fromUser: cqUser })
        } else if (data === 'brec:remove' || data === 'brec:replace') {
          const sess = await getTelegramSession(chatId)
          const picks = Array.isArray(sess.lastPicks) ? sess.lastPicks : []
          const failed = Array.isArray(sess.failedLegIndices) ? sess.failedLegIndices : []
          if (picks.length === 0 || failed.length === 0) {
            await sendTelegramMessage(chatId, 'No pending failed leg found. Build a fresh slip or send /menu.')
          } else if (data === 'brec:remove') {
            const failedSet = new Set(failed)
            const kept = picks.filter((_, idx) => !failedSet.has(idx))
            await patchTelegramSession(chatId, { step: null, lastPicks: kept, failedLegIndices: [] })
            if (kept.length === 0) {
              await sendTelegramMessage(chatId, 'No legs remained after removing the failed leg(s).')
            } else {
              const newOdds = Number(kept.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2))
              const booked = await bookSelectionsList(kept.map(toBookSelection))
              const summaryLines = [
                `✅ <b>Updated Slip (${kept.length} games · @${newOdds.toFixed(2)}x)</b>`,
                ...kept.map((p, idx) => `${idx + 1}. <b>${escapeHtml(p.matchLabel)}</b> — ${escapeHtml(p.market)} @<b>${Number(p.odds).toFixed(2)}</b>`),
                booked?.shareCode ? `\n🎟️ <b>Booking Code:</b> <code>${escapeHtml(booked.shareCode)}</code>` : `\n⚠️ Booking note: ${escapeHtml(booked?.error || 'Could not book.')}`,
              ]
              await sendTelegramMessage(
                chatId,
                summaryLines.join('\n'),
                booked?.shareCode ? { reply_markup: { inline_keyboard: [buildDualBookmakerButtons(booked.shareCode, booked)] } } : {}
              )
            }
          } else {
            const firstIdx = failed[0] + 1
            await patchTelegramSession(chatId, { step: null, failedLegIndices: [] })
            await handleChatPrompt(chatId, `swap leg ${firstIdx}`, { autoBook: true, fromUser: cqUser, command: '/swap' })
          }
        } else if (data.startsWith('bcache:')) {
          await handleBookingFromCache(chatId, data.slice('bcache:'.length), cqUser)
        }
      }
      return res.status(200).json({ ok: true })
    }

    const msg = update.message
    const chatId = msg?.chat?.id
    const fromUser = msg?.from || null
    const text = String(msg?.text || '').trim()
    const photoArr = Array.isArray(msg?.photo) ? msg.photo : []
    const docImg = msg?.document && String(msg.document.mime_type || '').startsWith('image/') ? msg.document : null
    if (chatId && (photoArr.length > 0 || docImg)) {
      const targetFileId = photoArr.length > 0 ? photoArr[photoArr.length - 1]?.file_id : docImg?.file_id
      const fallbackMime = docImg?.mime_type || 'image/jpeg'
      const caption = String(msg?.caption || '').trim()
      await sendTelegramTyping(chatId)
      const media = await downloadTelegramImageAsBase64(targetFileId, fallbackMime)
      if (!media) {
        await sendTelegramMessage(chatId, '⚠️ Could not download that screenshot right now. Try resending or paste the booking code.')
      } else {
        await setPendingAction(chatId, null)
        await handleChatPrompt(chatId, caption || 'Scan and audit this bet slip screenshot', {
          autoBook: true,
          fromUser,
          command: '/screenshot',
          imageBase64: media.imageBase64,
          imageMimeType: media.imageMimeType,
        })
      }
      return res.status(200).json({ ok: true })
    }
    if (!chatId || !text) {
      return res.status(200).json({ ok: true })
    }

    const parts = text.split(/\s+/)
    const rawCmd = parts[0].split('@')[0].toLowerCase()
    const argText = text.slice(parts[0].length).trim()

    if (rawCmd === '/start' || rawCmd === '/help' || rawCmd === '/menu' || /^(0|menu|hi|hello|hey)$/i.test(text)) {
      await handleHelp(chatId, fromUser, rawCmd)
    } else if (isUserFrustrated(text)) {
      await setPendingAction(chatId, null)
      await resetChatFail(chatId)
      await sendTelegramMessage(chatId, escapeHtml(buildSmootherExperienceMessage(text, '')), { reply_markup: START_KEYBOARD })
    } else if (text === '1') {
      await setPendingAction(chatId, null)
      await handlePicks(chatId, 'today', fromUser)
    } else if (text === '2') {
      await setPendingAction(chatId, 'awaiting_custom_slip')
      await sendTelegramMessage(chatId, '⚡ <b>Build a Slip</b>\n\nTell me your odds &amp; markets (e.g. <code>5 odds over 1.5</code> or <code>10 odds corners &amp; 1X2</code>):')
    } else if (text === '3') {
      await setPendingAction(chatId, 'awaiting_rollover_odds')
      await sendTelegramMessage(chatId, `📈 <b>Daily Rollover</b>\n\nReply with your target Rollover odds <i>(e.g. <code>2</code>, <code>3</code>, <code>5</code>)</i>:\nTrack on the web: ${WEB_ROUTES.rollover}`)
    } else if (text === '4') {
      await setPendingAction(chatId, 'awaiting_audit_code')
      await sendTelegramMessage(chatId, '🔍 <b>Check or Edit a Code</b>\n\nReply with your SportyBet booking code (e.g. <code>X60VQ9</code>) or share link:')
    } else if (text === '5') {
      await setPendingAction(chatId, null)
      await sendTelegramMessage(chatId, escapeHtml(buildOpenWebAppMessage()), { reply_markup: START_KEYBOARD })
    } else if (rawCmd === '/picks') {
      await setPendingAction(chatId, null)
      await handlePicks(chatId, argText.toLowerCase() || 'today', fromUser)
    } else if (rawCmd === '/safe') {
      const target = parseTelegramOdds(argText)
      if (!target) {
        await setPendingAction(chatId, 'awaiting_safe_odds')
        await sendTelegramMessage(chatId, '🛡️ <b>Lower-Odds Slip</b>\n\nHow many odds do you want? <i>(e.g. <code>2</code>, <code>3</code>, <code>5</code>, or any number)</i>')
      } else {
        await setPendingAction(chatId, null)
        await handleBuildAndBook(chatId, target, { modeLabel: 'Lower-Odds', minProb: 0.72, rolloverSafe: true, fromUser, command: '/safe' })
      }
    } else if (rawCmd === '/rollover') {
      const target = parseTelegramOdds(argText)
      if (!target) {
        await setPendingAction(chatId, 'awaiting_rollover_odds')
        await sendTelegramMessage(chatId, '📈 <b>Daily Rollover</b>\n\nReply with your target Rollover odds <i>(e.g. <code>2</code>, <code>3</code>, <code>4</code>, or any number)</i>:')
      } else {
        await setPendingAction(chatId, null)
        await handleBuildAndBook(chatId, target, { modeLabel: 'Rollover', minProb: 0.71, rolloverSafe: true, fromUser, command: '/rollover' })
      }
    } else if (rawCmd === '/book') {
      await setPendingAction(chatId, null)
      const directTarget = parseTelegramOdds(argText)
      if (!argText) {
        await setPendingAction(chatId, 'awaiting_custom_slip')
        await sendTelegramMessage(chatId, '⚡ <b>Build Custom Slip</b>\n\nTell me your odds, sport &amp; markets (e.g. <code>10 odds corners &amp; 1X2</code>, <code>50 odds NBA midnight overs</code>, or just <code>15</code>):')
      } else if (directTarget) {
        await handleChatPrompt(chatId, `Give me ${directTarget} odds today`, { autoBook: true, fromUser, command: '/book' })
      } else {
        await handleChatPrompt(chatId, `book ${argText}`, { autoBook: true, fromUser, command: '/book' })
      }
    } else if (rawCmd === '/audit') {
      if (!argText) {
        await setPendingAction(chatId, 'awaiting_audit_code')
        await sendTelegramMessage(chatId, '🔍 <b>Audit a SportyBet Code</b>\n\nReply with your booking code (e.g. <code>X60VQ9</code>) or share link:')
      } else {
        await setPendingAction(chatId, null)
        await auditAndReportCode(chatId, argText, { fromUser })
      }
    } else if (rawCmd === '/ask') {
      await setPendingAction(chatId, null)
      await handleChatPrompt(chatId, argText, { autoBook: true, fromUser, command: '/ask' })
    } else if (rawCmd === '/alerts') {
      await setPendingAction(chatId, null)
      await handleToggleAlerts(chatId, fromUser, argText)
    } else {
      // Check if user pasted a SportyBet / Football.com share URL or booking code directly
      const parsedCode = parseBookingCodeAndInstruction(text)
      if (parsedCode && !parsedCode.restText) {
        await setPendingAction(chatId, null)
        await auditAndReportCode(chatId, parsedCode.code, { fromUser, bookmakerHint: parsedCode.bookmaker })
      } else if (parsedCode && parsedCode.restText) {
        await setPendingAction(chatId, null)
        await handleChatPrompt(chatId, text, { autoBook: false, fromUser, command: '/chat' })
      } else if (!text.startsWith('/')) {
        const pending = await getPendingAction(chatId)
        await setPendingAction(chatId, null)

        if (pending === 'awaiting_safe_odds') {
          const val = parseTelegramOdds(text)
          if (val) {
            await handleBuildAndBook(chatId, val, { modeLabel: 'Conservative Picks', minProb: 0.72, rolloverSafe: true, fromUser, command: '/safe' })
          } else {
            await handleChatPrompt(chatId, `safe ${text}`, { autoBook: true, fromUser, command: '/safe' })
          }
        } else if (pending === 'awaiting_rollover_odds') {
          const val = parseTelegramOdds(text)
          if (val) {
            await handleBuildAndBook(chatId, val, { modeLabel: 'Rollover', minProb: 0.71, rolloverSafe: true, fromUser, command: '/rollover' })
          } else {
            await handleChatPrompt(chatId, `rollover ${text}`, { autoBook: true, fromUser, command: '/rollover' })
          }
        } else if (pending === 'awaiting_audit_code') {
          await auditAndReportCode(chatId, text, { fromUser })
        } else if (pending === 'awaiting_custom_slip') {
          const val = parseTelegramOdds(text)
          if (val) {
            await handleBuildAndBook(chatId, val, { modeLabel: 'Accumulator', minProb: 0.62, rolloverSafe: false, fromUser, command: '/book' })
          } else {
            await handleChatPrompt(chatId, `book ${text}`, { autoBook: true, fromUser, command: '/book' })
          }
        } else {
          const directOdds = parseTelegramOdds(text)
          if (directOdds) {
            await handleBuildAndBook(chatId, directOdds, { modeLabel: 'Accumulator', minProb: 0.62, rolloverSafe: false, fromUser, command: '/book' })
          } else {
            await handleChatPrompt(chatId, text, { autoBook: true, fromUser, command: '/chat' })
          }
        }
      } else {
        await handleHelp(chatId, fromUser, rawCmd)
      }
    }
  } catch (err) {
    console.error('[Telegram Webhook] Handler error:', err)
  }

  return res.status(200).json({ ok: true })
}
