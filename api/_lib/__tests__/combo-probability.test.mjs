import test from 'node:test'
import assert from 'node:assert/strict'
import { computeDixonColesProbs, evaluateMarketWithOpta } from '../opta-engine.js'
import { getPickRatingLabel, isUnmodelledMarket } from '../probability-labels.js'
import { getPickRatingLabel as getUiRatingLabel, isUnmodelledMarket as isUiUnmodelled } from '../../../src/utils/probabilityLabels.ts'

test('OR-combos and Any Clean Sheet satisfy exact inclusion-exclusion on the score grid', () => {
  for (const [lh, la] of [[1.6, 1.1], [2.1, 0.9], [1.2, 1.5], [0.85, 0.95]]) {
    const p = computeDixonColesProbs(lh, la)

    // P(A U B) === P(A) + P(B) - P(A ∩ B), never sum or naive independence
    const expectedHomeOrO25 = p.homeWin + p.over2_5 - p.homeAndO25
    assert.ok(Math.abs(p.homeOrO25 - expectedHomeOrO25) < 1e-6, `homeOrO25 mismatch for ${lh},${la}`)
    assert.ok(p.homeOrO25 <= 1.0 && p.homeOrO25 < p.homeWin + p.over2_5, 'homeOrO25 must never add raw probabilities')
    const naiveIndepHomeOrO25 = 1 - (1 - p.homeWin) * (1 - p.over2_5)
    assert.ok(Math.abs(p.homeOrO25 - naiveIndepHomeOrO25) > 0.005, 'homeOrO25 must not assume independence')

    const expectedAwayOrGG = p.awayWin + p.bttsYes - p.awayAndGG
    assert.ok(Math.abs(p.awayOrGG - expectedAwayOrGG) < 1e-6, `awayOrGG mismatch for ${lh},${la}`)

    const expectedGgOrO25 = p.bttsYes + p.over2_5 - p.bttsAndO25
    assert.ok(Math.abs(p.ggOrO25 - expectedGgOrO25) < 1e-6, `ggOrO25 mismatch for ${lh},${la}`)

    const expectedAnyCs = p.homeCleanSheet + p.awayCleanSheet - p.p00
    assert.ok(Math.abs(p.anyCleanSheet - expectedAnyCs) < 1e-6, `anyCleanSheet mismatch for ${lh},${la}`)
    assert.ok(p.anyCleanSheet <= 1.0)
  }
})

test('joint half+FT combos are derived from score outcomes, never naive independence or multipliers', () => {
  const p = computeDixonColesProbs(1.8, 1.2)

  // fhOrFtHome must respect Fréchet bounds and differ from naive independence 1 - (1 - fhHome)(1 - homeWin)
  assert.ok(p.fhOrFtHome >= Math.max(p.fhHome, p.ftJointHome) - 1e-6)
  assert.ok(p.fhOrFtHome <= p.fhHome + p.ftJointHome + 1e-6)
  const naiveFhOrFt = 1 - (1 - p.fhHome) * (1 - p.homeWin)
  assert.ok(
    p.fhOrFtHome < naiveFhOrFt - 0.03,
    `fhOrFtHome (${p.fhOrFtHome.toFixed(4)}) should be strongly below naive independence (${naiveFhOrFt.toFixed(4)})`
  )

  // dc1XAnd1HGG must be bounded by min(dc1X, fhGG) and differ from old (homeWin+draw)*fhGG*1.05 hack
  const jointDc1X = p.ftJointHome + p.ftJointDraw
  assert.ok(p.dc1XAnd1HGG <= Math.min(jointDc1X, p.fhGG) + 1e-6)
  const oldHack = Math.min(0.95, (p.homeWin + p.draw) * p.fhGG * 1.05)
  assert.ok(Math.abs(p.dc1XAnd1HGG - oldHack) > 0.002 || p.fhGG < 0.12)

  // 1H/2H DC & O1.5 must come from joint half grid and stay <= min(DC, O1.5)
  assert.ok(p.fhDC1XAndO15 <= Math.min(p.fhDC1X, p.fhOver1_5) + 1e-6)
  assert.ok(p.fhDCX2AndO15 <= Math.min(p.fhDCX2, p.fhOver1_5) + 1e-6)
  assert.ok(p.shDC1XAndO15 <= Math.min(p.shDC1X, p.shOver1_5) + 1e-6)
  assert.ok(p.shDCX2AndO15 <= Math.min(p.shDCX2, p.shOver1_5) + 1e-6)
  assert.ok(p.homeOver3_5 >= 0 && p.homeOver3_5 < p.homeOver2_5)
  assert.ok(p.awayOver3_5 >= 0 && p.awayOver3_5 < p.awayOver2_5)
})

test('only validated OFI heads are labelled model-rated; OR-combos and half combos stay market-based', () => {
  const unvalidatedIds = ['854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833', '1179', '900042', '900043', '75', '546', '547', '31', '32', '33', '34']
  for (const id of unvalidatedIds) {
    assert.equal(isUnmodelledMarket({ marketId: id }), true, `backend should mark ${id} unmodelled`)
    assert.equal(isUiUnmodelled({ marketId: id }), true, `ui should mark ${id} unmodelled`)
    assert.equal(getPickRatingLabel({ marketId: id, probability: 0.65 }), 'market-based')
    assert.equal(getUiRatingLabel({ marketId: id, probability: 0.65 }), 'market-based')
  }

  // Validated core heads with rawModelProbability are model-rated
  for (const id of ['1', '10', '11', '18', '29']) {
    assert.equal(
      getPickRatingLabel({ marketId: id, probability: 0.62, rawModelProbability: 0.62 }),
      'model-rated'
    )
    assert.equal(
      getUiRatingLabel({ marketId: id, probability: 0.62, rawModelProbability: 0.62 }),
      'model-rated'
    )
  }

  // Missing probability on core market -> not rated
  assert.equal(getPickRatingLabel({ marketId: '1', probability: null }), 'not rated')
  assert.equal(getUiRatingLabel({ marketId: '1', probability: null }), 'not rated')

  // Direct evaluateMarketWithOpta check: market 546 GG/NG and 854 OR-combo have rawOfiProb === null
  const probs = computeDixonColesProbs(1.7, 1.1)
  const mockOpta = {
    source: 'OPTA_FOTMOB_LIVE',
    probs,
    ofiProfile: {
      knownHome: true,
      knownAway: true,
      probs: { homeWin: 0.55, draw: 0.25, awayWin: 0.20, dc1X: 0.80, dcX2: 0.45, dc1XAndOver15: 0.62, dcX2AndOver15: 0.30 },
    },
  }
  const ev546 = evaluateMarketWithOpta(mockOpta, '546', 'Double Chance & GG/NG', 'Home/Draw & Yes', '', 2.1, 'Home', 'Away')
  assert.equal(ev546.rawOfiProb, null)
  const ev854 = evaluateMarketWithOpta(mockOpta, '854', 'Home or Over 2.5', 'Yes', '', 1.4, 'Home', 'Away')
  assert.equal(ev854.rawOfiProb, null)
  const ev900042 = evaluateMarketWithOpta(mockOpta, '900042', '1st Half DC & O/U 1.5', 'Home/Draw & Over 1.5', '', 2.8, 'Home', 'Away')
  assert.equal(ev900042.rawOfiProb, null)
})
