/**
 * Odds Factory — Consolidated Telegram Setup & Admin Stats Handlers
 * Lives in api/_lib/ so Vercel Hobby stays within its 12-function limit.
 */

import { loadAdminApp, verifyFirebaseIdToken } from './firebase-admin-app.js'
import { callTelegramApi, getWarmTelemetrySummary } from './telegram-client.js'

const ADMIN_EMAIL = 'alexiusdubem7@gmail.com'

const BOT_COMMANDS = [
  { command: 'start', description: 'Launch Odds Factory Bets AI menu' },
  { command: 'picks', description: 'Top OFI picks across today or weekend slates' },
  { command: 'safe', description: 'Lower-odds conservative slip (2 odds)' },
  { command: 'rollover', description: 'Build & rotate daily Rollover slip + SportyBet code' },
  { command: 'book', description: 'Book by natural language (e.g. /book 10 odds corners, 1x2)' },
  { command: 'audit', description: 'Audit a SportyBet code & view lower-odds alternatives' },
  { command: 'ask', description: 'Ask AI Analyst or paste matches to audit/book' },
  { command: 'alerts', description: 'Toggle automatic Telegram daily pick & push alerts' },
  { command: 'help', description: 'Show all commands and smart prompt examples' },
]

export async function handleTelegramSetup(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim()
  if (!token) {
    return res.status(400).json({
      ok: false,
      error: 'TELEGRAM_BOT_TOKEN is not set in environment variables yet.',
      nextStep: 'Create a bot with @BotFather on Telegram, add TELEGRAM_BOT_TOKEN in Vercel Project Settings -> Environment Variables, redeploy, then hit this endpoint again.',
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
        : String(process.env.URL || 'https://oddsfactorybetsai.vercel.app').replace(/\/+$/, '')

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

export async function handleTelegramStats(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const warm = getWarmTelemetrySummary()
  let app
  try {
    app = await loadAdminApp()
  } catch (err) {
    return res.status(200).json({
      success: true,
      persistentReady: false,
      configMissing: err?.code === 'MISSING_SERVICE_ACCOUNT',
      botConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      secretProtected: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
      botLink: 'https://t.me/OddsFactoryBetsBot',
      totalUsers: warm.uniqueChats,
      active24h: warm.uniqueChats,
      totalCommands: warm.totalCommands,
      codesBooked: warm.codesBooked,
      alertSubscribers: 0,
      commandCounts: warm.commandCounts,
      topUsers: [],
      recentEvents: warm.recentEvents,
    })
  }

  try {
    const authHeader = String(req.headers?.authorization || '')
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    if (!idToken) {
      return res.status(401).json({ success: false, error: 'Authentication required' })
    }
    const decoded = await verifyFirebaseIdToken(idToken)
    if (decoded.email?.toLowerCase().trim() !== ADMIN_EMAIL) {
      return res.status(403).json({ success: false, error: 'Admin access required' })
    }

    const { getFirestore } = await import('firebase-admin/firestore')
    const db = getFirestore(app)
    const [usersSnap, eventsSnap, subsSnap] = await Promise.all([
      db.collection('telegram_users').orderBy('lastSeenAt', 'desc').limit(100).get().catch(() => ({ docs: [] })),
      db.collection('telegram_events').orderBy('createdAt', 'desc').limit(60).get().catch(() => ({ docs: [] })),
      db.collection('telegram_subscribers').where('active', '==', true).get().catch(() => ({ size: 0 })),
    ])

    const nowMs = Date.now()
    const oneDayMs = 24 * 60 * 60 * 1000
    let active24h = 0
    let totalCommands = 0
    let codesBooked = 0
    const topUsers = []

    for (const doc of usersSnap.docs) {
      const d = doc.data() || {}
      const lastMs = d.lastSeenAt?.toMillis ? d.lastSeenAt.toMillis() : 0
      if (lastMs && nowMs - lastMs <= oneDayMs) active24h++
      const cmds = Number(d.totalCommands || 0)
      const booked = Number(d.codesBooked || 0)
      totalCommands += cmds
      codesBooked += booked
      topUsers.push({
        chatId: doc.id,
        username: d.username || null,
        firstName: d.firstName || null,
        lastCommand: d.lastCommand || '-',
        totalCommands: cmds,
        codesBooked: booked,
        lastShareCode: d.lastShareCode || null,
        lastSeenAt: lastMs ? new Date(lastMs).toISOString() : null,
      })
    }

    const commandCounts = {}
    const recentEvents = []
    for (const doc of eventsSnap.docs) {
      const d = doc.data() || {}
      const cmd = String(d.command || 'unknown')
      commandCounts[cmd] = (commandCounts[cmd] || 0) + 1
      const tsMs = d.createdAt?.toMillis ? d.createdAt.toMillis() : 0
      recentEvents.push({
        id: doc.id,
        chatId: d.chatId || '',
        username: d.username || null,
        firstName: d.firstName || null,
        command: cmd,
        detail: d.detail || '',
        shareCode: d.shareCode || null,
        legsCount: Number(d.legsCount || 0),
        combinedOdds: d.combinedOdds ?? null,
        createdAt: tsMs ? new Date(tsMs).toISOString() : null,
      })
    }

    return res.status(200).json({
      success: true,
      persistentReady: true,
      botConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      secretProtected: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
      botLink: 'https://t.me/OddsFactoryBetsBot',
      totalUsers: usersSnap.docs.length,
      active24h,
      totalCommands,
      codesBooked,
      alertSubscribers: subsSnap.size || 0,
      commandCounts,
      topUsers: topUsers.slice(0, 10),
      recentEvents: recentEvents.slice(0, 20),
    })
  } catch (err) {
    console.error('Telegram stats error:', err)
    return res.status(500).json({ success: false, error: err?.message || 'Failed loading bot stats' })
  }
}
