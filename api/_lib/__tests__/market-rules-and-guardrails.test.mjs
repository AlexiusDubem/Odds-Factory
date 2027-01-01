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
