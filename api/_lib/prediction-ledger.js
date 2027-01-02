/**
 * Odds Factory — Immutable Pre-Kickoff Prediction Ledger & Separate Settlement Store
 *
 * Guarantees:
 * 1. Every prediction is logged BEFORE kickoff with fixture, market, selection,
 *    rawModelProbability (OFI only; null if unrated), finalProbability (shown to user),
 *    marketProbability, price, modelVersion (never `ofi-*` when OFI did not rate it),
 *    kickoffAt, and loggedAt.
 * 2. Anything logged at or after kickoff is rejected.
 * 3. Strictly one immutable record per (fixtureId, market, selection, modelVersion):
 *    uses Firestore `docRef.create()` so original predictions are NEVER overwritten.
 * 4. Settlements are stored separately (`ofi_prediction_settlements`) so the original
 *    pre-kickoff prediction & price remain untouched, handling won, lost, void,
 *    postponed, and draw_refund cleanly.
 * 5. Backlog settlement drains in cursor-paginated batches with cooldown backoff so
 *    pending matches can never block newer ones.
 * 6. Persisted in Cloud Firestore (survives Vercel serverless redeploys).
 */

import crypto from 'node:crypto'
import { loadAdminApp } from './firebase-admin-app.js'
import { evaluateLegAgainstResult } from './rollover-settlement.js'

export const PREDICTIONS_COLLECTION = 'ofi_predictions'
export const SETTLEMENTS_COLLECTION = 'ofi_prediction_settlements'

const FINAL_SETTLEMENT_STATUSES = new Set([
  'won',
  'lost',
  'half_won',
  'half_lost',
  'void',
  'postponed',
  'draw_refund',
  'stale_pending',
])

const OFI_VERSION_RE = /^ofi(?:-|$)/i

function normPart(value = '') {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
}

function parseTimestampMs(raw) {
  if (raw == null || raw === '') return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (raw instanceof Date) {
    const ms = raw.getTime()
    return Number.isNaN(ms) ? null : ms
  }
  if (typeof raw === 'object' && typeof raw.toMillis === 'function') {
    const ms = raw.toMillis()
    return Number.isFinite(ms) ? ms : null
  }
  const parsed = Date.parse(String(raw))
  return Number.isNaN(parsed) ? null : parsed
}

function parseOptionalProb(raw, fieldName) {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: null }
  }
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0 || num >= 1) {
    return { ok: false, error: `${fieldName} must be null or in (0, 1).` }
  }
  return { ok: true, value: Number(num.toFixed(6)) }
}

/**
 * Deterministic document key: one record per (fixture, market, selection, modelVersion).
 */
export function buildPredictionKey({
  fixtureId,
  market,
  selection,
  modelVersion,
} = {}) {
  const canonical = [
    normPart(fixtureId),
    normPart(market),
    normPart(selection),
    normPart(modelVersion),
  ].join('||')
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32)
  const safeFixture = normPart(fixtureId).replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'fix'
  return `${safeFixture}_${digest}`
}

/**
 * Validates and builds an immutable pre-kickoff prediction record.
 * - Keeps rawModelProbability (OFI only), finalProbability (shown to user),
 *   and marketProbability strictly separate.
 * - If OFI did not rate it (rawModelProbability === null), modelVersion is NEVER
 *   labeled `ofi-*` (normalized to `'unrated'` unless another non-OFI tag is given).
 * - Rejects missing kickoff or any attempt to log at/after kickoff.
 */
export function validateAndBuildPredictionRecord(input = {}, nowMs = Date.now()) {
  const fixtureId = String(input.fixtureId || input.eventId || '').trim()
  const market = String(input.market || input.marketName || '').trim()
  const selection = String(input.selection || input.outcomeDesc || '').trim()

  if (!fixtureId) return { ok: false, code: 'MISSING_FIXTURE', error: 'fixtureId is required.' }
  if (!market) return { ok: false, code: 'MISSING_MARKET', error: 'market is required.' }
  if (!selection) return { ok: false, code: 'MISSING_SELECTION', error: 'selection is required.' }

  const price = Number(input.price ?? input.odds)
  if (!Number.isFinite(price) || price <= 1.0) {
    return { ok: false, code: 'INVALID_PRICE', error: 'price (decimal odds) must be > 1.0.' }
  }

  const rawModelParsed = parseOptionalProb(input.rawModelProbability, 'rawModelProbability')
  if (!rawModelParsed.ok) {
    return { ok: false, code: 'INVALID_RAW_MODEL_PROB', error: rawModelParsed.error }
  }
  const rawModelProbability = rawModelParsed.value

  const finalProbParsed = parseOptionalProb(input.finalProbability, 'finalProbability')
  if (!finalProbParsed.ok) {
    return { ok: false, code: 'INVALID_FINAL_PROB', error: finalProbParsed.error }
  }
  const finalProbability = finalProbParsed.value

  const marketProbRaw = input.marketProbability ?? (1 / price)
  const marketProbParsed = parseOptionalProb(marketProbRaw, 'marketProbability')
  if (!marketProbParsed.ok || marketProbParsed.value === null) {
    return { ok: false, code: 'INVALID_MARKET_PROB', error: 'marketProbability must be in (0, 1).' }
  }
  const marketProbability = marketProbParsed.value

  let modelVersion = String(input.modelVersion || input.ofiVersion || '').trim()
  if (rawModelProbability === null) {
    // OFI did not rate this pick — NEVER label it as `ofi-v1` or any `ofi-*` version
    if (!modelVersion || OFI_VERSION_RE.test(modelVersion)) {
      modelVersion = 'unrated'
    }
  } else if (!modelVersion) {
    return {
      ok: false,
      code: 'MISSING_MODEL_VERSION',
      error: 'modelVersion is required when rawModelProbability is provided.',
    }
  }

  const kickoffMs = parseTimestampMs(input.kickoffAt ?? input.estimateStartTime ?? input.kickoffMs)
  if (!kickoffMs) {
    return { ok: false, code: 'MISSING_KICKOFF', error: 'kickoffAt timestamp is required.' }
  }

  const loggedAtMs = Number(nowMs)
  if (!Number.isFinite(loggedAtMs)) {
    return { ok: false, code: 'INVALID_LOG_TIME', error: 'Invalid logging timestamp.' }
  }

  if (loggedAtMs >= kickoffMs) {
    return {
      ok: false,
      code: 'AFTER_KICKOFF',
      error: `Prediction rejected: loggedAt (${new Date(loggedAtMs).toISOString()}) is at or after kickoff (${new Date(kickoffMs).toISOString()}).`,
    }
  }

  const key = buildPredictionKey({ fixtureId, market, selection, modelVersion })
  const sport = String(input.sport || 'football').trim().toLowerCase() || 'football'
  const marketFamily = input.marketFamily != null ? String(input.marketFamily).trim().toLowerCase() || null : null
  const oddsBucket = price < 1.30 ? '1.10-1.30' : price < 1.55 ? '1.30-1.55' : price < 1.90 ? '1.55-1.90' : price < 2.50 ? '1.90-2.50' : '2.50+'
  const record = {
    predictionKey: key,
    fixtureId,
    homeTeam: String(input.homeTeam || '').trim(),
    awayTeam: String(input.awayTeam || '').trim(),
    league: String(input.league || '').trim(),
    sport,
    marketFamily,
    oddsBucket,
    marketId: input.marketId != null ? String(input.marketId).trim() : null,
    outcomeId: input.outcomeId != null ? String(input.outcomeId).trim() : null,
    specifier: input.specifier != null ? String(input.specifier).trim() : '',
    market,
    selection,
    rawModelProbability,
    finalProbability,
    marketProbability,
    price: Number(price.toFixed(4)),
    modelVersion,
    kickoffAt: new Date(kickoffMs).toISOString(),
    kickoffMs,
    loggedAt: new Date(loggedAtMs).toISOString(),
    loggedAtMs,
    source: String(input.source || 'unknown').trim(),
  }

  return { ok: true, key, record }
}

/**
 * Shared mapper from any pick/leg object (web, chat, Telegram, WhatsApp, slips)
 * into prediction ledger input records.
 */
export function buildPredictionInputsFromPicks(picks = [], source = 'today-sure-picks') {
  if (!Array.isArray(picks) || picks.length === 0) return []
  return picks.map((p) => {
    const odds = Number(p?.odds ?? p?.price)
    const rawOfi =
      typeof p?.rawModelProbability === 'number'
        ? p.rawModelProbability
        : typeof p?.optaStats?.rawOfiProb === 'number'
          ? p.optaStats.rawOfiProb
          : null
    const rawShown =
      typeof p?.finalProbability === 'number'
        ? p.finalProbability
        : typeof p?.probability === 'number'
          ? (p.probability > 1 ? p.probability / 100 : p.probability)
          : typeof p?.trueProbability === 'number'
            ? (p.trueProbability > 1 ? p.trueProbability / 100 : p.trueProbability)
            : null
    const marketProb =
      typeof p?.marketProbability === 'number'
        ? p.marketProbability
        : Number.isFinite(odds) && odds > 1
          ? Number((1 / odds).toFixed(6))
          : null

    const ofiVer = rawOfi !== null ? String(p?.ofiVersion || p?.modelVersion || '').trim() : ''

    return {
      fixtureId: p?.eventId || p?.fixtureId || p?.rawSelection?.eventId || '',
      homeTeam: p?.homeTeam || String(p?.matchLabel || '').split(' vs ')[0]?.trim() || '',
      awayTeam: p?.awayTeam || String(p?.matchLabel || '').split(' vs ')[1]?.trim() || '',
      league: p?.league || '',
      sport: p?.sport || 'football',
      marketFamily: p?.marketFamily || null,
      marketId: p?.marketId ?? p?.rawSelection?.marketId ?? null,
      outcomeId: p?.outcomeId ?? p?.rawSelection?.outcomeId ?? null,
      specifier: p?.specifier ?? p?.rawSelection?.specifier ?? '',
      market: p?.marketName || p?.market || '',
      selection: p?.selection || p?.market || '',
      rawModelProbability: rawOfi,
      finalProbability: rawShown,
      marketProbability: marketProb,
      price: odds,
      modelVersion: rawOfi !== null ? (ofiVer || 'ofi-unversioned') : 'unrated',
      kickoffAt: p?.estimateStartTime ?? p?.kickoffAt ?? p?.kickoffMs ?? null,
      source,
    }
  })
}

/**
 * Default persistent Firestore store (survives Vercel redeploys).
 * Uses `docRef.create()` for predictions so originals can NEVER be overwritten.
 */
export async function createFirestorePredictionStore() {
  const app = await loadAdminApp()
  const { getFirestore } = await import('firebase-admin/firestore')
  const db = getFirestore(app)

  return {
    async createPredictionIfAbsent(key, record) {
      const ref = db.collection(PREDICTIONS_COLLECTION).doc(key)
      try {
        await ref.create(record)
        return { created: true, duplicate: false }
      } catch (err) {
        const msg = String(err?.message || '')
        if (err?.code === 6 || /ALREADY_EXISTS/i.test(msg)) {
          return { created: false, duplicate: true }
        }
        throw err
      }
    },

    async getPrediction(key) {
      const snap = await db.collection(PREDICTIONS_COLLECTION).doc(key).get()
      return snap.exists ? snap.data() : null
    },

    async saveSettlement(key, settlementRecord) {
      const ref = db.collection(SETTLEMENTS_COLLECTION).doc(key)
      await ref.set(settlementRecord, { merge: false })
      return settlementRecord
    },

    async getSettlement(key) {
      const snap = await db.collection(SETTLEMENTS_COLLECTION).doc(key).get()
      return snap.exists ? snap.data() : null
    },

    /**
     * Paginated scan of due predictions (`kickoffMs <= cutoffMs`) ordered oldest-first.
     * Uses Firestore's built-in single-field index on `kickoffMs` (no composite index needed).
     */
    async listDuePredictionsPage({ cutoffMs, pageSize = 50, cursor = null }) {
      let q = db
        .collection(PREDICTIONS_COLLECTION)
        .where('kickoffMs', '<=', cutoffMs)
        .orderBy('kickoffMs', 'asc')
        .limit(pageSize)

      if (cursor) {
        q = q.startAfter(cursor)
      }

      const snap = await q.get()
      const items = snap.docs.map((d) => d.data())
      const nextCursor = snap.docs.length === pageSize ? snap.docs[snap.docs.length - 1] : null
      return { items, nextCursor }
    },
  }
}

/**
 * Log a single pre-kickoff prediction. Rejects after kickoff; never overwrites.
 */
export async function logPreKickoffPrediction(input, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  const validated = validateAndBuildPredictionRecord(input, nowMs)
  if (!validated.ok) {
    return validated
  }

  const store = options.store || (await createFirestorePredictionStore())
  const res = await store.createPredictionIfAbsent(validated.key, validated.record)
  return {
    ok: true,
    key: validated.key,
    created: Boolean(res?.created),
    duplicate: Boolean(res?.duplicate),
    record: validated.record,
  }
}

/**
 * Log a batch of pre-kickoff predictions with bounded concurrency, awaiting completion
 * and logging failures & rejected counts clearly.
 */
export async function logPreKickoffPredictionsBatch(inputs = [], options = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return { created: 0, duplicates: 0, rejected: 0, rejectedByCode: {}, errors: [] }
  }

  const nowMs = options.nowMs ?? Date.now()
  const concurrency = Math.max(1, Math.min(25, Number(options.concurrency) || 15))
  const logger = options.logger ?? console

  let store = options.store
  if (!store) {
    try {
      store = await createFirestorePredictionStore()
    } catch (err) {
      const msg = err?.message || 'Firestore Admin not configured'
      logger?.warn?.('[PredictionLedger] Skipped batch write:', msg)
      return {
        created: 0,
        duplicates: 0,
        rejected: 0,
        rejectedByCode: {},
        skipped: true,
        errors: [msg],
      }
    }
  }

  let created = 0
  let duplicates = 0
  let rejected = 0
  const rejectedByCode = {}
  const errors = []

  // Deduplicate within the same batch by deterministic key before hitting storage
  const validItems = []
  const seenKeys = new Set()
  for (const item of inputs) {
    const validated = validateAndBuildPredictionRecord(item, nowMs)
    if (!validated.ok) {
      rejected++
      rejectedByCode[validated.code] = (rejectedByCode[validated.code] || 0) + 1
      continue
    }
    if (seenKeys.has(validated.key)) {
      duplicates++
      continue
    }
    seenKeys.add(validated.key)
    validItems.push(validated)
  }

  for (let i = 0; i < validItems.length; i += concurrency) {
    const chunk = validItems.slice(i, i + concurrency)
    const results = await Promise.allSettled(
      chunk.map((v) => store.createPredictionIfAbsent(v.key, v.record))
    )
    for (const r of results) {
      if (r.status === 'fulfilled') {
        if (r.value?.created) created++
        else if (r.value?.duplicate) duplicates++
      } else {
        errors.push(r.reason?.message || String(r.reason))
      }
    }
  }

  if (rejected > 0 || errors.length > 0) {
    logger?.warn?.('[PredictionLedger] Batch summary:', {
      source: inputs[0]?.source || 'unknown',
      created,
      duplicates,
      rejected,
      rejectedByCode,
      errorCount: errors.length,
      sampleError: errors[0] || null,
    })
  }

  return { created, duplicates, rejected, rejectedByCode, errors }
}

/**
 * Convenience entry point for all surfaces (web, chat, Telegram, WhatsApp, slips).
 * Awaits the write (bounded by timeoutMs) so serverless functions don't drop writes,
 * and logs failures & rejected counts.
 */
export async function logPicksToLedger(picks = [], source = 'unknown', options = {}) {
  const inputs = buildPredictionInputsFromPicks(picks, source)
  if (inputs.length === 0) {
    return { created: 0, duplicates: 0, rejected: 0, rejectedByCode: {}, errors: [] }
  }
  const timeoutMs = Number(options.timeoutMs) || 3500
  const logger = options.logger ?? console

  const run = logPreKickoffPredictionsBatch(inputs, options)
  if (!options.store && timeoutMs > 0) {
    let timedOut = false
    const result = await Promise.race([
      run,
      new Promise((resolve) =>
        setTimeout(() => {
          timedOut = true
          resolve({
            created: 0,
            duplicates: 0,
            rejected: 0,
            rejectedByCode: {},
            timedOut: true,
            errors: [`Ledger write timed out after ${timeoutMs}ms`],
          })
        }, timeoutMs)
      ),
    ])
    if (timedOut) {
      logger?.warn?.(`[PredictionLedger] Write timed out after ${timeoutMs}ms for source=${source}`)
    }
    return result
  }
  return await run
}

/**
 * Compute per-prediction settlement metrics (profit, raw model Brier/logLoss, final Brier/logLoss).
 * Void, postponed, and draw_refund settle at 0 profit and are excluded from Brier/logLoss.
 */
export function computeSettlementMetrics(prediction, status) {
  const price = Number(prediction.price)
  const rawProb = prediction.rawModelProbability
  const finalProb = prediction.finalProbability

  if (status === 'void' || status === 'postponed' || status === 'draw_refund') {
    return {
      actualOutcome: null,
      profitUnits: 0,
      brierScore: null,
      logLoss: null,
      finalBrierScore: null,
      finalLogLoss: null,
    }
  }

  if (status === 'half_won') {
    return {
      actualOutcome: null,
      profitUnits: Number(((price - 1) / 2).toFixed(4)),
      brierScore: null,
      logLoss: null,
      finalBrierScore: null,
      finalLogLoss: null,
    }
  }

  if (status === 'half_lost') {
    return {
      actualOutcome: null,
      profitUnits: -0.5,
      brierScore: null,
      logLoss: null,
      finalBrierScore: null,
      finalLogLoss: null,
    }
  }

  if (status !== 'won' && status !== 'lost') {
    return {
      actualOutcome: null,
      profitUnits: null,
      brierScore: null,
      logLoss: null,
      finalBrierScore: null,
      finalLogLoss: null,
    }
  }

  const actualOutcome = status === 'won' ? 1 : 0
  const profitUnits = actualOutcome === 1 ? Number((price - 1).toFixed(4)) : -1

  const scoreProb = (prob) => {
    if (typeof prob !== 'number' || !Number.isFinite(prob) || prob <= 0 || prob >= 1) {
      return { brier: null, ll: null }
    }
    const pClip = Math.max(1e-6, Math.min(1 - 1e-6, prob))
    return {
      brier: Number(Math.pow(pClip - actualOutcome, 2).toFixed(6)),
      ll: Number((-(actualOutcome === 1 ? Math.log(pClip) : Math.log(1 - pClip))).toFixed(6)),
    }
  }

  const rawScores = scoreProb(rawProb)
  const finalScores = scoreProb(finalProb)

  return {
    actualOutcome,
    profitUnits,
    brierScore: rawScores.brier,
    logLoss: rawScores.ll,
    finalBrierScore: finalScores.brier,
    finalLogLoss: finalScores.ll,
  }
}

/**
 * Determine detailed settlement status (`won` | `lost` | `void` | `postponed` | `draw_refund` | `pending`)
 * for a logged prediction against a match result object.
 */
export function resolvePredictionOutcome(prediction, matchResult) {
  if (!matchResult) {
    return { status: 'pending', reason: 'No match result available yet.' }
  }

  const detailStr = String(matchResult.detail || '').toLowerCase()
  if (matchResult.isPostponed || /postpon/.test(detailStr)) {
    return {
      status: 'postponed',
      reason: `${prediction.homeTeam} vs ${prediction.awayTeam} postponed — stake refunded (0 profit).`,
    }
  }

  if (matchResult.isCancelled || /cancel|abandon|void/.test(detailStr)) {
    return {
      status: 'void',
      reason: `${prediction.homeTeam} vs ${prediction.awayTeam} cancelled/voided — stake refunded (0 profit).`,
    }
  }

  const legShape = {
    homeTeam: prediction.homeTeam,
    awayTeam: prediction.awayTeam,
    market: prediction.selection,
    marketName: prediction.market,
    odds: prediction.price,
  }
  const evalRes = evaluateLegAgainstResult(legShape, matchResult)

  const mCombined = `${prediction.market || ''} ${prediction.selection || ''}`.toLowerCase()
  const isDnb = mCombined.includes('draw no bet') || /\bdnb\b/.test(mCombined)
  if (
    evalRes.status === 'void' &&
    isDnb &&
    matchResult.isFinished &&
    matchResult.homeScore != null &&
    matchResult.awayScore != null &&
    matchResult.homeScore === matchResult.awayScore
  ) {
    return {
      status: 'draw_refund',
      reason: evalRes.reason,
    }
  }

  return evalRes
}

/**
 * Settle a logged prediction into the SEPARATE settlements store without mutating
 * the original pre-kickoff prediction record.
 */
export async function settlePrediction(predictionKey, matchResult, options = {}) {
  const store = options.store || (await createFirestorePredictionStore())
  const settledAtMs = options.settledAtMs ?? Date.now()

  const prediction = await store.getPrediction(predictionKey)
  if (!prediction) {
    return { ok: false, code: 'NOT_FOUND', error: `Prediction ${predictionKey} not found.` }
  }

  const outcome = resolvePredictionOutcome(prediction, matchResult)
  const metrics = computeSettlementMetrics(prediction, outcome.status)

  const scoreText =
    matchResult?.homeScore != null && matchResult?.awayScore != null
      ? `${matchResult.homeScore}-${matchResult.awayScore}`
      : matchResult?.detail || outcome.status

  const settlementRecord = {
    predictionKey,
    fixtureId: prediction.fixtureId,
    modelVersion: prediction.modelVersion,
    status: outcome.status,
    reason: outcome.reason,
    homeGoals: matchResult?.homeScore ?? null,
    awayGoals: matchResult?.awayScore ?? null,
    scoreText,
    actualOutcome: metrics.actualOutcome,
    profitUnits: metrics.profitUnits,
    brierScore: metrics.brierScore,
    logLoss: metrics.logLoss,
    finalBrierScore: metrics.finalBrierScore,
    finalLogLoss: metrics.finalLogLoss,
    settledAt: new Date(settledAtMs).toISOString(),
    settledAtMs,
    lastCheckedAtMs: settledAtMs,
  }

  await store.saveSettlement(predictionKey, settlementRecord)
  return { ok: true, settlement: settlementRecord }
}

/**
 * Drain the unsettled prediction backlog safely in cursor-paginated batches.
 * - Paginates through `ofi_predictions` with `startAfter` so pending matches NEVER block newer ones.
 * - Skips predictions already in a final settlement state.
 * - Applies cooldown (`pendingRetryCooldownMs`) before re-checking still-pending matches.
 * - Marks matches still pending after `staleAfterMs` (default 72h post-kickoff) as `stale_pending`
 *   so they stop consuming settlement budget.
 */
export async function drainPendingSettlements({
  store,
  resolveBatch,
  nowMs = Date.now(),
  kickoffGraceMs = 2 * 3600 * 1000,
  batchSize = 50,
  maxBatches = 10,
  pendingRetryCooldownMs = 30 * 60 * 1000,
  staleAfterMs = 72 * 3600 * 1000,
} = {}) {
  const activeStore = store || (await createFirestorePredictionStore())
  const cutoffMs = nowMs - kickoffGraceMs

  let cursor = null
  let batchesScanned = 0
  let totalScanned = 0
  let settledCount = 0
  let pendingCount = 0
  let staleMarkedCount = 0
  let skippedFinalCount = 0
  let skippedCooldownCount = 0

  while (batchesScanned < maxBatches) {
    const page = await activeStore.listDuePredictionsPage({
      cutoffMs,
      pageSize: batchSize,
      cursor,
    })
    const items = page?.items || []
    if (items.length === 0) break

    batchesScanned++
    totalScanned += items.length

    const toCheck = []
    for (const pred of items) {
      const existing = await activeStore.getSettlement(pred.predictionKey)
      if (existing && FINAL_SETTLEMENT_STATUSES.has(existing.status)) {
        skippedFinalCount++
        continue
      }
      if (
        existing &&
        existing.status === 'pending' &&
        typeof existing.lastCheckedAtMs === 'number' &&
        nowMs - existing.lastCheckedAtMs < pendingRetryCooldownMs
      ) {
        skippedCooldownCount++
        continue
      }
      toCheck.push(pred)
    }

    if (toCheck.length > 0) {
      const resolvedMap = await resolveBatch(toCheck)
      for (const pred of toCheck) {
        const matchRes = resolvedMap?.get(pred.predictionKey) || null
        const outcome = resolvePredictionOutcome(pred, matchRes)

        if (outcome.status === 'pending' && nowMs - pred.kickoffMs >= staleAfterMs) {
          await activeStore.saveSettlement(pred.predictionKey, {
            predictionKey: pred.predictionKey,
            fixtureId: pred.fixtureId,
            modelVersion: pred.modelVersion,
            status: 'stale_pending',
            reason: 'Match result unavailable >72h after kickoff; parked so newer matches are not blocked.',
            homeGoals: null,
            awayGoals: null,
            scoreText: 'Unresolved',
            actualOutcome: null,
            profitUnits: null,
            brierScore: null,
            logLoss: null,
            finalBrierScore: null,
            finalLogLoss: null,
            settledAt: new Date(nowMs).toISOString(),
            settledAtMs: nowMs,
            lastCheckedAtMs: nowMs,
          })
          staleMarkedCount++
          continue
        }

        const res = await settlePrediction(pred.predictionKey, matchRes, {
          store: activeStore,
          settledAtMs: nowMs,
        })
        if (res.ok) {
          if (res.settlement.status === 'pending') pendingCount++
          else settledCount++
        }
      }
    }

    cursor = page.nextCursor
    if (!cursor) break
  }

  return {
    batchesScanned,
    totalScanned,
    settledCount,
    pendingCount,
    staleMarkedCount,
    skippedFinalCount,
    skippedCooldownCount,
    hasMore: Boolean(cursor),
  }
}

/**
 * Aggregate accuracy (hit rate, raw OFI Brier/logLoss) and profit (units, ROI) from
 * separate predictions + settlements lists.
 */
export function summarizeLedgerPerformance(predictions = [], settlements = []) {
  const settlementByKey = new Map(settlements.map((s) => [s.predictionKey, s]))

  let wonCount = 0
  let lostCount = 0
  let halfWonCount = 0
  let halfLostCount = 0
  let voidCount = 0
  let postponedCount = 0
  let drawRefundCount = 0
  let pendingCount = 0
  let totalProfitUnits = 0
  let totalStakedUnits = 0
  let brierSum = 0
  let logLossSum = 0
  let scoredCount = 0

  for (const pred of predictions) {
    const st = settlementByKey.get(pred.predictionKey)
    if (!st || st.status === 'pending' || st.status === 'stale_pending') {
      pendingCount++
      continue
    }
    if (st.status === 'won') {
      wonCount++
      totalStakedUnits += 1
      totalProfitUnits += Number(st.profitUnits || 0)
    } else if (st.status === 'lost') {
      lostCount++
      totalStakedUnits += 1
      totalProfitUnits += Number(st.profitUnits || -1)
    } else if (st.status === 'half_won') {
      halfWonCount++
      totalStakedUnits += 1
      totalProfitUnits += Number(st.profitUnits || 0)
    } else if (st.status === 'half_lost') {
      halfLostCount++
      totalStakedUnits += 1
      totalProfitUnits += Number(st.profitUnits ?? -0.5)
    } else if (st.status === 'void') {
      voidCount++
    } else if (st.status === 'postponed') {
      postponedCount++
    } else if (st.status === 'draw_refund') {
      drawRefundCount++
    }

    if ((st.status === 'won' || st.status === 'lost') && typeof st.brierScore === 'number' && typeof st.logLoss === 'number') {
      brierSum += st.brierScore
      logLossSum += st.logLoss
      scoredCount++
    }
  }

  const gradedCount = wonCount + lostCount + halfWonCount + halfLostCount
  return {
    totalLogged: predictions.length,
    gradedCount,
    wonCount,
    lostCount,
    halfWonCount,
    halfLostCount,
    voidCount,
    postponedCount,
    drawRefundCount,
    pendingCount,
    hitRate: wonCount + lostCount > 0 ? Number((wonCount / (wonCount + lostCount)).toFixed(4)) : null,
    totalStakedUnits,
    totalProfitUnits: Number(totalProfitUnits.toFixed(4)),
    roi: totalStakedUnits > 0 ? Number((totalProfitUnits / totalStakedUnits).toFixed(4)) : null,
    avgBrier: scoredCount > 0 ? Number((brierSum / scoredCount).toFixed(5)) : null,
    avgLogLoss: scoredCount > 0 ? Number((logLossSum / scoredCount).toFixed(5)) : null,
  }
}
