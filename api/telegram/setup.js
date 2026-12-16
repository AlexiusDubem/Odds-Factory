/**
 * Odds Factory Bets AI — One-Click Telegram Webhook & Command Menu Setup
 * Route: GET or POST /api/telegram/setup
 */

import { callTelegramApi } from '../_lib/telegram-client.js'

const BOT_COMMANDS = [
  { command: 'picks', description: 'Top OFI-verified football picks for today' },
  { command: 'rollover', description: 'Build & book a Rollover slip (e.g. /rollover 2)' },
  { command: 'audit', description: 'Audit a SportyBet code (e.g. /audit XGJSW3)' },
  { command: 'book', description: 'Build & book an acca near target odds (e.g. /book 5)' },
  { command: 'ask', description: 'Ask the AI Analyst or paste matches to audit' },
  { command: 'help', description: 'Show all Odds Factory bot commands' },
]

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim()
  if (!token) {
    return res.status(400).json({
      ok: false,
      error: 'TELEGRAM_BOT_TOKEN is not set in environment variables yet.',
      nextStep: 'Create a bot with @BotFather on Telegram, add TELEGRAM_BOT_TOKEN in Netlify Site configuration -> Environment variables, redeploy, then hit this endpoint again.',
    })
  }

  const expectedSecret = String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim()
  if (expectedSecret) {
    const authHeader = String(req.headers?.authorization || '')
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const querySecret = String(req.query?.secret || '').trim()
    if (bearer !== expectedSecret && querySecret !== expectedSecret) {
      return res.status(401).json({
        ok: false,
        error: 'Provide ?secret=<TELEGRAM_WEBHOOK_SECRET> (or Authorization: Bearer ...) to authorize webhook setup.',
      })
    }
  }

  const proto = String(req.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim() || 'https'
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0].trim()
  const baseUrl =
    req.query?.baseUrl
      ? String(req.query.baseUrl).replace(/\/+$/, '')
      : host && !host.includes('localhost')
        ? `${proto}://${host}`
        : String(process.env.URL || 'https://oddsfactorybetsai.netlify.app').replace(/\/+$/, '')

  const webhookUrl = `${baseUrl}/api/telegram/webhook`
  const setWebhookPayload = {
    url: webhookUrl,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false,
  }
  if (expectedSecret) {
    setWebhookPayload.secret_token = expectedSecret
  }

  const [meRes, hookRes, cmdsRes] = await Promise.all([
    callTelegramApi('getMe', {}, token),
    callTelegramApi('setWebhook', setWebhookPayload, token),
    callTelegramApi('setMyCommands', { commands: BOT_COMMANDS }, token),
  ])

  const ok = Boolean(meRes?.ok && hookRes?.ok && cmdsRes?.ok)
  return res.status(ok ? 200 : 502).json({
    ok,
    botUsername: meRes?.result?.username || null,
    botLink: meRes?.result?.username ? `https://t.me/${meRes.result.username}` : null,
    webhookUrl,
    secretProtected: Boolean(expectedSecret),
    webhookResult: hookRes,
    commandsResult: cmdsRes,
  })
}
