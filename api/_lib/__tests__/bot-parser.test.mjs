import test from 'node:test'
import assert from 'node:assert/strict'

import {
  detectSport,
  extractPastedSlipLegs,
  extractRequestedMarkets,
  isLikelyTeamName,
  mergeDeterministicAndAiIntent,
  parseBotIntent,
  parseTargetOddsFromText,
  sanitizeParsedLegs,
} from '../bot-parser.js'
import chatHandler from '../../chat.js'

function invokeChat(body) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      status(code) {
        this.statusCode = code
        return this
      },
      setHeader(k, v) {
        this.headers[k] = v
      },
      json(payload) {
        resolve({ statusCode: this.statusCode, data: payload })
      },
    }
    chatHandler({ method: 'POST', headers: {}, body }, res)
  })
}

test('parses real message: "Both team to recieve a card I need 20 odd" (single & multi-line) without reading it as team names', () => {
  for (const msg of [
    'Both team to recieve a card I need 20 odd',
    'Both team to recieve a card\nI need 20 odd',
    'both teams to receive a card, i need 20 odds',
  ]) {
    const intent = parseBotIntent(msg)
    assert.equal(intent.mode, 'build_ticket', `Expected build_ticket for: ${msg}`)
    assert.equal(intent.sport, 'football')
    assert.equal(intent.targetOdds, 20)
    assert.deepEqual(intent.markets, ['cards'])
    assert.equal(intent.exactMarketPhrase, 'Both Teams to Receive a Card')
    assert.equal(intent.strictMarketsOnly, true)
    assert.deepEqual(extractPastedSlipLegs(msg), [])

    // Even if an LLM hallucinates parse_slip legs from this sentence, mergeDeterministicAndAiIntent must reject them
    const merged = mergeDeterministicAndAiIntent(
      intent,
      {
        mode: 'parse_slip',
        legs: [{ homeTeam: 'Both team', awayTeam: 'a card', wantedMarket: '20 odd' }],
      },
      msg
    )
    assert.equal(merged.mode, 'build_ticket')
    assert.equal(merged.targetOdds, 20)
    assert.deepEqual(merged.markets, ['cards'])
    assert.equal(merged.exactMarketPhrase, 'Both Teams to Receive a Card')
  }
})

test('supports Football, Basketball, and Ice Hockey while rejecting unsupported sports', async () => {
  // Supported sports: Basketball, Ice Hockey, and multi-sport mixes
  const supportedPrompts = [
    ['Give me 5 odds NBA basketball tonight', 'basketball', ['basketball']],
    ['NHL hockey 5 odds', 'ice_hockey', ['ice_hockey']],
    ['200 odds basketball and ice hockey midnight games', 'mixed', ['basketball', 'ice_hockey']],
  ]
  for (const [msg, expectedSport, expectedSports] of supportedPrompts) {
    const sportInfo = detectSport(msg)
    assert.equal(sportInfo.isSupported, true, `Should support: ${msg}`)
    assert.equal(sportInfo.sport, expectedSport)
    assert.deepEqual(sportInfo.sports, expectedSports)

    const intent = parseBotIntent(msg)
    assert.equal(intent.mode, 'build_ticket')
    assert.equal(intent.sport, expectedSport)
    assert.deepEqual(intent.sports, expectedSports)
  }

  // Unsupported sports must still be rejected deterministically
  const unsupportedPrompts = [
    ['Tennis ATP picks 10 odds', 'tennis'],
    ['NFL touchdowns 8 odds today', 'american_football'],
    ['UFC fight night 4 odds', 'mma'],
    ['IPL cricket 3 odds', 'cricket'],
    ['Virtual football 20 odds', 'virtuals'],
    ['Table tennis 6 odds', 'table_tennis'],
    ['Valorant esports 5 odds', 'esports'],
  ]

  for (const [msg, expectedSport] of unsupportedPrompts) {
    const sportInfo = detectSport(msg)
    assert.equal(sportInfo.isSupported, false, `Should reject unsupported sport: ${msg}`)
    assert.equal(sportInfo.sport, expectedSport)
    assert.match(sportInfo.reply, /football, basketball, and ice hockey/i)

    const intent = parseBotIntent(msg)
    assert.equal(intent.mode, 'unsupported_sport')
    assert.equal(intent.sport, expectedSport)
    assert.match(intent.reply, /football, basketball, and ice hockey/i)
  }

  // Handler-level integration check: immediate deterministic rejection for Tennis
  const res = await invokeChat({ message: 'Give me 5 odds ATP tennis tonight' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.data.success, true)
  assert.equal(res.data.mode, 'unsupported_sport')
  assert.equal(res.data.sport, 'tennis')
  assert.equal(res.data.slip, null)
  assert.match(res.data.reply, /football, basketball, and ice hockey/i)
})

test('detects football markets and target odds without confusing line numbers or game counts', () => {
  // Multi-market open request
  const multi = parseBotIntent('book 100 odds with markets options, over goals, 1 X2, double chance and etc')
  assert.equal(multi.mode, 'build_ticket')
  assert.equal(multi.targetOdds, 100)
  assert.ok(multi.markets.includes('goals'))
  assert.ok(multi.markets.includes('match_result'))
  assert.ok(multi.markets.includes('double_chance'))
  assert.equal(multi.strictMarketsOnly, false)

  // Must not confuse Over 2.5 or 5 games with targetOdds
  const lineCheck = parseBotIntent('give me 5 games over 2.5 today')
  assert.equal(lineCheck.mode, 'build_ticket')
  assert.equal(lineCheck.targetOdds, null)
  assert.equal(lineCheck.numGames, 5)
  assert.deepEqual(lineCheck.markets, ['goals'])
  assert.equal(lineCheck.exactMarketPhrase, 'Over 2.5')
  assert.equal(lineCheck.duration, 'today')

  // Shorthand k-odds + strict 1H 1X2
  const kOdds = parseBotIntent('2k odds 1H 1X2 only')
  assert.equal(kOdds.mode, 'build_ticket')
  assert.equal(kOdds.targetOdds, 2000)
  assert.deepEqual(kOdds.markets, ['halves'])
  assert.deepEqual(kOdds.strictMarketIds, ['60'])
  assert.equal(kOdds.strictMarketsOnly, true)

  // "Drop me 5 odds conservative today" is a build request, NOT a remove edit command
  const dropBuild = parseBotIntent('Drop me 5 odds conservative today')
  assert.equal(dropBuild.mode, 'build_ticket')
  assert.equal(dropBuild.targetOdds, 5)
  assert.equal(dropBuild.riskProfile, 'safe')

  // Extra odds parsing edge cases
  assert.equal(parseTargetOddsFromText('over 1.5 and under 3.5'), null)
  assert.equal(parseTargetOddsFromText('2up home win'), null)
  assert.equal(parseTargetOddsFromText('1.5k odds'), 1500)
  assert.equal(parseTargetOddsFromText('I need 20 odd'), 20)
  assert.equal(parseTargetOddsFromText('target 35'), 35)
})

test('detects edit commands (remove, swap, change market) and executes remove on active slip', async () => {
  // Remove by index
  const remIdx = parseBotIntent('remove leg 2', { hasCurrentPicks: true })
  assert.equal(remIdx.mode, 'edit_slip')
  assert.equal(remIdx.editAction, 'remove')
  assert.equal(remIdx.targetLegIndex, 2)

  // Remove by team name
  const remTeam = parseBotIntent('remove Arsenal from the slip', { hasCurrentPicks: true })
  assert.equal(remTeam.mode, 'edit_slip')
  assert.equal(remTeam.editAction, 'remove')
  assert.equal(remTeam.targetTeam, 'Arsenal')

  // Remove last leg
  const remLast = parseBotIntent('remove the last leg', { hasCurrentPicks: true })
  assert.equal(remLast.mode, 'edit_slip')
  assert.equal(remLast.editAction, 'remove')
  assert.equal(remLast.targetLegIndex, 'last')

  // Remove risky legs
  const remRisky = parseBotIntent('remove risky legs', { hasCurrentPicks: true })
  assert.equal(remRisky.mode, 'edit_slip')
  assert.equal(remRisky.editAction, 'remove')
  assert.equal(remRisky.keepGreenOnly, true)

  // Swap by leg index and by team
  const swapIdx = parseBotIntent('swap leg 2', { hasCurrentPicks: true })
  assert.equal(swapIdx.mode, 'edit_slip')
  assert.equal(swapIdx.editAction, 'swap')
  assert.equal(swapIdx.targetLegIndex, 2)

  const swapTeam = parseBotIntent('swap Chelsea for another game', { hasCurrentPicks: true })
  assert.equal(swapTeam.mode, 'edit_slip')
  assert.equal(swapTeam.editAction, 'swap')
  assert.equal(swapTeam.targetTeam, 'Chelsea')

  // Change market (all legs or specific leg/team)
  const chgAll = parseBotIntent('change all to over 1.5', { hasCurrentPicks: true })
  assert.equal(chgAll.mode, 'edit_slip')
  assert.equal(chgAll.editAction, 'change_market')
  assert.deepEqual(chgAll.markets, ['goals'])
  assert.equal(chgAll.exactMarketPhrase, 'Over 1.5')

  const chgLeg = parseBotIntent('change leg 2 to double chance', { hasCurrentPicks: true })
  assert.equal(chgLeg.mode, 'edit_slip')
  assert.equal(chgLeg.editAction, 'change_market')
  assert.equal(chgLeg.targetLegIndex, 2)
  assert.deepEqual(chgLeg.markets, ['double_chance'])

  const chgTeam = parseBotIntent('switch Arsenal to home or away', { hasCurrentPicks: true })
  assert.equal(chgTeam.mode, 'edit_slip')
  assert.equal(chgTeam.editAction, 'change_market')
  assert.equal(chgTeam.targetTeam, 'Arsenal')
  assert.equal(chgTeam.exactMarketPhrase, 'Home or Away')

  // Handler-level test: remove leg 2 from active slip (no network needed)
  const sampleSlip = [
    { eventId: 'sr:match:1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', matchLabel: 'Arsenal vs Chelsea', market: 'Over 1.5', odds: 1.3, probability: 0.78 },
    { eventId: 'sr:match:2', homeTeam: 'Real Madrid', awayTeam: 'Barcelona', matchLabel: 'Real Madrid vs Barcelona', market: 'BTTS: Yes', odds: 1.6, probability: 0.62 },
    { eventId: 'sr:match:3', homeTeam: 'Bayern Munich', awayTeam: 'Dortmund', matchLabel: 'Bayern Munich vs Dortmund', market: 'Home Win', odds: 1.5, probability: 0.68 },
  ]
  const removeRes = await invokeChat({ message: 'remove leg 2', currentPicks: sampleSlip })
  assert.equal(removeRes.statusCode, 200)
  assert.equal(removeRes.data.mode, 'edit_slip')
  assert.equal(removeRes.data.slip.picks.length, 2)
  assert.deepEqual(
    removeRes.data.slip.picks.map((p) => p.eventId),
    ['sr:match:1', 'sr:match:3']
  )

  // Handler-level test: remove by team name
  const removeTeamRes = await invokeChat({ message: 'remove Arsenal', currentPicks: sampleSlip })
  assert.equal(removeTeamRes.statusCode, 200)
  assert.equal(removeTeamRes.data.slip.picks.length, 2)
  assert.ok(!removeTeamRes.data.slip.picks.some((p) => p.homeTeam === 'Arsenal'))

  // Handler-level test: edit command with NO active slip politely asks to load/build a slip first
  const noSlipRes = await invokeChat({ message: 'remove leg 2', currentPicks: [] })
  assert.equal(noSlipRes.statusCode, 200)
  assert.equal(noSlipRes.data.mode, 'edit_slip')
  assert.equal(noSlipRes.data.slip, null)
  assert.match(noSlipRes.data.reply, /no active slip/i)
})

test('never reads plain sentences as team names, while still parsing real pasted fixture slips', () => {
  const sentences = [
    'Both team to recieve a card I need 20 odd',
    'I need 20 odds\nPlease make it safe',
    'Can you help me win today?\nI lost yesterday',
    'Why is over 1.5 vs over 2.5 better?',
    'Please give me something good for the weekend',
  ]
  for (const s of sentences) {
    assert.deepEqual(extractPastedSlipLegs(s), [], `Sentence must never yield pasted legs: ${s}`)
    const intent = parseBotIntent(s)
    assert.notEqual(intent.mode, 'parse_slip', `Sentence must never route to parse_slip: ${s}`)
  }

  assert.equal(isLikelyTeamName('Both team'), false)
  assert.equal(isLikelyTeamName('I need 20 odd'), false)
  assert.equal(isLikelyTeamName('over 1.5'), false)
  assert.equal(isLikelyTeamName('Arsenal'), true)
  assert.equal(isLikelyTeamName('Real Madrid'), true)
  assert.equal(isLikelyTeamName('Inter Milan'), true)

  assert.deepEqual(
    sanitizeParsedLegs([
      { homeTeam: 'Both team', awayTeam: 'a card', wantedMarket: '20 odd' },
      { homeTeam: 'I', awayTeam: '', wantedMarket: 'need 20 odd' },
    ]),
    []
  )

  // Real pasted slips MUST still parse cleanly
  const pasted1 = parseBotIntent('Arsenal vs Chelsea Over 1.5\nReal Madrid vs Barcelona BTTS')
  assert.equal(pasted1.mode, 'parse_slip')
  assert.equal(pasted1.legs.length, 2)
  assert.equal(pasted1.legs[0].homeTeam, 'Arsenal')
  assert.equal(pasted1.legs[0].awayTeam, 'Chelsea')
  assert.equal(pasted1.legs[1].homeTeam, 'Real Madrid')
  assert.equal(pasted1.legs[1].awayTeam, 'Barcelona')

  const pasted2 = parseBotIntent('Arsenal Over 1.5, Chelsea 1X')
  assert.equal(pasted2.mode, 'parse_slip')
  assert.equal(pasted2.legs.length, 2)
  assert.equal(pasted2.legs[0].homeTeam, 'Arsenal')
  assert.equal(pasted2.legs[1].homeTeam, 'Chelsea')

  // Market extractor keeps cards separate from BTTS
  const cardMkt = extractRequestedMarkets('Both team to recieve a card I need 20 odd')
  assert.deepEqual(cardMkt.markets, ['cards'])
  assert.equal(cardMkt.exactMarketPhrase, 'Both Teams to Receive a Card')
})

function buildMockSportySlate() {
  return [
    { eventId: 'sr:match:101', homeTeam: 'Arsenal', awayTeam: 'Chelsea', matchLabel: 'Arsenal vs Chelsea', league: 'England · Premier League', market: 'Over 1.5 Goals', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.32, probability: 0.76 },
    { eventId: 'sr:match:102', homeTeam: 'Real Madrid', awayTeam: 'Barcelona', matchLabel: 'Real Madrid vs Barcelona', league: 'Spain · LaLiga', market: 'Over 1.5 Goals', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.28, probability: 0.79 },
    { eventId: 'sr:match:103', homeTeam: 'Bayern Munich', awayTeam: 'Dortmund', matchLabel: 'Bayern Munich vs Dortmund', league: 'Germany · Bundesliga', market: 'Over 1.5 Goals', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.25, probability: 0.80 },
    { eventId: 'sr:match:104', homeTeam: 'Inter Milan', awayTeam: 'Napoli', matchLabel: 'Inter Milan vs Napoli', league: 'Italy · Serie A', market: 'Over 1.5 Goals', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.35, probability: 0.74 },
    { eventId: 'sr:match:105', homeTeam: 'PSG', awayTeam: 'Lyon', matchLabel: 'PSG vs Lyon', league: 'France · Ligue 1', market: 'Over 1.5 Goals', marketName: 'Over/Under', marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.30, probability: 0.77 },
    { eventId: 'sr:match:106', homeTeam: 'Atletico Madrid', awayTeam: 'Sevilla', matchLabel: 'Atletico Madrid vs Sevilla', league: 'Spain · LaLiga', market: '1X2: Home', marketName: '1X2', marketFamily: 'match_result', marketId: '1', outcomeId: '1', specifier: '', odds: 1.55, probability: 0.68 },
    { eventId: 'sr:match:107', homeTeam: 'Roma', awayTeam: 'Lazio', matchLabel: 'Roma vs Lazio', league: 'Italy · Serie A', market: 'GG/NG: Yes', marketName: 'GG/NG', marketFamily: 'btts', marketId: '29', outcomeId: '74', specifier: '', odds: 1.68, probability: 0.63 },
    { eventId: 'sr:match:108', homeTeam: 'Porto', awayTeam: 'Benfica', matchLabel: 'Porto vs Benfica', league: 'Portugal · Primeira Liga', market: '1X2: Home', marketName: '1X2', marketFamily: 'match_result', marketId: '1', outcomeId: '1', specifier: '', odds: 1.95, probability: 0.56 },
  ]
}

function makeMockEventFetch(eventMarketsById) {
  return async (url) => {
    const u = String(url)
    const idMatch = u.match(/eventId=([^&]+)/)
    const eventId = idMatch ? decodeURIComponent(idMatch[1]) : ''
    const markets = eventMarketsById[eventId] || []
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ data: { eventId, markets } })
      },
      async json() {
        return { data: { eventId, markets } }
      },
    }
  }
}

function invokeChatWithDeps(body, deps) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      status(code) {
        this.statusCode = code
        return this
      },
      setHeader(k, v) {
        this.headers[k] = v
      },
      json(payload) {
        resolve({ statusCode: this.statusCode, data: payload })
      },
    }
    chatHandler({ method: 'POST', headers: {}, body }, res, deps)
  })
}

test('E2E mocked SportyBet: "Both team to recieve a card I need 20 odd" returns ONLY that exact market and never fills with other markets', async () => {
  const slate = buildMockSportySlate()
  const bothTeamsCardMkt = (odds) => ({
    id: '136',
    desc: 'Both Teams to Receive a Card',
    specifier: '',
    outcomes: [
      { id: '74', desc: 'Yes', odds: String(odds) },
      { id: '76', desc: 'No', odds: '2.10' },
    ],
  })
  const distractorMarkets = [
    { id: '137', desc: 'Total Bookings', specifier: 'total=3.5', outcomes: [{ id: '12', desc: 'Over 3.5', odds: '1.65' }] },
    { id: '138', desc: 'Red Card', specifier: '', outcomes: [{ id: '74', desc: 'Yes', odds: '3.40' }] },
    { id: '29', desc: 'GG/NG', specifier: '', outcomes: [{ id: '74', desc: 'Yes', odds: '1.70' }] },
    { id: '18', desc: 'Over/Under', specifier: 'total=1.5', outcomes: [{ id: '12', desc: 'Over 1.5', odds: '1.30' }] },
  ]

  // Scenario A: 6 matches have exact market -> reaches >= 20 odds using ONLY that market
  const reachableEvents = {
    'sr:match:101': [bothTeamsCardMkt(1.75), ...distractorMarkets],
    'sr:match:102': [bothTeamsCardMkt(1.80), ...distractorMarkets],
    'sr:match:103': [bothTeamsCardMkt(1.70), ...distractorMarkets],
    'sr:match:104': [bothTeamsCardMkt(1.85), ...distractorMarkets],
    'sr:match:105': [bothTeamsCardMkt(1.72), ...distractorMarkets],
    'sr:match:106': [bothTeamsCardMkt(1.78), ...distractorMarkets],
    'sr:match:107': [...distractorMarkets], // NO both-teams card market!
    'sr:match:108': [...distractorMarkets], // NO both-teams card market!
  }
  const resReachable = await invokeChatWithDeps(
    { message: 'Both team to recieve a card I need 20 odd' },
    {
      fetchSlate: async () => slate,
      fetchImpl: makeMockEventFetch(reachableEvents),
      callGemini: async () => null,
    }
  )
  assert.equal(resReachable.statusCode, 200)
  assert.equal(resReachable.data.mode, 'build_ticket')
  assert.equal(resReachable.data.targetReached, true)
  assert.ok(resReachable.data.slip.picks.length >= 5)
  assert.ok(resReachable.data.slip.combinedOdds >= 18.8)
  for (const leg of resReachable.data.slip.picks) {
    assert.match(leg.market, /Both Teams to Receive a Card:\s*Yes/i, `Unexpected market mixed in: ${leg.market}`)
    assert.notEqual(leg.eventId, 'sr:match:107')
    assert.notEqual(leg.eventId, 'sr:match:108')
  }

  // Scenario B: Only 2 matches have exact market (~2.80x) -> CANNOT reach 20 odds, says so, NEVER fills with other markets
  const partialEvents = {
    'sr:match:101': [bothTeamsCardMkt(1.65), ...distractorMarkets],
    'sr:match:102': [bothTeamsCardMkt(1.70), ...distractorMarkets],
    'sr:match:103': [...distractorMarkets],
    'sr:match:104': [...distractorMarkets],
    'sr:match:105': [...distractorMarkets],
    'sr:match:106': [...distractorMarkets],
    'sr:match:107': [...distractorMarkets],
    'sr:match:108': [...distractorMarkets],
  }
  const resShortfall = await invokeChatWithDeps(
    { message: 'Both team to recieve a card I need 20 odd' },
    {
      fetchSlate: async () => slate,
      fetchImpl: makeMockEventFetch(partialEvents),
      callGemini: async () => null,
    }
  )
  assert.equal(resShortfall.statusCode, 200)
  assert.equal(resShortfall.data.mode, 'build_ticket')
  assert.equal(resShortfall.data.targetReached, false)
  assert.equal(resShortfall.data.slip.picks.length, 2, 'Must NOT pad with other markets to reach 20 odds')
  assert.match(resShortfall.data.reply, /could not reach 20x/i)
  assert.match(resShortfall.data.reply, /without filling with other markets/i)
  for (const leg of resShortfall.data.slip.picks) {
    assert.match(leg.market, /Both Teams to Receive a Card:\s*Yes/i)
  }

  // Scenario C: Zero matches offer the exact market -> returns slip: null and explains why
  const noneEvents = Object.fromEntries(slate.map((s) => [s.eventId, [...distractorMarkets]]))
  const resNone = await invokeChatWithDeps(
    { message: 'Both team to recieve a card I need 20 odd' },
    {
      fetchSlate: async () => slate,
      fetchImpl: makeMockEventFetch(noneEvents),
      callGemini: async () => null,
    }
  )
  assert.equal(resNone.statusCode, 200)
  assert.equal(resNone.data.mode, 'build_ticket')
  assert.equal(resNone.data.targetReached, false)
  assert.equal(resNone.data.slip, null)
  assert.match(resNone.data.reply, /could not reach 20x/i)
  assert.match(resNone.data.reply, /no other markets were substituted/i)
})

test('E2E WhatsApp gateway flow: remove, swap, and change market via handleIncomingWhatsAppText', async () => {
  const { handleIncomingWhatsAppText } = await import('../../../apps/wa-gateway/src/leo-menu.js')
  const slate = buildMockSportySlate()
  const dcMarkets = Object.fromEntries(
    slate.map((s) => [
      s.eventId,
      [
        {
          id: '10',
          desc: 'Double Chance',
          specifier: '',
          outcomes: [
            { id: '9', desc: 'Home/Draw', odds: '1.24' },
            { id: '10', desc: 'Home/Away', odds: '1.26' },
            { id: '11', desc: 'Draw/Away', odds: '1.52' },
          ],
        },
        {
          id: '18',
          desc: 'Over/Under',
          specifier: 'total=1.5',
          outcomes: [{ id: '12', desc: 'Over 1.5', odds: '1.30' }],
        },
      ],
    ])
  )
  const mockEventFetch = makeMockEventFetch(dcMarkets)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/api/chat')) {
      const payload = JSON.parse(init.body || '{}')
      const out = await invokeChatWithDeps(payload, {
        fetchSlate: async () => slate,
        fetchImpl: mockEventFetch,
        callGemini: async () => null,
      })
      return {
        ok: out.statusCode >= 200 && out.statusCode < 300,
        status: out.statusCode,
        async json() {
          return out.data
        },
      }
    }
    if (u.includes('/api/book')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { shareCode: 'WA9876', shareURL: 'https://www.sportybet.com/ng/?shareCode=WA9876' }
        },
      }
    }
    return mockEventFetch(url, init)
  }

  try {
    const jid = '2348012345678@s.whatsapp.net'

    // Step 1: Build initial 3-leg slip via WhatsApp gateway
    const buildReply = await handleIncomingWhatsAppText(jid, 'Give me 3 games over 1.5 today', 'Tester')
    assert.match(buildReply, /\*1\./)
    assert.match(buildReply, /\*2\./)
    assert.match(buildReply, /\*3\./)
    assert.match(buildReply, /WA9876/)

    // Extract the 3 match labels from the reply so we can target them accurately regardless of random jitter
    const initialMatches = [...buildReply.matchAll(/\*(\d+)\.\s+([^\n*]+)\*/g)].map((m) => m[2].trim())
    assert.equal(initialMatches.length, 3)
    const leg1Match = initialMatches[0]
    const leg2Match = initialMatches[1]
    const leg1Home = leg1Match.split(' vs ')[0].trim()

    // Step 2: REMOVE leg 2 via WhatsApp gateway
    const removeReply = await handleIncomingWhatsAppText(jid, 'remove leg 2', 'Tester')
    const afterRemoveMatches = [...removeReply.matchAll(/\*(\d+)\.\s+([^\n*]+)\*/g)].map((m) => m[2].trim())
    assert.equal(afterRemoveMatches.length, 2, `Expected 2 legs after remove leg 2, got:\n${removeReply}`)
    assert.ok(!afterRemoveMatches.includes(leg2Match), `Removed leg (${leg2Match}) should not be present`)
    assert.ok(afterRemoveMatches.includes(leg1Match), `Leg 1 (${leg1Match}) should remain`)

    // Step 3: SWAP leg 1 by team name via WhatsApp gateway
    const swapReply = await handleIncomingWhatsAppText(jid, `swap ${leg1Home}`, 'Tester')
    const afterSwapMatches = [...swapReply.matchAll(/\*(\d+)\.\s+([^\n*]+)\*/g)].map((m) => m[2].trim())
    assert.equal(afterSwapMatches.length, 2, `Expected 2 legs after swap, got:\n${swapReply}`)
    assert.ok(!afterSwapMatches.includes(leg1Match), `Swapped-out leg (${leg1Match}) should be replaced`)

    // Step 4: CHANGE MARKET of all remaining legs to Double Chance via WhatsApp gateway
    const changeReply = await handleIncomingWhatsAppText(jid, 'change all to double chance', 'Tester')
    const afterChangeMatches = [...changeReply.matchAll(/\*(\d+)\.\s+([^\n*]+)\*/g)].map((m) => m[2].trim())
    assert.equal(afterChangeMatches.length, 2, `Expected 2 legs after change market, got:\n${changeReply}`)
    assert.match(changeReply, /Double Chance/i, `Expected Double Chance market in reply:\n${changeReply}`)
    assert.doesNotMatch(changeReply, /Over 1\.5/i, `Old Over 1.5 market should be replaced:\n${changeReply}`)
  } finally {
    globalThis.fetch = originalFetch
  }
})
