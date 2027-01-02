import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  parseBookingCodeAndInstruction,
  extractBookingCodeFromText,
  parseBotIntent,
} from '../bot-parser.js'
import {
  detectSlipMarketClashes,
  computeLogSurvivalEfficiency,
  isJunkOrTrapDefaultMarket,
  assessPunterPickRisk,
} from '../slip-quality.js'
import {
  loadWarehousePriors,
  getAdaptiveMemorySnapshot,
  computeAdaptiveAdjustment,
  mergeSettledItemsIntoMemory,
  recordLiveSettlementBatch,
  getLearningStatusSummary,
  createEmptyLiveMemory,
} from '../self-learning.js'
import { handleFixtureAnalysis } from '../intel-handlers.js'
import { routeLeoMessage } from '../whatsapp-cloud.js'
import { handleIncomingWhatsAppText } from '../../../apps/wa-gateway/src/leo-menu.js'
import chatHandler from '../../chat.js'
import evalLegsHandler from '../../eval-legs.js'
import { checkSelectionsBeforeBooking } from '../../book.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')

function makeShareEvent(eventId, home, away, markets) {
  return {
    eventId,
    homeTeamName: home,
    awayTeamName: away,
    estimateStartTime: Date.now() + 4 * 60 * 60 * 1000,
    sport: {
      id: 'sr:sport:1',
      category: {
        name: 'England',
        tournament: { name: 'Premier League' },
      },
    },
    markets,
  }
}

test('parseBookingCodeAndInstruction handles SportyBet, Football.com, share URLs, combined instructions, and rejects false positives / unsupported bookmakers', () => {
  // Valid standalone & labeled codes
  assert.deepEqual(parseBookingCodeAndInstruction('X92013A9'), {
    code: 'X92013A9',
    bookmaker: null,
    restText: '',
  })
  assert.deepEqual(extractBookingCodeFromText('X92013A9'), {
    code: 'X92013A9',
    bookmaker: null,
  })
  assert.deepEqual(parseBookingCodeAndInstruction('check this code KXQXY3 sportybet'), {
    code: 'KXQXY3',
    bookmaker: 'sportybet',
    restText: '',
  })
  assert.deepEqual(parseBookingCodeAndInstruction('Football.com code: A7B8C9'), {
    code: 'A7B8C9',
    bookmaker: 'football',
    restText: '',
  })
  assert.deepEqual(parseBookingCodeAndInstruction('here is my code KXQXY3'), {
    code: 'KXQXY3',
    bookmaker: null,
    restText: '',
  })

  // Share URLs
  const sbUrl = parseBookingCodeAndInstruction('https://www.sportybet.com/ng/?shareCode=Z1X2C3')
  assert.equal(sbUrl.code, 'Z1X2C3')
  assert.equal(sbUrl.bookmaker, 'sportybet')
  assert.equal(sbUrl.restText, '')

  const fbUrl = parseBookingCodeAndInstruction('https://www.football.com/ng/?shareCode=F4B5C6')
  assert.equal(fbUrl.code, 'F4B5C6')
  assert.equal(fbUrl.bookmaker, 'football')
  assert.equal(fbUrl.restText, '')

  // Combined code + edit instruction
  const combined = parseBookingCodeAndInstruction('KXQXY3 remove leg 2')
  assert.equal(combined.code, 'KXQXY3')
  assert.match(combined.restText, /remove leg 2/i)

  const questionWithCode = parseBookingCodeAndInstruction('KXQXY3 is it safe?')
  assert.equal(questionWithCode.code, 'KXQXY3')
  assert.match(questionWithCode.restText, /safe/i)

  // ZERO false positives on English words
  for (const word of [
    'thanks',
    'rollover',
    'corners',
    'hockey',
    'please',
    'banker',
    'sporty',
    'punter',
    'today',
    'audit',
    'midnight',
  ]) {
    assert.equal(parseBookingCodeAndInstruction(word), null, `Expected "${word}" not to be treated as a booking code`)
    assert.equal(extractBookingCodeFromText(word), null)
  }

  // Betting jargon tokens
  for (const jargon of ['1X2', '2UP', '100odds', 'over25', '1X2 over 2.5 today 100odds']) {
    assert.equal(parseBookingCodeAndInstruction(jargon), null, `Expected "${jargon}" not to be treated as a booking code`)
  }

  // Unsupported bookmakers rejected
  assert.equal(parseBookingCodeAndInstruction('Give me 10 odds Bet9ja code'), null)
  assert.equal(parseBookingCodeAndInstruction('check my 1xBet code AB12CD'), null)
  assert.equal(parseBookingCodeAndInstruction('BetKing code XY89ZA'), null)
})

test('chat routes combined "CODE remove leg 2" by loading the code and editing the slip cleanly', async () => {
  const ev1 = makeShareEvent('sr:match:comb1', 'Arsenal', 'Chelsea', [
    {
      id: '18',
      desc: 'Over/Under',
      specifier: 'total=1.5',
      outcomes: [{ id: '12', desc: 'Over 1.5', odds: '1.28', isActive: 1 }],
    },
  ])
  const ev2 = makeShareEvent('sr:match:comb2', 'Liverpool', 'Everton', [
    {
      id: '10',
      desc: 'Double Chance',
      specifier: '',
      outcomes: [{ id: '9', desc: '1X', odds: '1.22', isActive: 1 }],
    },
  ])

  let payload = null
  const res = { status() { return this }, setHeader() {}, json(d) { payload = d; return this } }
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: 'KXQXY3 remove leg 2' } },
    res,
    {
      callGemini: async () => null,
      loadHandler: async (_req, r) =>
        r.json({
          bizCode: 10000,
          data: {
            outcomes: [ev1, ev2],
            ticket: {
              selections: [
                { eventId: ev1.eventId, marketId: '18', outcomeId: '12', specifier: 'total=1.5' },
                { eventId: ev2.eventId, marketId: '10', outcomeId: '9', specifier: '' },
              ],
            },
          },
        }),
      evalLegsHandler: async (_req, r) => r.json({ evals: [] }),
    }
  )

  assert.equal(payload.mode, 'edit_slip')
  assert.equal(payload.slip.picks.length, 1)
  assert.equal(payload.slip.picks[0].homeTeam, 'Arsenal')
  assert.deepEqual(payload.slip.clashes, [])
})

test('WA Gateway and WA Cloud do not mistake English words for booking codes and do not auto-book free text without wantsBookingCode', async () => {
  const originalFetch = global.fetch
  const requestedUrls = []
  let bookCalled = false

  global.fetch = async (url, init = {}) => {
    const u = String(url)
    requestedUrls.push(u)
    if (u.includes('/orders/share') && String(init.method || 'GET').toUpperCase() === 'POST') {
      bookCalled = true
      return new Response(JSON.stringify({ bizCode: 10000, data: { shareCode: 'UNWANT1' } }), { status: 200 })
    }
    if (u.includes('/api/chat')) {
      return new Response(
        JSON.stringify({
          success: true,
          mode: 'build_ticket',
          wantsBookingCode: false,
          reply: 'Here are 2 picks without booking.',
          slip: {
            combinedOdds: 1.82,
            picks: [
              { eventId: 'sr:match:nob1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Over 1.5', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.30 },
              { eventId: 'sr:match:nob2', homeTeam: 'Liverpool', awayTeam: 'Everton', market: '1X', marketId: '10', outcomeId: '9', specifier: '', odds: 1.40 },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ bizCode: 19001, data: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    // WA Cloud: English words must NOT trigger /share/ lookup
    const waId = `wa-goal-${Date.now()}`
    for (const w of ['thanks', 'rollover', 'hockey']) {
      await routeLeoMessage(waId, w, 'Tester')
    }
    assert.equal(requestedUrls.some((u) => u.includes('/share/thanks') || u.includes('/share/rollover') || u.includes('/share/hockey')), false)

    // WA Gateway: English words must NOT trigger /api/load?code=
    const jid = `gw-goal-${Date.now()}@s.whatsapp.net`
    for (const w of ['thanks', 'rollover', 'hockey']) {
      await handleIncomingWhatsAppText(jid, w, 'Tester')
    }
    assert.equal(requestedUrls.some((u) => u.includes('/api/load') && /code=(thanks|rollover|hockey)/i.test(u)), false)

    // WA Gateway: free-text build with wantsBookingCode: false must NOT auto-book
    await handleIncomingWhatsAppText(jid, 'Give me 2 odds football picks, no code', 'Tester')
    assert.equal(bookCalled, false)

    // Web Chat: free-text build with wantsBookingCode: null must NOT invoke bookHandler
    let webBookCalled = false
    let webOut = null
    await chatHandler(
      { method: 'POST', headers: {}, body: { message: 'Give me 2 odds football picks today' } },
      { status() { return this }, setHeader() {}, json(d) { webOut = d; return this } },
      {
        callGemini: async () => null,
        fetchSlate: async () => [
          {
            id: 'wb1', eventId: 'sr:match:wb1', matchLabel: 'Arsenal vs Chelsea', homeTeam: 'Arsenal', awayTeam: 'Chelsea',
            league: 'Premier League', market: 'Over 1.5', marketName: 'Over/Under', marketFamily: 'goals',
            marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.40, probability: 0.74, rawModelProbability: 0.74, probabilitySource: 'model',
          },
          {
            id: 'wb2', eventId: 'sr:match:wb2', matchLabel: 'Liverpool vs Everton', homeTeam: 'Liverpool', awayTeam: 'Everton',
            league: 'Premier League', market: 'Double Chance: 1X', marketName: 'Double Chance', marketFamily: 'double_chance',
            marketId: '10', outcomeId: '9', specifier: '', odds: 1.42, probability: 0.76, rawModelProbability: 0.76, probabilitySource: 'model',
          },
        ],
        bookHandler: async (_req, r) => {
          webBookCalled = true
          return r.json({ shareCode: 'UNWANT2' })
        },
      }
    )
    assert.equal(webOut.mode, 'build_ticket')
    assert.equal(webBookCalled, false)
  } finally {
    global.fetch = originalFetch
  }
})

test('parseBotIntent understands Nigerian/global slang, quotes, loss-venting, punter slips, and midnight sleep games', () => {
  // Slang market expansion
  const ov = parseBotIntent('5 odds ov 1.5 today')
  assert.ok(ov.markets.includes('goals'))
  const un = parseBotIntent('un 3.5 games today')
  assert.ok(un.markets.includes('goals'))
  const fhg = parseBotIntent('fhg games today')
  assert.ok(fhg.markets.includes('halves'))
  const shg = parseBotIntent('shg picks today')
  assert.ok(shg.markets.includes('halves'))
  const weh = parseBotIntent('weh picks today')
  assert.ok(weh.strictMarketIds.includes('50') || weh.strictMarketIds.includes('51'))
  const sbh = parseBotIntent('sbh picks today')
  assert.ok(sbh.strictMarketIds.includes('56') || sbh.strictMarketIds.includes('57'))
  const drawRef = parseBotIntent('draw refund games today')
  assert.ok(drawRef.markets.includes('dnb'))
  const noDraw = parseBotIntent('no draw picks today')
  assert.equal(noDraw.exactMarketPhrase, 'Home or Away')
  const noGg = parseBotIntent('no gg today')
  assert.equal(noGg.outcomePolarity, 'no')

  // Sport slang
  assert.equal(parseBotIntent('10 odds hoops today').sport, 'basketball')
  assert.equal(parseBotIntent('10 odds puck today').sport, 'ice_hockey')

  // Quotes & loss-venting -> qa (NOT build_ticket)
  assert.equal(parseBotIntent('what a quote "win small stay alive"').mode, 'qa')
  assert.equal(parseBotIntent('I have not been winning lately man').mode, 'qa')

  // Punter slip -> safe
  const punter = parseBotIntent('Give me a smart punter slip today, no code')
  assert.equal(punter.isPunterSlip, true)
  assert.equal(punter.riskProfile, 'safe')
  assert.equal(punter.wantsBookingCode, false)

  // Midnight / sleep games
  assert.equal(parseBotIntent('goodnight games mix').duration, 'midnight')
  assert.equal(parseBotIntent('sleep games 50 odds').duration, 'midnight')
})

test('detectSlipMarketClashes catches duplicate matches and direct contradictions, and eval-legs + book.js enforce it', async () => {
  const base = { eventId: 'sr:match:cl1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', odds: 1.8 }

  // Duplicate match
  const dup = detectSlipMarketClashes([
    { ...base, marketId: '1', outcomeId: '1', market: 'Home Win' },
    { ...base, marketId: '18', outcomeId: '12', specifier: 'total=1.5', market: 'Over 1.5' },
  ])
  assert.equal(dup.hasClashes, true)
  assert.equal(dup.clashes[0].severity, 'duplicate_match')

  // Over 2.5 vs Under 2.5
  const ou = detectSlipMarketClashes([
    { ...base, marketId: '18', outcomeId: '12', specifier: 'total=2.5', market: 'Over 2.5' },
    { ...base, marketId: '18', outcomeId: '13', specifier: 'total=2.5', market: 'Under 2.5' },
  ])
  assert.equal(ou.clashes[0].severity, 'contradiction')

  // Home vs Away
  const hwAw = detectSlipMarketClashes([
    { ...base, marketId: '1', outcomeId: '1', market: 'Home Win' },
    { ...base, marketId: '1', outcomeId: '3', market: 'Away Win' },
  ])
  assert.equal(hwAw.clashes[0].severity, 'contradiction')

  // 1X vs Away
  const dcAw = detectSlipMarketClashes([
    { ...base, marketId: '10', outcomeId: '9', market: '1X' },
    { ...base, marketId: '1', outcomeId: '3', market: 'Away Win' },
  ])
  assert.equal(dcAw.clashes[0].severity, 'contradiction')

  // GG vs NG / Clean Sheet / WTN / Under 1.5
  for (const opp of [
    { ...base, marketId: '29', outcomeId: '76', marketName: 'GG/NG', market: 'NG' },
    { ...base, marketId: '31', outcomeId: '74', marketName: 'Home Clean Sheet', market: 'Yes' },
    { ...base, marketId: '33', outcomeId: '74', marketName: 'Home Win to Nil', market: 'Yes' },
    { ...base, marketId: '18', outcomeId: '13', specifier: 'total=1.5', market: 'Under 1.5' },
  ]) {
    const r = detectSlipMarketClashes([
      { ...base, marketId: '29', outcomeId: '74', marketName: 'GG/NG', market: 'GG' },
      opp,
    ])
    assert.equal(r.clashes[0].severity, 'contradiction', `Expected GG clash with ${opp.marketName} ${opp.market}`)
  }

  // NBA opposing winners (without eventId, via normalized pair)
  const nbaClash = detectSlipMarketClashes([
    { homeTeam: 'Boston Celtics', awayTeam: 'Los Angeles Lakers', marketId: '219', outcomeId: '4', marketName: 'Winner (incl. OT)', market: 'Home' },
    { homeTeam: 'Boston Celtics', awayTeam: 'Los Angeles Lakers', marketId: '219', outcomeId: '5', marketName: 'Winner (incl. OT)', market: 'Away' },
  ])
  assert.equal(nbaClash.clashes[0].severity, 'contradiction')

  // Clean multi-match slip passes
  const clean = detectSlipMarketClashes([
    { eventId: 'e1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', marketId: '18', outcomeId: '12', specifier: 'total=1.5', market: 'Over 1.5' },
    { eventId: 'e2', homeTeam: 'Liverpool', awayTeam: 'Everton', marketId: '10', outcomeId: '9', market: '1X' },
  ])
  assert.equal(clean.hasClashes, false)
  assert.deepEqual(clean.clashes, [])

  // book.js checkSelectionsBeforeBooking blocks contradicting legs
  const futureMs = Date.now() + 6 * 60 * 60 * 1000
  const bookCheck = checkSelectionsBeforeBooking([
    { eventId: 'sr:match:bk1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', marketId: '18', outcomeId: '12', specifier: 'total=2.5', market: 'Over 2.5', estimateStartTime: futureMs },
    { eventId: 'sr:match:bk1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', marketId: '18', outcomeId: '13', specifier: 'total=2.5', market: 'Under 2.5', estimateStartTime: futureMs },
  ])
  assert.equal(bookCheck.ok, false)
  assert.deepEqual(bookCheck.clashLegIndices, [0, 1])

  // eval-legs.js flags contradicting legs as shouldDrop & returns clashes
  let evalOut = null
  await evalLegsHandler(
    {
      method: 'POST',
      body: {
        legs: [
          { id: 'l1', eventId: 'sr:match:ev1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', marketId: '1', outcomeId: '1', marketName: '1X2', market: 'Home Win', odds: 1.9 },
          { id: 'l2', eventId: 'sr:match:ev1', homeTeam: 'Arsenal', awayTeam: 'Chelsea', marketId: '1', outcomeId: '3', marketName: '1X2', market: 'Away Win', odds: 3.8 },
        ],
        goal: { mode: 'balanced' },
      },
    },
    { status() { return this }, setHeader() {}, json(d) { evalOut = d; return this } }
  )
  assert.ok(Array.isArray(evalOut.clashes) && evalOut.clashes.length > 0)
  assert.equal(evalOut.evals.every((e) => e.shouldDrop === true && e.status === 'RISKY'), true)
})

test('isJunkOrTrapDefaultMarket and assessPunterPickRisk keep default/safe slips disciplined', () => {
  assert.equal(isJunkOrTrapDefaultMarket({ marketId: '45', marketName: 'Correct Score', market: '2:1' }), true)
  assert.equal(isJunkOrTrapDefaultMarket({ marketId: '21', marketName: 'Exact Goals', market: '3' }), true)
  assert.equal(isJunkOrTrapDefaultMarket({ marketId: '26', marketName: 'Odd/Even', market: 'Odd' }), true)
  assert.equal(isJunkOrTrapDefaultMarket({ marketId: '1', outcomeId: '2', marketName: '1X2', market: 'Draw' }), true)
  assert.equal(isJunkOrTrapDefaultMarket({ marketId: '18', outcomeId: '12', marketName: 'Over/Under', market: 'Over 1.5' }), false)

  assert.equal(
    assessPunterPickRisk({ marketId: '45', marketName: 'Correct Score', market: '2:1', odds: 1.45, probability: 0.72 }, 'safe').allowed,
    false
  )
  assert.equal(
    assessPunterPickRisk({ marketId: '18', marketName: 'Over/Under', market: 'Over 1.5', odds: 1.32, probability: 0.76, edge: 0.02 }, 'safe').allowed,
    true
  )
})

test('handleFixtureAnalysis qualifies NBA spread at 1.88 as market-based instead of rejecting via football floor', async () => {
  let out = null
  await handleFixtureAnalysis(
    {
      method: 'POST',
      body: {
        fixture: {
          id: 'sr:match:nba1',
          homeTeam: 'Boston Celtics',
          awayTeam: 'Los Angeles Lakers',
          league: 'NBA',
          sport: 'basketball',
        },
        availableMarkets: [
          {
            marketId: '223',
            marketName: 'Handicap (incl. overtime)',
            selection: 'Home -4.5',
            odds: 1.88,
          },
        ],
      },
    },
    { status() { return this }, setHeader() {}, json(d) { out = d; return this } }
  )
  assert.equal(out.success, true)
  assert.equal(out.source, 'market_based_multisport')
  assert.equal(out.analysis.status, 'QUALIFIED')
  assert.equal(out.analysis.chosenMarket.ratingLabel, 'market-based')
  assert.equal(out.analysis.chosenMarket.decimalOdds, 1.88)
})

test('self-learning priors, bounded Bayesian adjustments, online settlement updates, factual summary, and log-survival efficiency work properly', async () => {
  const priors = loadWarehousePriors()
  assert.ok(priors && Number(priors.warehouseMatches) > 90000, 'Expected real warehouse priors >90k matches')

  // Adjustment bounds check across extreme synthetic live memory
  const losingMemory = {
    priors,
    modelState: null,
    live: mergeSettledItemsIntoMemory(
      createEmptyLiveMemory(),
      Array.from({ length: 80 }, (_, idx) => ({
        sport: 'football',
        marketFamily: 'goals',
        league: 'Test League',
        odds: 1.45,
        status: 'LOST',
        impliedProb: 0.69,
        settledAt: `2027-01-01T00:${String(idx % 60).padStart(2, '0')}:00Z`,
      }))
    ).memory,
  }
  const adjRes = computeAdaptiveAdjustment(
    { sport: 'football', marketFamily: 'goals', league: 'Test League', odds: 1.45 },
    losingMemory
  )
  assert.ok(adjRes.adjustment >= -0.14 && adjRes.adjustment <= 0.08)
  assert.ok(adjRes.adjustment < 0, 'Expected losing bucket to be demoted (negative adjustment)')

  // Small sample shrinkage keeps adjustment smaller than large sample
  const smallLossMem = {
    priors: null,
    modelState: null,
    live: mergeSettledItemsIntoMemory(createEmptyLiveMemory(), [
      { sport: 'football', marketFamily: 'goals', league: 'Small', odds: 1.45, status: 'LOST', impliedProb: 0.69 },
    ]).memory,
  }
  const smallAdj = computeAdaptiveAdjustment(
    { sport: 'football', marketFamily: 'goals', league: 'Small', odds: 1.45 },
    smallLossMem
  )
  assert.ok(Math.abs(smallAdj.adjustment) < Math.abs(adjRes.adjustment))

  // recordLiveSettlementBatch writes safely to mocked Firestore db
  let savedDoc = null
  const mockDb = {
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: false, data: () => ({}) }),
        set: async (data) => { savedDoc = data },
      }),
    }),
  }
  await recordLiveSettlementBatch(mockDb, [
    { sport: 'basketball', marketFamily: 'handicap', league: 'NBA', odds: 1.90, status: 'WON', impliedProb: 0.52 },
  ])
  assert.equal(savedDoc.totalSettled, 1)
  assert.equal(savedDoc.totalWins, 1)

  // Summary reports factual warehouse & model metadata as plain text
  const summary = getLearningStatusSummary(getAdaptiveMemorySnapshot())
  assert.equal(typeof summary, 'string')
  assert.match(summary, /98,956/)
  assert.match(summary, /ofi-v2/i)

  // Log-survival efficiency favors higher win probability at equal odds
  const effGood = computeLogSurvivalEfficiency(0.75, 1.50)
  const effBad = computeLogSurvivalEfficiency(0.58, 1.50)
  assert.ok(effGood > effBad)
})

test('cron/monitor.ts preserves non-football sport field and wires refreshAdaptiveMemoryFromFirestore', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'api', 'cron', 'monitor.ts'), 'utf8')
  assert.match(src, /refreshAdaptiveMemoryFromFirestore/)
  assert.match(src, /sport:\s*lg\.sport\s*\|\|\s*'football'/)
  assert.match(src, /sport:\s*p\.sport\s*\|\|\s*'football'/)
})
