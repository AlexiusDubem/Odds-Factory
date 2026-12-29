import test from 'node:test'
import assert from 'node:assert/strict'

import { predictFixtureWithOFI } from '../ofi-runtime.js'
import { evaluateMarketWithOpta } from '../opta-engine.js'

test('OFI runtime computes DNB as home / (home + away) and exposes draw = refund probability', () => {
  const pred = predictFixtureWithOFI('Arsenal', 'Chelsea', 'E0', { matchDate: '2026-12-29' })
  assert.ok(pred && pred.probs)

  const { homeWin, draw, awayWin, dnbHome, dnbAway, dnbDrawRefund } = pred.probs
  const expectedHome = homeWin / (homeWin + awayWin)
  const expectedAway = awayWin / (homeWin + awayWin)

  assert.ok(Math.abs(dnbHome - expectedHome) < 1e-5, `dnbHome ${dnbHome} != ${expectedHome}`)
  assert.ok(Math.abs(dnbAway - expectedAway) < 1e-5, `dnbAway ${dnbAway} != ${expectedAway}`)
  assert.ok(Math.abs(dnbHome + dnbAway - 1.0) < 1e-5, 'dnbHome + dnbAway must equal 1')
  assert.ok(Math.abs(dnbDrawRefund - draw) < 1e-5, 'dnbDrawRefund must equal OFI draw probability')
})

test('evaluateMarketWithOpta uses OFI DNB formula for marketId 11 and reports Draw = Refund', () => {
  const ofiProbs = { homeWin: 0.60, draw: 0.25, awayWin: 0.15 }
  const mockProfile = {
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    projectedTotalXg: 2.5,
    ofiProfile: {
      version: 'ofi-v2.lr-only.cand-20251017',
      knownHome: true,
      knownAway: true,
      probs: ofiProbs,
    },
    probs: {
      homeWin: 0.50,
      draw: 0.25,
      awayWin: 0.25,
      dnbHome: 0.6667,
      dnbAway: 0.3333,
    },
  }

  const homeDnb = evaluateMarketWithOpta(mockProfile, '11', 'Draw No Bet', 'Home', '', 1.25, 'Arsenal', 'Chelsea')
  const awayDnb = evaluateMarketWithOpta(mockProfile, '11', 'Draw No Bet', 'Away', '', 3.50, 'Arsenal', 'Chelsea')

  // OFI formula: 0.60 / (0.60 + 0.15) = 0.80, and 0.15 / 0.75 = 0.20
  assert.ok(Math.abs(homeDnb.rawOfiProb - 0.80) < 1e-5, `Expected rawOfiProb=0.80, got ${homeDnb.rawOfiProb}`)
  assert.ok(Math.abs(awayDnb.rawOfiProb - 0.20) < 1e-5, `Expected rawOfiProb=0.20, got ${awayDnb.rawOfiProb}`)
  assert.equal(homeDnb.drawRefundProb, 0.25)
  assert.match(homeDnb.settlementRule, /Draw = Refund/i)
})
