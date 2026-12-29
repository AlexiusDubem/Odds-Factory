import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPredictionKey,
  drainPendingSettlements,
  logPicksToLedger,
  logPreKickoffPrediction,
  logPreKickoffPredictionsBatch,
  settlePrediction,
  summarizeLedgerPerformance,
} from '../prediction-ledger.js'
import { computeDixonColesProbs, scoreSportyOutcomeWithOpta } from '../opta-engine.js'

function createInMemoryStore() {
  const predictions = new Map()
  const settlements = new Map()
  return {
    predictions,
    settlements,
    async createPredictionIfAbsent(key, record) {
      if (predictions.has(key)) {
        return { created: false, duplicate: true }
      }
      predictions.set(key, structuredClone(record))
      return { created: true, duplicate: false }
    },
    async getPrediction(key) {
      const p = predictions.get(key)
      return p ? structuredClone(p) : null
    },
    async saveSettlement(key, settlementRecord) {
      settlements.set(key, structuredClone(settlementRecord))
      return settlementRecord
    },
    async getSettlement(key) {
      const s = settlements.get(key)
      return s ? structuredClone(s) : null
    },
    async listDuePredictionsPage({ cutoffMs, pageSize = 50, cursor = null }) {
      const sorted = [...predictions.values()]
        .filter((p) => p.kickoffMs <= cutoffMs)
        .sort((a, b) => a.kickoffMs - b.kickoffMs || a.predictionKey.localeCompare(b.predictionKey))

      let startIdx = 0
      if (cursor !== null && cursor !== undefined) {
        startIdx = Number(cursor)
      }
      const items = sorted.slice(startIdx, startIdx + pageSize).map((p) => structuredClone(p))
      const nextCursor = startIdx + pageSize < sorted.length ? startIdx + pageSize : null
      return { items, nextCursor }
    },
  }
}

const KICKOFF_MS = Date.parse('2026-12-30T15:00:00Z')
const BEFORE_KO_MS = Date.parse('2026-12-30T14:00:00Z')
const AFTER_KO_MS = Date.parse('2026-12-30T15:00:01Z')

test('stores rawModelProbability, finalProbability, and marketProbability separately; unrated never labeled ofi-v1', async () => {
  const store = createInMemoryStore()

  // 1) OFI-rated pick
  const rated = await logPreKickoffPrediction(
    {
      fixtureId: 'sr:match:1001',
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      league: 'England · Premier League',
      market: '1X2',
      selection: 'Arsenal Straight Win',
      rawModelProbability: 0.61,
      finalProbability: 0.56,
      marketProbability: 0.526316,
      price: 1.9,
      modelVersion: 'ofi-v1.202612070221',
      kickoffAt: KICKOFF_MS,
    },
    { store, nowMs: BEFORE_KO_MS }
  )
  assert.equal(rated.ok, true)
  const savedRated = store.predictions.get(rated.key)
  assert.equal(savedRated.rawModelProbability, 0.61)
  assert.equal(savedRated.finalProbability, 0.56)
  assert.equal(savedRated.marketProbability, 0.526316)
  assert.equal(savedRated.modelVersion, 'ofi-v1.202612070221')

  // 2) Unrated pick (OFI did not rate it -> rawModelProbability is null, must NOT be labeled ofi-v1)
  const unrated = await logPreKickoffPrediction(
    {
      fixtureId: 'sr:match:1001',
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      league: 'England · Premier League',
      market: 'Corners - Over/Under',
      selection: 'Corners Over 8.5',
      rawModelProbability: null,
      finalProbability: 0.54,
      marketProbability: 0.555556,
      price: 1.8,
      modelVersion: 'ofi-v1', // caller attempted to label as ofi-v1 -> must be normalized to 'unrated'
      kickoffAt: KICKOFF_MS,
    },
    { store, nowMs: BEFORE_KO_MS }
  )
  assert.equal(unrated.ok, true)
  const savedUnrated = store.predictions.get(unrated.key)
  assert.equal(savedUnrated.rawModelProbability, null)
  assert.equal(savedUnrated.finalProbability, 0.54)
  assert.equal(savedUnrated.marketProbability, 0.555556)
  assert.equal(savedUnrated.modelVersion, 'unrated')
})

test('rejects predictions at/after kickoff, never overwrites originals, and logs rejected/failure counts', async () => {
  const store = createInMemoryStore()
  const warnings = []
  const mockLogger = { warn: (...args) => warnings.push(args) }

  // First log before kickoff
  const first = await logPreKickoffPrediction(
    {
      fixtureId: 'sr:match:1003',
      homeTeam: 'Real Madrid',
      awayTeam: 'Sevilla',
      market: '1X2',
      selection: 'Real Madrid Straight Win',
      rawModelProbability: 0.68,
      finalProbability: 0.67,
      price: 1.5,
      modelVersion: 'ofi-v1',
      kickoffAt: KICKOFF_MS,
    },
    { store, nowMs: BEFORE_KO_MS }
  )
  assert.equal(first.created, true)

  // Batch with: 1 duplicate (different price -> must NOT overwrite), 1 after-kickoff, 1 missing kickoff
  const batchRes = await logPreKickoffPredictionsBatch(
    [
      {
        fixtureId: 'sr:match:1003',
        homeTeam: 'Real Madrid',
        awayTeam: 'Sevilla',
        market: '1X2',
        selection: 'Real Madrid Straight Win',
        rawModelProbability: 0.75,
        finalProbability: 0.73,
        price: 1.35,
        modelVersion: 'ofi-v1',
        kickoffAt: KICKOFF_MS,
        source: 'cached-test',
      },
      {
        fixtureId: 'sr:match:1004',
        homeTeam: 'Liverpool',
        awayTeam: 'Everton',
        market: '1X2',
        selection: 'Liverpool Straight Win',
        rawModelProbability: 0.65,
        finalProbability: 0.64,
        price: 1.55,
        modelVersion: 'ofi-v1',
        kickoffAt: BEFORE_KO_MS - 1000, // already kicked off!
        source: 'cached-test',
      },
      {
        fixtureId: 'sr:match:1005',
        homeTeam: 'Milan',
        awayTeam: 'Roma',
        market: '1X2',
        selection: 'Milan Straight Win',
        rawModelProbability: 0.55,
        finalProbability: 0.54,
        price: 1.9,
        modelVersion: 'ofi-v1',
        // missing kickoffAt
        source: 'cached-test',
      },
    ],
    { store, nowMs: BEFORE_KO_MS, logger: mockLogger }
  )

  assert.equal(batchRes.created, 0)
  assert.equal(batchRes.duplicates, 1)
  assert.equal(batchRes.rejected, 2)
  assert.equal(batchRes.rejectedByCode.AFTER_KICKOFF, 1)
  assert.equal(batchRes.rejectedByCode.MISSING_KICKOFF, 1)
  assert.equal(warnings.length, 1)

  // Original record untouched
  const orig = store.predictions.get(first.key)
  assert.equal(orig.price, 1.5)
  assert.equal(orig.rawModelProbability, 0.68)
})

test('batched settlement drain settles newer matches even when older matches stay pending', async () => {
  const store = createInMemoryStore()
  const baseKo = Date.parse('2026-12-28T12:00:00Z')
  const logTime = baseKo - 3600 * 1000

  // Create 5 matches: first 2 will stay pending forever, next 3 finished (won, draw_refund, postponed)
  for (let i = 0; i < 5; i++) {
    await logPreKickoffPrediction(
      {
        fixtureId: `f-${i}`,
        homeTeam: `Home${i}`,
        awayTeam: `Away${i}`,
        market: i === 3 ? 'Draw No Bet' : '1X2',
        selection: i === 3 ? `Home${i} (DNB)` : `Home${i} Straight Win`,
        rawModelProbability: 0.65,
        finalProbability: 0.62,
        price: 1.8,
        modelVersion: 'ofi-v1',
        kickoffAt: baseKo + i * 600_000,
      },
      { store, nowMs: logTime }
    )
  }

  const nowAfter = baseKo + 5 * 3600 * 1000 // 5 hours after kickoff
  const drain1 = await drainPendingSettlements({
    store,
    nowMs: nowAfter,
    batchSize: 2, // force 3 paginated batches so pending items in page 1 must NOT block pages 2 & 3!
    maxBatches: 5,
    resolveBatch: async (preds) => {
      const m = new Map()
      for (const p of preds) {
        if (p.fixtureId === 'f-0' || p.fixtureId === 'f-1') {
          m.set(p.predictionKey, null) // pending!
        } else if (p.fixtureId === 'f-2') {
          m.set(p.predictionKey, { isFinished: true, homeScore: 2, awayScore: 0, detail: 'FT' })
        } else if (p.fixtureId === 'f-3') {
          m.set(p.predictionKey, { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' })
        } else if (p.fixtureId === 'f-4') {
          m.set(p.predictionKey, { isFinished: false, isPostponed: true, detail: 'Postponed' })
        }
      }
      return m
    },
  })

  assert.equal(drain1.batchesScanned, 3)
  assert.equal(drain1.pendingCount, 2)
  assert.equal(drain1.settledCount, 3)

  const k2 = buildPredictionKey({ fixtureId: 'f-2', market: '1X2', selection: 'Home2 Straight Win', modelVersion: 'ofi-v1' })
  const k3 = buildPredictionKey({ fixtureId: 'f-3', market: 'Draw No Bet', selection: 'Home3 (DNB)', modelVersion: 'ofi-v1' })
  const k4 = buildPredictionKey({ fixtureId: 'f-4', market: '1X2', selection: 'Home4 Straight Win', modelVersion: 'ofi-v1' })
  assert.equal(store.settlements.get(k2).status, 'won')
  assert.equal(store.settlements.get(k3).status, 'draw_refund')
  assert.equal(store.settlements.get(k4).status, 'postponed')

  // Immediate second run within cooldown skips already-finalized AND recently-checked pending items
  const drain2 = await drainPendingSettlements({
    store,
    nowMs: nowAfter + 60_000,
    batchSize: 2,
    maxBatches: 5,
    resolveBatch: async () => {
      throw new Error('resolveBatch should not be called when all items are final or in cooldown')
    },
  })
  assert.equal(drain2.skippedFinalCount, 3)
  assert.equal(drain2.skippedCooldownCount, 2)

  // After >72h, still-pending matches are parked as stale_pending
  const drainStale = await drainPendingSettlements({
    store,
    nowMs: baseKo + 80 * 3600 * 1000,
    batchSize: 5,
    maxBatches: 2,
    resolveBatch: async () => new Map(),
  })
  assert.equal(drainStale.staleMarkedCount, 2)

  const summary = summarizeLedgerPerformance(
    [...store.predictions.values()],
    [...store.settlements.values()]
  )
  assert.equal(summary.wonCount, 1)
  assert.equal(summary.drawRefundCount, 1)
  assert.equal(summary.postponedCount, 1)
  assert.equal(summary.pendingCount, 2) // stale_pending excluded from graded metrics
  assert.equal(summary.hitRate, 1)
})

test('integration: today-sure-picks output (OFI-rated 1X2 + unrated Corners) maps and stores cleanly without duplicates across surfaces', async () => {
  const store = createInMemoryStore()
  const dc = computeDixonColesProbs(1.85, 0.95)

  const optaProfile = {
    source: 'OPTA_FOTMOB_LIVE',
    homeRank: 2,
    awayRank: 11,
    homeXgPerGame: 1.9,
    awayXgPerGame: 1.0,
    homeXgaPerGame: 0.9,
    awayXgaPerGame: 1.5,
    projectedTotalXg: 2.8,
    projectedCorners: 10.2,
    hasRealCornerStats: true,
    homeCornersPerGame: 5.8,
    awayCornersPerGame: 4.4,
    homeFormStr: 'W-W-D-W-W',
    awayFormStr: 'L-D-L-W-L',
    ofiProfile: {
      version: 'ofi-v1.202612070221',
      homeElo: 1740,
      awayElo: 1520,
      knownHome: true,
      knownAway: true,
      probs: {
        homeWin: 0.62,
        draw: 0.22,
        awayWin: 0.16,
        dc1X: 0.84,
        dcX2: 0.38,
        dc12: 0.78,
        over15: 0.78,
        over25: 0.54,
        bttsYes: 0.49,
      },
    },
    flags: { homeOverperf: false, awayOverperf: false, lowScoringGrind: false },
    probs: { ...dc, cornersOver8_5: 0.67 },
  }

  // Score an OFI-rated 1X2 pick AND an unrated Corners pick using the real `scoreSportyOutcomeWithOpta`
  const scored1x2 = scoreSportyOutcomeWithOpta(
    '1',
    '1X2',
    '',
    '1',
    'Home',
    1.68,
    optaProfile,
    'Arsenal',
    'Fulham',
    'England · Premier League',
    { minOdds: 1.15, maxOdds: 3.25, requirePositiveOpta: false }
  )
  const scoredCorners = scoreSportyOutcomeWithOpta(
    '166',
    'Corners - Over/Under',
    'total=8.5',
    '12',
    'Over 8.5',
    1.55,
    optaProfile,
    'Arsenal',
    'Fulham',
    'England · Premier League',
    { minOdds: 1.15, maxOdds: 3.25, requirePositiveOpta: false }
  )

  assert.ok(scored1x2, '1X2 pick should be scored')
  assert.ok(scoredCorners, 'Corners pick should be scored')

  // Build exact `today-sure-picks.js` response pick objects
  const picksFromEndpoint = [scored1x2, scoredCorners].map((scored) => ({
    id: `live-sr:match:9999-${scored.marketId}-${scored.outcomeId}`,
    eventId: 'sr:match:9999',
    matchLabel: 'Arsenal vs Fulham',
    homeTeam: 'Arsenal',
    awayTeam: 'Fulham',
    league: 'England · Premier League',
    estimateStartTime: KICKOFF_MS,
    ofiVersion: optaProfile.ofiProfile.version,
    ...scored,
  }))

  // Log from fresh web response
  const rWeb = await logPicksToLedger(picksFromEndpoint, 'today-sure-picks', { store, nowMs: BEFORE_KO_MS })
  assert.equal(rWeb.created, 2)
  assert.equal(rWeb.duplicates, 0)
  assert.equal(rWeb.rejected, 0)

  // Re-log from cached response + Telegram + WhatsApp -> zero duplicates created!
  const rCached = await logPicksToLedger(picksFromEndpoint, 'today-sure-picks-cached', { store, nowMs: BEFORE_KO_MS + 5000 })
  const rTg = await logPicksToLedger(picksFromEndpoint, 'telegram-picks', { store, nowMs: BEFORE_KO_MS + 10000 })
  const rWa = await logPicksToLedger(picksFromEndpoint, 'whatsapp-picks', { store, nowMs: BEFORE_KO_MS + 15000 })
  assert.equal(rCached.created, 0)
  assert.equal(rCached.duplicates, 2)
  assert.equal(rTg.created, 0)
  assert.equal(rWa.created, 0)
  assert.equal(store.predictions.size, 2)

  // Verify stored 1X2 record has rawModelProbability (OFI only = 0.62), finalProbability, marketProbability, and ofi version
  const storedList = [...store.predictions.values()]
  const rec1x2 = storedList.find((r) => r.market === '1X2')
  const recCorners = storedList.find((r) => r.market === 'Corners - Over/Under')

  assert.equal(rec1x2.rawModelProbability, 0.62)
  assert.equal(rec1x2.finalProbability, scored1x2.probability)
  assert.equal(rec1x2.marketProbability, Number((1 / 1.68).toFixed(6)))
  assert.equal(rec1x2.price, 1.68)
  assert.equal(rec1x2.modelVersion, 'ofi-v1.202612070221')

  // Verify stored Corners record has rawModelProbability === null and modelVersion === 'unrated' (NOT ofi-v1!)
  assert.equal(recCorners.rawModelProbability, null)
  assert.equal(recCorners.finalProbability, scoredCorners.probability)
  assert.equal(recCorners.marketProbability, Number((1 / 1.55).toFixed(6)))
  assert.equal(recCorners.price, 1.55)
  assert.equal(recCorners.modelVersion, 'unrated')
})
