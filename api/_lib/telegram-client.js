/**
 * Odds Factory — Telegram Bot API Client & Slip Helpers
 * Uses native Node fetch (zero extra dependencies) and reuses existing OFI / SportyBet handlers.
 */

import { loadAdminApp } from './firebase-admin-app.js'
import { isAllowedSportyMarketId } from './allowed-markets.js'
import { loadBookingCache, saveBookingCache } from './bot-state-store.js'
import { computeSlipWinChancePct } from './probability-labels.js'

const TELEGRAM_API_BASE = 'https://api.telegram.org'
const BOOK_CACHE_TTL_MS = 15 * 60 * 1000
const CHAT_HISTORY_TTL_MS = 6 * 60 * 60 * 1000
const bookCache = new Map()
const recentChatEvents = new Map()
const warmTelemetry = {
  totalCommands: 0,
  codesBooked: 0,
  commandCounts: {},
  uniqueChats: new Set(),
  recentEvents: [],
}

export function getWarmTelemetrySummary() {
  return {
    totalCommands: warmTelemetry.totalCommands,
    codesBooked: warmTelemetry.codesBooked,
    uniqueChats: warmTelemetry.uniqueChats.size,
    commandCounts: { ...warmTelemetry.commandCounts },
    recentEvents: warmTelemetry.recentEvents.slice(0, 15),
  }
}

export function recordBotTelemetry({
  chatId,
  fromUser = null,
  command = 'unknown',
  detail = '',
  shareCode = null,
  legsCount = 0,
  combinedOdds = null,
} = {}) {
  const cid = String(chatId || '').trim()
  if (!cid) return
  const cmd = String(command || 'unknown').toLowerCase()

  warmTelemetry.totalCommands += 1
  if (shareCode) warmTelemetry.codesBooked += 1
  warmTelemetry.commandCounts[cmd] = (warmTelemetry.commandCounts[cmd] || 0) + 1
  warmTelemetry.uniqueChats.add(cid)
  warmTelemetry.recentEvents.unshift({
    chatId: cid,
    username: fromUser?.username || null,
    firstName: fromUser?.first_name || null,
    command: cmd,
    detail: String(detail || '').slice(0, 120),
    shareCode: shareCode || null,
    legsCount: Number(legsCount || 0),
    combinedOdds: combinedOdds ? Number(combinedOdds) : null,
    createdAt: new Date().toISOString(),
  })
  if (warmTelemetry.recentEvents.length > 25) warmTelemetry.recentEvents.length = 25

  // Persist to Firestore with bounded wait so serverless runtime doesn't freeze mid-write
  const persistPromise = (async () => {
    const app = await loadAdminApp()
    const { getFirestore, FieldValue } = await import('firebase-admin/firestore')
    const db = getFirestore(app)
    const userPayload = {
      chatId: cid,
      username: fromUser?.username || null,
      firstName: fromUser?.first_name || null,
      lastName: fromUser?.last_name || null,
      lastCommand: cmd,
      lastDetail: String(detail || '').slice(0, 120),
      lastSeenAt: FieldValue.serverTimestamp(),
      totalCommands: FieldValue.increment(1),
    }
    if (shareCode) {
      userPayload.codesBooked = FieldValue.increment(1)
      userPayload.lastShareCode = shareCode
    }
    await Promise.all([
      db.collection('telegram_users').doc(cid).set(userPayload, { merge: true }),
      db.collection('telegram_events').add({
        chatId: cid,
        username: fromUser?.username || null,
        firstName: fromUser?.first_name || null,
        command: cmd,
        detail: String(detail || '').slice(0, 140),
        shareCode: shareCode || null,
        legsCount: Number(legsCount || 0),
        combinedOdds: combinedOdds ? Number(combinedOdds) : null,
        createdAt: FieldValue.serverTimestamp(),
      }),
    ])
  })().catch((err) => {
    if (err?.code !== 'MISSING_SERVICE_ACCOUNT') {
      console.warn('[Telegram Telemetry] Firestore write warning:', err?.message || err)
    }
  })

  return Promise.race([persistPromise, new Promise((resolve) => setTimeout(resolve, 1800))])
}

export function rememberChatEvents(chatId, eventIds = []) {
  const key = String(chatId || '')
  if (!key || !Array.isArray(eventIds) || eventIds.length === 0) return
  const now = Date.now()
  const prev = recentChatEvents.get(key)
  const existing = prev && now - prev.ts < CHAT_HISTORY_TTL_MS ? prev.ids : []
  const merged = [...existing, ...eventIds.map(String)].slice(-24)
  recentChatEvents.set(key, { ts: now, ids: merged })
}

export function getRecentChatEvents(chatId) {
  const key = String(chatId || '')
  const entry = recentChatEvents.get(key)
  if (!entry) return new Set()
  if (Date.now() - entry.ts > CHAT_HISTORY_TTL_MS) {
    recentChatEvents.delete(key)
    return new Set()
  }
  return new Set(entry.ids)
}

export function escapeHtml(value = '') {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function truncateTelegram(text = '', maxLen = 3900) {
  const s = String(text || '')
  if (s.length <= maxLen) return s
  return `${s.slice(0, maxLen - 24)}\n\n<i>…truncated for Telegram</i>`
}

export async function cacheSelectionsForBooking(selections = []) {
  return saveBookingCache(selections, { ttlMs: BOOK_CACHE_TTL_MS })
}

export async function getCachedSelections(id = '') {
  return loadBookingCache(id)
}

export async function invokeLocalHandler(handlerFn, { method = 'GET', query = {}, body = {}, headers = {} } = {}) {
  let statusCode = 200
  let jsonBody = null
  let textBody = ''

  const req = {
    method,
    url: '/',
    query,
    body,
    headers,
  }
  const res = {
    status(code) {
      statusCode = Number(code) || 200
      return this
    },
    setHeader() {},
    json(data) {
      jsonBody = data
      return this
    },
    send(data) {
      if (typeof data === 'string') {
        try { jsonBody = JSON.parse(data) } catch { textBody = data }
      } else {
        jsonBody = data
      }
      return this
    },
    end(data) {
      if (data != null && jsonBody == null) textBody = String(data)
      return this
    },
  }

  await handlerFn(req, res)
  return { status: statusCode, data: jsonBody, text: textBody }
}

export async function callTelegramApi(method, payload = {}, token = process.env.TELEGRAM_BOT_TOKEN) {
  const botToken = String(token || '').trim()
  if (!botToken) {
    return { ok: false, description: 'TELEGRAM_BOT_TOKEN is not configured.' }
  }

  try {
    const res = await fetch(`${TELEGRAM_API_BASE}/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(9000),
    })
    const json = await res.json().catch(() => null)
    if (!json) {
      return { ok: false, description: `Telegram HTTP ${res.status}` }
    }
    if (!json.ok) {
      console.warn(`[Telegram API] ${method} failed:`, json.description || res.status)
    }
    return json
  } catch (err) {
    console.warn(`[Telegram API] ${method} error:`, err?.message || err)
    return { ok: false, description: err?.message || 'Telegram request failed' }
  }
}

export async function sendTelegramMessage(chatId, htmlText, options = {}, token = process.env.TELEGRAM_BOT_TOKEN) {
  return callTelegramApi(
    'sendMessage',
    {
      chat_id: chatId,
      text: truncateTelegram(htmlText),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...options,
    },
    token
  )
}

export async function sendTelegramTyping(chatId, token = process.env.TELEGRAM_BOT_TOKEN) {
  return callTelegramApi('sendChatAction', { chat_id: chatId, action: 'typing' }, token)
}

export async function answerTelegramCallback(callbackQueryId, text = '', token = process.env.TELEGRAM_BOT_TOKEN) {
  return callTelegramApi(
    'answerCallbackQuery',
    text ? { callback_query_id: callbackQueryId, text: String(text).slice(0, 180) } : { callback_query_id: callbackQueryId },
    token
  )
}

import { selectBalancedSlipLegs } from './slip-balance.js'
import { scorePickByValue, isStrongQualifiedPick, explainTargetShortfall } from './selection-ranker.js'

function scorePickForAssembly(p, { rolloverSafe = false, idealPerLeg = null } = {}) {
  return scorePickByValue(p, { rolloverSafe, idealPerLeg })
}

/**
 * Picks top distinct-fixture OFI selections targeting `targetOdds` with strict market balance
 * (max 2 per group up to 12 legs, 20% above 12, first-half grouped, no back-to-back repeats)
 * and value-first per-match ranking (probability + price, never adding weak picks).
 */
export function assembleSlipNearTarget(
  picks = [],
  targetOdds = 2.0,
  { minProb = 0.64, maxLegs = 12, excludeEventIds = new Set(), rolloverSafe = false, explicitMarketOverride = false } = {}
) {
  const safeTarget = Math.max(1.2, Math.min(2500, Number(targetOdds) || 2.0))
  const maxSingleOdds = rolloverSafe ? (safeTarget >= 8 ? 2.15 : 1.72) : safeTarget >= 8 ? 2.55 : 2.1
  const idealPerLeg = Math.min(maxSingleOdds, Math.max(1.20, Math.pow(safeTarget, 1 / Math.max(2, Math.min(maxLegs, 10)))))

  const filterPool = (ignoreExcluded) =>
    (picks || []).filter((p) => {
      if (!isStrongQualifiedPick(p, { minProb, rolloverSafe })) return false
      if (!isAllowedSportyMarketId(p.marketId)) return false
      if (!ignoreExcluded && excludeEventIds.has(String(p.eventId))) return false
      const mLow = String(p.market || '').toLowerCase()
      const fam = String(p.marketFamily || '').toLowerCase()
      if (mLow === 'over 0.5 goals' || (mLow.includes('over 0.5') && !mLow.includes('1h') && !mLow.includes('2h') && String(p.marketId || '') === '18')) {
        return false
      }
      if (rolloverSafe && fam === 'match_result' && (p.odds || 0) > 1.55) return false
      return (p.odds || 0) >= 1.16 && (p.odds || 0) <= maxSingleOdds
    })

  const buildFrom = (candidates) => {
    const byEvent = new Map()
    for (const p of candidates) {
      if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
      byEvent.get(p.eventId).push(p)
    }

    const jitteredScore = (pick) =>
      scorePickForAssembly(pick, { rolloverSafe, idealPerLeg }) + (Math.random() - 0.5) * 0.035

    const rankedGroups = [...byEvent.values()]
      .map((group) => [...group].sort((a, b) => jitteredScore(b) - jitteredScore(a)))
      .sort((a, b) => jitteredScore(b[0]) - jitteredScore(a[0]))

    const balanced = selectBalancedSlipLegs(rankedGroups, {
      targetOdds: safeTarget,
      maxLegs,
      explicitMarketOverride,
      stopRatio: 0.94,
      minLegsWhenTarget: safeTarget <= 1.65 ? 1 : 2,
    })

    const shortfallNote = explainTargetShortfall({
      selectedCount: balanced.legs.length,
      targetOdds: safeTarget,
      achievedOdds: balanced.combinedOdds,
      balanceEnforced: !explicitMarketOverride,
    })

    return {
      legs: balanced.legs,
      combinedOdds: balanced.combinedOdds,
      survivalPct: computeSlipWinChancePct(balanced.legs),
      balanceGroupCounts: balanced.balanceGroupCounts,
      shortfallNote,
    }
  }

  const freshCandidates = filterPool(false)
  let result = buildFrom(freshCandidates)

  // If fresh unused matches weren't enough to hit target safely, blend with remaining pool
  if ((result.legs.length === 0 || (safeTarget > 1.7 && result.combinedOdds < safeTarget * 0.82)) && excludeEventIds.size > 0) {
    const fallbackResult = buildFrom(filterPool(true))
    if (fallbackResult.legs.length > 0 && fallbackResult.combinedOdds > result.combinedOdds) {
      result = fallbackResult
    }
  }

  return result
}

export function toBookSelection(pick = {}) {
  const item = {
    eventId: String(pick.eventId || pick.matchId || pick.rawSelection?.eventId || '').trim(),
    marketId: String(pick.marketId || pick.rawSelection?.marketId || '').trim(),
    outcomeId: String(pick.outcomeId || pick.rawSelection?.outcomeId || '').trim(),
  }
  const spec = String(pick.specifier ?? pick.rawSelection?.specifier ?? '').trim()
  if (spec && spec !== 'undefined' && spec !== 'null') {
    item.specifier = spec
  }
  const startTime = pick.estimateStartTime ?? pick.kickoffTime ?? pick.rawSelection?.estimateStartTime ?? null
  if (startTime !== null && startTime !== undefined && startTime !== '') {
    item.estimateStartTime = startTime
  }
  const status = pick.matchStatus ?? pick.status ?? pick.rawSelection?.matchStatus ?? null
  if (status) {
    item.matchStatus = String(status)
  }
  return item
}
