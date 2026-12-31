import test from 'node:test'
import assert from 'node:assert/strict'
import { computeSlipMetrics, formatSlipMetricsSummary } from '../probability-labels.js'
import bookHandler, { checkSelectionsBeforeBooking } from '../../book.js'

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v },
    status(c) { this.statusCode = c; return this },
    json(d) { this.body = d; return this },
  }
}

test('computeSlipMetrics handles positive EV, negative EV warning, and unrated legs without fabricating', () => {
  const pos = computeSlipMetrics([
    { odds: 2.0, probability: 0.6 },
    { odds: 2.0, probability: 0.55 },
  ])
  assert.equal(pos.combinedOdds, 4.0)
  assert.equal(pos.allWinChancePct, 33)
  assert.equal(pos.expectedReturnPerUnit, 1.32)
  assert.equal(pos.isNegativeExpectedReturn, false)
  assert.equal(pos.warning, null)

  const neg = computeSlipMetrics([
    { odds: 1.5, probability: 0.6 },
    { odds: 1.8, probability: 0.5 },
  ])
  assert.equal(neg.combinedOdds, 2.7)
  assert.equal(neg.allWinChancePct, 30)
  assert.equal(neg.expectedReturnPerUnit, 0.81)
  assert.equal(neg.isNegativeExpectedReturn, true)
  assert.match(neg.warning, /negative expected return/i)
  assert.match(neg.warning, /0\.81x/i)

  // Normalized percentage probabilities (0..100) also work cleanly
  const pctStyle = computeSlipMetrics([{ odds: 2.0, probability: 45 }])
  assert.equal(pctStyle.expectedReturnPerUnit, 0.9)
  assert.equal(pctStyle.isNegativeExpectedReturn, true)

  // Unrated leg must yield null win chance, null EV, and no warning
  const unrated = computeSlipMetrics([
    { odds: 1.5, probability: 0.7 },
    { odds: 1.8, probability: null },
  ])
  assert.equal(unrated.allWinProb, null)
  assert.equal(unrated.allWinChancePct, null)
  assert.equal(unrated.expectedReturnPerUnit, null)
  assert.equal(unrated.warning, null)
  const summary = formatSlipMetricsSummary([{ odds: 1.5, probability: null }])
  assert.equal(summary.allWinChanceLabel, 'not rated')
  assert.equal(summary.expectedReturnLabel, 'not rated')
})

test('checkSelectionsBeforeBooking flags started/live matches and duplicate eventIds without dropping legs', () => {
  const nowMs = Date.parse('2026-12-31T16:00:00Z')
  const check = checkSelectionsBeforeBooking(
    [
      { eventId: 'ev1', marketId: '1', outcomeId: '1', estimateStartTime: nowMs - 60_000 }, // started
      { eventId: 'ev2', marketId: '1', outcomeId: '1', estimateStartTime: nowMs + 3_600_000 }, // ok
      { eventId: 'ev2', marketId: '18', outcomeId: '12', estimateStartTime: nowMs + 3_600_000 }, // duplicate ev2
      { eventId: 'ev3', marketId: '1', outcomeId: '1', matchStatus: 'H1' }, // live status
    ],
    { nowMs }
  )
  assert.equal(check.ok, false)
  assert.deepEqual(check.startedLegIndices, [0, 3])
  assert.deepEqual(check.duplicateLegIndices, [2])
  assert.deepEqual(check.blockedLegIndices, [0, 2, 3])
  assert.match(check.reason, /no leg was dropped automatically/i)
})

test('api/book blocks started and duplicate legs before calling postShare and asks permission', async () => {
  const nowMs = Date.parse('2026-12-31T16:00:00Z')
  let postShareCalled = false
  const res = mockRes()
  await bookHandler(
    {
      method: 'POST',
      headers: {},
      body: {
        selections: [
          { eventId: 'sr:match:100', marketId: '1', outcomeId: '1', estimateStartTime: nowMs - 10_000 },
          { eventId: 'sr:match:200', marketId: '1', outcomeId: '1', estimateStartTime: nowMs + 7_200_000 },
          { eventId: 'sr:match:200', marketId: '10', outcomeId: '9', estimateStartTime: nowMs + 7_200_000 },
        ],
      },
    },
    res,
    {
      nowMs,
      postShare: async () => {
        postShareCalled = true
        return { data: { bizCode: 10000, data: { shareCode: 'SHOULDNT' } } }
      },
    }
  )

  assert.equal(postShareCalled, false)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.success, false)
  assert.equal(res.body.requiresConfirmation, true)
  assert.deepEqual(res.body.startedLegIndices, [0])
  assert.deepEqual(res.body.duplicateLegIndices, [2])
  assert.deepEqual(res.body.failedLegIndices, [0, 2])
  assert.equal(res.body.validCount, 1)
  assert.equal(res.body.totalCount, 3)

  // Clean upcoming unique selections pass pre-check and strip metadata before postShare
  let seenSelections = null
  const resOk = mockRes()
  await bookHandler(
    {
      method: 'POST',
      headers: {},
      body: {
        selections: [
          { eventId: 'sr:match:201', marketId: '1', outcomeId: '1', estimateStartTime: nowMs + 7_200_000, matchStatus: 'Not start' },
        ],
      },
    },
    resOk,
    {
      nowMs,
      postShare: async (sels) => {
        seenSelections = sels
        return { data: { bizCode: 10000, data: { shareCode: 'CLEAN1', shareURL: 'https://www.sportybet.com/ng/?shareCode=CLEAN1' } } }
      },
    }
  )
  assert.equal(resOk.body.shareCode, 'CLEAN1')
  assert.equal('estimateStartTime' in seenSelections[0], false)
  assert.equal('matchStatus' in seenSelections[0], false)
})
