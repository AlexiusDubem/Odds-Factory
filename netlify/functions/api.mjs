/**
 * Netlify Functions v2 Bridge -> Existing Odds Factory `/api/*` Handlers.
 * Keeps 100% of existing architecture, OFI models, SportyBet booking, and scoring logic intact.
 */
import batchRationalesHandler from '../../api/batch-rationales.js'
import bookHandler from '../../api/book.js'
import chatHandler from '../../api/chat.js'
import evalLegsHandler from '../../api/eval-legs.js'
import eventMarketsHandler from '../../api/event-markets.js'
import fixtureAnalysisHandler from '../../api/fixture-analysis.js'
import loadHandler from '../../api/load.js'
import matchIntelligenceHandler from '../../api/match-intelligence.js'
import sendPushHandler from '../../api/send-push.js'
import telegramSetupHandler from '../../api/telegram/setup.js'
import telegramStatsHandler from '../../api/telegram/stats.js'
import telegramWebhookHandler from '../../api/telegram/webhook.js'
import todaySurePicksHandler from '../../api/today-sure-picks.js'
import cronMonitorHandler from '../../api/cron/monitor.ts'

const ROUTES = {
  '/api/today-sure-picks': todaySurePicksHandler,
  '/api/book': bookHandler,
  '/api/load': loadHandler,
  '/api/eval-legs': evalLegsHandler,
  '/api/event-markets': eventMarketsHandler,
  '/api/fixture-analysis': fixtureAnalysisHandler,
  '/api/match-intelligence': matchIntelligenceHandler,
  '/api/batch-rationales': batchRationalesHandler,
  '/api/chat': chatHandler,
  '/api/send-push': sendPushHandler,
  '/api/telegram/webhook': telegramWebhookHandler,
  '/api/telegram/setup': telegramSetupHandler,
  '/api/telegram/stats': telegramStatsHandler,
  '/api/cron/monitor': cronMonitorHandler,
}

export const config = {
  path: [
    '/api/today-sure-picks',
    '/api/book',
    '/api/load',
    '/api/eval-legs',
    '/api/event-markets',
    '/api/fixture-analysis',
    '/api/match-intelligence',
    '/api/batch-rationales',
    '/api/chat',
    '/api/send-push',
    '/api/telegram/webhook',
    '/api/telegram/setup',
    '/api/telegram/stats',
    '/api/cron/monitor',
  ],
}

export default async function handler(req) {
  const url = new URL(req.url)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  const routeHandler = ROUTES[pathname]

  if (!routeHandler) {
    return Response.json({ error: `Unknown API route: ${pathname}` }, { status: 404 })
  }

  const query = Object.fromEntries(url.searchParams.entries())
  const headers = Object.fromEntries(req.headers.entries())

  let body = {}
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      const rawText = await req.text()
      if (rawText && rawText.trim()) {
        body = JSON.parse(rawText)
      }
    } catch {
      body = {}
    }
  }

  const expressLikeReq = {
    method: req.method,
    url: `${url.pathname}${url.search}`,
    headers,
    query,
    body,
  }

  let statusCode = 200
  const respHeaders = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  let responsePayload = null
  let hasResponded = false

  const expressLikeRes = {
    status(code) {
      statusCode = Number(code) || 200
      return this
    },
    setHeader(name, value) {
      if (name && value != null) {
        respHeaders.set(String(name), String(value))
      }
    },
    json(data) {
      hasResponded = true
      responsePayload = JSON.stringify(data)
      respHeaders.set('Content-Type', 'application/json; charset=utf-8')
      return this
    },
    send(data) {
      hasResponded = true
      if (typeof data === 'string') {
        responsePayload = data
      } else {
        responsePayload = JSON.stringify(data)
        respHeaders.set('Content-Type', 'application/json; charset=utf-8')
      }
      return this
    },
    end(data) {
      if (!hasResponded) {
        hasResponded = true
        responsePayload = data != null ? String(data) : ''
      }
      return this
    },
  }

  try {
    await routeHandler(expressLikeReq, expressLikeRes)
    return new Response(responsePayload ?? JSON.stringify({ ok: true }), {
      status: statusCode,
      headers: respHeaders,
    })
  } catch (err) {
    console.error(`[Netlify API Bridge] ${pathname} error:`, err)
    return Response.json(
      { success: false, error: err?.message || 'Internal server error' },
      { status: 500 }
    )
  }
}
