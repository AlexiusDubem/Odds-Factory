import test from 'node:test'
import assert from 'node:assert/strict'
import { parseH2H, buildMatchDossier, computeDixonColesProbs, evaluateMarketWithOpta } from '../opta-engine.js'

test('parseH2H flips home/away scorelines accurately across past venues', () => {
  const h2hBlock = {
    summary: [1, 2, 2],
    matches: [
      // Man City home 1-1 Newcastle
      { status: { finished: true, scoreStr: '1 - 1' }, home: { id: 'mc', name: 'Manchester City' }, away: { id: 'nc', name: 'Newcastle United' } },
      // Newcastle home 2-1 Man City (flipped!)
      { status: { finished: true, scoreStr: '2 - 1' }, home: { id: 'nc', name: 'Newcastle United' }, away: { id: 'mc', name: 'Manchester City' } },
      // Man City home 0-2 Newcastle
      { status: { finished: true, scoreStr: '0 - 2' }, home: { id: 'mc', name: 'Manchester City' }, away: { id: 'nc', name: 'Newcastle United' } },
      // Newcastle home 3-3 Man City
      { status: { finished: true, scoreStr: '3 - 3' }, home: { id: 'nc', name: 'Newcastle United' }, away: { id: 'mc', name: 'Manchester City' } },
      // Man City home 2-1 Newcastle
      { status: { finished: true, scoreStr: '2 - 1' }, home: { id: 'mc', name: 'Manchester City' }, away: { id: 'nc', name: 'Newcastle United' } },
    ],
  }

  const parsed = parseH2H(h2hBlock, 'mc', 'nc', 'Manchester City', 'Newcastle United')
  assert.equal(parsed.sampleSize, 5)
  assert.equal(parsed.last5HomeWins, 1)
  assert.equal(parsed.last5Draws, 2)
  assert.equal(parsed.last5AwayWins, 2)
  assert.equal(parsed.awayUnbeatenLast5, 4)
  assert.equal(parsed.homeUnbeatenLast5, 3)
  assert.equal(parsed.last5HomeGoals, 1 + 1 + 0 + 3 + 2)
  assert.equal(parsed.last5AwayGoals, 1 + 2 + 2 + 3 + 1)
  assert.equal(parsed.bttsRate, 0.8)
  assert.equal(parsed.over2_5Rate, 0.6)
  assert.deepEqual(parsed.recentScores, ['1-1', '1-2', '0-2', '3-3', '2-1'])
  assert.match(parsed.summary, /Last 5 H2H:/i)
})

test('buildMatchDossier derives verified context tags and never invents missing fields', () => {
  const empty = buildMatchDossier({ homeTeam: 'Alpha FC', awayTeam: 'Beta FC' })
  assert.equal(empty.homeRank, null)
  assert.equal(empty.awayRank, null)
  assert.equal(empty.homeFormStr, null)
  assert.equal(empty.awayFormStr, null)
  assert.equal(empty.moreLeakySide, null)
  assert.equal(empty.h2h, null)
  assert.deepEqual(empty.contextTags, [])

  const dossier = buildMatchDossier({
    homeTeam: 'Manchester City',
    awayTeam: 'Newcastle United',
    homeLeague: { rank: 3, pts: 40, homeGfPerGame: 1.8, homeGaPerGame: 1.6, gaPerGame: 1.55 },
    awayLeague: { rank: 10, pts: 28, awayGfPerGame: 1.5, awayGaPerGame: 1.1, gaPerGame: 1.05 },
    hForm: {
      letters: ['W', 'L', 'D', 'W', 'L'],
      gaPerGame: 1.6,
      homeVenue: { played: 4, wins: 1, draws: 1, losses: 2, gfPerGame: 1.5, gaPerGame: 1.75, formStr: 'W-L-D-L' },
    },
    aForm: {
      letters: ['W', 'W', 'D', 'W', 'L'],
      gaPerGame: 1.0,
      awayVenue: { played: 4, wins: 3, draws: 1, losses: 0, gfPerGame: 1.75, gaPerGame: 0.75, formStr: 'W-D-W-W' },
    },
    h2h: {
      sampleSize: 5,
      last5HomeWins: 1,
      last5Draws: 2,
      last5AwayWins: 2,
      homeUnbeatenLast5: 3,
      awayUnbeatenLast5: 4,
      avgGoals: 3.2,
      over1_5Rate: 1.0,
      over2_5Rate: 0.8,
      bttsRate: 0.8,
      recentScores: ['1-1', '1-2', '0-2', '3-3', '2-1'],
      summary: 'Last 5 H2H: 1W-2D-2L, avg 3.2g',
    },
  })

  assert.equal(dossier.rankGap, 7)
  assert.equal(dossier.moreLeakySide, 'home')
  assert.equal(dossier.homeHomeGaPerGame, 1.75)
  assert.equal(dossier.awayAwayGfPerGame, 1.75)
  assert.ok(dossier.contextTags.includes('bogey_h2h_away'))
  assert.ok(dossier.contextTags.includes('high_scoring_h2h'))
  assert.ok(dossier.contextTags.includes('leaky_home_defense'))
  assert.ok(dossier.contextTags.includes('strong_away_road_form'))
  assert.ok(dossier.contextTags.includes('table_mismatch'))
})

test('evaluateMarketWithOpta permits dynamic Away or GG / Away or Over 2.5 when H2H & BTTS support them', () => {
  const probs = computeDixonColesProbs(1.6, 1.45)
  const dossier = buildMatchDossier({
    homeTeam: 'Manchester City',
    awayTeam: 'Newcastle United',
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
      recentScores: ['1-1', '1-2', '0-2', '3-3', '2-1'],
    },
    hForm: { letters: ['W', 'L', 'D', 'W', 'L'], gaPerGame: 1.6, homeVenue: { played: 4, wins: 1, draws: 1, losses: 2, gfPerGame: 1.5, gaPerGame: 1.75, formStr: 'W-L-D-L' } },
    aForm: { letters: ['W', 'W', 'D', 'W', 'L'], gaPerGame: 1.0, awayVenue: { played: 4, wins: 3, draws: 1, losses: 0, gfPerGame: 1.75, gaPerGame: 0.75, formStr: 'W-D-W-W' } },
  })
  const opta = {
    source: 'OPTA_FOTMOB_LIVE',
    probs,
    matchDossier: dossier,
    h2h: dossier.h2h,
  }

  // Previously blocked whenever awayOdds > homeOdds + 0.45! Now allowed when H2H/BTTS/venue support it.
  const awayOrGG = evaluateMarketWithOpta(
    opta, '862', 'Away or GG', 'Yes', '', 1.38, 'Manchester City', 'Newcastle United',
    { homeOdds: 1.75, awayOdds: 4.10 }
  )
  assert.equal(awayOrGG.underdogBlocked, false)
  assert.equal(awayOrGG.trapWarning, null)

  const awayOrO25 = evaluateMarketWithOpta(
    opta, '858', 'Away or Over 2.5', 'Yes', '', 1.42, 'Manchester City', 'Newcastle United',
    { homeOdds: 1.75, awayOdds: 4.10 }
  )
  assert.equal(awayOrO25.underdogBlocked, false)
  assert.equal(awayOrO25.rawOfiProb, null)

  // Heavy underdog with low BTTS and NO H2H/venue support still gets flagged properly
  const weakOpta = { source: 'OPTA_FOTMOB_LIVE', probs: computeDixonColesProbs(2.1, 0.45), matchDossier: buildMatchDossier() }
  const blocked = evaluateMarketWithOpta(
    weakOpta, '862', 'Away or GG', 'Yes', '', 1.80, 'Big Club', 'Minnow FC',
    { homeOdds: 1.25, awayOdds: 9.50 }
  )
  assert.equal(blocked.underdogBlocked, true)
  assert.ok(blocked.trapWarning)
})
