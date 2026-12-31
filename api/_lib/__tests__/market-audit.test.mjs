import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createMarketAuditCollector,
  recordAvailableOutcome,
  recordQualifiedPick,
  summarizeMarketAudit,
  auditSlipBreakdown,
  getAuditBalanceGroup,
  isFirstHalfMarket,
} from '../market-audit.js'

test('market audit counts available, qualified, and selected per market and family', () => {
  const collector = createMarketAuditCollector()

  // Simulate SportyBet slate with heavy handicap and 1st-half GG/NG outcomes
  for (let i = 0; i < 10; i++) {
    recordAvailableOutcome(collector, { marketId: '14', marketName: 'Handicap 1:0', odds: 1.24 })
    recordAvailableOutcome(collector, { marketId: '75', marketName: '1st Half - GG/NG', odds: 1.26 })
    recordAvailableOutcome(collector, { marketId: '18', marketName: 'Over/Under', odds: 1.35 })
  }
  recordAvailableOutcome(collector, { marketId: '14', marketName: 'Handicap 1:0', odds: 1.0 }) // ignored <=1.01

  for (let i = 0; i < 6; i++) {
    recordQualifiedPick(collector, { marketId: '14', marketName: 'Handicap 1:0', marketFamily: 'handicap' })
  }
  for (let i = 0; i < 5; i++) {
    recordQualifiedPick(collector, { marketId: '75', marketName: '1st Half - GG/NG', marketFamily: 'halves' })
  }
  for (let i = 0; i < 4; i++) {
    recordQualifiedPick(collector, { marketId: '18', marketName: 'Over/Under', marketFamily: 'goals' })
  }

  const selected = [
    { eventId: 'e1', marketId: '14', marketName: 'Handicap 1:0', marketFamily: 'handicap' },
    { eventId: 'e2', marketId: '14', marketName: 'Handicap 1:0', marketFamily: 'handicap' },
    { eventId: 'e3', marketId: '75', marketName: '1st Half - GG/NG', marketFamily: 'halves' },
  ]

  const summary = summarizeMarketAudit(collector, selected)
  assert.equal(summary.totals.available, 30)
  assert.equal(summary.totals.qualified, 15)
  assert.equal(summary.totals.selected, 3)

  assert.deepEqual(summary.byFamily.handicap, {
    available: 10,
    qualified: 6,
    selected: 2,
    qualificationRatePct: 60,
  })
  assert.deepEqual(summary.byFamily.halves, {
    available: 10,
    qualified: 5,
    selected: 1,
    qualificationRatePct: 50,
  })
  assert.equal(summary.selectedByGroup.first_half, 1)
  assert.equal(summary.byMarket[0].marketId, '14')
  assert.equal(summary.byMarket[0].selected, 2)
})

test('first-half grouping merges 1st Half GG/NG, 1st Half O/U, and 1st Half Corners', () => {
  assert.equal(isFirstHalfMarket({ marketId: '75', marketName: '1st Half - GG/NG' }), true)
  assert.equal(isFirstHalfMarket({ marketId: '68', marketName: '1st Half - Over/Under' }), true)
  assert.equal(isFirstHalfMarket({ marketId: '177', marketName: '1st Half Corners - Over/Under' }), true)
  assert.equal(isFirstHalfMarket({ marketId: '18', marketName: 'Over/Under' }), false)

  assert.equal(getAuditBalanceGroup({ marketId: '75', marketFamily: 'halves' }), 'first_half')
  assert.equal(getAuditBalanceGroup({ marketId: '177', marketFamily: 'corners' }), 'first_half')
  assert.equal(getAuditBalanceGroup({ marketId: '14', marketFamily: 'handicap' }), 'handicap')
})

test('auditSlipBreakdown detects HRPEAB/Q1ESXZ repetition violations', () => {
  const hrpeabStyle = [
    { eventId: 'e1', marketId: '14', marketName: 'Handicap 1:0', marketFamily: 'handicap' },
    { eventId: 'e2', marketId: '14', marketName: 'Handicap 0:1', marketFamily: 'handicap' },
    { eventId: 'e3', marketId: '10', marketName: 'Double Chance', marketFamily: 'double_chance' },
    { eventId: 'e4', marketId: '14', marketName: 'Handicap 2:0', marketFamily: 'handicap' },
    { eventId: 'e5', marketId: '14', marketName: 'Handicap 2:0', marketFamily: 'handicap' },
  ]
  const diag = auditSlipBreakdown(hrpeabStyle)
  assert.equal(diag.isBalanced, false)
  assert.equal(diag.backToBackRepeats, 2)
  assert.equal(diag.balanceGroupCounts.handicap, 4)
  assert.equal(diag.balanceViolations.length, 1)
  assert.equal(diag.balanceViolations[0].group, 'handicap')
})
