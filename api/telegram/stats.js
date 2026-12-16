/**
 * Odds Factory — Admin-only Telegram Bot Analytics Endpoint
 * Route: GET /api/telegram/stats
 * Requires Firebase ID token for alexiusdubem7@gmail.com.
 */

import { loadAdminApp } from '../_lib/firebase-admin-app.js'
import { getWarmTelemetrySummary } from '../_lib/telegram-client.js'

const ADMIN_EMAIL = 'alexiusdubem7@gmail.com'

export default async function handler(req, res) {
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
    const [{ getAuth }, { getFirestore }] = await Promise.all([
      import('firebase-admin/auth'),
      import('firebase-admin/firestore'),
    ])

    const authHeader = String(req.headers?.authorization || '')
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    if (!idToken) {
      return res.status(401).json({ success: false, error: 'Authentication required' })
    }
    const decoded = await getAuth(app).verifyIdToken(idToken)
    if (decoded.email?.toLowerCase().trim() !== ADMIN_EMAIL) {
      return res.status(403).json({ success: false, error: 'Admin access required' })
    }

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
