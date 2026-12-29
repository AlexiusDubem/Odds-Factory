/**
 * Persistent Bot Sessions & Booking Caches backed by Cloud Firestore with TTL expiry.
 *
 * Ensures multi-step bot flows (WhatsApp Cloud, Telegram) and inline booking cache buttons
 * survive Vercel serverless cold starts and multi-instance routing.
 * Falls back gracefully to an in-memory Map when FIREBASE_SERVICE_ACCOUNT is not configured locally.
 */

import { loadAdminApp } from './firebase-admin-app.js'

export const BOT_SESSIONS_COLLECTION = 'bot_sessions'
export const BOT_BOOKING_CACHE_COLLECTION = 'bot_booking_cache'

const DEFAULT_SESSION_TTL_MS = 20 * 60 * 1000
const DEFAULT_BOOK_CACHE_TTL_MS = 15 * 60 * 1000

const warmSessions = new Map()
const warmBookCache = new Map()

let testDbOverride = null

export function setBotStateFirestoreForTests(mockDb = null) {
  testDbOverride = mockDb
}

export function clearWarmBotStateCacheForTests() {
  warmSessions.clear()
  warmBookCache.clear()
}

async function getDb() {
  if (testDbOverride) return testDbOverride
  try {
    const app = await loadAdminApp()
    const { getFirestore } = await import('firebase-admin/firestore')
    return getFirestore(app)
  } catch (err) {
    if (err?.code !== 'MISSING_SERVICE_ACCOUNT') {
      console.warn('[BotStateStore] Firestore unavailable, using warm memory fallback:', err?.message || err)
    }
    return null
  }
}

function docKey(channel, userId) {
  const safeChannel = String(channel || 'bot').replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeUser = String(userId || 'anon').replace(/[^a-zA-Z0-9_@.-]/g, '_')
  return `${safeChannel}_${safeUser}`
}

function isExpired(record, nowMs = Date.now()) {
  if (!record) return true
  const expMs = typeof record.expiresAtMs === 'number'
    ? record.expiresAtMs
    : record.expiresAt?.toMillis
      ? record.expiresAt.toMillis()
      : record.expiresAt instanceof Date
        ? record.expiresAt.getTime()
        : 0
  return !expMs || nowMs > expMs
}

export async function getBotSession(channel, userId, { nowMs = Date.now() } = {}) {
  const key = docKey(channel, userId)
  const warm = warmSessions.get(key)
  if (warm) {
    if (!isExpired(warm, nowMs)) return warm.data
    warmSessions.delete(key)
  }

  const db = await getDb()
  if (!db) return null

  try {
    const snap = await db.collection(BOT_SESSIONS_COLLECTION).doc(key).get()
    if (!snap.exists) return null
    const raw = snap.data()
    if (isExpired(raw, nowMs)) {
      db.collection(BOT_SESSIONS_COLLECTION).doc(key).delete().catch(() => {})
      return null
    }
    const data = raw?.data || null
    if (data) {
      warmSessions.set(key, { data, expiresAtMs: raw.expiresAtMs })
    }
    return data
  } catch (err) {
    console.warn('[BotStateStore] getBotSession read error:', err?.message || err)
    return null
  }
}

export async function saveBotSession(channel, userId, data, { ttlMs = DEFAULT_SESSION_TTL_MS, nowMs = Date.now() } = {}) {
  const key = docKey(channel, userId)
  const expiresAtMs = nowMs + ttlMs
  warmSessions.set(key, { data, expiresAtMs })

  const db = await getDb()
  if (!db) return data

  try {
    await db.collection(BOT_SESSIONS_COLLECTION).doc(key).set({
      channel: String(channel),
      userId: String(userId),
      data,
      updatedAtMs: nowMs,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs),
    })
  } catch (err) {
    console.warn('[BotStateStore] saveBotSession write error:', err?.message || err)
  }
  return data
}

export async function deleteBotSession(channel, userId) {
  const key = docKey(channel, userId)
  warmSessions.delete(key)
  const db = await getDb()
  if (!db) return
  try {
    await db.collection(BOT_SESSIONS_COLLECTION).doc(key).delete()
  } catch {}
}

export async function saveBookingCache(selections = [], { ttlMs = DEFAULT_BOOK_CACHE_TTL_MS, nowMs = Date.now(), cacheId = null } = {}) {
  const id = cacheId || `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`
  const expiresAtMs = nowMs + ttlMs

  // Prune expired warm entries
  for (const [k, v] of warmBookCache.entries()) {
    if (isExpired(v, nowMs)) warmBookCache.delete(k)
  }
  warmBookCache.set(id, { selections, expiresAtMs })

  const db = await getDb()
  if (db) {
    try {
      await db.collection(BOT_BOOKING_CACHE_COLLECTION).doc(id).set({
        id,
        selections,
        createdAtMs: nowMs,
        expiresAtMs,
        expiresAt: new Date(expiresAtMs),
      })
    } catch (err) {
      console.warn('[BotStateStore] saveBookingCache write error:', err?.message || err)
    }
  }
  return id
}

export async function loadBookingCache(id = '', { nowMs = Date.now() } = {}) {
  const key = String(id || '').trim()
  if (!key) return null

  const warm = warmBookCache.get(key)
  if (warm) {
    if (!isExpired(warm, nowMs)) return warm.selections
    warmBookCache.delete(key)
  }

  const db = await getDb()
  if (!db) return null

  try {
    const snap = await db.collection(BOT_BOOKING_CACHE_COLLECTION).doc(key).get()
    if (!snap.exists) return null
    const raw = snap.data()
    if (isExpired(raw, nowMs)) {
      db.collection(BOT_BOOKING_CACHE_COLLECTION).doc(key).delete().catch(() => {})
      return null
    }
    const selections = Array.isArray(raw?.selections) ? raw.selections : null
    if (selections) {
      warmBookCache.set(key, { selections, expiresAtMs: raw.expiresAtMs })
    }
    return selections
  } catch (err) {
    console.warn('[BotStateStore] loadBookingCache read error:', err?.message || err)
    return null
  }
}
