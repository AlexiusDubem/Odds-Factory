import test from 'node:test'
import assert from 'node:assert/strict'

import { MARKET_RULES_CATALOG, lookupMarketRules, formatMarketRulesContext } from '../market-rules.js'
import { evaluateLegAgainstResult } from '../rollover-settlement.js'
import {
  applyAiResponseGuardrails,
  isNewYear2027GreetingWindow,
  shouldIncludeNewYearGreeting,
} from '../ai-guardrails.js'
import { computeSlipMetrics } from '../probability-labels.js'
import chatHandler from '../../chat.js'

test('market-rules catalog covers all 9 football categories and resolves rule queries accurately', () => {
  const categories = new Set(MARKET_RULES_CATALOG.map((r) => r.category))
  assert.ok(categories.has('Match Result, Early Payout & Handicaps'))
  assert.ok(categories.has('Goals, GG/NG & Scores'))
  assert.ok(categories.has('Goals in a Row / Goal Streaks'))
  assert.ok(categories.has('Combo Markets (AND / OR)'))
  assert.ok(categories.has('Half-Time / Full-Time & Halves'))
  assert.ok(categories.has('Corners'))
  assert.ok(categories.has('Bookings & Cards'))
  assert.ok(categories.has('Time Interval Markets'))
  assert.ok(categories.has('Player & Stat Markets'))
  assert.ok(categories.has('Overtime & Penalty Shootout'))

  const eg = lookupMarketRules('How does Over/Under EarlyGoals settle?')
  assert.ok(eg.length > 0)
  assert.match(eg[0].rule, /9:59/)
  assert.match(eg[0].rule, /29:59/)
  assert.match(eg[0].rule, /49:59/)

  const hnb = lookupMarketRules('Explain Home No Bet and Away No Bet')
  assert.ok(hnb.some((r) => /Home No Bet/i.test(r.name)))

  const cards = lookupMarketRules('How many booking points is a red card?')
  assert.ok(cards.some((r) => /25/.test(r.rule) && /35/.test(r.rule)))

  const streaks = formatMarketRulesContext('any team to score 2 goals in a row')
  assert.match(streaks, /consecutive unanswered goals/i)
})

test('rollover-settlement accurately settles Home/Away No Bet, Never Down, EarlyGoals, and Goals in a Row', () => {
  // Home No Bet: Home win = void, Draw = won when Draw backed
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Home No Bet: Draw', marketName: 'Home No Bet' },
      { isFinished: true, homeScore: 2, awayScore: 1 }
    ).status,
    'void'
  )
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Away No Bet: Home', marketName: 'Away No Bet' },
      { isFinished: true, homeScore: 0, awayScore: 2 }
    ).status,
    'void'
  )

  // 1X2 - Never Down: won when never trailed; lost when came from behind
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: '1X2 - Never Down: Home', marketId: '60210' },
      { isFinished: true, homeScore: 2, awayScore: 1, timeline: { maxHomeLead: 2, maxAwayLead: 0, htHome: 1, htAway: 0 } }
    ).status,
    'won'
  )
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: '1X2 - Never Down: Home', marketId: '60210' },
      { isFinished: true, homeScore: 2, awayScore: 1, timeline: { maxHomeLead: 1, maxAwayLead: 1, htHome: 0, htAway: 1 } }
    ).status,
    'lost'
  )

  // EarlyGoals: Over 1.5 wins early if 1 goal scored by 9:59 even when FT is 1-0!
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Over 1.5', marketName: 'Over/Under EarlyGoals', marketId: '60180' },
      {
        isFinished: true,
        homeScore: 1,
        awayScore: 0,
        timeline: { goalEvents: [{ min: 7, side: 'home' }], htHome: 1, htAway: 0 },
      }
    ).status,
    'won'
  )
  // EarlyGoals: Over 1.5 loses when single goal comes at 55' (after 9:59 and FT is 1-0)
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Over 1.5', marketName: 'Over/Under EarlyGoals', marketId: '60180' },
      {
        isFinished: true,
        homeScore: 1,
        awayScore: 0,
        timeline: { goalEvents: [{ min: 55, side: 'home' }], htHome: 0, htAway: 0 },
      }
    ).status,
    'lost'
  )

  // Goals in a Row: alternating 2-2 (H, A, H, A) -> max streak 1 -> lost
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Any Team 2+ Goals in a Row (Yes)', marketId: '60010' },
      {
        isFinished: true,
        homeScore: 2,
        awayScore: 2,
        timeline: {
          goalEvents: [
            { min: 10, side: 'home' },
            { min: 20, side: 'away' },
            { min: 50, side: 'home' },
            { min: 70, side: 'away' },
          ],
          maxHomeStreak: 1,
          maxAwayStreak: 1,
          maxAnyStreak: 1,
        },
      }
    ).status,
    'lost'
  )
  // Goals in a Row: H, H, A -> max streak 2 -> won
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Home Team 2+ Goals in a Row (Yes)', marketId: '60011' },
      {
        isFinished: true,
        homeScore: 2,
        awayScore: 1,
        timeline: {
          goalEvents: [
            { min: 10, side: 'home' },
            { min: 25, side: 'home' },
            { min: 80, side: 'away' },
          ],
          maxHomeStreak: 2,
          maxAwayStreak: 1,
          maxAnyStreak: 2,
        },
      }
    ).status,
    'won'
  )
})

test('rollover-settlement accurately settles Halves, Exact Goals, Odd/Even, Teams to Score, Multiscores, Winning Margin, Corners 1X2 & Sending Off', () => {
  const match = {
    isFinished: true,
    homeScore: 3,
    awayScore: 1,
    htHomeScore: 1,
    htAwayScore: 0,
    homeCorners: 7,
    awayCorners: 4,
    cornersTotal: 11,
    homeCards: 2,
    awayCards: 4,
    cardsTotal: 6,
    homeRedCards: 0,
    awayRedCards: 1,
  }

  // Home Win Both Halves (1H 1-0, 2H 2-1 -> won both!)
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Home Team to Win Both Halves (Yes)' }, match).status,
    'won'
  )
  // Both Halves Under 1.5 (1H=1 < 1.5, 2H=3 > 1.5 -> lost)
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Both Halves Under 1.5 (Yes)' }, match).status,
    'lost'
  )
  // Winning Margin: Home by 2 (3-1 -> diff 2 -> won)
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Winning Margin: Home by 2', marketId: '15' }, match).status,
    'won'
  )
  // Exact Goals: 4 -> won
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Exact Goals: 4' }, match).status,
    'won'
  )
  // Multigoals 4+ -> won
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Multigoals: 4+' }, match).status,
    'won'
  )
  // Multiscores 2:1, 3:1, 4:1 -> won
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Multiscores: 2:1, 3:1, 4:1' }, match).status,
    'won'
  )
  // Teams to Score: Both -> won; Home Only -> lost
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Teams to Score: Both Teams', marketId: '30' }, match).status,
    'won'
  )
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Teams to Score: Only Home', marketId: '30' }, match).status,
    'lost'
  )
  // Team Odd/Even: Away scored 1 (odd) -> won; 0 goals is Even!
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Away Team Odd/Even: Odd' }, match).status,
    'won'
  )
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Odd/Even: Even' }, { isFinished: true, homeScore: 0, awayScore: 0 }).status,
    'won'
  )
  // Corners 1X2: Home (7 vs 4) -> won
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Corners - 1X2: Home', marketId: '162' }, match).status,
    'won'
  )
  // Sending Off: Away Yes (1 red) -> won; Home Yes (0 red) -> lost
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Away Team Sending Off: Yes' }, match).status,
    'won'
  )
  assert.equal(
    evaluateLegAgainstResult({ homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Home Team Sending Off: Yes' }, match).status,
    'lost'
  )
  // 1H Draw No Bet on 0-0 HT -> void
  assert.equal(
    evaluateLegAgainstResult(
      { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: '1st Half - Draw No Bet: Home' },
      { isFinished: true, homeScore: 1, awayScore: 0, htHomeScore: 0, htAwayScore: 0 }
    ).status,
    'void'
  )
})

test('ai-guardrails protects natural AI prose, strips win promises/Opta leaks, and gates 2027 New Year greeting strictly once', () => {
  const guarded = applyAiResponseGuardrails(
    'This is a 100% sure fixed match backed by Opta and FotMob stats.\n━━━━━━━━━━\nEnjoy the match!'
  )
  assert.doesNotMatch(guarded, /100%\s*sure/i)
  assert.doesNotMatch(guarded, /fixed match/i)
  assert.doesNotMatch(guarded, /\bOpta\b/i)
  assert.doesNotMatch(guarded, /\bFotMob\b/i)
  assert.doesNotMatch(guarded, /━━━━/)
  assert.match(guarded, /Enjoy the match!/)

  // Date window: Jan 1-3, 2027 WAT only
  assert.equal(isNewYear2027GreetingWindow(Date.UTC(2027, 0, 1, 10, 0, 0)), true)
  assert.equal(isNewYear2027GreetingWindow(Date.UTC(2027, 0, 3, 22, 0, 0)), true)
  assert.equal(isNewYear2027GreetingWindow(Date.UTC(2027, 0, 4, 10, 0, 0)), false)
  assert.equal(isNewYear2027GreetingWindow(Date.UTC(2026, 11, 31, 10, 0, 0)), false)

  // One-time guard: true ONLY on turn 1 with empty history and !alreadyGreeted
  const nyTs = Date.UTC(2027, 0, 1, 12, 0, 0)
  assert.equal(shouldIncludeNewYearGreeting({ history: [], alreadyGreeted: false, nowMs: nyTs }), true)
  assert.equal(shouldIncludeNewYearGreeting({ history: [{ role: 'user', text: 'hi' }], alreadyGreeted: false, nowMs: nyTs }), false)
  assert.equal(shouldIncludeNewYearGreeting({ history: [], alreadyGreeted: true, nowMs: nyTs }), false)

  // Humanized negative EV warning stays human-friendly AND keeps "negative expected return"
  const metrics = computeSlipMetrics([
    { odds: 1.5, probability: 0.55 },
    { odds: 1.5, probability: 0.55 },
  ])
  assert.equal(metrics.isNegativeExpectedReturn, true)
  assert.match(metrics.warning, /negative expected return/i)
  assert.match(metrics.warning, /bookmaker margin|stake light/i)
})

test('api/chat resolves football.com bookmaker preference and grounds market-rule QA via market-rules.js', async () => {
  let capturedPrompt = ''
  let statusCode = 0
  let jsonBody = null

  await chatHandler(
    {
      method: 'POST',
      headers: {},
      body: {
        message: 'How does Over/Under EarlyGoals settle on football.com?',
        history: [],
        bookmaker: 'football',
      },
    },
    {
      status(code) { statusCode = code; return this },
      setHeader() {},
      json(payload) { jsonBody = payload; return this },
    },
    {
      callGemini: async ({ prompt }) => {
        capturedPrompt = prompt
        return 'EarlyGoals pays out early if the goal trigger lands before the cutoff (1 goal by 9:59 for Over 1.5, 2 by 29:59 for Over 2.5, 3 by 49:59 for Over 3.5), otherwise it settles on full-time goals.'
      },
    }
  )

  assert.equal(statusCode, 200)
  assert.equal(jsonBody.success, true)
  assert.equal(jsonBody.bookmaker, 'football')
  assert.match(capturedPrompt, /9:59/)
  assert.match(capturedPrompt, /Football\.com/)
  assert.match(jsonBody.reply, /EarlyGoals/)
})

test('parseBotIntent handles "No, the option is underdog team 2UP. No" without falsely excluding 2UP', async () => {
  const { parseBotIntent } = await import('../bot-parser.js')
  const msg = 'No, the option is underdog team 2UP. No\nEg, home team 2up no\nAway team 2up no\nDepends on the one that is underdog\nBook on football.com'
  const intent = parseBotIntent(msg)
  assert.equal(intent.mode, 'build_ticket')
  assert.deepEqual(intent.excludedMarkets, [])
  assert.deepEqual(intent.strictMarketIds, ['60304', '60307'])
  assert.equal(intent.teamSideRule, 'underdog')
  assert.equal(intent.outcomePolarity, 'no')
  assert.equal(intent.autoBookRequested, true)
})

test('custom-market-scanner resolves underdog Home/Away Team 2UP No accurately from live 1X2 odds', async () => {
  const { resolveCustomPickFromEvent } = await import('../custom-market-scanner.js')
  const awayUnderdogEv = {
    eventId: 'sr:match:9001',
    homeTeamName: 'Liverpool',
    awayTeamName: 'Coventry City',
    estimateStartTime: Date.now() + 7200 * 1000,
    markets: [
      { id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '1.23' }, { id: '2', desc: 'Draw', odds: '7.00' }, { id: '3', desc: 'Away', odds: '8.84' }] },
      { id: '60304', desc: 'Home Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '1.49' }, { id: '76', desc: 'No', odds: '2.51' }] },
      { id: '60307', desc: 'Away Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '9.67' }, { id: '76', desc: 'No', odds: '1.03' }] },
    ],
  }
  const homeUnderdogEv = {
    eventId: 'sr:match:9002',
    homeTeamName: 'Espanyol',
    awayTeamName: 'Barcelona',
    estimateStartTime: Date.now() + 7200 * 1000,
    markets: [
      { id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '7.50' }, { id: '2', desc: 'Draw', odds: '5.10' }, { id: '3', desc: 'Away', odds: '1.35' }] },
      { id: '60304', desc: 'Home Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '11.20' }, { id: '76', desc: 'No', odds: '1.04' }] },
      { id: '60307', desc: 'Away Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '1.55' }, { id: '76', desc: 'No', odds: '2.35' }] },
    ],
  }
  const coinFlipEv = {
    eventId: 'sr:match:9003',
    homeTeamName: 'Team A',
    awayTeamName: 'Team B',
    estimateStartTime: Date.now() + 7200 * 1000,
    markets: [
      { id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '2.60' }, { id: '2', desc: 'Draw', odds: '3.10' }, { id: '3', desc: 'Away', odds: '2.70' }] },
      { id: '60304', desc: 'Home Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '3.10' }, { id: '76', desc: 'No', odds: '1.35' }] },
      { id: '60307', desc: 'Away Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '3.20' }, { id: '76', desc: 'No', odds: '1.33' }] },
    ],
  }

  const p1 = resolveCustomPickFromEvent(awayUnderdogEv, 'England · FA Cup', {
    strictMarketIds: ['60304', '60307'],
    teamSideRule: 'underdog',
    outcomePolarity: 'no',
    bookmaker: 'football',
  })
  assert.equal(p1.marketId, '60307')
  assert.equal(p1.outcomeId, '76')
  assert.equal(p1.market, 'Away Team 2UP: No')
  assert.equal(p1.odds, 1.03)
  assert.match(p1.modelRationale, /Coventry City.*underdogs/i)

  const p2 = resolveCustomPickFromEvent(homeUnderdogEv, 'Spain · LaLiga', {
    strictMarketIds: ['60304', '60307'],
    teamSideRule: 'underdog',
    outcomePolarity: 'no',
    bookmaker: 'football',
  })
  assert.equal(p2.marketId, '60304')
  assert.equal(p2.outcomeId, '76')
  assert.equal(p2.market, 'Home Team 2UP: No')
  assert.equal(p2.odds, 1.04)
  assert.match(p2.modelRationale, /Espanyol.*underdogs/i)

  const p3 = resolveCustomPickFromEvent(coinFlipEv, 'Even League', {
    strictMarketIds: ['60304', '60307'],
    teamSideRule: 'underdog',
    outcomePolarity: 'no',
    bookmaker: 'football',
  })
  assert.equal(p3, null)
})

test('api/chat builds Underdog Team 2UP No slip and auto-books directly on Football.com', async () => {
  let bookedBookmaker = null
  let statusCode = 0
  let jsonBody = null

  await chatHandler(
    {
      method: 'POST',
      headers: {},
      body: {
        message: 'No, the option is underdog team 2UP. No\nEg, home team 2up no\nAway team 2up no\nDepends on the one that is underdog\nBook on football.com',
        history: [{ role: 'user', text: 'Give me 2 odds' }],
      },
    },
    {
      status(code) { statusCode = code; return this },
      setHeader() {},
      json(payload) { jsonBody = payload; return this },
    },
    {
      callGemini: async () => null,
      scanCustomMarkets: async ({ bookmaker, teamSideRule, outcomePolarity }) => {
        assert.equal(bookmaker, 'football')
        assert.equal(teamSideRule, 'underdog')
        assert.equal(outcomePolarity, 'no')
        return [
          {
            id: 'c1', eventId: 'sr:match:101', sport: 'football', homeTeam: 'Liverpool', awayTeam: 'Coventry',
            matchLabel: 'Liverpool vs Coventry', league: 'FA Cup', kickoff: '15:00 WAT',
            market: 'Away Team 2UP: No', marketName: 'Away Team 2UP', marketFamily: 'early_payout',
            marketId: '60307', outcomeId: '76', specifier: '', odds: 1.45,
            probability: 0.68, rawModelProbability: null, marketProbability: 0.68,
            probabilitySource: 'market-based', ratingLabel: 'market-based', edge: null,
            modelRationale: 'Coventry are @5.20 underdogs; Away Team 2UP: No wins unless Coventry lead by two goals.',
          },
          {
            id: 'c2', eventId: 'sr:match:102', sport: 'football', homeTeam: 'Espanyol', awayTeam: 'Barcelona',
            matchLabel: 'Espanyol vs Barcelona', league: 'LaLiga', kickoff: '18:00 WAT',
            market: 'Home Team 2UP: No', marketName: 'Home Team 2UP', marketFamily: 'early_payout',
            marketId: '60304', outcomeId: '76', specifier: '', odds: 1.42,
            probability: 0.70, rawModelProbability: null, marketProbability: 0.70,
            probabilitySource: 'market-based', ratingLabel: 'market-based', edge: null,
            modelRationale: 'Espanyol are @5.80 underdogs; Home Team 2UP: No wins unless Espanyol lead by two goals.',
          },
        ]
      },
      bookHandler: async (req, res) => {
        bookedBookmaker = req.body.bookmaker
        return res.status(200).json({
          success: true,
          shareCode: 'FB2UP9',
          footballComUrl: 'https://www.football.com/ng/?shareCode=FB2UP9',
          sportybetUrl: 'https://www.sportybet.com/ng/?shareCode=FB2UP9',
        })
      },
    }
  )

  assert.equal(statusCode, 200)
  assert.equal(jsonBody.success, true)
  assert.equal(jsonBody.bookmaker, 'football')
  assert.equal(bookedBookmaker, 'football')
  assert.equal(jsonBody.slip.bookingCode, 'FB2UP9')
  assert.equal(jsonBody.slip.picks.length, 2)
  assert.ok(jsonBody.slip.picks.every((p) => p.outcomeId === '76'))
  assert.ok(jsonBody.slip.picks.every((p) => p.modelRationale.length > 10))
  assert.match(jsonBody.reply, /FB2UP9/)
})

test('100x Basketball slip scales cleanly past 4 games across all 4 Basketball market families', async () => {
  const families = [
    { fam: 'match_result', mId: '219', name: 'Winner (incl. OT)', label: 'Winner (incl. OT)', odds: 1.48, prob: 0.65 },
    { fam: 'goals', mId: '225', name: 'Over/Under Points (incl. OT)', label: 'Over 218.5 Points', odds: 1.85, prob: 0.51 },
    { fam: 'team_goals', mId: '227', name: 'Home Team Total Points', label: 'Team Over 110.5 Points', odds: 1.82, prob: 0.52 },
    { fam: 'handicap', mId: '223', name: 'Handicap (incl. OT)', label: 'Home -3.5 Handicap (incl. OT)', odds: 1.88, prob: 0.50 },
  ]
  const mockPicks = []
  for (let i = 1; i <= 20; i++) {
    for (const f of families) {
      mockPicks.push({
        id: `b-${i}-${f.mId}`,
        eventId: `sr:match:bball-${i}`,
        sport: 'basketball',
        homeTeam: `Home ${i}`,
        awayTeam: `Away ${i}`,
        matchLabel: `Home ${i} vs Away ${i}`,
        league: 'USA · NBA',
        kickoff: '01:00 WAT',
        estimateStartTime: Date.now() + 7200 * 1000,
        market: f.label,
        marketName: f.name,
        marketFamily: f.fam,
        marketId: f.mId,
        outcomeId: '4',
        specifier: '',
        odds: f.odds,
        probability: f.prob,
        rawModelProbability: null,
        marketProbability: f.prob,
        probabilitySource: 'market-based',
        ratingLabel: 'market-based',
        edge: null,
        modelRationale: `Basketball live line priced around ${Math.round(f.prob * 100)}% implied probability.`,
      })
    }
  }

  let statusCode = 0
  let jsonBody = null
  let bookCalled = false
  await chatHandler(
    {
      method: 'POST',
      headers: {},
      body: {
        message: 'Give me 100 odds basketball, no code yet',
      },
    },
    {
      status(code) { statusCode = code; return this },
      setHeader() {},
      json(payload) { jsonBody = payload; return this },
    },
    {
      callGemini: async ({ prompt }) => {
        if (prompt.includes('primary natural-language brain')) {
          return {
            mode: 'build_ticket',
            wantsBookingCode: false,
            bookmaker: null,
            sports: ['basketball'],
            targetOdds: 100,
            duration: 'today_tomorrow',
            markets: ['ALL'],
            strictMarketsOnly: false,
            riskProfile: 'booming',
          }
        }
        return null
      },
      fetchSlate: async () => mockPicks,
      bookHandler: async (_req, res) => {
        bookCalled = true
        return res.status(200).json({ success: true, shareCode: 'SHOULD_NOT_RUN' })
      },
    }
  )

  assert.equal(statusCode, 200)
  assert.equal(jsonBody.success, true)
  assert.equal(jsonBody.wantsBookingCode, false)
  assert.equal(bookCalled, false, 'Must NEVER auto-book when user explicitly says no code')
  assert.equal(jsonBody.slip.bookingCode, undefined)
  assert.ok(jsonBody.slip.picks.length >= 8, `Expected >= 8 basketball legs for 100x, got ${jsonBody.slip.picks.length}`)
  assert.ok(jsonBody.slip.combinedOdds >= 85, `Expected combinedOdds >= 85x for 100x basketball target, got ${jsonBody.slip.combinedOdds}x`)
  const uniqueFams = new Set(jsonBody.slip.picks.map((p) => p.marketFamily))
  assert.ok(uniqueFams.size >= 3, `Expected diversified Basketball families, got ${[...uniqueFams].join(', ')}`)
})

test('AI-first intent honors cannot_fulfill and QA without building unwanted slips', async () => {
  // 1. cannot_fulfill (e.g. Bet9ja booking code or player header prop)
  let status1 = 0
  let body1 = null
  await chatHandler(
    {
      method: 'POST',
      headers: {},
      body: { message: 'Give me 10 odds Bet9ja code of Haaland to score a header' },
    },
    {
      status(code) { status1 = code; return this },
      setHeader() {},
      json(payload) { body1 = payload; return this },
    },
    {
      callGemini: async () => ({
        mode: 'cannot_fulfill',
        cannotFulfillReason: 'I cannot generate Bet9ja codes or live player header-goal props. I only build and book live Football, Basketball, and Ice Hockey slips on SportyBet and Football.com.',
        wantsBookingCode: false,
      }),
      fetchSlate: async () => {
        throw new Error('fetchSlate must NOT be called on cannot_fulfill')
      },
    }
  )

  assert.equal(status1, 200)
  assert.equal(body1.mode, 'cannot_fulfill')
  assert.equal(body1.slip, null)
  assert.equal(body1.wantsBookingCode, false)
  assert.match(body1.reply, /Bet9ja/i)

  // 2. AI-first QA: question mentioning "100 odds basketball" must NOT be hijacked into build_ticket
  let status2 = 0
  let body2 = null
  let geminiCalls = 0
  await chatHandler(
    {
      method: 'POST',
      headers: {},
      body: { message: 'Why did 100 odds basketball only give me 4 games earlier?' },
    },
    {
      status(code) { status2 = code; return this },
      setHeader() {},
      json(payload) { body2 = payload; return this },
    },
    {
      callGemini: async () => {
        geminiCalls += 1
        if (geminiCalls === 1) {
          return { mode: 'qa', wantsBookingCode: false, sports: ['basketball'] }
        }
        return 'Earlier the Basketball builder capped each market family at 2 picks, which squeezed 4 basketball families down to a handful of legs. That restriction is now removed.'
      },
      fetchSlate: async () => {
        throw new Error('fetchSlate must NOT be called when AI classifies question as qa')
      },
    }
  )

  assert.equal(status2, 200)
  assert.equal(body2.mode, 'qa')
  assert.equal(body2.slip, null)
  assert.match(body2.reply, /restriction is now removed/i)
})

test('isUserFrustrated ignores messages that contain concrete betting commands so AI handles them directly', async () => {
  const { isUserFrustrated } = await import('../bot-ux.js')
  assert.equal(isUserFrustrated("this bot isn't working, so annoying"), true)
  assert.equal(isUserFrustrated('wtf stop giving me 4 games, give me 100 odds basketball on football.com'), false)
  assert.equal(isUserFrustrated('wrong again, make it underdog team 2UP No'), false)
})


test('pasted SportyBet / Football.com booking codes are detected, betting jargon and Bet9ja are not', async () => {
  const { extractBookingCodeFromText } = await import('../bot-parser.js')
  assert.deepEqual(extractBookingCodeFromText('X92013A9'), { code: 'X92013A9', bookmaker: null })
  assert.deepEqual(extractBookingCodeFromText('check this code KXQXY3 sportybet'), { code: 'KXQXY3', bookmaker: 'sportybet' })
  assert.deepEqual(extractBookingCodeFromText('check my code KXQXY3 on football.com'), { code: 'KXQXY3', bookmaker: 'football' })
  assert.equal(extractBookingCodeFromText('Give me 10 odds Bet9ja code'), null)
  assert.equal(extractBookingCodeFromText('underdog 2UP no on football.com'), null)
  assert.equal(extractBookingCodeFromText('1X2 over 2.5 today 100odds'), null)
})

test('chat loads and audits a pasted booking code instead of refusing it', async () => {
  let payload = null
  const res = { status() { return this }, setHeader() {}, json(d) { payload = d; return this } }
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: 'check this code KXQXY3 sportybet' } },
    res,
    {
      callGemini: async () => null,
      loadHandler: async (req, r) => r.json({ bizCode: 10000, data: { outcomes: [] } }),
      evalLegsHandler: async (req, r) => r.json({ evals: [] }),
    }
  )
  assert.equal(payload.mode, 'code_audit')
  assert.notEqual(payload.mode, 'cannot_fulfill')
  assert.match(payload.reply, /KXQXY3/)
})
