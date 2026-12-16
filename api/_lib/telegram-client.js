/**
 * Odds Factory — Telegram Bot API Client & Slip Helpers
 * Uses native Node fetch (zero extra dependencies) and reuses existing OFI / SportyBet handlers.
 */

import { loadAdminApp } from './firebase-admin-app.js'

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

export function cacheSelectionsForBooking(selections = []) {
  const now = Date.now()
  for (const [k, v] of bookCache.entries()) {
    if (now - v.ts > BOOK_CACHE_TTL_MS) bookCache.delete(k)
  }
  if (bookCache.size >= 120) {
    const oldestKey = bookCache.keys().next().value
    if (oldestKey) bookCache.delete(oldestKey)
  }
  const id = Math.random().toString(36).slice(2, 8)
  bookCache.set(id, { ts: now, selections })
  return id
}

export function getCachedSelections(id = '') {
  const entry = bookCache.get(String(id || ''))
  if (!entry) return null
  if (Date.now() - entry.ts > BOOK_CACHE_TTL_MS) {
    bookCache.delete(id)
    return null
  }
  return entry.selections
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

function scorePickForAssembly(p, { rolloverSafe = false } = {}) {
  const prob = p.probability || 0.62
  const edge = Math.max(-0.015, Math.min(0.16, p.edge || 0))
  const formBonus = p.optaStats?.homeFormStr && p.optaStats.homeFormStr !== 'N/A' ? 0.11 : 0
  const ofiBonus = p.ofiVersion ? 0.06 : 0
  const leagueBonus = p.isTop10League ? 0.14 : 0
  const fam = String(p.marketFamily || '').toLowerCase()
  const mLow = String(p.market || '').toLowerCase()

  let stability = 0
  if (rolloverSafe) {
    if (fam === 'double_chance' && (mLow.includes('1x') || mLow.includes('x2') || mLow.includes('home or draw') || mLow.includes('draw or away'))) stability += 0.14
    else if (fam === 'early_payout' && mLow.includes('1up')) stability += 0.13
    else if (mLow.includes('over 1.5 goals') || mLow.includes('asian over 2.0')) stability += 0.12
    else if (fam === 'team_goals' && !mLow.includes('2.5')) stability += 0.10
    else if (fam === 'handicap' && (mLow.includes('+1.5') || mLow.includes('dnb'))) stability += 0.10
    else if (fam === 'cards' || fam === 'combos' || mLow.includes('over 2.5')) stability -= 0.16
  }

  return prob * 0.72 + edge * 1.1 + formBonus + ofiBonus + leagueBonus + stability
}

/**
 * Picks top distinct-fixture OFI selections targeting `targetOdds` with market diversity
 * and optional rotation (`excludeEventIds`) so users can draw fresh matches from the day's slate.
 */
export function assembleSlipNearTarget(
  picks = [],
  targetOdds = 2.0,
  { minProb = 0.64, maxLegs = 12, excludeEventIds = new Set(), rolloverSafe = false } = {}
) {
  const safeTarget = Math.max(1.2, Math.min(2500, Number(targetOdds) || 2.0))
  const maxSingleOdds = rolloverSafe ? (safeTarget >= 8 ? 2.15 : 1.72) : safeTarget >= 8 ? 2.55 : 2.1

  const filterPool = (ignoreExcluded) =>
    (picks || []).filter((p) => {
      if (!p || !p.eventId || !p.marketId || !p.outcomeId) return false
      if (!ignoreExcluded && excludeEventIds.has(String(p.eventId))) return false
      if (p.optaStats?.trapWarning) return false
      const mLow = String(p.market || '').toLowerCase()
      const fam = String(p.marketFamily || '').toLowerCase()
      if (mLow === 'over 0.5 goals' || (mLow.includes('over 0.5') && !mLow.includes('1h') && !mLow.includes('2h') && String(p.marketId || '') === '18')) {
        return false
      }
      if (typeof p.edge === 'number' && p.edge < (rolloverSafe ? -0.008 : -0.015)) return false
      if ((p.probability || 0) < minProb) return false
      if (rolloverSafe && (fam === 'cards' || fam === 'combos')) return false
      if (rolloverSafe && fam === 'match_result' && (p.odds || 0) > 1.52) return false
      return (p.odds || 0) >= 1.16 && (p.odds || 0) <= maxSingleOdds
    })

  const buildFrom = (candidates) => {
    const byEvent = new Map()
    for (const p of candidates) {
      if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
      byEvent.get(p.eventId).push(p)
    }

    const rankedGroups = [...byEvent.values()]
      .map((group) => [...group].sort((a, b) => scorePickForAssembly(b, { rolloverSafe }) - scorePickForAssembly(a, { rolloverSafe })))
      .sort((a, b) => scorePickForAssembly(b[0], { rolloverSafe }) - scorePickForAssembly(a[0], { rolloverSafe }))

    const selected = []
    const usedMarkets = new Map()
    let combined = 1.0

    for (const group of rankedGroups) {
      if (selected.length >= maxLegs) break
      if (combined >= safeTarget * 0.94 && selected.length >= (safeTarget <= 1.65 ? 1 : 2)) break

      const chosen =
        group.find((opt) => (usedMarkets.get(opt.marketFamily || 'other') || 0) < 1) ||
        group.find((opt) => (usedMarkets.get(opt.marketFamily || 'other') || 0) < 2) ||
        group[0]
      selected.push(chosen)
      const fam = chosen.marketFamily || 'other'
      usedMarkets.set(fam, (usedMarkets.get(fam) || 0) + 1)
      combined *= Number(chosen.odds || 1)
    }

    return {
      legs: selected,
      combinedOdds: Number(combined.toFixed(2)),
      survivalPct: Number((selected.reduce((a, p) => a * (p.probability || 0.65), 1) * 100).toFixed(1)),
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
  return item
}
