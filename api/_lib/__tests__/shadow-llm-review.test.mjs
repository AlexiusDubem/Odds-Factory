import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachShadowReviewsToPicks,
  buildSuppliedFactsBundle,
  generateShadowLlmReview,
} from '../shadow-llm-review.js'

const SAMPLE_PICKS = [
  {
    id: 'pick-1',
    eventId: 'sr:match:sr1',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    matchLabel: 'Arsenal vs Chelsea',
    league: 'England · Premier League',
    market: 'Over 1.5 Goals',
    marketFamily: 'goals',
    marketId: '18',
    outcomeId: '12',
    specifier: 'total=1.5',
    odds: 1.28,
    probability: 0.79,
    rawModelProbability: 0.79,
    marketProbability: 0.7813,
    ratingLabel: 'model-rated',
    isRisky: false,
    fatigue: { homeRestDays: 6, awayRestDays: 3, homeMatches14d: 2, awayMatches14d: 4 },
    optaStats: { homeXgPerGame: 1.95, awayXgPerGame: 1.15, projectedTotalXg: 3.1 },
  },
  {
    id: 'pick-2',
    eventId: 'sr:match:sr2',
    homeTeam: 'Inter',
    awayTeam: 'Milan',
    matchLabel: 'Inter vs Milan',
    league: 'Italy · Serie A',
    market: 'Corners Over 8.5',
    marketFamily: 'corners',
    marketId: '166',
    outcomeId: '12',
    specifier: 'total=8.5',
    odds: 1.52,
    probability: 0.6579,
    rawModelProbability: null,
    marketProbability: 0.6579,
    ratingLabel: 'market-based',
    isRisky: false,
  },
]

test('shadow LLM review returns structured reasonsFor, reasonsAgainst, missingInformation, and cautionFlag from supplied facts only', async () => {
  const { facts, allowedNumbers } = buildSuppliedFactsBundle(SAMPLE_PICKS[0])
  assert.equal(facts.modelProbability, 0.79)
  assert.equal(facts.homeRestDays, 6)
  assert.equal(facts.awayMatches14d, 4)
  assert.ok(allowedNumbers.includes(79))
  assert.ok(allowedNumbers.includes(3.1))

  const reviewModel = await generateShadowLlmReview(SAMPLE_PICKS[0], { useLlm: false })
  assert.equal(reviewModel.shadowOnly, true)
  assert.equal(reviewModel.pickUnchanged, true)
  assert.equal(reviewModel.grounded, true)
  assert.ok(reviewModel.reasonsFor.length >= 1)
  assert.ok(reviewModel.reasonsAgainst.length >= 1)
  assert.ok(reviewModel.missingInformation.length >= 1)
  assert.equal(reviewModel.cautionFlag, true, '4 away matches in 14d triggers congestion caution')
  assert.ok(reviewModel.reasonsAgainst.some((r) => /congestion|4/i.test(r)))

  const reviewUnmodelled = await generateShadowLlmReview(SAMPLE_PICKS[1], { useLlm: false })
  assert.equal(reviewUnmodelled.cautionFlag, true, 'unmodelled corners market raises caution flag')
  assert.ok(reviewUnmodelled.reasonsAgainst.some((r) => /unmodelled|market-based/i.test(r)))
})

test('shadow LLM review strips hallucinated numbers and win-promise claims from LLM output', async () => {
  const fakeHallucinatingLlm = async () => ({
    reasonsFor: [
      'Calibrated model rates Arsenal vs Chelsea Over 1.5 at 79% with 3.1 projected total xG.',
      'Arsenal won 92.4% of home games with 4.88 xG last month.', // hallucinated!
      'This is a guaranteed win and 100% sure lock.', // forbidden promise!
    ],
    reasonsAgainst: [
      'Away side played 4 domestic matches in 14 days.',
      'Referee averages 6.72 yellow cards per game.', // hallucinated!
    ],
    missingInformation: [
      'Confirmed starting XI lineups not supplied.',
    ],
    cautionFlag: true,
    cautionReason: 'Away fixture congestion (4 matches in 14 days).',
  })

  const review = await generateShadowLlmReview(SAMPLE_PICKS[0], {
    callLlmFn: fakeHallucinatingLlm,
  })

  assert.equal(review.source, 'llm-grounded')
  assert.equal(review.grounded, true)
  assert.equal(review.droppedHallucinations.length, 3, 'all 3 ungrounded/promise bullets rejected')
  assert.ok(review.reasonsFor.every((r) => !/92\.4|4\.88|guaranteed/i.test(r)))
  assert.ok(review.reasonsAgainst.every((r) => !/6\.72/i.test(r)))
  assert.ok(review.reasonsFor.some((r) => /79%|3\.1/.test(r)))
})

test('shadow LLM review NEVER changes, drops, reorders, or mutates picks', async () => {
  const snapshotBefore = structuredClone(SAMPLE_PICKS)
  const extremeCautionLlm = async () => ({
    reasonsFor: ['Selection priced at 1.28.'],
    reasonsAgainst: ['High congestion with 4 matches in 14 days.'],
    missingInformation: ['Confirmed starting XI lineups not supplied.'],
    cautionFlag: true,
    cautionReason: 'Severe caution flagged.',
  })

  const reviewed = await attachShadowReviewsToPicks(SAMPLE_PICKS, {
    callLlmFn: extremeCautionLlm,
  })

  // Original input array untouched
  assert.deepEqual(SAMPLE_PICKS, snapshotBefore)
  // Exact same length, order, IDs, markets, odds, probabilities, labels, and risk flags
  assert.equal(reviewed.length, snapshotBefore.length)
  for (let i = 0; i < snapshotBefore.length; i++) {
    const { shadowReview, ...corePick } = reviewed[i]
    assert.deepEqual(corePick, snapshotBefore[i])
    assert.equal(shadowReview.shadowOnly, true)
    assert.equal(shadowReview.pickUnchanged, true)
    assert.equal(typeof shadowReview.cautionFlag, 'boolean')
  }
})
