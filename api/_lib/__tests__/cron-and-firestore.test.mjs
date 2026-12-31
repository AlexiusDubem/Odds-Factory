import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import ts from 'typescript'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.endsWith('.ts') &&
      !/\.[a-z]+$/i.test(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const source = fs.readFileSync(new URL(url), 'utf8')
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: url,
      })
      return { format: 'module', source: outputText, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { runCronMonitor } = await import('../../cron/monitor.ts')
const { logPreKickoffPrediction } = await import('../prediction-ledger.js')

function createMemoryPredictionStore() {
  const predictions = new Map()
  const settlements = new Map()
  return {
    predictions,
    settlements,
    async createPredictionIfAbsent(key, record) {
      if (predictions.has(key)) return { created: false, duplicate: true }
      predictions.set(key, structuredClone(record))
      return { created: true, duplicate: false }
    },
    async getPrediction(key) {
      return predictions.get(key) || null
    },
    async saveSettlement(key, rec) {
      settlements.set(key, structuredClone(rec))
      return rec
    },
    async getSettlement(key) {
      return settlements.get(key) || null
    },
    async listDuePredictionsPage({ cutoffMs, pageSize = 50, cursor = null }) {
      const sorted = [...predictions.values()]
        .filter((p) => p.kickoffMs <= cutoffMs)
        .sort((a, b) => a.kickoffMs - b.kickoffMs)
      const start = cursor ? Number(cursor) : 0
      const items = sorted.slice(start, start + pageSize)
      const nextCursor = start + pageSize < sorted.length ? String(start + pageSize) : null
      return { items, nextCursor }
    },
  }
}

test('api/cron/monitor drains and settles predictions even when 0 user slips are active, preserving HT/AH/DNB stats', async () => {
  const predStore = createMemoryPredictionStore()
  const kickoffMs = Date.now() - 4 * 3600 * 1000 // 4h ago (past 2h grace)
  const loggedAtMs = kickoffMs - 3600 * 1000

  const p1 = await logPreKickoffPrediction(
    {
      fixtureId: 'sr:match:cron1',
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      market: '1st Half Over/Under',
      selection: '1st Half Over 0.5',
      marketId: '68',
      outcomeId: '12',
      specifier: 'total=0.5',
      rawModelProbability: 0.72,
      finalProbability: 0.72,
      marketProbability: 0.7,
      price: 1.4,
      modelVersion: 'ofi-v2.lr-only.cand-20251017',
      kickoffAt: kickoffMs,
      source: 'test-cron',
    },
    { store: predStore, nowMs: loggedAtMs }
  )
  const p2 = await logPreKickoffPrediction(
    {
      fixtureId: 'sr:match:cron2',
      homeTeam: 'Liverpool',
      awayTeam: 'Everton',
      market: 'Draw No Bet',
      selection: 'Draw No Bet: Home',
      marketId: '11',
      outcomeId: '4',
      rawModelProbability: 0.68,
      finalProbability: 0.68,
      marketProbability: 0.64,
      price: 1.5,
      modelVersion: 'ofi-v2.lr-only.cand-20251017',
      kickoffAt: kickoffMs,
      source: 'test-cron',
    },
    { store: predStore, nowMs: loggedAtMs }
  )
  const p3 = await logPreKickoffPrediction(
    {
      fixtureId: 'sr:match:cron3',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      market: 'Asian Handicap',
      selection: 'Asian Handicap Home -0.75',
      marketId: '16',
      outcomeId: '1714',
      specifier: 'hcp=-0.75',
      rawModelProbability: null,
      finalProbability: 0.52,
      marketProbability: 0.52,
      price: 1.9,
      modelVersion: 'unrated',
      kickoffAt: kickoffMs,
      source: 'test-cron',
    },
    { store: predStore, nowMs: loggedAtMs }
  )
  assert.equal(p1.ok, true)
  assert.equal(p2.ok, true)
  assert.equal(p3.ok, true)

  // Mock Firestore DB with ZERO active user slips
  const mockDb = {
    collectionGroup() {
      return {
        where() {
          return {
            limit() {
              return {
                async get() {
                  return { empty: true, docs: [] }
                },
              }
            },
          }
        },
      }
    },
  }

  const verifyResultsFn = async (legs) => ({
    overallStatus: 'IN_PROGRESS',
    results: legs.map((leg) => {
      if (leg.eventId === 'sr:match:cron1') {
        return {
          legId: leg.id,
          status: 'won',
          scoreText: '2-1 (FT)',
          reason: '1H 1-0',
          matchResult: {
            homeTeam: 'Arsenal',
            awayTeam: 'Chelsea',
            isFinished: true,
            homeScore: 2,
            awayScore: 1,
            htHomeScore: 1,
            htAwayScore: 0,
            detail: 'FT',
          },
        }
      }
      if (leg.eventId === 'sr:match:cron2') {
        return {
          legId: leg.id,
          status: 'void',
          scoreText: '1-1 (FT)',
          reason: 'DNB Draw Refund',
          matchResult: {
            homeTeam: 'Liverpool',
            awayTeam: 'Everton',
            isFinished: true,
            homeScore: 1,
            awayScore: 1,
            detail: 'FT',
          },
        }
      }
      return {
        legId: leg.id,
        status: 'half_won',
        scoreText: '2-1 (FT)',
        reason: 'AH -0.75 Half-Won',
        matchResult: {
          homeTeam: 'Inter',
          awayTeam: 'Milan',
          isFinished: true,
          homeScore: 2,
          awayScore: 1,
          detail: 'FT',
        },
      }
    }),
  })

  const out = await runCronMonitor({
    db: mockDb,
    predStore,
    verifyResultsFn,
  })

  assert.equal(out.success, true)
  assert.equal(out.processed, 0, '0 active user slips processed')
  assert.equal(out.predictionsSettled, 3, 'all 3 predictions settled even with 0 active user slips')

  const s1 = await predStore.getSettlement(p1.key)
  const s2 = await predStore.getSettlement(p2.key)
  const s3 = await predStore.getSettlement(p3.key)
  assert.equal(s1.status, 'won', '1st Half Over 0.5 settled via preserved htHomeScore')
  assert.equal(s2.status, 'draw_refund', 'DNB draw settled as draw_refund')
  assert.equal(s3.status, 'half_won', 'AH -0.75 settled as half_won')
  assert.equal(s3.profitUnits, 0.45)
})

test('GitHub Actions workflows and Firestore rules align with ofi_predictions / ofi_prediction_settlements', () => {
  const weeklyYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ofi-weekly-sync.yml'), 'utf8')
  const monthlyYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ofi-monthly-retrain.yml'), 'utf8')
  const rules = fs.readFileSync(path.join(repoRoot, 'firestore.rules'), 'utf8')

  assert.match(weeklyYml, /firebase-admin/)
  assert.match(weeklyYml, /python -m ofi_ml\.run_weekly_pipeline/)
  assert.match(monthlyYml, /python -m ofi_ml\.run_monthly_retrain/)
  assert.match(rules, /match \/ofi_predictions\/\{predictionKey\}/)
  assert.match(rules, /match \/ofi_prediction_settlements\/\{predictionKey\}/)
})
