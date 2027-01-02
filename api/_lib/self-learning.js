/**
 * Odds Factory — Transparent Closed-Loop Self-Learning & Adaptive Calibration Memory
 *
 * Combines:
 * 1. Real historical warehouse priors (`ofi_adaptive_priors.json`, generated from 98,956+
 *    strictly pre-match football results in `ofi_ml/data/ofi_warehouse.db`).
 * 2. Live online settlement memory persisted in Cloud Firestore (`ofi_adaptive_memory/latest`),
 *    updated incrementally whenever pre-kickoff predictions or rollover legs settle.
 *
 * Safety & Transparency:
 * - Empirical Bayes shrinkage (`n / (n + 25)`) prevents small sample sizes from overreacting.
 * - Adjustments are strictly bounded (`[-0.14, +0.08]`) — never mutates weights blindly or
 *   hides what changed.
 * - `getLearningStatusSummary()` returns strictly factual numbers (warehouse counts, live settled
 *   counts, hit rates, active model version, best/weakest calibrated buckets).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MODULE_DIR =
  typeof import.meta?.url === 'string' && import.meta.url
    ? path.dirname(fileURLToPath(import.meta.url))
    : process.cwd()

const PRIORS_CANDIDATES = [
  path.join(MODULE_DIR, 'ofi_adaptive_priors.json'),
  path.join(process.cwd(), 'api', '_lib', 'ofi_adaptive_priors.json'),
]

const STATE_CANDIDATES = [
  path.join(MODULE_DIR, '..', '..', 'ofi_ml', 'live_model_state.json'),
  path.join(process.cwd(), 'ofi_ml', 'live_model_state.json'),
]

export const ADAPTIVE_MEMORY_COLLECTION = 'ofi_adaptive_memory'
export const ADAPTIVE_MEMORY_DOC_ID = 'latest'

const LIVE_MEMORY_TTL_MS = 5 * 60 * 1000

let cachedPriors = null
let cachedModelState = null
let cachedLiveMemory = null
let cachedLiveMemoryTs = 0

function normKey(val = '') {
  return String(val || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function clamp(val, lo, hi) {
  return Math.max(lo, Math.min(hi, val))
}

export function getOddsBucket(odds) {
  const o = Number(odds)
  if (!Number.isFinite(o) || o < 1.30) return '1.10-1.30'
  if (o < 1.55) return '1.30-1.55'
  if (o < 1.90) return '1.55-1.90'
  if (o < 2.50) return '1.90-2.50'
  return '2.50+'
}

export function loadWarehousePriors() {
  if (cachedPriors) return cachedPriors
  try {
    const p = PRIORS_CANDIDATES.find((cand) => fs.existsSync(cand))
    if (p) {
      cachedPriors = JSON.parse(fs.readFileSync(p, 'utf8'))
      return cachedPriors
    }
  } catch {
    // Non-fatal fallback
  }
  return null
}

function loadLiveModelState() {
  if (cachedModelState) return cachedModelState
  try {
    const p = STATE_CANDIDATES.find((cand) => fs.existsSync(cand))
    if (p) {
      cachedModelState = JSON.parse(fs.readFileSync(p, 'utf8'))
      return cachedModelState
    }
  } catch {
    // Non-fatal
  }
  return null
}

export function createEmptyLiveMemory() {
  return {
    totalSettled: 0,
    totalWins: 0,
    totalLosses: 0,
    overallHitRate: null,
    lastUpdatedAt: null,
    lastProcessedSettlementAt: null,
    buckets: {},
    leagues: {},
    errorTaxonomy: {},
  }
}

export function getAdaptiveMemorySnapshot() {
  const priors = loadWarehousePriors()
  const modelState = loadLiveModelState()
  return {
    priors,
    modelState,
    live: cachedLiveMemory || createEmptyLiveMemory(),
  }
}

/**
 * Loads Firestore live adaptive memory merged with repo warehouse priors.
 * Gracefully degrades to warehouse priors alone if Firebase Admin isn't configured.
 */
export async function loadAdaptiveMemory({ db = null, forceRefresh = false } = {}) {
  const priors = loadWarehousePriors()
  const modelState = loadLiveModelState()
  const now = Date.now()

  if (!forceRefresh && !db && cachedLiveMemory && now - cachedLiveMemoryTs < LIVE_MEMORY_TTL_MS) {
    return { priors, modelState, live: cachedLiveMemory }
  }

  let activeDb = db
  if (!activeDb) {
    const isTest = Boolean(process.env.NODE_TEST_CONTEXT || process.env.VITEST || process.env.NODE_ENV === 'test')
    if (isTest || !process.env.FIREBASE_SERVICE_ACCOUNT) {
      return { priors, modelState, live: cachedLiveMemory || createEmptyLiveMemory() }
    }
    try {
      const { loadAdminApp } = await import('./firebase-admin-app.js')
      const { getFirestore } = await import('firebase-admin/firestore')
      const app = await loadAdminApp()
      activeDb = getFirestore(app)
    } catch {
      return { priors, modelState, live: cachedLiveMemory || createEmptyLiveMemory() }
    }
  }

  try {
    const snap = await activeDb
      .collection(ADAPTIVE_MEMORY_COLLECTION)
      .doc(ADAPTIVE_MEMORY_DOC_ID)
      .get()
    const raw = snap && snap.exists ? snap.data() : null
    const live = raw && typeof raw === 'object' ? { ...createEmptyLiveMemory(), ...raw } : createEmptyLiveMemory()
    if (!db) {
      cachedLiveMemory = live
      cachedLiveMemoryTs = now
    }
    return { priors, modelState, live }
  } catch {
    return { priors, modelState, live: cachedLiveMemory || createEmptyLiveMemory() }
  }
}

function lookupLeagueEntry(leaguesMap = {}, leagueName = '') {
  if (!leaguesMap || !leagueName) return null
  const key = normKey(leagueName)
  if (leaguesMap[key]) return leaguesMap[key]
  // Handle "England · Premier League" vs "Premier League"
  const afterDot = key.includes('·') ? key.split('·').pop().trim() : ''
  if (afterDot && leaguesMap[afterDot]) return leaguesMap[afterDot]
  for (const [k, v] of Object.entries(leaguesMap)) {
    if (k.length >= 5 && (key.includes(k) || (afterDot && afterDot === k))) {
      return v
    }
  }
  return null
}

/**
 * Computes a strictly bounded empirical Bayes ranking adjustment for a candidate pick
 * from live settled results + historical warehouse calibration priors.
 */
export function computeAdaptiveAdjustment(pick = {}, memory = null) {
  const activeMem = memory || getAdaptiveMemorySnapshot()
  const priors = activeMem?.priors || null
  const live = activeMem?.live || null

  const sport = normKey(pick?.sport || 'football') || 'football'
  const fam = normKey(pick?.marketFamily || 'match_result') || 'match_result'
  const odds = Number(pick?.odds || 1.5)
  const bucket = getOddsBucket(odds)
  const bucketKey = `${sport}|${fam}|${bucket}`
  const leagueName = String(pick?.league || '')

  let adj = 0
  let totalSamples = 0
  const notes = []

  // 1. Historical warehouse prior (football pre-match odds vs actual results)
  const priorBucket = priors?.marketBuckets?.[bucketKey]
  if (priorBucket && typeof priorBucket.reliabilityAdjustment === 'number' && priorBucket.sampleSize >= 50) {
    adj += priorBucket.reliabilityAdjustment * 0.55
    totalSamples += priorBucket.sampleSize
    if (Math.abs(priorBucket.reliabilityAdjustment) >= 0.01) {
      notes.push(`warehouse ${fam} @${bucket} ${priorBucket.reliabilityAdjustment > 0 ? '+' : ''}${(priorBucket.reliabilityAdjustment * 100).toFixed(1)}%`)
    }
  }
  const priorLeague = sport === 'football' ? lookupLeagueEntry(priors?.leagues, leagueName) : null
  if (priorLeague && typeof priorLeague.reliabilityAdjustment === 'number' && priorLeague.matches >= 100) {
    adj += priorLeague.reliabilityAdjustment * 0.35
    totalSamples += priorLeague.matches
  }

  // 2. Live online settled memory (weighted higher as real settled predictions accumulate)
  const liveBucket = live?.buckets?.[bucketKey]
  if (liveBucket && liveBucket.n >= 3) {
    const n = Number(liveBucket.n)
    const hitRate = Number(liveBucket.wins || 0) / n
    const expRate = Number(liveBucket.expectedWins || 0) / n
    const ewma = typeof liveBucket.ewmaHitRate === 'number' ? liveBucket.ewmaHitRate : hitRate
    const blendHit = 0.6 * hitRate + 0.4 * ewma
    const drift = blendHit - expRate
    const shrink = n / (n + 25)
    const liveAdj = clamp(drift * 1.6 * shrink, -0.11, 0.06)
    adj += liveAdj
    totalSamples += n
    notes.push(`live ${fam} @${bucket} ${Math.round(hitRate * 100)}% vs ${Math.round(expRate * 100)}% (n=${n})`)
  }

  const liveLeagueKey = `${sport}|${normKey(leagueName)}`
  const liveLeague = live?.leagues?.[liveLeagueKey]
  if (liveLeague && liveLeague.n >= 5) {
    const n = Number(liveLeague.n)
    const hitRate = Number(liveLeague.wins || 0) / n
    const expRate = Number(liveLeague.expectedWins || 0) / n
    const shrink = n / (n + 25)
    adj += clamp((hitRate - expRate) * 0.8 * shrink, -0.05, 0.04)
    totalSamples += n
  }

  const bounded = Number(clamp(adj, -0.14, 0.08).toFixed(4))
  const confidence = totalSamples >= 500 ? 'high' : totalSamples >= 40 ? 'medium' : totalSamples > 0 ? 'low' : 'none'

  return {
    adjustment: bounded,
    confidence,
    sampleSize: totalSamples,
    reason: notes.length > 0 ? notes.join('; ') : 'Baseline prior (no drift adjustment yet).',
  }
}

function updateStatBucket(map, key, { won, expectedProb, brier }) {
  const prev = map[key] || {
    n: 0,
    wins: 0,
    losses: 0,
    expectedWins: 0,
    brierSum: 0,
    ewmaHitRate: expectedProb,
  }
  const n = prev.n + 1
  const wins = prev.wins + (won ? 1 : 0)
  const losses = prev.losses + (won ? 0 : 1)
  const expectedWins = prev.expectedWins + expectedProb
  const brierSum = prev.brierSum + brier
  const alpha = 0.20
  const ewmaHitRate = Number(((1 - alpha) * (prev.ewmaHitRate ?? expectedProb) + alpha * (won ? 1 : 0)).toFixed(4))
  map[key] = {
    n,
    wins,
    losses,
    expectedWins: Number(expectedWins.toFixed(4)),
    brierSum: Number(brierSum.toFixed(4)),
    hitRate: Number((wins / n).toFixed(4)),
    expectedHitRate: Number((expectedWins / n).toFixed(4)),
    avgBrier: Number((brierSum / n).toFixed(4)),
    ewmaHitRate,
  }
}

/**
 * Pure reducer that merges newly settled items into an adaptive memory object.
 * Used both by Firestore persistence and deterministic unit tests.
 */
export function mergeSettledItemsIntoMemory(existingMemory = null, settledItems = [], nowIso = new Date().toISOString()) {
  const mem = existingMemory && typeof existingMemory === 'object'
    ? JSON.parse(JSON.stringify({ ...createEmptyLiveMemory(), ...existingMemory }))
    : createEmptyLiveMemory()
  mem.buckets = mem.buckets || {}
  mem.leagues = mem.leagues || {}
  mem.errorTaxonomy = mem.errorTaxonomy || {}

  let applied = 0
  let newestSettledAt = mem.lastProcessedSettlementAt || null

  for (const item of (Array.isArray(settledItems) ? settledItems : [])) {
    if (!item) continue
    const outcome =
      item.actualOutcome === 1 || String(item.status || '').toLowerCase() === 'won'
        ? 1
        : item.actualOutcome === 0 || String(item.status || '').toLowerCase() === 'lost'
          ? 0
          : null
    if (outcome === null) continue

    const odds = Number(item.odds ?? item.price ?? 1.5)
    const probRaw = Number(item.predictedProb ?? item.finalProbability ?? item.rawModelProbability ?? (odds > 1 ? 1 / odds : 0.5))
    const expectedProb = clamp(Number.isFinite(probRaw) ? (probRaw > 1 ? probRaw / 100 : probRaw) : 0.5, 0.02, 0.98)
    const brier = (outcome - expectedProb) ** 2

    const sport = normKey(item.sport || 'football') || 'football'
    const fam = normKey(item.marketFamily || inferFamilyFromMarket(item.market || item.selection || '')) || 'match_result'
    const bucket = getOddsBucket(odds)
    const bucketKey = `${sport}|${fam}|${bucket}`

    updateStatBucket(mem.buckets, bucketKey, { won: outcome === 1, expectedProb, brier })

    if (item.league) {
      const lgKey = `${sport}|${normKey(item.league)}`
      updateStatBucket(mem.leagues, lgKey, { won: outcome === 1, expectedProb, brier })
    }

    const errCat = String(item.errorCategory || (outcome === 1 ? 'calibrated_hit' : (expectedProb - (1 / Math.max(1.01, odds)) >= 0.14 ? 'calibration_overconfidence' : 'feature_drift')))
    mem.errorTaxonomy[errCat] = (mem.errorTaxonomy[errCat] || 0) + 1

    mem.totalSettled += 1
    if (outcome === 1) mem.totalWins += 1
    else mem.totalLosses += 1

    if (item.settledAt && (!newestSettledAt || String(item.settledAt) > String(newestSettledAt))) {
      newestSettledAt = String(item.settledAt)
    }
    applied += 1
  }

  if (mem.totalSettled > 0) {
    mem.overallHitRate = Number((mem.totalWins / mem.totalSettled).toFixed(4))
  }
  mem.lastUpdatedAt = nowIso
  mem.lastProcessedSettlementAt = newestSettledAt
  return { memory: mem, applied }
}

function inferFamilyFromMarket(text = '') {
  const l = String(text || '').toLowerCase()
  if (/corner/.test(l)) return 'corners'
  if (/card|booking/.test(l)) return 'cards'
  if (/1st\s*half|2nd\s*half|\b1h\b|\b2h\b/.test(l)) return 'halves'
  if (/btts|gg|ng|both\s+teams/.test(l)) return 'btts'
  if (/double\s+chance|\b1x\b|\bx2\b|\b12\b/.test(l)) return 'double_chance'
  if (/handicap|spread/.test(l)) return 'handicap'
  if (/draw\s+no\s+bet|\bdnb\b/.test(l)) return 'dnb'
  if (/2up|1up|3up/.test(l)) return 'early_payout'
  if (/team\s+(?:over|under|total)/.test(l)) return 'team_goals'
  if (/over|under|points|goals/.test(l)) return 'goals'
  return 'match_result'
}

/**
 * Persists a batch of settled legs to Firestore `ofi_adaptive_memory/latest`.
 * Supports injected fake `db` objects in unit tests.
 */
export async function recordLiveSettlementBatch(db, settledItems = []) {
  if (!db || !Array.isArray(settledItems) || settledItems.length === 0) {
    return { updated: false, applied: 0, memory: null }
  }
  const ref = db.collection(ADAPTIVE_MEMORY_COLLECTION).doc(ADAPTIVE_MEMORY_DOC_ID)
  const snap = await ref.get().catch(() => null)
  const existing = snap && snap.exists ? snap.data() : createEmptyLiveMemory()
  const { memory, applied } = mergeSettledItemsIntoMemory(existing, settledItems)
  if (applied === 0) {
    return { updated: false, applied: 0, memory: existing }
  }
  await ref.set(memory, { merge: false })
  cachedLiveMemory = memory
  cachedLiveMemoryTs = Date.now()
  return { updated: true, applied, memory }
}

/**
 * Aggregates any new final settlements from `ofi_prediction_settlements` into
 * `ofi_adaptive_memory/latest` idempotently using `lastProcessedSettlementAt`.
 */
export async function refreshAdaptiveMemoryFromFirestore(db) {
  if (!db) return { updated: false, applied: 0 }
  try {
    const ref = db.collection(ADAPTIVE_MEMORY_COLLECTION).doc(ADAPTIVE_MEMORY_DOC_ID)
    const snap = await ref.get().catch(() => null)
    const existing = snap && snap.exists ? snap.data() : createEmptyLiveMemory()
    const since = existing?.lastProcessedSettlementAt || null

    let q = db.collection('ofi_prediction_settlements')
    if (since && typeof q.where === 'function') {
      q = q.where('settledAt', '>', since)
    }
    if (typeof q.limit === 'function') {
      q = q.limit(200)
    }
    const settlesSnap = await q.get()
    if (!settlesSnap || settlesSnap.empty) {
      return { updated: false, applied: 0 }
    }

    const items = []
    for (const doc of settlesSnap.docs) {
      const s = doc.data() || {}
      if (!s.status || (s.status !== 'won' && s.status !== 'lost')) continue
      if (since && s.settledAt && String(s.settledAt) <= String(since)) continue
      items.push({
        status: s.status,
        sport: s.sport || 'football',
        marketFamily: s.marketFamily || null,
        league: s.league || '',
        market: s.market || s.selection || '',
        odds: s.price ?? s.odds ?? 1.5,
        predictedProb: s.finalProbability ?? s.rawModelProbability ?? s.marketProbability ?? null,
        settledAt: s.settledAt || new Date().toISOString(),
      })
    }
    if (items.length === 0) return { updated: false, applied: 0 }
    return await recordLiveSettlementBatch(db, items)
  } catch {
    return { updated: false, applied: 0 }
  }
}

/**
 * Strictly factual plain-English status report of what Odds Factory has learned
 * (safe to feed into QA prompts or return directly to the user).
 */
export function getLearningStatusSummary(memory = null) {
  const active = memory || getAdaptiveMemorySnapshot()
  const priors = active?.priors || null
  const modelState = active?.modelState || null
  const live = active?.live || createEmptyLiveMemory()

  const lines = []
  if (modelState?.version) {
    lines.push(`Active football ML model: ${modelState.version} (${modelState.feature_count || 18} pre-match features, trained through ${modelState.train_end_date || 'unknown'}).`)
  }
  if (priors?.warehouseMatches) {
    const range = Array.isArray(priors.dateRange) ? `${priors.dateRange[0]} to ${priors.dateRange[1]}` : ''
    lines.push(`Historical warehouse priors: ${priors.warehouseMatches.toLocaleString('en-US')} real settled matches (${range}), weighted 2x on 2023+ seasons.`)
    for (const b of (priors.summaryBullets || []).slice(0, 3)) {
      lines.push(`- ${b}`)
    }
  }
  if (live.totalSettled > 0) {
    const hr = live.overallHitRate !== null ? `${Math.round(live.overallHitRate * 1000) / 10}%` : 'N/A'
    lines.push(`Live settled predictions tracked in adaptive memory: ${live.totalSettled} (${live.totalWins} won, ${live.totalLosses} lost, hit rate ${hr}).`)
    const entries = Object.entries(live.buckets || {}).filter(([, v]) => v && v.n >= 3)
    if (entries.length > 0) {
      entries.sort((a, b) => (b[1].hitRate - b[1].expectedHitRate) - (a[1].hitRate - a[1].expectedHitRate))
      const [bestKey, bestVal] = entries[0]
      const [worstKey, worstVal] = entries[entries.length - 1]
      lines.push(`- Strongest live bucket: ${bestKey.replace(/\|/g, ' / ')} (${Math.round(bestVal.hitRate * 100)}% vs ${Math.round(bestVal.expectedHitRate * 100)}% expected, n=${bestVal.n}).`)
      if (worstKey !== bestKey) {
        lines.push(`- Penalized live bucket: ${worstKey.replace(/\|/g, ' / ')} (${Math.round(worstVal.hitRate * 100)}% vs ${Math.round(worstVal.expectedHitRate * 100)}% expected, n=${worstVal.n}).`)
      }
    }
  } else {
    lines.push('Live settled prediction memory: 0 live settled predictions recorded yet (every pre-kickoff pick is logged and scored automatically once finished; currently driven by the 98k-match historical priors + live model).')
  }
  lines.push('Safety rule: model weights only promote through a strict unseen 8-week holdout gate (logloss, Brier, and calibration must not regress). The bot never rewrites its own code blindly.')
  return lines.join('\n')
}
