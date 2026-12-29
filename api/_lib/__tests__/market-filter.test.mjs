import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

// Resolve extensionless TypeScript relative imports in src/ when running directly under Node 24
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

const { ALLOWED_MARKET_FAMILIES, isAllowedMarket } = await import('../../../src/engine/allowedMarkets.ts')
const {
  analyzeFixtureIndependently,
  assembleTargetOddsTicket,
  diagnoseEmptyAccaFilter,
  isMarketFamilyAllowed,
} = await import('../../../src/engine/fixtureAnalyzer.ts')

const ALL_14_FAMILIES = [
  { fam: 'match_result', marketId: '1', marketName: '1X2', market: '1X2: Home', odds: 1.48, prob: 0.68 },
  { fam: 'early_payout', marketId: '60100', marketName: '1X2 - 2UP', market: '1X2 - 2UP: Home', odds: 1.50, prob: 0.66 },
  { fam: 'double_chance', marketId: '10', marketName: 'Double Chance', market: 'Double Chance: 1X', odds: 1.24, prob: 0.78 },
  { fam: 'goals', marketId: '18', marketName: 'Over/Under', market: 'Over 1.5 Goals', odds: 1.28, prob: 0.76 },
  { fam: 'btts', marketId: '29', marketName: 'GG/NG', market: 'GG/NG: Yes', odds: 1.72, prob: 0.58 },
  { fam: 'dnb', marketId: '11', marketName: 'Draw No Bet', market: 'Draw No Bet: Home', odds: 1.38, prob: 0.71 },
  { fam: 'handicap', marketId: '14', marketName: 'Handicap', market: 'Handicap -1: Home', odds: 1.85, prob: 0.54 },
  { fam: 'corners', marketId: '166', marketName: 'Corners Over/Under', market: 'Corners Over 8.5', odds: 1.42, prob: 0.69 },
  { fam: 'halves', marketId: '60', marketName: '1st Half - 1X2', market: '1H 1X2: Home', odds: 1.82, prob: 0.55 },
  { fam: 'team_goals', marketId: '19', marketName: 'Home Team Total Goals', market: 'Home Over 0.5', odds: 1.26, prob: 0.77 },
  { fam: 'cards', marketId: '136', marketName: 'Bookings / Cards', market: 'Total Bookings Over 3.5', odds: 1.55, prob: 0.64 },
  { fam: 'shots', marketId: '900393', marketName: 'Total Shots Over/Under', market: 'Total Shots Over 22.5', odds: 1.52, prob: 0.65 },
  { fam: 'combos', marketId: '35', marketName: '1X2 & Over/Under', market: 'Home & Over 1.5', odds: 1.75, prob: 0.57 },
  { fam: 'specials', marketId: '548', marketName: 'Multigoals', market: 'Multigoals 2-4', odds: 1.54, prob: 0.64 },
]

function makePick(spec, overrides = {}) {
  return {
    id: `pick-${spec.fam}-${overrides.eventId || 'ev1'}`,
    eventId: overrides.eventId || 'ev1',
    homeTeam: overrides.homeTeam || 'Arsenal',
    awayTeam: overrides.awayTeam || 'Chelsea',
    matchLabel: `${overrides.homeTeam || 'Arsenal'} vs ${overrides.awayTeam || 'Chelsea'}`,
    league: overrides.league || 'England · Premier League',
    isTop10League: overrides.isTop10League ?? true,
    kickoff: 'Today 19:00',
    market: spec.market,
    marketName: spec.marketName,
    marketFamily: spec.fam,
    marketId: spec.marketId,
    outcomeId: '1',
    specifier: '',
    odds: overrides.odds ?? spec.odds,
    probability: overrides.prob ?? spec.prob,
    optaStats: {
      optaProb: overrides.prob ?? spec.prob,
      edge: 0.02,
      trapWarning: null,
    },
    ...overrides,
  }
}

const RISK_SPECS = [
  { level: 1, label: 'Safe', minOdds: 1.18, maxOdds: 1.58, minProb: 0.63 },
  { level: 2, label: 'Medium', minOdds: 1.28, maxOdds: 1.95, minProb: 0.52 },
  { level: 3, label: 'Risky', minOdds: 1.65, maxOdds: 2.95, minProb: 0.42 },
]

test('every single one of the 14 football market families is allowed and passes filtering without leaking unselected markets', () => {
  assert.equal(ALLOWED_MARKET_FAMILIES.length, 14)

  const fullFixtureBook = ALL_14_FAMILIES.map((spec) => makePick(spec))

  for (const spec of ALL_14_FAMILIES) {
    assert.equal(
      isAllowedMarket(spec.marketName, spec.marketId, spec.fam, spec.market),
      true,
      `isAllowedMarket rejected family ${spec.fam} (marketId=${spec.marketId})`
    )
    assert.equal(
      isMarketFamilyAllowed(spec.fam, spec.marketName, [spec.fam], spec.marketId, spec.market),
      true,
      `isMarketFamilyAllowed rejected family ${spec.fam}`
    )

    // Choose a risk tier whose bounds include this family's test odds/prob
    const risk = spec.odds > 1.58 || spec.prob < 0.63 ? RISK_SPECS[1] : RISK_SPECS[0]
    const analysis = analyzeFixtureIndependently(
      fullFixtureBook,
      [spec.fam],
      risk.minOdds,
      risk.maxOdds,
      risk.minProb
    )
    assert.equal(
      analysis.status,
      'QUALIFIED',
      `Family ${spec.fam} failed to qualify: ${analysis.reason}`
    )
    assert.equal(
      analysis.chosenMarket.marketFamily,
      spec.fam,
      `Unselected market leaked when filtering for ${spec.fam}: got ${analysis.chosenMarket.marketFamily}`
    )

    const ticket = assembleTargetOddsTicket([analysis], undefined, 1)
    assert.equal(ticket.selectedFixtures.length, 1)
    assert.equal(ticket.selectedFixtures[0].chosenMarket.marketFamily, spec.fam)
  }
})

test('never silently lowers risk limits or adds unselected markets when nothing qualifies', () => {
  const bttsSpec = ALL_14_FAMILIES.find((f) => f.fam === 'btts')
  const goalsSpec = ALL_14_FAMILIES.find((f) => f.fam === 'goals')

  // BTTS @1.72 (58%) is outside Safe risk (maxOdds 1.58, minProb 0.63), while Over 1.5 @1.28 (76%) IS inside Safe risk
  const fixtureBook = [
    makePick(bttsSpec, { odds: 1.72, prob: 0.58 }),
    makePick(goalsSpec, { odds: 1.28, prob: 0.76 }),
  ]

  const safeAnalysis = analyzeFixtureIndependently(
    fixtureBook,
    ['btts'],
    RISK_SPECS[0].minOdds,
    RISK_SPECS[0].maxOdds,
    RISK_SPECS[0].minProb
  )
  assert.equal(safeAnalysis.status, 'NO_QUALIFYING_SELECTION', 'Must NOT silently lower Safe risk limits or substitute Over 1.5')
  assert.equal(safeAnalysis.chosenMarket, null)

  // Even a near-miss (1.60 vs maxOdds 1.58, or 0.61 vs minProb 0.63) must NOT be silently promoted
  const nearMissBook = [makePick(bttsSpec, { odds: 1.60, prob: 0.61 })]
  const nearMissRes = analyzeFixtureIndependently(
    nearMissBook,
    ['btts'],
    RISK_SPECS[0].minOdds,
    RISK_SPECS[0].maxOdds,
    RISK_SPECS[0].minProb
  )
  assert.equal(nearMissRes.status, 'NO_QUALIFYING_SELECTION', 'Near-miss must NOT silently bypass risk limits')
})

test('diagnoseEmptyAccaFilter explains why nothing qualified and offers widen-leagues or change-risk actions', () => {
  const cardsSpec = ALL_14_FAMILIES.find((f) => f.fam === 'cards')
  const bttsSpec = ALL_14_FAMILIES.find((f) => f.fam === 'btts')

  // Case 1: Top 10 default blocks Cards picks that exist in non-Top-10 leagues
  const nonTop10Cards = [
    makePick(cardsSpec, { eventId: 'ev-tr1', league: 'Turkey · Super Lig', isTop10League: false }),
    makePick(cardsSpec, { eventId: 'ev-tr2', league: 'Turkey · Super Lig', isTop10League: false }),
  ]
  const diagTop10 = diagnoseEmptyAccaFilter({
    allLivePicks: nonTop10Cards,
    selectedMarketFamilies: ['cards'],
    leagueScopeMode: 'top10',
    selectedCompetitions: ['ALL'],
    currentRisk: RISK_SPECS[0],
    allRiskConfigs: RISK_SPECS,
    isCompetitionSelected: () => true,
  })
  assert.equal(diagTop10.canWidenLeagues, true)
  assert.match(diagTop10.reason, /Top 10 Leagues/i)
  assert.match(diagTop10.reason, /2 matches exist across All Leagues/i)

  // Case 2: BTTS picks exist in Top 10, but Safe risk (1.18–1.58, >=63%) rejects them; Medium risk unlocks them
  const top10Btts = [
    makePick(bttsSpec, { eventId: 'ev-epl1', isTop10League: true, odds: 1.72, prob: 0.58 }),
  ]
  const diagRisk = diagnoseEmptyAccaFilter({
    allLivePicks: top10Btts,
    selectedMarketFamilies: ['btts'],
    leagueScopeMode: 'top10',
    selectedCompetitions: ['ALL'],
    currentRisk: RISK_SPECS[0],
    allRiskConfigs: RISK_SPECS,
    isCompetitionSelected: () => true,
  })
  assert.equal(diagRisk.canWidenLeagues, false)
  assert.equal(diagRisk.recommendedRiskLevel, 2)
  assert.equal(diagRisk.recommendedRiskLabel, 'Medium')
  assert.match(diagRisk.reason, /Safe risk limits/i)
  assert.match(diagRisk.reason, /Medium risk/i)

  // Case 3: Selected family simply does not exist in feed at all
  const diagMissing = diagnoseEmptyAccaFilter({
    allLivePicks: top10Btts,
    selectedMarketFamilies: ['shots'],
    leagueScopeMode: 'all',
    selectedCompetitions: ['ALL'],
    currentRisk: RISK_SPECS[0],
    allRiskConfigs: RISK_SPECS,
    isCompetitionSelected: () => true,
  })
  assert.equal(diagMissing.canWidenLeagues, false)
  assert.equal(diagMissing.recommendedRiskLevel, null)
  assert.match(diagMissing.reason, /No upcoming fixtures/i)
})
