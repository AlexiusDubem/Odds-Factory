import test from 'node:test'
import assert from 'node:assert/strict'
import { extractRequestedMarkets, parseTargetOddsFromText } from '../bot-parser.js'
import { getSportyMarketFamily, evaluateMarketWithOpta, scoreSportyOutcomeWithOpta } from '../opta-engine.js'
import { computeDixonColesProbs } from '../opta-score-grid.js'
import { isUnmodelledMarket, getPickRatingLabel } from '../probability-labels.js'
import { evaluateLegAgainstResult } from '../rollover-settlement.js'
import { formatNaturalSlipMessage } from '../bot-brain.js'
import bookHandler from '../../book.js'
import loadHandler from '../../load.js'

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this },
    setHeader() {},
    json(d) { this.body = d; return this },
  }
}

test('Football.com & SportyBet dual booking returns both URLs and fails over cleanly', async () => {
  const calls = []
  const postShareImpl = async (selections, _device, _source, _region = 'ng', bookmaker = 'sportybet') => {
    calls.push({ bookmaker, count: selections.length })
    if (bookmaker === 'sportybet') {
      return { data: { bizCode: 19411, message: 'Rate limited' } }
    }
    return {
      data: {
        bizCode: 10000,
        data: { shareCode: 'UWF249', shareURL: 'https://www.football.com/ng/?shareCode=UWF249' },
      },
    }
  }

  const res = createMockRes()
  await bookHandler(
    { method: 'POST', body: { selections: [{ eventId: 'sr:match:72221566', marketId: '60301', outcomeId: '74' }] } },
    res,
    { postShare: postShareImpl }
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.shareCode, 'UWF249')
  assert.equal(res.body.sportybetUrl, 'https://www.sportybet.com/ng/?shareCode=UWF249')
  assert.equal(res.body.footballComUrl, 'https://www.football.com/ng/?shareCode=UWF249')
  assert.deepEqual(res.body.bookmakers, ['sportybet', 'football.com'])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].bookmaker, 'sportybet')
  assert.equal(calls[1].bookmaker, 'football')
})

test('api/load extracts shareCode from Football.com URLs and fails over between SportyBet and Football.com', async () => {
  const seen = []
  const fetchShareCodeImpl = async (code, region, bookmaker) => {
    seen.push({ code, region, bookmaker })
    if (bookmaker === 'football') return null
    return { bizCode: 10000, data: { outcomes: [{ eventId: 'sr:match:72221566' }] } }
  }

  const res = createMockRes()
  await loadHandler(
    { method: 'GET', query: { code: 'https://www.football.com/ng/?shareCode=UWF249' } },
    res,
    { fetchShareCodeImpl }
  )
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.bizCode, 10000)
  assert.equal(seen[0].code, 'UWF249')
  assert.equal(seen[0].bookmaker, 'football')
  assert.equal(seen[1].bookmaker, 'sportybet')
})

test('bot-brain includes both SportyBet and Football.com open links for WhatsApp and Telegram', () => {
  const slip = {
    bookingCode: 'UWF249',
    combinedOdds: 5.4,
    picks: [
      { matchLabel: 'Leeds vs Everton', market: 'Any Team 2UP (Yes)', odds: 1.54, probability: 0.62, marketId: '60301', marketFamily: 'early_payout' },
    ],
  }
  const waMsg = formatNaturalSlipMessage({ success: true, reply: 'Got your 2UP slip ready.', slip }, { channel: 'whatsapp' })
  assert.ok(waMsg.includes('https://www.sportybet.com/ng/?shareCode=UWF249'))
  assert.ok(waMsg.includes('https://www.football.com/ng/?shareCode=UWF249'))

  const tgMsg = formatNaturalSlipMessage({ success: true, reply: 'Got your 2UP slip ready.', slip }, { channel: 'telegram' })
  assert.ok(tgMsg.includes('Open on SportyBet'))
  assert.ok(tgMsg.includes('Open on Football.com'))
})

test('bot-parser understands Any Team 2UP (including voice-to-text "any team to up") and new Football.com options', () => {
  const voice2up = extractRequestedMarkets('Give me 10 odds any team to up today')
  assert.deepEqual(voice2up.markets, ['early_payout'])
  assert.deepEqual(voice2up.strictMarketIds, ['60301'])
  assert.equal(parseTargetOddsFromText('Give me 10 odds any team to up today'), 10)

  const exact2up = extractRequestedMarkets('5 odds any team 2up')
  assert.deepEqual(exact2up.markets, ['early_payout'])
  assert.deepEqual(exact2up.strictMarketIds, ['60301'])
  assert.equal(parseTargetOddsFromText('5 odds any team 2up'), 5)

  const drawSave = extractRequestedMarkets('Book 8 odds drawsave')
  assert.deepEqual(drawSave.markets, ['early_payout'])
  assert.deepEqual(drawSave.strictMarketIds, ['60101'])

  const anyO15 = extractRequestedMarkets('12 odds any team over 1.5')
  assert.deepEqual(anyO15.markets, ['specials'])
  assert.deepEqual(anyO15.strictMarketIds, ['60045'])

  const hsh = extractRequestedMarkets('6 odds highest scoring half')
  assert.deepEqual(hsh.markets, ['halves'])
  assert.ok(hsh.strictMarketIds.includes('52'))

  const noDrawBtts = extractRequestedMarkets('10 odds no draw & btts')
  assert.deepEqual(noDrawBtts.markets, ['combos'])
  assert.deepEqual(noDrawBtts.strictMarketIds, ['900041'])

  const bothHalves = extractRequestedMarkets('7 odds goal in both halves')
  assert.deepEqual(bothHalves.markets, ['specials'])
  assert.deepEqual(bothHalves.strictMarketIds, ['900984'])
})

test('Any Team 2UP (60301) and newly imported options score cleanly and remain honestly labelled market-based', () => {
  assert.equal(getSportyMarketFamily('60301', 'Any Team 2UP'), 'early_payout')
  assert.equal(getSportyMarketFamily('60101', '1X2 - DrawSave'), 'early_payout')
  assert.equal(getSportyMarketFamily('60045', 'Any Team Over 1.5'), 'specials')
  assert.equal(getSportyMarketFamily('52', 'Highest Scoring Half'), 'halves')
  assert.equal(getSportyMarketFamily('900041', 'No Draw & BTTS'), 'combos')
  assert.equal(getSportyMarketFamily('800063', 'Match Cards'), 'cards')
  assert.equal(getSportyMarketFamily('162', 'Corners 1X2'), 'corners')

  const probs = computeDixonColesProbs(1.65, 1.15)
  assert.ok(probs.anyTeamOver1_5 > 0.5 && probs.anyTeamOver1_5 < 0.95)
  assert.ok(probs.noDrawAndBtts > 0.15 && probs.noDrawAndBtts < 0.65)
  assert.ok(Math.abs((probs.highestScoringHalf1H + probs.highestScoringHalf2H + probs.highestScoringHalfEq) - 1) < 0.01)

  const opta = { probs, lambdaHome: 1.65, lambdaAway: 1.15, flags: {}, isMarketConsensus: true }
  const ev2up = evaluateMarketWithOpta(opta, '60301', 'Any Team 2UP', 'Yes', '', 1.54, 'Leeds United', 'Everton')
  assert.ok(ev2up.blendedProb > 0.45 && ev2up.blendedProb < 0.90)

  const scored2up = scoreSportyOutcomeWithOpta('60301', 'Any Team 2UP', '', '74', 'Yes', 1.54, opta, 'Leeds United', 'Everton', 'Premier League', { requirePositiveOpta: false })
  assert.ok(scored2up)
  assert.equal(scored2up.market, 'Any Team 2UP (Yes)')
  assert.equal(scored2up.marketFamily, 'early_payout')
  assert.equal(isUnmodelledMarket(scored2up), true)
  assert.equal(getPickRatingLabel(scored2up), 'market-based')

  const scoredAnyO15 = scoreSportyOutcomeWithOpta('60045', 'Any Team Over 1.5', '', '74', 'Yes', 1.38, opta, 'Leeds United', 'Everton', 'Premier League', { requirePositiveOpta: false })
  assert.ok(scoredAnyO15)
  assert.equal(scoredAnyO15.market, 'Any Team Over 1.5 Goals (Yes)')
  assert.equal(getPickRatingLabel(scoredAnyO15), 'market-based')
})

test('rollover-settlement grades Any Team 2UP (Yes/No), Any Team Over 1.5, Highest Scoring Half, No Draw & BTTS, and Goal in Both Halves', () => {
  // In-play 2-0 lead pulled back to 2-2 FT -> Any Team 2UP (Yes) WINS, (No) LOSES
  const comebackRes = {
    isFinished: true,
    homeTeam: 'Leeds United',
    awayTeam: 'Everton',
    homeScore: 2,
    awayScore: 2,
    htHomeScore: 2,
    htAwayScore: 0,
    timeline: { maxHomeLead: 2, maxAwayLead: 0, htHome: 2, htAway: 0 },
  }
  assert.equal(
    evaluateLegAgainstResult({ market: 'Any Team 2UP (Yes)', marketId: '60301', homeTeam: 'Leeds United', awayTeam: 'Everton' }, comebackRes).status,
    'won'
  )
  assert.equal(
    evaluateLegAgainstResult({ market: 'Any Team 2UP (No)', marketId: '60301', homeTeam: 'Leeds United', awayTeam: 'Everton' }, comebackRes).status,
    'lost'
  )
  // Any Team Over 1.5 (60045) on 2-2 -> WON
  assert.equal(
    evaluateLegAgainstResult({ market: 'Any Team Over 1.5 Goals (Yes)', marketId: '60045' }, comebackRes).status,
    'won'
  )
  // No Draw & BTTS (900041) on 2-2 -> LOST (it's a draw)
  assert.equal(
    evaluateLegAgainstResult({ market: 'No Draw & BTTS (Yes)', marketId: '900041' }, comebackRes).status,
    'lost'
  )
  // No Draw & BTTS (900041) on 2-1 -> WON
  const winBttsRes = {
    isFinished: true,
    homeScore: 2,
    awayScore: 1,
    htHomeScore: 1,
    htAwayScore: 0,
    timeline: { maxHomeLead: 2, maxAwayLead: 0, htHome: 1, htAway: 0 },
  }
  assert.equal(
    evaluateLegAgainstResult({ market: 'No Draw & BTTS (Yes)', marketId: '900041' }, winBttsRes).status,
    'won'
  )
  // Highest Scoring Half (52) on 1H=1 goal, 2H=2 goals -> 2nd half WON, 1st half LOST
  assert.equal(
    evaluateLegAgainstResult({ market: 'Highest Scoring Half (2nd half)', marketId: '52' }, winBttsRes).status,
    'won'
  )
  assert.equal(
    evaluateLegAgainstResult({ market: 'Highest Scoring Half (1st half)', marketId: '52' }, winBttsRes).status,
    'lost'
  )
  // Goal in Both Halves (900984) on HT 1-0, FT 2-1 -> WON
  assert.equal(
    evaluateLegAgainstResult({ market: 'Goal in Both Halves (Yes)', marketId: '900984' }, winBttsRes).status,
    'won'
  )
})
