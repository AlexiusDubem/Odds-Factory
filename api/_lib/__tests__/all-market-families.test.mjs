import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const tsPath = path.resolve(parentDir, `${specifier}.ts`)
      if (fs.existsSync(tsPath)) {
        return { url: pathToFileURL(tsPath).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

import { ALLOWED_MARKET_FAMILY_LABELS } from '../allowed-markets.js'
import { extractRequestedMarkets, parseBotIntent } from '../bot-parser.js'
import { evaluateSelectionProbability } from '../probability-engine.js'
import { formatPickProbabilityLabel, getPickRatingLabel } from '../probability-labels.js'
import { assembleSlipNearTarget, toBookSelection } from '../telegram-client.js'
import {
  evaluateLegAgainstResult,
  getLegEffectiveOddsMultiplier,
  settleAsianHandicap,
  settleOverUnderLine,
} from '../rollover-settlement.js'
import {
  computeSettlementMetrics,
  resolvePredictionOutcome,
  summarizeLedgerPerformance,
} from '../prediction-ledger.js'
import chatHandler from '../../chat.js'
import bookHandler from '../../book.js'

const { ALLOWED_MARKET_FAMILIES } = await import('../../../src/engine/allowedMarkets.ts')
const { analyzeFixtureIndependently, assembleTargetOddsTicket, isMarketFamilyAllowed } = await import('../../../src/engine/fixtureAnalyzer.ts')
const { getPickRatingLabel: webGetPickRatingLabel } = await import('../../../src/utils/probabilityLabels.ts')

const MARKET_FAMILY_MATRIX = [
  {
    family: 'match_result',
    query: '5 odds 1x2 only',
    editCmd: 'change leg 1 to 1x2',
    marketId: '1',
    outcomeId: '1',
    specifier: '',
    marketName: '1X2',
    outcomeDesc: 'Home',
    market: 'Arsenal Straight Win',
    odds: 1.55,
    expectedRating: 'model-rated',
    winRes: { isFinished: true, homeScore: 2, awayScore: 0, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' },
  },
  {
    family: 'early_payout',
    query: '5 odds 2up only',
    editCmd: 'change leg 1 to 2up',
    marketId: '60100',
    outcomeId: '1',
    specifier: '',
    marketName: '1X2 - 2UP',
    outcomeDesc: 'Home',
    market: 'Arsenal Win (2UP)',
    odds: 1.52,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 2, awayScore: 2, detail: 'FT', timeline: { maxHomeLead: 2, maxAwayLead: 0, htHome: 2, htAway: 0 } },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT', timeline: { maxHomeLead: 1, maxAwayLead: 0, htHome: 1, htAway: 0 } },
  },
  {
    family: 'double_chance',
    query: '5 odds double chance only',
    editCmd: 'change leg 1 to home or draw',
    marketId: '10',
    outcomeId: '9',
    specifier: '',
    marketName: 'Double Chance',
    outcomeDesc: 'Home or Draw',
    market: 'Double Chance (Home or Draw)',
    odds: 1.25,
    expectedRating: 'model-rated',
    winRes: { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 0, awayScore: 2, detail: 'FT' },
  },
  {
    family: 'goals',
    query: '5 odds over 1.5 only',
    editCmd: 'change leg 1 to over 1.5',
    marketId: '18',
    outcomeId: '12',
    specifier: 'total=1.5',
    marketName: 'Over/Under',
    outcomeDesc: 'Over 1.5',
    market: 'Over 1.5 Goals',
    odds: 1.30,
    expectedRating: 'model-rated',
    winRes: { isFinished: true, homeScore: 2, awayScore: 1, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT' },
  },
  {
    family: 'btts',
    query: '5 odds btts only',
    editCmd: 'change leg 1 to btts',
    marketId: '29',
    outcomeId: '74',
    specifier: '',
    marketName: 'GG/NG',
    outcomeDesc: 'Yes',
    market: 'Both Teams to Score (GG)',
    odds: 1.72,
    expectedRating: 'model-rated',
    winRes: { isFinished: true, homeScore: 2, awayScore: 1, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 2, awayScore: 0, detail: 'FT' },
  },
  {
    family: 'dnb',
    query: '5 odds draw no bet only',
    editCmd: 'change leg 1 to dnb',
    marketId: '11',
    outcomeId: '1',
    specifier: '',
    marketName: 'Draw No Bet',
    outcomeDesc: 'Home',
    market: 'Arsenal (DNB · Draw = Refund)',
    odds: 1.38,
    expectedRating: 'model-rated',
    winRes: { isFinished: true, homeScore: 2, awayScore: 1, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 0, awayScore: 1, detail: 'FT' },
  },
  {
    family: 'handicap',
    query: '5 odds handicap only',
    editCmd: 'change leg 1 to handicap',
    marketId: '16',
    outcomeId: '1714',
    specifier: 'hcp=-0.5',
    marketName: 'Asian Handicap',
    outcomeDesc: 'Home -0.5',
    market: 'Asian Handicap: Home -0.5',
    odds: 1.68,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' },
  },
  {
    family: 'corners',
    query: '5 odds corners only',
    editCmd: 'change leg 1 to corners over 8.5',
    marketId: '166',
    outcomeId: '12',
    specifier: 'total=8.5',
    marketName: 'Corners - Over/Under',
    outcomeDesc: 'Over 8.5',
    market: 'Corners Over 8.5',
    odds: 1.48,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT', cornersTotal: 11, homeCorners: 7, awayCorners: 4 },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT', cornersTotal: 7, homeCorners: 4, awayCorners: 3 },
  },
  {
    family: 'halves',
    query: '5 odds 1st half over 0.5 only',
    editCmd: 'change leg 1 to 1h over 0.5',
    marketId: '68',
    outcomeId: '12',
    specifier: 'total=0.5',
    marketName: '1st Half - Over/Under',
    outcomeDesc: 'Over 0.5',
    market: '1H Over 0.5',
    odds: 1.36,
    expectedRating: 'model-rated',
    winRes: { isFinished: true, homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 2, awayScore: 0, htHomeScore: 0, htAwayScore: 0, detail: 'FT' },
  },
  {
    family: 'team_goals',
    query: '5 odds team goals only',
    editCmd: 'change leg 1 to home over 1.5 team goals',
    marketId: '19',
    outcomeId: '12',
    specifier: 'total=1.5',
    marketName: 'Home Team Total Goals',
    outcomeDesc: 'Over 1.5',
    market: 'Arsenal Over 1.5 Goals',
    odds: 1.62,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 2, awayScore: 0, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 2, detail: 'FT' },
  },
  {
    family: 'cards',
    query: '5 odds cards only',
    editCmd: 'change leg 1 to cards',
    marketId: '136',
    outcomeId: '12',
    specifier: 'total=3.5',
    marketName: 'Bookings / Cards',
    outcomeDesc: 'Over 3.5',
    market: 'Total Bookings Over 3.5',
    odds: 1.58,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT', cardsTotal: 5, homeCards: 3, awayCards: 2 },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT', cardsTotal: 2, homeCards: 1, awayCards: 1 },
  },
  {
    family: 'shots',
    query: '5 odds shots only',
    editCmd: 'change leg 1 to shots',
    marketId: '900393',
    outcomeId: '12',
    specifier: 'total=8.5',
    marketName: 'Match Shots on Target',
    outcomeDesc: 'Over 8.5',
    market: 'Match Shots on Target Over 8.5',
    odds: 1.56,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 2, awayScore: 1, detail: 'FT', sotTotal: 10, homeSot: 6, awaySot: 4 },
    lossRes: { isFinished: true, homeScore: 0, awayScore: 0, detail: 'FT', sotTotal: 5, homeSot: 3, awaySot: 2 },
  },
  {
    family: 'combos',
    query: '5 odds combo 1x2 & over 1.5 only',
    editCmd: 'change leg 1 to combo',
    marketId: '37',
    outcomeId: '794',
    specifier: '',
    marketName: '1X2 & Over/Under',
    outcomeDesc: 'Home & Over 1.5',
    market: '1X2 & Over/Under: Home & Over 1.5',
    odds: 1.78,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 2, awayScore: 0, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT' },
  },
  {
    family: 'specials',
    query: '5 odds multigoals specials only',
    editCmd: 'change leg 1 to multigoals',
    marketId: '548',
    outcomeId: '5481',
    specifier: '',
    marketName: 'Multigoals',
    outcomeDesc: '2-4',
    market: 'Multigoals 2-4',
    odds: 1.54,
    expectedRating: 'market-based',
    winRes: { isFinished: true, homeScore: 2, awayScore: 1, detail: 'FT' },
    lossRes: { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT' },
  },
]

function invokeHandler(handlerFn, req, deps) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this },
      setHeader() {},
      json(d) { resolve({ statusCode: this.statusCode, data: d }) },
    }
    handlerFn(req, res, deps)
  })
}

test('all 14 market families are aligned between backend allowed-markets.js and frontend allowedMarkets.ts', () => {
  const backendFamilies = Object.keys(ALLOWED_MARKET_FAMILY_LABELS).sort()
  const frontendFamilies = [...ALLOWED_MARKET_FAMILIES].sort()
  assert.deepEqual(backendFamilies, frontendFamilies)
  assert.equal(backendFamilies.length, 14)
  assert.deepEqual(MARKET_FAMILY_MATRIX.map((m) => m.family).sort(), backendFamilies)
})

test('all 14 market families pass filtering, slip building, probability, labelling, booking, editing, and settlement equally on web, WhatsApp, and Telegram', async () => {
  const mockSlate = []
  for (let i = 0; i < 3; i++) {
    const evId = `sr:match:5000${i}`
    for (const m of MARKET_FAMILY_MATRIX) {
      const probEval = evaluateSelectionProbability({
        homeTeam: 'Arsenal',
        awayTeam: 'Chelsea',
        leagueKey: 'E0',
        matchDate: '2026-12-31',
        marketId: m.marketId,
        marketName: m.marketName,
        marketFamily: m.family,
        outcomeDesc: m.outcomeDesc,
        specifier: m.specifier,
        bookOdds: m.odds,
      })
      mockSlate.push({
        id: `pick-${evId}-${m.family}`,
        eventId: evId,
        homeTeam: 'Arsenal',
        awayTeam: 'Chelsea',
        matchLabel: `Arsenal vs Chelsea`,
        league: 'England · Premier League',
        isTop10League: true,
        kickoff: 'Today 20:00',
        market: m.market,
        marketName: m.marketName,
        marketFamily: m.family,
        marketId: m.marketId,
        outcomeId: m.outcomeId,
        specifier: m.specifier,
        odds: m.odds,
        probability: probEval.modelProbability ?? probEval.marketProbability,
        rawModelProbability: probEval.modelProbability,
        marketProbability: probEval.marketProbability,
        probabilitySource: probEval.ratingSource,
        ratingLabel: probEval.ratingLabel,
        ofiVersion: probEval.modelVersion,
        optaStats: { optaProb: probEval.modelProbability ?? probEval.marketProbability, edge: 0.02, trapWarning: null },
      })
    }
  }

  for (const m of MARKET_FAMILY_MATRIX) {
    // 1. Probability & Honest Labelling (model-rated / market-based / not rated)
    const probEval = evaluateSelectionProbability({
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      leagueKey: 'E0',
      matchDate: '2026-12-31',
      marketId: m.marketId,
      marketName: m.marketName,
      marketFamily: m.family,
      outcomeDesc: m.outcomeDesc,
      specifier: m.specifier,
      bookOdds: m.odds,
    })
    assert.equal(probEval.ratingLabel, m.expectedRating, `${m.family}: ratingLabel mismatch`)
    assert.equal(probEval.marketProbability, Number((1 / m.odds).toFixed(6)), `${m.family}: marketProbability mismatch`)
    if (m.expectedRating === 'model-rated') {
      assert.ok(typeof probEval.modelProbability === 'number' && probEval.modelProbability > 0, `${m.family}: missing modelProbability`)
    } else {
      assert.equal(probEval.modelProbability, null, `${m.family}: unmodelled family must not fabricate modelProbability`)
    }
    const labelBackend = getPickRatingLabel({
      rawModelProbability: probEval.modelProbability,
      probability: probEval.modelProbability ?? probEval.marketProbability,
      probabilitySource: probEval.ratingSource,
      marketFamily: m.family,
      marketId: m.marketId,
      ofiVersion: probEval.modelVersion,
    })
    const labelWeb = webGetPickRatingLabel({
      rawModelProbability: probEval.modelProbability,
      probability: probEval.modelProbability ?? probEval.marketProbability,
      probabilitySource: probEval.ratingSource,
      marketFamily: m.family,
      marketId: m.marketId,
      ofiVersion: probEval.modelVersion,
    })
    assert.equal(labelBackend, m.expectedRating, `${m.family}: backend label mismatch`)
    assert.equal(labelWeb, m.expectedRating, `${m.family}: web label mismatch`)

    // Verify "not rated" when odds and model are both unavailable
    const unratedEval = evaluateSelectionProbability({
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      marketId: m.marketId,
      marketName: m.marketName,
      marketFamily: m.family,
      outcomeDesc: m.outcomeDesc,
      specifier: m.specifier,
      bookOdds: null,
      ofiPrediction: null,
    })
    if (m.expectedRating === 'market-based') {
      assert.equal(unratedEval.ratingLabel, 'not rated', `${m.family}: missing odds must be not rated`)
    }

    // 2. Filtering: Web + Bot Parser (WhatsApp & Telegram)
    assert.equal(isMarketFamilyAllowed(m.family, m.marketName, [m.family], m.marketId, m.market), true)
    const parsedReq = extractRequestedMarkets(m.query)
    assert.ok(parsedReq.markets.includes(m.family), `${m.family}: bot parser failed on "${m.query}" -> got ${JSON.stringify(parsedReq)}`)

    // 3. Slip Building: Web, Chat/WhatsApp, Telegram
    const webAnalysis = analyzeFixtureIndependently(
      mockSlate.filter((p) => p.eventId === 'sr:match:50000'),
      [m.family],
      1.15,
      2.50,
      0.35
    )
    assert.equal(webAnalysis.status, 'QUALIFIED', `${m.family}: Web analyzeFixtureIndependently failed`)
    assert.equal(webAnalysis.chosenMarket.marketFamily, m.family)
    const webTicket = assembleTargetOddsTicket([webAnalysis], undefined, 1)
    assert.equal(webTicket.selectedFixtures[0].chosenMarket.marketFamily, m.family)

    const chatRes = await invokeHandler(
      chatHandler,
      { method: 'POST', headers: {}, body: { message: m.query } },
      {
        callGemini: async () => null,
        fetchSlate: async () => mockSlate,
      }
    )
    assert.equal(chatRes.statusCode, 200)
    assert.ok(chatRes.data?.slip?.picks?.length > 0, `${m.family}: Chat/WhatsApp build returned empty slip`)
    assert.ok(
      chatRes.data.slip.picks.every((p) => p.marketFamily === m.family),
      `${m.family}: Chat/WhatsApp leaked another market family`
    )

    const tgAssembled = assembleSlipNearTarget(
      mockSlate.filter((p) => p.marketFamily === m.family),
      2.0,
      { minProb: 0.35, maxLegs: 3, rolloverSafe: false }
    )
    assert.ok(tgAssembled.legs.length > 0, `${m.family}: Telegram assembleSlipNearTarget returned 0 legs`)
    assert.ok(tgAssembled.legs.every((l) => l.marketFamily === m.family))

    // 4. Booking via /api/book preserving eventId, marketId, outcomeId, and specifier
    const bookSel = toBookSelection(chatRes.data.slip.picks[0])
    let capturedPayload = null
    const bookRes = await invokeHandler(
      bookHandler,
      { method: 'POST', headers: {}, body: { selections: [bookSel] } },
      {
        postShare: async (sels) => {
          capturedPayload = sels
          return { ok: true, status: 200, data: { bizCode: 10000, data: { shareCode: `OK${m.marketId.slice(0, 4)}` } } }
        },
      }
    )
    assert.equal(bookRes.data.success, true, `${m.family}: booking failed`)
    assert.equal(capturedPayload[0].marketId, m.marketId)
    assert.equal(capturedPayload[0].outcomeId, m.outcomeId)
    if (m.specifier) assert.equal(capturedPayload[0].specifier, m.specifier)

    // 5. Editing: change leg 1 to this market family via chat edit_slip
    const editIntent = parseBotIntent(m.editCmd, { hasCurrentPicks: true })
    assert.equal(editIntent.mode, 'edit_slip', `${m.family}: edit command "${m.editCmd}" not recognized`)
    const mockEventResp = {
      data: {
        markets: [
          {
            id: m.marketId,
            desc: m.marketName,
            specifier: m.specifier,
            outcomes: [{ id: m.outcomeId, desc: m.outcomeDesc, odds: String(m.odds) }],
          },
        ],
      },
    }
    const editRes = await invokeHandler(
      chatHandler,
      {
        method: 'POST',
        headers: {},
        body: {
          message: m.editCmd,
          currentPicks: [
            {
              eventId: 'sr:match:50000',
              homeTeam: 'Arsenal',
              awayTeam: 'Chelsea',
              matchLabel: 'Arsenal vs Chelsea',
              league: 'E0',
              market: 'Over 2.5 Goals',
              marketId: '18',
              outcomeId: '12',
              specifier: 'total=2.5',
              odds: 1.85,
              probability: 0.55,
            },
          ],
        },
      },
      {
        callGemini: async () => null,
        fetchImpl: async () => ({ text: async () => JSON.stringify(mockEventResp) }),
      }
    )
    assert.equal(editRes.statusCode, 200)
    assert.equal(editRes.data.mode, 'edit_slip')
    assert.equal(editRes.data.slip.picks[0].marketFamily, m.family, `${m.family}: edit did not update marketFamily`)
    assert.equal(editRes.data.slip.picks[0].ratingLabel, m.expectedRating, `${m.family}: edit ratingLabel mismatch`)
    assert.doesNotMatch(editRes.data.reply, /null%/i, `${m.family}: edit reply printed null%`)

    // 6. Settlement: win, loss, and void/postponed
    const legShape = {
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      market: m.market,
      marketName: m.marketName,
      marketId: m.marketId,
      specifier: m.specifier,
      odds: m.odds,
    }
    const winEval = evaluateLegAgainstResult(legShape, m.winRes)
    assert.equal(winEval.status, 'won', `${m.family}: expected won, got ${winEval.status} (${winEval.reason})`)

    const lossEval = evaluateLegAgainstResult(legShape, m.lossRes)
    assert.equal(lossEval.status, 'lost', `${m.family}: expected lost, got ${lossEval.status} (${lossEval.reason})`)

    const voidEval = evaluateLegAgainstResult(legShape, { isCancelled: true, isFinished: false, detail: 'Postponed' })
    assert.equal(voidEval.status, 'void', `${m.family}: cancelled/postponed must settle void`)
  }
})

test('settlement handles voids, refunds (DNB & whole-line Asian), and half-wins / half-losses accurately with effective odds and ledger ROI', () => {
  // 1. DNB Draw -> void in rollover-settlement & draw_refund in prediction-ledger
  const dnbPred = {
    predictionKey: 'k-dnb',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    market: 'Draw No Bet',
    selection: 'Arsenal (DNB)',
    price: 1.45,
    rawModelProbability: 0.72,
    finalProbability: 0.72,
  }
  const dnbRes = resolvePredictionOutcome(dnbPred, { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' })
  assert.equal(dnbRes.status, 'draw_refund')
  assert.equal(computeSettlementMetrics(dnbPred, 'draw_refund').profitUnits, 0)
  assert.equal(getLegEffectiveOddsMultiplier('void', 1.45), 1.0)

  // 2. Whole-line Asian Total Over 2.0 on 1-1 -> void/refund
  assert.equal(settleOverUnderLine(2, 2.0, 'over'), 'void')
  const wholeOu = evaluateLegAgainstResult(
    { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Asian Over 2.0', marketName: 'Over/Under', marketId: '18', specifier: 'total=2' },
    { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' }
  )
  assert.equal(wholeOu.status, 'void')

  // 3. Quarter-line Asian Totals -> half_won & half_lost
  assert.equal(settleOverUnderLine(2, 2.25, 'over'), 'half_lost')
  assert.equal(settleOverUnderLine(2, 2.25, 'under'), 'half_won')
  assert.equal(settleOverUnderLine(3, 2.75, 'over'), 'half_won')
  assert.equal(settleOverUnderLine(3, 2.75, 'under'), 'half_lost')

  const qOverRes = evaluateLegAgainstResult(
    { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Over 2.25 Goals', marketName: 'Over/Under', marketId: '18', specifier: 'total=2.25' },
    { isFinished: true, homeScore: 1, awayScore: 1, detail: 'FT' }
  )
  assert.equal(qOverRes.status, 'half_lost')

  // 4. Asian Handicap whole-line refund + quarter-line half-win / half-loss
  assert.equal(settleAsianHandicap(1, -1.0), 'void')
  assert.equal(settleAsianHandicap(0, -0.25), 'half_lost')
  assert.equal(settleAsianHandicap(0, 0.25), 'half_won')
  assert.equal(settleAsianHandicap(1, -0.75), 'half_won')
  assert.equal(settleAsianHandicap(-1, 0.75), 'half_lost')

  const ahHalfWin = evaluateLegAgainstResult(
    { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Asian Handicap: Home -0.75', marketName: 'Asian Handicap', marketId: '16', specifier: 'hcp=-0.75' },
    { isFinished: true, homeScore: 2, awayScore: 1, detail: 'FT' }
  )
  assert.equal(ahHalfWin.status, 'half_won')

  // 5. European 3-way Handicap (0:1) Draw and Win
  const ehDraw = evaluateLegAgainstResult(
    { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: 'Draw (0:1)', marketName: 'Handicap 0:1', marketId: '14' },
    { isFinished: true, homeScore: 1, awayScore: 0, detail: 'FT' }
  )
  assert.equal(ehDraw.status, 'won')

  // 6. Effective odds multiplier & prediction-ledger metrics for half-win and half-loss
  assert.equal(getLegEffectiveOddsMultiplier('half_won', 2.0), 1.5)
  assert.equal(getLegEffectiveOddsMultiplier('half_lost', 2.0), 0.5)

  const predHalf = { predictionKey: 'k-hw', price: 2.0, rawModelProbability: null, finalProbability: null }
  const predHalfLoss = { predictionKey: 'k-hl', price: 2.0, rawModelProbability: null, finalProbability: null }
  const hwMetrics = computeSettlementMetrics(predHalf, 'half_won')
  const hlMetrics = computeSettlementMetrics(predHalfLoss, 'half_lost')
  assert.equal(hwMetrics.profitUnits, 0.5)
  assert.equal(hlMetrics.profitUnits, -0.5)

  const summary = summarizeLedgerPerformance(
    [predHalf, predHalfLoss],
    [
      { predictionKey: 'k-hw', status: 'half_won', profitUnits: hwMetrics.profitUnits },
      { predictionKey: 'k-hl', status: 'half_lost', profitUnits: hlMetrics.profitUnits },
    ]
  )
  assert.equal(summary.halfWonCount, 1)
  assert.equal(summary.halfLostCount, 1)
  assert.equal(summary.totalProfitUnits, 0)
  assert.equal(summary.roi, 0)

  // 7. 1st Half 1X2 must settle strictly on HT score, NOT FT score
  const fh1x2 = evaluateLegAgainstResult(
    { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: '1st Half Arsenal', marketName: '1st Half - 1X2', marketId: '60' },
    { isFinished: true, homeScore: 3, awayScore: 0, htHomeScore: 0, htAwayScore: 0, detail: 'FT' }
  )
  assert.equal(fh1x2.status, 'lost', '1H 1X2 must use 1st half score (0-0), never FT score (3-0)')
})
