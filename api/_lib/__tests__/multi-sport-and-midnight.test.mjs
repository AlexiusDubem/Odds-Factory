import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeVigFreeProbability,
  extractMultiSportPicksFromEvent,
  getMidnightWindowBounds,
  isInMidnightWindow,
} from '../multi-sport-feed.js'
import { parseBotIntent } from '../bot-parser.js'
import { getPickRatingLabel } from '../probability-labels.js'
import { computePickValueMetrics } from '../selection-ranker.js'
import chatHandler from '../../chat.js'

test('getMidnightWindowBounds & isInMidnightWindow enforce strict 00:00–09:30 WAT overnight window', () => {
  // Scenario A: User asks at 22:00 WAT on Dec 31, 2026 (21:00 UTC)
  const nowEvening = Date.UTC(2026, 11, 31, 21, 0, 0)
  const boundsA = getMidnightWindowBounds(nowEvening)
  assert.equal(boundsA.label, '00:00–09:30 WAT')

  // 23:30 WAT Dec 31 (22:30 UTC) -> NOT in 00:00–09:30 WAT window
  assert.equal(isInMidnightWindow(Date.UTC(2026, 11, 31, 22, 30, 0), nowEvening), false)
  // 00:30 WAT Jan 1 (23:30 UTC Dec 31) -> IN window
  assert.equal(isInMidnightWindow(Date.UTC(2026, 11, 31, 23, 30, 0), nowEvening), true)
  // 08:30 WAT Jan 1 (07:30 UTC Jan 1) -> IN window (runs until wake-up!)
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 1, 7, 30, 0), nowEvening), true)
  // 09:30 WAT Jan 1 (08:30 UTC Jan 1) -> IN window (boundary)
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 1, 8, 30, 0), nowEvening), true)
  // 14:00 WAT Jan 1 (13:00 UTC Jan 1) -> daytime, MUST be excluded
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 1, 13, 0, 0), nowEvening), false)
  // Next night 02:00 WAT Jan 2 (01:00 UTC Jan 2) -> second night, MUST NOT mix two nights
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 2, 1, 0, 0), nowEvening), false)

  // Scenario B: User asks at 02:00 WAT Jan 1 (01:00 UTC) -> remaining tonight 02:10–09:30 WAT
  const nowOvernight = Date.UTC(2027, 0, 1, 1, 0, 0)
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 1, 1, 5, 0), nowOvernight), false) // < 10 min lead
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 1, 3, 0, 0), nowOvernight), true) // 04:00 WAT
  assert.equal(isInMidnightWindow(Date.UTC(2027, 0, 1, 12, 0, 0), nowOvernight), false) // 13:00 WAT daytime
})

test('computeVigFreeProbability handles 2-way totals AND 3-way overlapping Double Chance (2x factor)', () => {
  // 2-way symmetric 1.90 / 1.90 -> 0.50 vig-free
  const p2 = computeVigFreeProbability(1.90, [{ odds: '1.90', isActive: 1 }, { odds: '1.90', isActive: 1 }], '225')
  assert.ok(Math.abs(p2 - 0.5) < 0.001, `Expected ~0.50, got ${p2}`)

  // 3-way overlapping Double Chance (10): 1X @1.45, 12 @1.25, X2 @2.10 -> sum of true probs is 2.0
  const dcOutcomes = [
    { id: '9', odds: '1.45', isActive: 1 },
    { id: '10', odds: '1.25', isActive: 1 },
    { id: '11', odds: '2.10', isActive: 1 },
  ]
  const p1x = computeVigFreeProbability(1.45, dcOutcomes, '10')
  const p12 = computeVigFreeProbability(1.25, dcOutcomes, '10')
  const px2 = computeVigFreeProbability(2.10, dcOutcomes, '10')
  // Without the 2x factor p1x would wrongly be ~0.35 instead of ~0.70!
  assert.ok(p1x > 0.62 && p1x < 0.76, `Expected 1X DC fair prob ~0.70, got ${p1x}`)
  assert.ok(Math.abs(p1x + p12 + px2 - 2.0) < 0.05, `3-way DC probabilities should sum near 2.0`)
})

test('extractMultiSportPicksFromEvent filters suspended lines & cyber leagues and labels picks market-based', () => {
  const startMs = Date.UTC(2027, 0, 1, 2, 0, 0)
  const ev = {
    eventId: 'sr:match:999001',
    homeTeamName: 'Boston Celtics',
    awayTeamName: 'Denver Nuggets',
    estimateStartTime: startMs,
    markets: [
      // Active Over/Under Points (status 0)
      {
        id: '225',
        status: 0,
        specifier: 'total=224.5',
        outcomes: [
          { id: '12', desc: 'Over 224.5', odds: '1.88', isActive: 1 },
          { id: '13', desc: 'Under 224.5', odds: '1.92', isActive: 1 },
        ],
      },
      // Suspended market (status 2) — MUST be ignored
      {
        id: '219',
        status: 2,
        specifier: '',
        outcomes: [
          { id: '4', desc: 'Home', odds: '1.55', isActive: 1 },
          { id: '5', desc: 'Away', odds: '2.45', isActive: 1 },
        ],
      },
      // Active market with one inactive outcome — inactive outcome MUST be ignored
      {
        id: '227',
        status: 0,
        specifier: 'total=114.5',
        outcomes: [
          { id: '12', desc: 'Over 114.5', odds: '1.85', isActive: 1 },
          { id: '13', desc: 'Under 114.5', odds: '1.95', isActive: 0 },
        ],
      },
    ],
  }

  const picks = extractMultiSportPicksFromEvent(ev, { name: 'NBA', categoryName: 'USA' }, 'basketball')
  assert.equal(picks.length, 3, 'Should extract 2 active O/U lines + 1 active Home Team Total (ignoring suspended & inactive)')
  assert.ok(picks.every((p) => p.marketId !== '219'), 'Suspended market 219 must be excluded')
  assert.ok(picks.some((p) => p.marketFamily === 'goals' && p.market.includes('224.5 Points')))
  assert.ok(picks.some((p) => p.marketFamily === 'team_goals' && p.market.includes('Boston Celtics Team Over 114.5')))

  for (const p of picks) {
    assert.equal(p.sport, 'basketball')
    assert.equal(p.probabilitySource, 'market-based')
    assert.equal(p.ratingLabel, 'market-based')
    assert.equal(p.rawModelProbability, null)
    assert.equal(p.ev, null)
    assert.equal(p.isValue, false)
    assert.equal(getPickRatingLabel(p), 'market-based')
    assert.equal(computePickValueMetrics(p).isValue, false)
  }

  // Cyber / esports basketball league must be filtered out
  const cyberPicks = extractMultiSportPicksFromEvent(ev, { name: 'NBA 2K Cyber League', categoryName: 'Esports' }, 'basketball')
  assert.equal(cyberPicks.length, 0)
})

test('parseBotIntent handles multi-sport midnight prompts with overs, unders, and individual overs', () => {
  const intent = parseBotIntent('Give me 200 odds basketball and ice hockey midnight games with overs, unders and individual overs')
  assert.equal(intent.mode, 'build_ticket')
  assert.equal(intent.sport, 'mixed')
  assert.deepEqual(intent.sports, ['basketball', 'ice_hockey'])
  assert.equal(intent.duration, 'midnight')
  assert.equal(intent.targetOdds, 200)
  assert.ok(intent.markets.includes('goals'), 'Should include game totals (overs/unders)')
  assert.ok(intent.markets.includes('team_goals'), 'Should include individual/team overs')

  const wakeIntent = parseBotIntent('Build 50 odds NBA games that will run till i wake up tomorrow morning')
  assert.equal(wakeIntent.mode, 'build_ticket')
  assert.equal(wakeIntent.duration, 'midnight')
  assert.equal(wakeIntent.sport, 'basketball')
})

test('E2E chatHandler builds strict midnight Basketball + Ice Hockey slip and NEVER expands to daytime slate', async () => {
  const fetchedCalls = []
  const midnightSlate = [
    {
      id: 'ms-bb-1',
      eventId: 'sr:match:bb1',
      matchLabel: 'Lakers vs Celtics',
      homeTeam: 'Lakers',
      awayTeam: 'Celtics',
      league: 'USA · NBA',
      sport: 'basketball',
      kickoff: '02:00 WAT',
      market: 'Over 222.5 Points (incl. OT)',
      marketName: 'Over/Under Points (incl. OT)',
      marketFamily: 'goals',
      marketId: '225',
      outcomeId: '12',
      specifier: 'total=222.5',
      odds: 1.88,
      probability: 0.51,
      marketProbability: 0.51,
      rawModelProbability: null,
      probabilitySource: 'market-based',
      ratingLabel: 'market-based',
      isValue: false,
      ev: null,
      edge: null,
    },
    {
      id: 'ms-hk-1',
      eventId: 'sr:match:hk1',
      matchLabel: 'Canada U20 vs Finland U20',
      homeTeam: 'Canada U20',
      awayTeam: 'Finland U20',
      league: 'International · IIHF World Juniors',
      sport: 'ice_hockey',
      kickoff: '03:30 WAT',
      market: 'Canada U20 Team Over 3.5 Goals (Reg.)',
      marketName: 'Home Team Over/Under (Reg.)',
      marketFamily: 'team_goals',
      marketId: '19',
      outcomeId: '12',
      specifier: 'total=3.5',
      odds: 1.92,
      probability: 0.50,
      marketProbability: 0.50,
      rawModelProbability: null,
      probabilitySource: 'market-based',
      ratingLabel: 'market-based',
      isValue: false,
      ev: null,
      edge: null,
    },
  ]

  let payload
  await chatHandler(
    {
      method: 'POST',
      body: {
        message: 'Give me 200 odds basketball and ice hockey midnight games with overs and individual overs',
        history: [],
      },
    },
    { status() { return this }, setHeader() {}, json(d) { payload = d } },
    {
      callGemini: async () => null,
      fetchSlate: async (dur, sp) => {
        fetchedCalls.push({ dur, sp })
        return dur === 'midnight' ? midnightSlate : []
      },
    }
  )

  assert.equal(payload.success, true)
  assert.equal(payload.mode, 'build_ticket')
  // MUST NOT have auto-expanded midnight to 3days or 1week even though 200x wasn't reached with 2 games!
  assert.equal(fetchedCalls.length, 1, `Should call fetchSlate ONLY once for strict midnight, called: ${JSON.stringify(fetchedCalls)}`)
  assert.equal(fetchedCalls[0].dur, 'midnight')
  assert.equal(fetchedCalls[0].sp, 'basketball,ice_hockey')
  assert.equal(payload.slip.picks.length, 2)
  assert.ok(payload.slip.picks.every((p) => p.ratingLabel === 'market-based'))
})
