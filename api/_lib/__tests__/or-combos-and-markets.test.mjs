import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OR_COMBO_MARKET_IDS,
  ALLOWED_SPORTYBET_MARKET_ID_SET,
  COMBO_SPECIAL_SCAN_MARKET_IDS,
} from '../allowed-markets.js'
import {
  computeDixonColesProbs,
  evaluateMarketWithOpta,
  getSportyMarketFamily,
  scoreSportyOutcomeWithOpta,
} from '../opta-engine.js'
import { extractRequestedMarkets } from '../bot-parser.js'
import { evaluateLegAgainstResult } from '../rollover-settlement.js'

test('all OR-combo and Clean Sheet SportyBet IDs (854-865, 800833, 31-34, 546) are registered and classified as combos', () => {
  for (const id of OR_COMBO_MARKET_IDS) {
    assert.equal(ALLOWED_SPORTYBET_MARKET_ID_SET.has(String(id)), true, `missing ID ${id}`)
    assert.equal(COMBO_SPECIAL_SCAN_MARKET_IDS.includes(id), true, `missing from combo scan ${id}`)
    assert.equal(getSportyMarketFamily(String(id), ''), 'combos', `wrong family for ${id}`)
  }
  for (const id of ['31', '32', '33', '34', '546']) {
    assert.equal(ALLOWED_SPORTYBET_MARKET_ID_SET.has(id), true)
    assert.equal(getSportyMarketFamily(id, ''), 'combos')
  }
})

test('evaluateMarketWithOpta and scoreSportyOutcomeWithOpta score Home/Draw/Away or GG / Over 2.5 / Any Clean Sheet and GG or Over 2.5', () => {
  const probs = computeDixonColesProbs(1.85, 1.15)
  const opta = {
    source: 'FOTMOB',
    homeXgPerGame: 1.85,
    awayXgPerGame: 1.15,
    projectedTotalXg: 3.0,
    probs,
    flags: {},
  }
  const cases = [
    ['854', 'Home Team or Over 2.5', 'total=2.5', '74', 'Yes', 1.32, probs.homeOrO25],
    ['856', 'Draw or Over 2.5', 'total=2.5', '74', 'Yes', 1.40, probs.drawOrO25],
    ['858', 'Away or Over 2.5', 'total=2.5', '74', 'Yes', 1.45, probs.awayOrO25],
    ['860', 'Home Team or GG', '', '74', 'Yes', 1.24, probs.homeOrGG],
    ['861', 'Draw or GG', '', '74', 'Yes', 1.42, probs.drawOrGG],
    ['862', 'Away Team or GG', '', '74', 'Yes', 1.38, probs.awayOrGG],
    ['863', 'Home Team or Any Clean Sheet', '', '74', 'Yes', 1.30, probs.homeOrAnyCS],
    ['864', 'Draw or Any Clean Sheet', '', '74', 'Yes', 1.55, probs.drawOrAnyCS],
    ['865', 'Away Team or Any Clean Sheet', '', '74', 'Yes', 1.65, probs.awayOrAnyCS],
    ['800833', 'GG or Over 2.5 Goals', '', '74', 'Yes', 1.34, probs.ggOrO25],
    ['860', 'Home Team or GG', '', '76', 'No', 4.50, 1 - probs.homeOrGG],
  ]

  for (const [mId, mDesc, spec, oId, oDesc, odds, expectedProb] of cases) {
    assert.ok(expectedProb > 0.01 && expectedProb < 0.99, `score-grid prob in range for mId=${mId}`)
    const ev = evaluateMarketWithOpta(opta, mId, mDesc, oDesc, spec, odds, 'Arsenal', 'Chelsea')
    assert.ok(Number.isFinite(ev.blendedProb) && ev.blendedProb >= 0.05 && ev.blendedProb <= 0.95, `mId=${mId} ${oDesc}`)
    // Ensure it actually evaluated (did not fall through to unmapped edge=0 fallback when fairImplied differs)
    const fairImplied = Math.min(0.95, (1 / odds) * 0.95)
    if (Math.abs(expectedProb - fairImplied) > 0.015) {
      assert.ok(Math.abs(ev.blendedProb - fairImplied) > 0.001, `mId=${mId} ${oDesc} must be evaluated, not fallback`)
    }
    if (odds <= 3.2) {
      const scored = scoreSportyOutcomeWithOpta(mId, mDesc, spec, oId, oDesc, odds, opta, 'Arsenal', 'Chelsea', 'Premier League', {
        requirePositiveOpta: false,
      })
      assert.ok(scored, `expected scored pick for mId=${mId}`)
      assert.equal(scored.marketFamily, 'combos')
      assert.equal(scored.marketId, mId)
      assert.equal(scored.outcomeId, oId)
    }
  }
})

test('bot-parser routes OR-combo and Any Clean Sheet requests to combos with exact market IDs', () => {
  const r1 = extractRequestedMarkets('10 odds home or gg today')
  assert.deepEqual(r1.markets, ['combos'])
  assert.deepEqual(r1.strictMarketIds, ['860'])

  const r2 = extractRequestedMarkets('build slip with draw or over 2.5')
  assert.deepEqual(r2.markets, ['combos'])
  assert.deepEqual(r2.strictMarketIds, ['856'])

  const r3 = extractRequestedMarkets('5 odds away or any clean sheet')
  assert.deepEqual(r3.markets, ['combos'])
  assert.deepEqual(r3.strictMarketIds, ['865'])

  const r4 = extractRequestedMarkets('10 odds gg or over 2.5')
  assert.deepEqual(r4.markets, ['combos'])
  assert.deepEqual(r4.strictMarketIds, ['800833'])
})

test('rollover-settlement accurately settles every OR-combo (Yes/No), Any Clean Sheet, and 1179', () => {
  const match10 = { homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeScore: 1, awayScore: 0, isFinished: true, htHomeScore: 0, htAwayScore: 0 }
  const match11 = { homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeScore: 1, awayScore: 1, isFinished: true, htHomeScore: 1, htAwayScore: 0 }
  const match21 = { homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeScore: 2, awayScore: 1, isFinished: true, htHomeScore: 1, htAwayScore: 1 }
  const match02 = { homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeScore: 0, awayScore: 2, isFinished: true, htHomeScore: 0, htAwayScore: 1 }

  // 854 Home or Over 2.5
  assert.equal(evaluateLegAgainstResult({ marketId: '854', market: 'Arsenal or Over 2.5' }, match10).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '854', market: 'Arsenal or Over 2.5' }, match11).status, 'lost')
  assert.equal(evaluateLegAgainstResult({ marketId: '854', market: 'Arsenal or Over 2.5 (No)' }, match11).status, 'won')

  // 856 Draw or Over 2.5
  assert.equal(evaluateLegAgainstResult({ marketId: '856', market: 'Draw or Over 2.5' }, match11).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '856', market: 'Draw or Over 2.5' }, match21).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '856', market: 'Draw or Over 2.5' }, match10).status, 'lost')

  // 861 Draw or GG
  assert.equal(evaluateLegAgainstResult({ marketId: '861', market: 'Draw or GG' }, match21).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '861', market: 'Draw or GG' }, match10).status, 'lost')

  // 863 Home or Any Clean Sheet
  assert.equal(evaluateLegAgainstResult({ marketId: '863', market: 'Arsenal or Any Clean Sheet' }, match02).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '863', market: 'Arsenal or Any Clean Sheet' }, match11).status, 'lost')

  // 864 Draw or Any Clean Sheet
  assert.equal(evaluateLegAgainstResult({ marketId: '864', market: 'Draw or Any Clean Sheet' }, match11).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '864', market: 'Draw or Any Clean Sheet' }, match02).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '864', market: 'Draw or Any Clean Sheet' }, match21).status, 'lost')

  // 865 Away or Any Clean Sheet
  assert.equal(evaluateLegAgainstResult({ marketId: '865', market: 'Chelsea or Any Clean Sheet' }, match10).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '865', market: 'Chelsea or Any Clean Sheet' }, match21).status, 'lost')

  // 800833 GG or Over 2.5
  assert.equal(evaluateLegAgainstResult({ marketId: '800833', market: 'GG or Over 2.5 Goals' }, match11).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '800833', market: 'GG or Over 2.5 Goals' }, match10).status, 'lost')

  // 1179 1st Half Result or Match Result
  assert.equal(evaluateLegAgainstResult({ marketId: '1179', market: '1st Half Result or Match Result: Home' }, match11).status, 'won')
  assert.equal(evaluateLegAgainstResult({ marketId: '1179', market: '1st Half Result or Match Result: Away' }, match11).status, 'lost')
})
