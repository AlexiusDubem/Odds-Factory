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
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { computeSlipMetrics, computeSlipWinChancePct, formatPickProbabilityLabel, formatSlipMetricsSummary, formatSlipWinChanceLabel } from '../../../api/_lib/probability-labels.js'
import {
  appendTurnHistory,
  buildBookingSelections,
  extractAuditedLegsFromShareData,
  formatNaturalChatReply,
  formatNaturalSlipMessage,
} from '../../../api/_lib/bot-brain.js'
import { parseBookingCodeAndInstruction } from '../../../api/_lib/bot-parser.js'

const SESSION_TTL_MS = 25 * 60 * 1000
const IS_TEST_ENV = Boolean(process.env.NODE_TEST_CONTEXT || process.env.VITEST || process.env.NODE_ENV === 'test')
const SESSION_STORE_PATH =
  process.env.WA_SESSIONS_FILE || path.join(os.homedir(), '.odds-factory-wa-sessions.json')

const userSessions = new Map()

function loadPersistedSessions() {
  if (IS_TEST_ENV) return
  try {
    if (!fs.existsSync(SESSION_STORE_PATH)) return
    const raw = fs.readFileSync(SESSION_STORE_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const now = Date.now()
    for (const [jid, sess] of Object.entries(parsed)) {
      if (sess && typeof sess === 'object' && now - Number(sess.updatedAt || 0) < SESSION_TTL_MS) {
        userSessions.set(jid, sess)
      }
    }
  } catch {
    // Non-fatal: start with clean in-memory map
  }
}

let flushTimer = null
function scheduleSessionPersist() {
  if (IS_TEST_ENV) return
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    try {
      const now = Date.now()
      const snapshot = {}
      for (const [jid, sess] of userSessions.entries()) {
        if (sess && now - Number(sess.updatedAt || 0) < SESSION_TTL_MS) {
          snapshot[jid] = sess
        }
      }
      fs.writeFileSync(SESSION_STORE_PATH, JSON.stringify(snapshot), 'utf8')
    } catch {
      // Non-fatal
    }
  }, 250)
  if (typeof flushTimer.unref === 'function') flushTimer.unref()
}

loadPersistedSessions()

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
    history: [],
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
  scheduleSessionPersist()
  return next
}

export function buildMainMenu(pushName = '') {
  return buildMainMenuText(pushName)
}

function formatAnalystSlipResponse(data, heading = '', _showNextHint = true, extra = {}) {
  return formatNaturalSlipMessage(data, {
    channel: 'whatsapp',
    heading,
    includeRationales: true,
    extraLink: extra.extraLink || null,
    rolloverUrl: extra.rolloverUrl || null,
  })
}

async function handleTodayPicks(jid) {
  const data = await fetchTodayPicks('today')
  const picks = data?.picks || []
  if (!data?.success || picks.length === 0) {
    return 'No qualifying matches popped up right now — try again in a bit or ask for Basketball / Ice Hockey.'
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
    `*Today's Top Picks* (${picks.length} live lines)`,
    '',
  ]

  top.forEach((p, idx) => {
    const probText = formatPickProbabilityLabel(p)
    lines.push(
      `*${idx + 1}. ${p.matchLabel}* — ${p.market} *@${Number(p.odds).toFixed(2)}* (${probText})`,
      `   _${p.league} · ${p.kickoff || 'Today'}_`
    )
  })

  lines.push('', '_Reply *B* to book these on SportyBet, or tell me what odds/sport you want instead._')
  return lines.join('\n')
}

async function handleBookCachedPicks(jid) {
  const session = getSession(jid)
  if (!session.lastPicks || session.lastPicks.length === 0) {
    return 'No picks cached yet. Send what odds you want or reply *0* for Menu.'
  }

  const selections = buildBookingSelections(session.lastPicks)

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
        'Reply *R* to remove the failed leg(s), *S* to replace them, or tell me what to change.',
      ].join('\n')
    }
    return `Could not book: ${booked?.error || 'SportyBet rejected those selections.'}`
  }

  const sportyUrl = booked.sportybetUrl || booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
  const footballUrl = booked.footballComUrl || `https://www.football.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
  return [
    `Booking Code: \`${booked.shareCode}\``,
    `SportyBet: ${sportyUrl}`,
    `Football.com: ${footballUrl}`,
  ].join('\n')
}

async function loadAndAuditCodeData(rawCode, bookmakerHint = null) {
  const parsed = parseBookingCodeAndInstruction(rawCode)
  const urlMatch = String(rawCode || '').match(/share[_-]?code=([A-Za-z0-9]{4,12})/i)
  const code = (parsed?.code || urlMatch?.[1] || String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')).toUpperCase()
  const bmHint = bookmakerHint || parsed?.bookmaker || ''
  if (!code || code.length < 4 || code.length > 10 || !(/[A-Z]/.test(code) && /\d/.test(code))) {
    return { error: `Please send a valid SportyBet or Football.com booking code (e.g. *X60VQ9* or *X92013A9*).` }
  }

  let loaded
  try {
    loaded = await loadBookingCode(code, bmHint)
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
    const bmLabel = bmHint === 'football' ? 'Football.com' : 'SportyBet'
    return { error: `Could not load ${bmLabel} code *${code}* (also checked the other bookmaker — it may be expired or invalid).` }
  }

  const legs = extractAuditedLegsFromShareData(loaded, 'wa-leg')

  if (legs.length === 0) {
    return { error: `No upcoming legs found in code *${code}*.` }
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

  return { code, bookmaker: bmHint || null, legs: enrichedLegs, clashes: auditRes?.clashes || [] }
}

async function handleAuditCode(jid, rawCode, bookmakerHint = null) {
  const res = await loadAndAuditCodeData(rawCode, bookmakerHint)
  if (res.error) return res.error

  const { code, legs, clashes = [] } = res
  setSession(jid, {
    step: 'idle',
    lastAuditedCode: code,
    lastAuditedLegs: legs,
    lastPicks: legs,
  })

  const lines = [
    `*🔍 AUDIT REPORT · ${code}* (${legs.length} legs)`,
    '',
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

  if (clashes.length > 0) {
    lines.push('', `⚠️ *Clashing selections:* ${clashes.map((c) => c.reason).join(' ')}`)
  }

  lines.push(
    '',
    riskyCount > 0
      ? `⚠️ *${riskyCount} risky leg(s)* detected.`
      : '✅ All legs look solid against OFI stats.',
    '',
    ...(safeCount > 0 && safeCount < legs.length ? ['Reply *K* to keep unflagged legs & book,'] : ['Reply *B* to book these legs,']),
    ...(swapCount > 0 ? ['*S* to apply lower-odds swaps & book,'] : []),
    'or tell me how to edit it _(e.g. "remove leg 2" or "change to Over 1.5")_.'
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
    '',
  ]
  finalLegs.forEach((p, idx) => {
    lines.push(`*${idx + 1}. ${p.matchLabel}* — ${p.market} *@${Number(p.odds).toFixed(2)}*`)
  })
  if (booked?.shareCode) {
    const sportyUrl = booked.sportybetUrl || booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
    const footballUrl = booked.footballComUrl || `https://www.football.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
    lines.push('', `🎟️ *Booking Code:* \`${booked.shareCode}\``, `🔗 SportyBet: ${sportyUrl}`, `🔗 Football.com: ${footballUrl}`)
  } else if (hasFailed) {
    const failedLabels = booked.failedLegIndices.map((i) => {
      const leg = finalLegs[i]
      return leg ? `#${i + 1} ${leg.matchLabel}` : `#${i + 1}`
    }).join('; ')
    lines.push('', `⚠️ *Booking blocked on:* ${failedLabels}`, `${booked?.error || 'No leg was dropped automatically.'}`, 'Reply *R* to remove the flagged leg(s) or *S* to replace them.')
  } else {
    lines.push('', `⚠️ Booking note: ${booked?.error || 'Could not book right now.'}`)
  }
  return lines.join('\n')
}

async function handleSwapAndBook(jid) {
  const session = getSession(jid)
  const source = session.lastAuditedLegs?.length ? session.lastAuditedLegs : session.lastPicks
  if (!source || source.length === 0) {
    return 'No audited slip cached yet. Paste a SportyBet/Football.com code first or reply *0* for Menu.'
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
    '',
  ]
  swappedLegs.forEach((p, idx) => {
    lines.push(`*${idx + 1}. ${p.matchLabel}* — ${p.market} *@${Number(p.odds).toFixed(2)}*`)
  })
  if (booked?.shareCode) {
    const sportyUrl = booked.sportybetUrl || booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
    const footballUrl = booked.footballComUrl || `https://www.football.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
    lines.push('', `🎟️ *Booking Code:* \`${booked.shareCode}\``, `🔗 SportyBet: ${sportyUrl}`, `🔗 Football.com: ${footballUrl}`)
  } else if (hasFailed) {
    const failedLabels = booked.failedLegIndices.map((i) => {
      const leg = swappedLegs[i]
      return leg ? `#${i + 1} ${leg.matchLabel}` : `#${i + 1}`
    }).join('; ')
    lines.push('', `⚠️ *Booking blocked on:* ${failedLabels}`, `${booked?.error || 'No leg was dropped automatically.'}`, 'Reply *R* to remove the flagged leg(s) or *S* to replace them.')
  } else {
    lines.push('', `⚠️ Booking note: ${booked?.error || 'Could not book right now.'}`)
  }
  return lines.join('\n')
}

async function attachBookingCodeToSlip(data, { explicitBook = true } = {}) {
  const picks = data?.slip?.picks
  if (!data?.success || !Array.isArray(picks) || picks.length === 0) return data
  if (data.wantsBookingCode === false) return data
  if ((data.mode === 'code_audit' || data.mode === 'screenshot_audit') && data.wantsBookingCode !== true) return data
  if (!explicitBook && data.wantsBookingCode !== true) return data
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
    data.slip.bookingError = 'Missing market selection IDs for SportyBet / Football.com booking.'
    return data
  }

  const targetBookmaker = data.bookmaker || data.slip?.bookmaker || 'sportybet'
  try {
    const booked = await bookSelections(selections, targetBookmaker)
    if (booked?.shareCode) {
      data.slip.bookingCode = booked.shareCode
      if (booked.sportybetUrl) data.slip.sportybetUrl = booked.sportybetUrl
      if (booked.footballComUrl) data.slip.footballComUrl = booked.footballComUrl
    } else {
      data.slip.bookingError = booked?.error || `${targetBookmaker === 'football' ? 'Football.com' : 'SportyBet'} could not book these selections.`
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
  const explicitBook = options?.explicitBook !== false
  const cur = getSession(jid)
  const curHistory = Array.isArray(cur.history) ? cur.history : []
  const res = await askVercelAnalyst(prompt, curHistory, cur.lastPicks || [])
  const nextHistory = appendTurnHistory(
    appendTurnHistory(curHistory, 'user', prompt),
    'assistant',
    res?.reply || (res?.slip?.picks?.length ? `Built ${res.slip.picks.length}-leg slip at ${res.slip.combinedOdds}x.` : '')
  )
  if (res?.slip?.picks?.length) {
    await attachBookingCodeToSlip(res, { explicitBook })
    const hasFailedLegs = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
    setSession(jid, {
      step: hasFailedLegs ? 'awaiting_booking_recovery' : 'idle',
      lastPicks: res.slip.picks,
      lastAuditedLegs: [],
      failedLegIndices: hasFailedLegs ? res.slip.failedLegIndices : [],
      lastPrompt: prompt,
      lastHeading: heading,
      history: nextHistory,
      failCount: 0,
    })
    return formatAnalystSlipResponse(res, heading, true, {
      rolloverUrl: isRollover ? WEB_ROUTES.rollover : null,
    })
  }
  const nextFails = (cur.failCount || 0) + 1
  if (nextFails >= 2) {
    setSession(jid, { step: 'idle', history: nextHistory, failCount: 0 })
    return buildSmootherExperienceMessage(prompt, isRollover ? 'rollover' : 'build')
  }
  setSession(jid, { step: 'idle', history: nextHistory, failCount: nextFails })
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

  // Natural-language Today's Picks shortcut
  if (/^(?:today'?s?\s*picks?|picks?\s*today|top\s*picks?)[!.,\s]*$/i.test(lower)) {
    return handleTodayPicks(jid)
  }

  // Unified SportyBet / Football.com booking code parser (never mistakes English words or Bet9ja for codes!)
  const parsedCode = parseBookingCodeAndInstruction(text)
  if (parsedCode) {
    if (!parsedCode.restText) {
      const auditOut = await handleAuditCode(jid, parsedCode.code, parsedCode.bookmaker)
      if (/could not load|no upcoming legs|valid sportybet/i.test(auditOut)) {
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
    const loaded = await loadAndAuditCodeData(parsedCode.code, parsedCode.bookmaker)
    if (loaded.error) return loaded.error
    setSession(jid, { step: 'idle', lastAuditedCode: loaded.code, lastAuditedLegs: loaded.legs, lastPicks: loaded.legs })
    const res = await askVercelAnalyst(parsedCode.restText, [], loaded.legs)
    if (res?.slip?.picks?.length) {
      await attachBookingCodeToSlip(res, { explicitBook: false })
      setSession(jid, { step: 'idle', lastPicks: res.slip.picks, lastAuditedLegs: [], lastPrompt: parsedCode.restText, lastHeading: '✏️ EDITED SLIP' })
      return formatAnalystSlipResponse(res, '✏️ EDITED SLIP', true)
    }
    return formatNaturalChatReply(res?.reply || 'Could not edit that slip.', { channel: 'whatsapp' })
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
      await attachBookingCodeToSlip(updatedRes, { explicitBook: true })
      setSession(jid, { step: 'idle', lastPicks: kept, failedLegIndices: [] })
      return formatAnalystSlipResponse(updatedRes, `✅ UPDATED SLIP (${kept.length} GAMES · @${newOdds.toFixed(2)}x)`, true)
    }
    if (/^(s|swap|replace)$/i.test(lower)) {
      const firstFailedIdx = session.failedLegIndices[0] + 1
      const res = await askVercelAnalyst(`swap leg ${firstFailedIdx}`, [], session.lastPicks || [])
      if (res?.slip?.picks?.length) {
        await attachBookingCodeToSlip(res, { explicitBook: true })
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

  // Direct natural-language request / pasted matches / slip edit -> AI Analyst (with real conversation memory!)
  const ctxPicks = session.lastAuditedLegs?.length ? session.lastAuditedLegs : (session.lastPicks || [])
  const currentHistory = Array.isArray(session.history) ? session.history : []
  const res = await askVercelAnalyst(text, currentHistory, ctxPicks)
  const detailedLink = getDetailedTaskLink(text)
  const isRolloverAsk = /\brollover\b/i.test(text)
  const nextHistory = appendTurnHistory(
    appendTurnHistory(currentHistory, 'user', text),
    'assistant',
    res?.reply || (res?.slip?.picks?.length ? `Built ${res.slip.picks.length}-leg slip at ${res.slip.combinedOdds}x.` : '')
  )

  if (res?.slip?.picks?.length) {
    const canAutoBook = res.mode !== 'code_audit' && res.mode !== 'screenshot_audit' && res.mode !== 'qa'
    await attachBookingCodeToSlip(res, { explicitBook: canAutoBook })
    const hasFailedLegs = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
    setSession(jid, {
      step: hasFailedLegs ? 'awaiting_booking_recovery' : 'idle',
      lastPicks: res.slip.picks,
      lastAuditedLegs: [],
      failedLegIndices: hasFailedLegs ? res.slip.failedLegIndices : [],
      lastPrompt: text,
      lastHeading: '',
      history: nextHistory,
      failCount: 0,
    })
    return formatAnalystSlipResponse(res, '', true, {
      rolloverUrl: isRolloverAsk ? WEB_ROUTES.rollover : null,
      extraLink: !isRolloverAsk ? detailedLink : null,
    })
  }

  const isFailure = !res?.success || res?.targetReached === false || res?.mode === 'unsupported_sport' || (res?.mode === 'parse_slip' && !res?.slip) || (res?.mode === 'build_ticket' && !res?.slip)
  if (isFailure) {
    const nextFails = (session.failCount || 0) + 1
    if (nextFails >= 2) {
      setSession(jid, { step: 'idle', history: nextHistory, failCount: 0 })
      return buildSmootherExperienceMessage(text, session.lastCommand || '')
    }
    setSession(jid, { step: 'idle', history: nextHistory, failCount: nextFails })
  } else {
    setSession(jid, { step: 'idle', history: nextHistory, failCount: 0 })
  }

  return formatNaturalChatReply(res?.reply, {
    channel: 'whatsapp',
    extraLink: isRolloverAsk ? { label: 'Track your daily rollover here', url: WEB_ROUTES.rollover } : detailedLink,
  })
}

export async function handleIncomingWhatsAppImage(jid, { imageBase64 = '', imageMimeType = 'image/jpeg', caption = '' } = {}) {
  const session = getSession(jid)
  const ctxPicks = session.lastAuditedLegs?.length ? session.lastAuditedLegs : (session.lastPicks || [])
  const currentHistory = Array.isArray(session.history) ? session.history : []
  const promptText = String(caption || '').trim() || 'Scan and audit this bet slip screenshot'

  const res = await askVercelAnalyst(promptText, currentHistory, ctxPicks, {
    imageBase64,
    imageMimeType,
  })

  const nextHistory = appendTurnHistory(
    appendTurnHistory(currentHistory, 'user', `[Screenshot] ${promptText}`),
    'assistant',
    res?.reply || (res?.slip?.picks?.length ? `Audited ${res.slip.picks.length} legs from screenshot.` : '')
  )

  if (res?.slip?.picks?.length) {
    await attachBookingCodeToSlip(res, { explicitBook: false })
    const hasFailedLegs = Array.isArray(res.slip.failedLegIndices) && res.slip.failedLegIndices.length > 0
    setSession(jid, {
      step: hasFailedLegs ? 'awaiting_booking_recovery' : 'idle',
      lastPicks: res.slip.picks,
      lastAuditedLegs: res.slip.picks,
      failedLegIndices: hasFailedLegs ? res.slip.failedLegIndices : [],
      lastPrompt: promptText,
      lastHeading: '',
      history: nextHistory,
      failCount: 0,
    })
    return formatAnalystSlipResponse(res, '', true)
  }

  setSession(jid, { step: 'idle', history: nextHistory })
  return formatNaturalChatReply(
    res?.reply || 'Could not read clear games from that screenshot. Try a closer crop or paste the booking code.',
    { channel: 'whatsapp' }
  )
}

