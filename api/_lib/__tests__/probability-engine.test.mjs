import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateSelectionProbability, validateLlmNumberGrounding } from '../probability-engine.js'

test('evaluateSelectionProbability keeps modelProbability and marketProbability separate across all market types', () => {
  // 1X2 Home
  const res1x2 = evaluateSelectionProbability({
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    leagueKey: 'E0',
    matchDate: '2026-12-29',
    marketId: '1',
    marketName: '1X2',
    marketFamily: 'match_result',
    outcomeDesc: 'Home',
    bookOdds: 1.80,
  })
  assert.equal(res1x2.ratingSource, 'model')
  assert.ok(typeof res1x2.modelProbability === 'number' && res1x2.modelProbability > 0)
  assert.equal(res1x2.marketProbability, Number((1 / 1.80).toFixed(6)))
  assert.ok(res1x2.modelVersion)

  // DNB uses OFI home/(home+away) and exposes drawRefundProb
  const resDnb = evaluateSelectionProbability({
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    leagueKey: 'E0',
    matchDate: '2026-12-29',
    marketId: '11',
    marketName: 'Draw No Bet',
    marketFamily: 'dnb',
    outcomeDesc: 'Home',
    bookOdds: 1.35,
  })
  assert.equal(resDnb.ratingSource, 'model')
  assert.ok(resDnb.modelProbability > res1x2.modelProbability)
  assert.ok(typeof resDnb.drawRefundProb === 'number' && resDnb.drawRefundProb > 0)
  assert.match(resDnb.settlementRule, /Draw = Refund/i)

  // Unmodelled markets (corners, cards) -> modelProbability: null, ratingSource: 'market-based'
  const resCards = evaluateSelectionProbability({
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    marketId: '136',
    marketName: 'Both Teams to Receive a Card',
    marketFamily: 'cards',
    outcomeDesc: 'Yes',
    bookOdds: 1.75,
  })
  assert.equal(resCards.modelProbability, null)
  assert.equal(resCards.marketProbability, Number((1 / 1.75).toFixed(6)))
  assert.equal(resCards.ratingSource, 'market-based')
  assert.equal(resCards.modelVersion, null)
})

test('validateLlmNumberGrounding rejects invented xG, percentages, or top scorelines and accepts engine-supplied numbers', () => {
  const allowed = [1.80, 0.64, 2.75]

  const grounded = validateLlmNumberGrounding(
    'Arsenal at @1.80 carries a 64% model estimate with 2.75 xG projected.',
    allowed
  )
  assert.equal(grounded.valid, true)
  assert.deepEqual(grounded.invented, [])

  const hallucinatedScore = validateLlmNumberGrounding(
    'Top score is 2-1 with 82% win probability and 3.40 xG.',
    allowed
  )
  assert.equal(hallucinatedScore.valid, false)
  assert.ok(hallucinatedScore.invented.includes('2-1'))
  assert.ok(hallucinatedScore.invented.includes('82%'))
  assert.ok(hallucinatedScore.invented.includes('3.40 xG'))
})
