/**
 * Odds Factory — Telegram Bot API Client & Slip Helpers
 * Uses native Node fetch (zero extra dependencies) and reuses existing OFI / SportyBet handlers.
 */

const TELEGRAM_API_BASE = 'https://api.telegram.org'
const BOOK_CACHE_TTL_MS = 15 * 60 * 1000
const bookCache = new Map()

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

/**
 * Picks top distinct-fixture OFI selections targeting `targetOdds` with market diversity.
 */
export function assembleSlipNearTarget(picks = [], targetOdds = 2.0, { minProb = 0.62, maxLegs = 12 } = {}) {
  const safeTarget = Math.max(1.2, Math.min(2500, Number(targetOdds) || 2.0))
  const candidates = (picks || []).filter(
    (p) =>
      p &&
      p.eventId &&
      p.marketId &&
      p.outcomeId &&
      !p.optaStats?.trapWarning &&
      (p.probability || 0) >= minProb &&
      (p.odds || 0) >= 1.16 &&
      (p.odds || 0) <= (safeTarget >= 8 ? 2.55 : 2.1)
  )

  const byEvent = new Map()
  for (const p of candidates) {
    if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
    byEvent.get(p.eventId).push(p)
  }

  const rankedGroups = [...byEvent.values()]
    .map((group) =>
      [...group].sort((a, b) => {
        const sA = (a.probability || 0.6) * 0.72 + Math.max(0, a.edge || 0) + (a.isTop10League ? 0.1 : 0)
        const sB = (b.probability || 0.6) * 0.72 + Math.max(0, b.edge || 0) + (b.isTop10League ? 0.1 : 0)
        return sB - sA
      })
    )
    .sort((a, b) => (b[0].probability || 0) - (a[0].probability || 0))

  const selected = []
  const usedMarkets = new Map()
  let combined = 1.0

  for (const group of rankedGroups) {
    if (selected.length >= maxLegs) break
    if (combined >= safeTarget * 0.94 && selected.length >= (safeTarget <= 1.65 ? 1 : 2)) break

    // Prefer a different market family if the top one appeared twice already
    const chosen =
      group.find((opt) => (usedMarkets.get(opt.marketFamily || 'other') || 0) < 2) || group[0]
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
