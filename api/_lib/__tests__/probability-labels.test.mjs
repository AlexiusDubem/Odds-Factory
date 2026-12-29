import test from 'node:test'
import assert from 'node:assert/strict'

import {
  computeSlipWinChancePct,
  formatPickProbabilityLabel,
  formatSlipWinChanceLabel,
  isUnmodelledMarket,
} from '../probability-labels.js'

test('unmodelled markets (corners, cards, shots) are labelled market-based and unknown values are labelled not rated', () => {
  assert.equal(isUnmodelledMarket({ marketFamily: 'corners', market: 'Corners Over 8.5' }), true)
  assert.equal(isUnmodelledMarket({ marketFamily: 'cards', market: 'Both Teams to Receive a Card: Yes' }), true)
  assert.equal(isUnmodelledMarket({ marketFamily: 'shots', market: 'Total Shots Over 22.5' }), true)
  assert.equal(isUnmodelledMarket({ marketFamily: 'match_result', market: '1X2: Home' }), false)

  // Missing probability on unmodelled market -> "market-based"
  assert.equal(
    formatPickProbabilityLabel({ marketFamily: 'cards', market: 'Both Teams to Receive a Card: Yes', probability: null }),
    'market-based'
  )
  // Missing probability on modelled market -> "not rated" (NEVER 65% / 75% / 78%)
  assert.equal(
    formatPickProbabilityLabel({ marketFamily: 'match_result', market: '1X2: Home', probability: null }),
    'not rated'
  )
  assert.equal(
    formatPickProbabilityLabel({ marketFamily: 'goals', market: 'Over 1.5 Goals' }),
    'not rated'
  )

  // Rated modelled pick -> exact percentage
  assert.equal(
    formatPickProbabilityLabel({ marketFamily: 'match_result', market: '1X2: Home', probability: 0.68, rawModelProbability: 0.68 }),
    '68%'
  )

  // Slip win chance never fabricates 0.65^n when any leg is unrated
  assert.equal(computeSlipWinChancePct([{ probability: 0.7 }, { probability: null }]), null)
  assert.equal(formatSlipWinChanceLabel([{ probability: 0.7 }, { probability: null }]), 'not rated')
  assert.equal(computeSlipWinChancePct([{ probability: 0.8 }, { probability: 0.5 }]), 40)
})
