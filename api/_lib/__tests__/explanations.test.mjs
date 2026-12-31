import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOptaPunditRationale, buildMatchDossier } from '../opta-engine.js'
import { sanitizePickExplanation, getDrawSettlementBehavior, TEMPLATE_PREFIX_RE } from '../explanation-guard.js'

const sampleOpta = {
  source: 'OPTA_FOTMOB_LIVE',
  homeRank: 3,
  awayRank: 10,
  homeXgPerGame: 1.9,
  awayXgPerGame: 1.4,
  homeXgaPerGame: 1.5,
  awayXgaPerGame: 1.1,
  projectedTotalXg: 3.1,
  homeFormStr: 'W-L-D-W-L',
  awayFormStr: 'W-W-D-W-L',
  homeCleanSheetsRecent: 1,
  awayCleanSheetsRecent: 3,
  homeRecentPlayed: 5,
  awayRecentPlayed: 5,
  homeRecentTwoPlusCount: 3,
  homeRecentOver15Pct: 80,
  awayRecentOver15Pct: 80,
  hasRealCornerStats: true,
  homeCornersPerGame: 6.2,
  awayCornersPerGame: 4.8,
  projectedCorners: 11.0,
  hasRealSotStats: true,
  homeSotPerGame: 5.5,
  awaySotPerGame: 4.1,
  h2h: {
    sampleSize: 5,
    last5HomeWins: 1,
    last5Draws: 2,
    last5AwayWins: 2,
    homeUnbeatenLast5: 3,
    awayUnbeatenLast5: 4,
    avgGoals: 3.2,
    over2_5Rate: 0.8,
    bttsRate: 0.8,
    cleanSheetRate: 0.2,
    summary: 'Last 5 H2H: 1W-2D-2L, avg 3.2g',
  },
  matchDossier: buildMatchDossier({
    homeTeam: 'Arsenal',
    awayTeam: 'Everton',
    homeLeague: { rank: 3, pts: 40, homeGfPerGame: 1.9, homeGaPerGame: 1.5, gaPerGame: 1.5 },
    awayLeague: { rank: 10, pts: 28, awayGfPerGame: 1.4, awayGaPerGame: 1.1, gaPerGame: 1.1 },
    hForm: { letters: ['W', 'L', 'D', 'W', 'L'], gaPerGame: 1.5, homeVenue: { played: 4, wins: 2, draws: 1, losses: 1, gfPerGame: 1.8, gaPerGame: 1.5, formStr: 'W-D-W-L' } },
    aForm: { letters: ['W', 'W', 'D', 'W', 'L'], gaPerGame: 1.1, awayVenue: { played: 4, wins: 2, draws: 2, losses: 0, gfPerGame: 1.5, gaPerGame: 0.8, formStr: 'W-D-W-D' } },
    h2h: { sampleSize: 5, last5HomeWins: 1, last5Draws: 2, last5AwayWins: 2, homeUnbeatenLast5: 3, awayUnbeatenLast5: 4, avgGoals: 3.2, over2_5Rate: 0.8, bttsRate: 0.8 },
  }),
}

test('buildOptaPunditRationale outputs one complete sentence under 20 words with no templates across markets', () => {
  const cases = [
    ['1X2', 'Home', '1', ''],
    ['Double Chance', 'Home or Draw', '10', ''],
    ['Double Chance', 'Home or Away', '10', ''],
    ['Draw No Bet', 'Away', '11', ''],
    ['Over/Under', 'Over 2.5', '18', 'total=2.5'],
    ['GG/NG', 'Yes', '29', ''],
    ['Handicap', 'Home (0:1)', '14', 'hcp=0:1'],
    ['Away or Over 2.5', 'Yes', '858', ''],
    ['Away or GG', 'Yes', '862', ''],
    ['Away Team Clean Sheet', 'Yes', '32', ''],
    ['1X2 - 1UP', 'Home', '60200', ''],
    ['Corners Over/Under', 'Over 8.5', '166', 'total=8.5'],
  ]

  for (const [mDesc, oDesc, mId, spec] of cases) {
    const out = buildOptaPunditRationale(sampleOpta, mDesc, oDesc, 'Arsenal', 'Everton', 'Premier League', spec, 1.85, mId)
    assert.ok(out.length > 0, `Expected grounded sentence for ${mDesc}: ${oDesc}`)
    assert.doesNotMatch(out, TEMPLATE_PREFIX_RE, `Template prefix leaked for ${mDesc}`)
    assert.doesNotMatch(out, /\b(Matchup Profile|Goal Expectancy|Unbeaten Cushion|Early Lead Profile|Attack Profile|Opta|FotMob)\b/i)
    const words = out.split(/\s+/).filter(Boolean)
    assert.ok(words.length < 20, `Too long (${words.length} words) for ${mDesc}: ${out}`)
    assert.match(out, /[.!]$/, `Must end as complete sentence: ${out}`)
    const sentCount = (out.replace(/\d\.\d/g, 'N').match(/[.!?]+(?=\s|$)/g) || []).length
    assert.equal(sentCount, 1, `Expected single sentence, got ${sentCount}: ${out}`)
  }
})

test('no facts or market-consensus-only picks return empty string', () => {
  assert.equal(buildOptaPunditRationale(null, '1X2', 'Home', 'A', 'B', '', '', 1.5, '1'), '')
  assert.equal(buildOptaPunditRationale({ isMarketConsensus: true, projectedTotalXg: 2.5, homeOdds: 1.6, awayOdds: 5.0 }, 'Over/Under', 'Over 1.5', 'A', 'B', '', 'total=1.5', 1.3, '18'), '')
  assert.equal(buildOptaPunditRationale({ source: 'OPTA_FOTMOB_LIVE', hasRealCornerStats: false, homeXgPerGame: 1.5, awayXgPerGame: 1.2 }, 'Corners Over/Under', 'Over 8.5', 'A', 'B', '', 'total=8.5', 1.8, '166'), '')
  assert.equal(buildOptaPunditRationale(sampleOpta, 'Bookings Over/Under', 'Over 3.5', 'A', 'B', '', 'total=3.5', 1.7, '136'), '')
  assert.equal(sanitizePickExplanation('Over 1.5 (@1.25) matched directly from live SportyBet markets (market-based; not model-rated).', { marketId: '18' }), '')
})

test('draw-coverage guard rejects false draw-cover claims when draw loses or only refunds', () => {
  assert.equal(getDrawSettlementBehavior('10', 'Double Chance', 'Home or Away'), 'loses')
  assert.equal(getDrawSettlementBehavior('1', '1X2', 'Home'), 'loses')
  assert.equal(getDrawSettlementBehavior('14', 'Handicap', 'Home (0:1)'), 'loses')
  assert.equal(getDrawSettlementBehavior('11', 'Draw No Bet', 'Home'), 'refunds')
  assert.equal(getDrawSettlementBehavior('10', 'Double Chance', 'Home or Draw'), 'wins')

  assert.equal(
    sanitizePickExplanation('Both win and draw cash this Double Chance 12 pick.', { marketId: '10', marketName: 'Double Chance', outcomeDesc: 'Home or Away' }),
    ''
  )
  assert.equal(
    sanitizePickExplanation('Arsenal wins or the draw is covered here.', { marketId: '1', marketName: '1X2', outcomeDesc: 'Home' }),
    ''
  )
  assert.equal(
    sanitizePickExplanation('Handicap -1 still covers a draw if things tighten.', { marketId: '14', marketName: 'Handicap', outcomeDesc: 'Home (0:1)' }),
    ''
  )
  assert.equal(
    sanitizePickExplanation('Draw also wins on this DNB selection.', { marketId: '11', marketName: 'Draw No Bet', outcomeDesc: 'Home' }),
    ''
  )
  assert.equal(
    sanitizePickExplanation('Arsenal scores 1.9 per game; draw refunds stake.', { marketId: '11', marketName: 'Draw No Bet', outcomeDesc: 'Home' }),
    'Arsenal scores 1.9 per game; draw refunds stake.'
  )
})

test('varied fixtures produce diverse non-identical phrasings', () => {
  const outputs = new Set()
  const pairs = [
    ['Arsenal', 'Chelsea'],
    ['Liverpool', 'Everton'],
    ['Man City', 'Newcastle'],
    ['Inter', 'Milan'],
    ['Barcelona', 'Sevilla'],
    ['Bayern', 'Dortmund'],
  ]
  for (const [h, a] of pairs) {
    outputs.add(buildOptaPunditRationale(sampleOpta, 'Double Chance', 'Home or Draw', h, a, 'League', '', 1.35, '10'))
  }
  assert.ok(outputs.size >= 4, `Expected varied sentences across fixtures, got ${outputs.size}: ${[...outputs].join(' | ')}`)
})
