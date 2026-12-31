import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computePickValueMetrics,
  scorePickByValue,
  isStrongQualifiedPick,
  explainTargetShortfall,
} from '../selection-ranker.js'
import { computeDixonColesProbs, scoreSportyOutcomeWithOpta } from '../opta-engine.js'

test('value-first ranking picks better EV from probability + price over probability alone', () => {
  const highProbNegativeEv = {
    eventId: 'e1',
    marketId: '18',
    outcomeId: '12',
    marketFamily: 'goals',
    odds: 1.20,
    probability: 0.80,
    rawModelProbability: 0.80,
    probabilitySource: 'model',
    ratingLabel: 'model-rated',
  } // EV = 0.80 * 1.20 - 1 = -0.04

  const valuePick = {
    eventId: 'e1',
    marketId: '1',
    outcomeId: '1',
    marketFamily: 'match_result',
    odds: 1.85,
    probability: 0.62,
    rawModelProbability: 0.62,
    probabilitySource: 'model',
    ratingLabel: 'model-rated',
  } // EV = 0.62 * 1.85 - 1 = +0.147

  assert.equal(computePickValueMetrics(valuePick).isValue, true)
  assert.equal(computePickValueMetrics(highProbNegativeEv).isValue, false)
  assert.ok(
    scorePickByValue(valuePick) > scorePickByValue(highProbNegativeEv),
    'positive-EV 62%@1.85 must outrank negative-EV 80%@1.20'
  )
})

test('market-based picks are NEVER labeled value and have null ev/edge', () => {
  const probs = computeDixonColesProbs(1.8, 1.1)
  const opta = {
    source: 'FOTMOB',
    homeXgPerGame: 1.8,
    awayXgPerGame: 1.1,
    projectedTotalXg: 2.9,
    probs,
    flags: {},
  }
  // 1st Half GG/NG (75) and Corners (166) have no validated OFI model head -> market-based
  const fhPick = scoreSportyOutcomeWithOpta('75', '1st Half - GG/NG', '', '76', 'No', 1.28, opta, 'Arsenal', 'Chelsea', 'Premier League', {
    requirePositiveOpta: false,
  })
  assert.ok(fhPick)
  assert.equal(fhPick.probabilitySource, 'market-based')
  assert.equal(fhPick.ratingLabel, 'market-based')
  assert.equal(fhPick.isValue, false)
  assert.equal(fhPick.ev, null)
  assert.equal(fhPick.edge, null)
  assert.notEqual(fhPick.modelType, 'value_play')

  const m = computePickValueMetrics(fhPick)
  assert.equal(m.isValue, false)
  assert.equal(m.ev, null)
  assert.equal(m.edge, null)
})

test('weak picks are rejected instead of padding for variety or target odds, and shortfall is explained', () => {
  const weakTrap = {
    eventId: 'e2',
    marketId: '1',
    outcomeId: '1',
    odds: 1.40,
    probability: 0.62,
    rawModelProbability: 0.62,
    probabilitySource: 'model',
    // EV = 0.62 * 1.40 - 1 = -0.132 (weak negative-EV trap)
  }
  assert.equal(isStrongQualifiedPick(weakTrap), false)

  const lowProb = {
    eventId: 'e3',
    marketId: '1',
    outcomeId: '2',
    odds: 3.10,
    probability: 0.34,
    rawModelProbability: 0.34,
    probabilitySource: 'model',
  }
  assert.equal(isStrongQualifiedPick(lowProb), false)

  const msg = explainTargetShortfall({
    selectedCount: 6,
    targetOdds: 100,
    achievedOdds: 18.4,
    balanceEnforced: true,
  })
  assert.match(msg, /Could not reach 100x — returned 6 qualified picks at 18\.40x/)
  assert.match(msg, /without adding weak/)
})
