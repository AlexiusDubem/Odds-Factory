import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBotIntent, parseExcludedMarketsFromText } from '../bot-parser.js'
import chatHandler from '../../chat.js'

test('parseExcludedMarketsFromText handles negations without breaking Draw No Bet', () => {
  const ex1 = parseExcludedMarketsFromText('10 odds no handicap')
  assert.deepEqual(ex1.excludedMarkets, ['handicap'])
  assert.deepEqual(ex1.excludedBalanceGroups, [])

  const ex2 = parseExcludedMarketsFromText('15 odds no corners without 1st half')
  assert.deepEqual(ex2.excludedMarkets, ['corners'])
  assert.deepEqual(ex2.excludedBalanceGroups, ['first_half'])

  const dnb = parseExcludedMarketsFromText('5 odds draw no bet')
  assert.deepEqual(dnb.excludedMarkets, [])
  assert.match(dnb.cleanedText, /draw no bet/)
})

test('parseBotIntent parses exclusions, OR-combos, football-only sports, and slip edit commands', () => {
  const noHcp = parseBotIntent('10 odds no handicap')
  assert.equal(noHcp.mode, 'build_ticket')
  assert.equal(noHcp.targetOdds, 10)
  assert.deepEqual(noHcp.markets, ['ALL'])
  assert.deepEqual(noHcp.excludedMarkets, ['handicap'])
  assert.equal(noHcp.strictMarketsOnly, false)
  assert.deepEqual(noHcp.strictMarketIds, [])

  const combo = parseBotIntent('10 odds away or over 2.5')
  assert.equal(combo.mode, 'build_ticket')
  assert.deepEqual(combo.markets, ['combos'])
  assert.deepEqual(combo.strictMarketIds, ['858'])

  const nba = parseBotIntent('NBA 5 odds')
  assert.equal(nba.mode, 'build_ticket')
  assert.equal(nba.sport, 'basketball')
  assert.equal(nba.targetOdds, 5)

  const tennis = parseBotIntent('Tennis 5 odds')
  assert.equal(tennis.mode, 'unsupported_sport')
  assert.match(tennis.reply, /football, basketball, and ice hockey/i)

  const rmLeg = parseBotIntent('remove leg 2', { hasCurrentPicks: true })
  assert.equal(rmLeg.mode, 'edit_slip')
  assert.equal(rmLeg.editAction, 'remove')
  assert.equal(rmLeg.targetLegIndex, 2)

  const rmHcp = parseBotIntent('remove handicap', { hasCurrentPicks: true })
  assert.equal(rmHcp.mode, 'edit_slip')
  assert.equal(rmHcp.editAction, 'remove')
  assert.deepEqual(rmHcp.excludedMarkets, ['handicap'])
  assert.equal(rmHcp.targetTeam, null)

  const swap = parseBotIntent('swap Arsenal', { hasCurrentPicks: true })
  assert.equal(swap.mode, 'edit_slip')
  assert.equal(swap.editAction, 'swap')

  const chg = parseBotIntent('change leg 1 to over 2.5', { hasCurrentPicks: true })
  assert.equal(chg.mode, 'edit_slip')
  assert.equal(chg.editAction, 'change_market')
  assert.equal(chg.targetLegIndex, 1)
})

test('E2E chatHandler "10 odds no handicap" returns zero handicap legs and keeps balanced mix', async () => {
  const slate = [
    { id: 'h1', eventId: 'e1', matchLabel: 'A vs B', homeTeam: 'A', awayTeam: 'B', league: 'EPL', market: 'Handicap 0:1', marketName: 'Handicap', marketFamily: 'handicap', marketId: '14', outcomeId: '1', odds: 1.55, probability: 0.72, rawModelProbability: 0.72, probabilitySource: 'model' },
    { id: 'g1', eventId: 'e1', matchLabel: 'A vs B', homeTeam: 'A', awayTeam: 'B', league: 'EPL', market: 'Over 1.5', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.48, probability: 0.74, rawModelProbability: 0.74, probabilitySource: 'model' },
    { id: 'h2', eventId: 'e2', matchLabel: 'C vs D', homeTeam: 'C', awayTeam: 'D', league: 'EPL', market: 'Asian Handicap -1.5', marketName: 'Asian Handicap', marketFamily: 'handicap', marketId: '16', outcomeId: '1', odds: 1.65, probability: 0.70, rawModelProbability: 0.70, probabilitySource: 'model' },
    { id: 'd2', eventId: 'e2', matchLabel: 'C vs D', homeTeam: 'C', awayTeam: 'D', league: 'EPL', market: 'Double Chance: 1X', marketName: 'Double Chance', marketFamily: 'double_chance', marketId: '10', outcomeId: '9', odds: 1.45, probability: 0.75, rawModelProbability: 0.75, probabilitySource: 'model' },
    { id: 'm3', eventId: 'e3', matchLabel: 'E vs F', homeTeam: 'E', awayTeam: 'F', league: 'EPL', market: '1X2: Home', marketName: '1X2', marketFamily: 'match_result', marketId: '1', outcomeId: '1', odds: 1.62, probability: 0.68, rawModelProbability: 0.68, probabilitySource: 'model' },
    { id: 'b4', eventId: 'e4', matchLabel: 'G vs H', homeTeam: 'G', awayTeam: 'H', league: 'EPL', market: 'BTTS: Yes', marketName: 'GG/NG', marketFamily: 'btts', marketId: '29', outcomeId: '74', odds: 1.60, probability: 0.66, rawModelProbability: 0.66, probabilitySource: 'model' },
    { id: 'g5', eventId: 'e5', matchLabel: 'I vs J', homeTeam: 'I', awayTeam: 'J', league: 'EPL', market: 'Over 2.5', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=2.5', odds: 1.68, probability: 0.65, rawModelProbability: 0.65, probabilitySource: 'model' },
    { id: 'e6p', eventId: 'e6', matchLabel: 'K vs L', homeTeam: 'K', awayTeam: 'L', league: 'EPL', market: '1UP: Home', marketName: '1X2 - 1UP', marketFamily: 'early_payout', marketId: '60200', outcomeId: '1', odds: 1.48, probability: 0.71, probabilitySource: 'market-based' },
  ]

  let payload = null
  const res = { status() { return this }, setHeader() {}, json(d) { payload = d; return this } }
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: '10 odds no handicap' } },
    res,
    { fetchSlate: async () => slate, callGemini: async () => null }
  )

  assert.equal(payload.mode, 'build_ticket')
  assert.ok(payload.slip && payload.slip.picks.length >= 4)
  for (const leg of payload.slip.picks) {
    assert.notEqual(leg.marketFamily, 'handicap', `Excluded handicap leaked: ${leg.market}`)
    assert.notEqual(leg.marketId, '14')
    assert.notEqual(leg.marketId, '16')
  }
})

test('E2E chatHandler resolves team-named OR-combos (860/858) and avoids "using only ALL" on empty slate', async () => {
  const comboSlate = [
    { id: 'c1', eventId: 'e10', matchLabel: 'Burnley vs Sheffield United', homeTeam: 'Burnley', awayTeam: 'Sheffield United', league: 'Championship', market: 'Burnley or GG', marketName: 'Home Team or GG', marketFamily: 'combos', marketId: '860', outcomeId: '1', odds: 1.38, probability: 0.72, probabilitySource: 'market-based' },
    { id: 'c2', eventId: 'e11', matchLabel: 'Leeds vs Everton', homeTeam: 'Leeds', awayTeam: 'Everton', league: 'Championship', market: 'Everton or Over 2.5', marketName: 'Away or Over 2.5', marketFamily: 'combos', marketId: '858', outcomeId: '1', odds: 1.44, probability: 0.68, probabilitySource: 'market-based' },
  ]

  let homeOrGg = null
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: '10 odds home or gg' } },
    { status() { return this }, setHeader() {}, json(d) { homeOrGg = d; return this } },
    { fetchSlate: async () => comboSlate, callGemini: async () => null }
  )
  assert.equal(homeOrGg.mode, 'build_ticket')
  assert.ok(homeOrGg.slip && homeOrGg.slip.picks.length === 1)
  assert.equal(homeOrGg.slip.picks[0].marketId, '860')

  let awayOrO25 = null
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: '10 odds away or over 2.5' } },
    { status() { return this }, setHeader() {}, json(d) { awayOrO25 = d; return this } },
    { fetchSlate: async () => comboSlate, callGemini: async () => null }
  )
  assert.equal(awayOrO25.mode, 'build_ticket')
  assert.ok(awayOrO25.slip && awayOrO25.slip.picks.length === 1)
  assert.equal(awayOrO25.slip.picks[0].marketId, '858')

  let emptyNoHcp = null
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: '10 odds no handicap' } },
    { status() { return this }, setHeader() {}, json(d) { emptyNoHcp = d; return this } },
    { fetchSlate: async () => [], callGemini: async () => null }
  )
  assert.equal(emptyNoHcp.slip, null)
  assert.doesNotMatch(emptyNoHcp.reply, /using only ALL/i)
  assert.match(emptyNoHcp.reply, /excluding handicap/i)
})
