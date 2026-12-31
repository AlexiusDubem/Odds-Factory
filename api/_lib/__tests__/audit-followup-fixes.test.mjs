import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBotIntent } from '../bot-parser.js'
import chatHandler from '../../chat.js'
import evalLegsHandler from '../../eval-legs.js'
import { evaluateLegAgainstResult } from '../rollover-settlement.js'

test('casual banter and opinion questions stay in qa mode instead of hijacking into build_ticket', async () => {
  const casualPrompts = [
    'yo bro, what do you think about betting high odds midnight games?',
    'honestly bro I lost my last slip, those odds were wild',
    'haha crazy games tonight',
    'do you cover basketball and ice hockey?',
    'why do accumulators usually have negative expected return?',
  ]

  for (const msg of casualPrompts) {
    const intent = parseBotIntent(msg)
    assert.equal(intent.mode, 'qa', `Expected qa for casual message: "${msg}", got ${intent.mode}`)
    assert.equal(intent.conversationalQa, true, `Expected conversationalQa=true for "${msg}"`)
  }

  // Handler-level E2E check: casual banter goes straight to QA reply, zero slip built
  let out
  await chatHandler(
    {
      method: 'POST',
      body: {
        message: 'yo bro, what do you think about betting high odds midnight games?',
        history: [],
      },
    },
    { status() { return this }, setHeader() {}, json(d) { out = d } },
    {
      callGemini: async () => 'High-odds midnight accas are fun to wake up to, just keep stakes small because every extra leg compounds variance.',
    }
  )
  assert.equal(out.success, true)
  assert.equal(out.mode, 'qa')
  assert.equal(out.slip, null)
  assert.match(out.reply, /midnight/i)

  // Explicit build requests with question mark STILL build tickets
  const explicitAsk = parseBotIntent('can you give me 10 odds football today?')
  assert.equal(explicitAsk.mode, 'build_ticket')
  assert.equal(explicitAsk.targetOdds, 10)
})

test('eval-legs audits Basketball and Ice Hockey legs honestly as market-based without football Dixon-Coles', async () => {
  let out
  await evalLegsHandler(
    {
      method: 'POST',
      body: {
        legs: [
          {
            id: 'leg-bb-1',
            eventId: 'sr:match:bb1',
            matchLabel: 'Boston Celtics vs Denver Nuggets',
            homeTeam: 'Boston Celtics',
            awayTeam: 'Denver Nuggets',
            league: 'USA · NBA',
            sport: 'basketball',
            market: 'Boston Celtics Team Over 114.5 Points',
            marketId: '227',
            outcomeId: '12',
            odds: 1.85,
          },
          {
            id: 'leg-hk-1',
            eventId: 'sr:match:hk1',
            matchLabel: 'Toronto Maple Leafs vs Montreal Canadiens',
            homeTeam: 'Toronto Maple Leafs',
            awayTeam: 'Montreal Canadiens',
            league: 'USA · NHL',
            sport: 'ice_hockey',
            market: 'Toronto Maple Leafs Winner (incl. OT & SO)',
            marketId: '406',
            outcomeId: '4',
            odds: 2.55,
          },
        ],
      },
    },
    { status() { return this }, setHeader() {}, json(d) { out = d } }
  )

  assert.equal(out.success, true)
  assert.equal(out.evals.length, 2)

  const bb = out.evals.find((e) => e.legId === 'leg-bb-1')
  assert.equal(bb.sportAudited, 'Basketball')
  assert.equal(bb.probabilitySource, 'market-based')
  assert.equal(bb.ratingLabel, 'market-based')
  assert.equal(bb.rawModelProbability, null)
  assert.equal(bb.ev, null)
  assert.equal(bb.status, 'VERIFIED')

  const hk = out.evals.find((e) => e.legId === 'leg-hk-1')
  assert.equal(hk.sportAudited, 'Ice Hockey')
  assert.equal(hk.probabilitySource, 'market-based')
  assert.equal(hk.status, 'RISKY')
  assert.equal(hk.shouldDrop, true)
})

test('runEditSlip swap preserves active slip sport(s) and strict midnight window', async () => {
  const fetchCalls = []
  const nowEvening = Date.now()
  const currentMidnightPicks = [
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
      marketFamily: 'goals',
      marketId: '225',
      outcomeId: '12',
      odds: 1.88,
      probability: 0.51,
      probabilitySource: 'market-based',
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
      marketFamily: 'team_goals',
      marketId: '19',
      outcomeId: '12',
      odds: 1.92,
      probability: 0.50,
      probabilitySource: 'market-based',
    },
  ]

  let out
  await chatHandler(
    {
      method: 'POST',
      body: {
        message: 'swap leg 2',
        currentPicks: currentMidnightPicks,
        history: [],
      },
    },
    { status() { return this }, setHeader() {}, json(d) { out = d } },
    {
      callGemini: async () => null,
      fetchSlate: async (dur, sp) => {
        fetchCalls.push({ dur, sp })
        return [
          {
            id: 'ms-bb-2',
            eventId: 'sr:match:bb2',
            matchLabel: 'Miami Heat vs New York Knicks',
            homeTeam: 'Miami Heat',
            awayTeam: 'New York Knicks',
            league: 'USA · NBA',
            sport: 'basketball',
            kickoff: '01:30 WAT',
            market: 'Under 215.5 Points (incl. OT)',
            marketFamily: 'goals',
            marketId: '225',
            outcomeId: '13',
            odds: 1.86,
            probability: 0.51,
            probabilitySource: 'market-based',
          },
          {
            id: 'ms-hk-2',
            eventId: 'sr:match:hk2',
            matchLabel: 'Sweden U20 vs USA U20',
            homeTeam: 'Sweden U20',
            awayTeam: 'USA U20',
            league: 'International · IIHF World Juniors',
            sport: 'ice_hockey',
            kickoff: '04:00 WAT',
            market: 'Over 5.5 Goals (Reg. Time)',
            marketFamily: 'goals',
            marketId: '18',
            outcomeId: '12',
            odds: 1.82,
            probability: 0.52,
            probabilitySource: 'market-based',
          },
        ]
      },
    }
  )

  assert.equal(out.success, true)
  assert.equal(out.mode, 'edit_slip')
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].dur, 'midnight', 'Swap on a midnight slip MUST fetch midnight replacements')
  assert.equal(fetchCalls[0].sp, 'basketball,ice_hockey', 'Swap on a basketball+hockey slip MUST fetch basketball,ice_hockey replacements')
  assert.equal(out.slip.picks.length, 2)
  assert.ok(out.slip.picks.every((p) => p.sport === 'basketball' || p.sport === 'ice_hockey'))
})

test('evaluateLegAgainstResult settles Basketball (219/225/227) and Ice Hockey (406) legs accurately', () => {
  const nbaWin = evaluateLegAgainstResult(
    {
      homeTeam: 'Boston Celtics',
      awayTeam: 'Denver Nuggets',
      market: 'Boston Celtics Winner (incl. OT)',
      marketId: '219',
      sport: 'basketball',
    },
    { isFinished: true, homeScore: 118, awayScore: 109, detail: 'Final' }
  )
  assert.equal(nbaWin.status, 'won')

  const nbaTotal = evaluateLegAgainstResult(
    {
      homeTeam: 'Boston Celtics',
      awayTeam: 'Denver Nuggets',
      market: 'Over 224.5 Points (incl. OT)',
      marketId: '225',
      sport: 'basketball',
    },
    { isFinished: true, homeScore: 118, awayScore: 109, detail: 'Final' }
  )
  assert.equal(nbaTotal.status, 'won')

  const nbaTeamTotal = evaluateLegAgainstResult(
    {
      homeTeam: 'Boston Celtics',
      awayTeam: 'Denver Nuggets',
      market: 'Boston Celtics Team Over 114.5 Points',
      marketId: '227',
      sport: 'basketball',
    },
    { isFinished: true, homeScore: 118, awayScore: 109, detail: 'Final' }
  )
  assert.equal(nbaTeamTotal.status, 'won')

  const nhlWin = evaluateLegAgainstResult(
    {
      homeTeam: 'Toronto Maple Leafs',
      awayTeam: 'Montreal Canadiens',
      market: 'Montreal Canadiens Winner (incl. OT & SO)',
      marketId: '406',
      sport: 'ice_hockey',
    },
    { isFinished: true, homeScore: 2, awayScore: 3, detail: 'Final/OT' }
  )
  assert.equal(nhlWin.status, 'won')
})
