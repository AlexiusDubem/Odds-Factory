import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT_BOOKING_CACHE_COLLECTION,
  BOT_SESSIONS_COLLECTION,
  clearWarmBotStateCacheForTests,
  deleteBotSession,
  getBotSession,
  loadBookingCache,
  saveBookingCache,
  saveBotSession,
  setBotStateFirestoreForTests,
} from '../bot-state-store.js'

function createMockFirestore() {
  const store = new Map()
  return {
    store,
    collection(colName) {
      return {
        doc(id) {
          const fullKey = `${colName}/${id}`
          return {
            async get() {
              const val = store.get(fullKey)
              return {
                exists: val !== undefined,
                data: () => val,
              }
            },
            async set(data) {
              store.set(fullKey, data)
            },
            async delete() {
              store.delete(fullKey)
            },
          }
        },
      }
    },
  }
}

test('bot sessions persist in Firestore across serverless cold starts and expire after TTL', async () => {
  const mockDb = createMockFirestore()
  setBotStateFirestoreForTests(mockDb)
  clearWarmBotStateCacheForTests()

  try {
    const t0 = 1_700_000_000_000
    await saveBotSession(
      'wa_cloud',
      '2348011112222',
      { step: 'awaiting_audit_code', failCount: 1, lastPicks: [{ eventId: 'sr:match:1' }] },
      { ttlMs: 60_000, nowMs: t0 }
    )

    // Verify written to Firestore with expiresAt Date
    const storedDoc = mockDb.store.get(`${BOT_SESSIONS_COLLECTION}/wa_cloud_2348011112222`)
    assert.ok(storedDoc)
    assert.ok(storedDoc.expiresAt instanceof Date)
    assert.equal(storedDoc.expiresAtMs, t0 + 60_000)

    // Simulate Vercel cold start / routing to a different instance (wipe warm memory cache)
    clearWarmBotStateCacheForTests()

    const restored = await getBotSession('wa_cloud', '2348011112222', { nowMs: t0 + 30_000 })
    assert.deepEqual(restored, {
      step: 'awaiting_audit_code',
      failCount: 1,
      lastPicks: [{ eventId: 'sr:match:1' }],
    })

    // After TTL expiry, session returns null and is removed from Firestore
    clearWarmBotStateCacheForTests()
    const expired = await getBotSession('wa_cloud', '2348011112222', { nowMs: t0 + 61_000 })
    assert.equal(expired, null)
    assert.equal(mockDb.store.has(`${BOT_SESSIONS_COLLECTION}/wa_cloud_2348011112222`), false)

    // Delete works cleanly
    await saveBotSession('telegram', '999', { step: 'awaiting_rollover_odds' }, { ttlMs: 60_000, nowMs: t0 })
    await deleteBotSession('telegram', '999')
    assert.equal(await getBotSession('telegram', '999', { nowMs: t0 + 1000 }), null)
  } finally {
    setBotStateFirestoreForTests(null)
    clearWarmBotStateCacheForTests()
  }
})

test('booking cache persists in Firestore across cold starts and expires after TTL', async () => {
  const mockDb = createMockFirestore()
  setBotStateFirestoreForTests(mockDb)
  clearWarmBotStateCacheForTests()

  try {
    const t0 = 1_700_000_000_000
    const selections = [
      { eventId: 'sr:match:10', marketId: '18', outcomeId: '12', specifier: 'total=1.5' },
      { eventId: 'sr:match:11', marketId: '1', outcomeId: '1' },
    ]
    const cacheId = await saveBookingCache(selections, { ttlMs: 120_000, nowMs: t0, cacheId: 'abc123' })
    assert.equal(cacheId, 'abc123')
    assert.ok(mockDb.store.has(`${BOT_BOOKING_CACHE_COLLECTION}/abc123`))

    // Simulate cold start
    clearWarmBotStateCacheForTests()
    const loaded = await loadBookingCache('abc123', { nowMs: t0 + 60_000 })
    assert.deepEqual(loaded, selections)

    // After TTL expiry, returns null and cleans up
    clearWarmBotStateCacheForTests()
    const expired = await loadBookingCache('abc123', { nowMs: t0 + 121_000 })
    assert.equal(expired, null)
    assert.equal(mockDb.store.has(`${BOT_BOOKING_CACHE_COLLECTION}/abc123`), false)
  } finally {
    setBotStateFirestoreForTests(null)
    clearWarmBotStateCacheForTests()
  }
})
