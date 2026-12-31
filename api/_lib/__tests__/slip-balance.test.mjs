import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getBalanceGroup,
  getMaxPerBalanceGroup,
  orderWithoutConsecutiveRepeats,
  selectBalancedSlipLegs,
  validateSlipBalance,
} from '../slip-balance.js'

function makePick(eventId, marketId, marketFamily, marketName, odds = 1.32) {
  return {
    eventId,
    marketId: String(marketId),
    marketFamily,
    marketName,
    market: `${marketName} pick`,
    odds,
    probability: 0.72,
  }
}

test('getMaxPerBalanceGroup enforces max 2 up to 12 legs and max 20% above 12 legs', () => {
  for (let n = 1; n <= 12; n++) {
    assert.equal(getMaxPerBalanceGroup(n), 2, `n=${n}`)
  }
  assert.equal(getMaxPerBalanceGroup(13), 2)
  assert.equal(getMaxPerBalanceGroup(14), 2)
  assert.equal(getMaxPerBalanceGroup(15), 3)
  assert.equal(getMaxPerBalanceGroup(19), 3)
  assert.equal(getMaxPerBalanceGroup(20), 4)
  assert.equal(getMaxPerBalanceGroup(25), 5)
})

test('first-half markets across halves/corners/goals/btts share one first_half balance group', () => {
  assert.equal(getBalanceGroup(makePick('e1', 75, 'halves', '1st Half - GG/NG')), 'first_half')
  assert.equal(getBalanceGroup(makePick('e2', 68, 'halves', '1st Half - Over/Under')), 'first_half')
  assert.equal(getBalanceGroup(makePick('e3', 177, 'corners', '1st Half Corners - Over/Under')), 'first_half')
  assert.equal(getBalanceGroup(makePick('e4', 60, 'halves', '1st Half - 1X2')), 'first_half')
  assert.equal(getBalanceGroup(makePick('e5', 14, 'handicap', 'Handicap 1:0')), 'handicap')
  assert.equal(getBalanceGroup(makePick('e6', 18, 'goals', 'Over/Under')), 'goals')
})

test('selectBalancedSlipLegs enforces max 2 up to 12, first-half cap, no back-to-back, one pick per match, and allows handicap', () => {
  const events = []
  // 16 distinct fixtures, each offering handicap, 1H GG/NG, 1H O/U, goals, DC, BTTS, DNB, 1X2, combos, early_payout
  for (let i = 1; i <= 16; i++) {
    events.push([
      makePick(`ev${i}`, 14, 'handicap', 'Handicap 1:0', 1.28),
      makePick(`ev${i}`, 75, 'halves', '1st Half - GG/NG', 1.27),
      makePick(`ev${i}`, 68, 'halves', '1st Half - Over/Under', 1.30),
      makePick(`ev${i}`, 18, 'goals', 'Over/Under', 1.30),
      makePick(`ev${i}`, 10, 'double_chance', 'Double Chance', 1.29),
      makePick(`ev${i}`, 29, 'btts', 'GG/NG', 1.48),
      makePick(`ev${i}`, 11, 'dnb', 'Draw No Bet', 1.38),
      makePick(`ev${i}`, 1, 'match_result', '1X2', 1.55),
      makePick(`ev${i}`, 860, 'combos', 'Home Team or GG', 1.26),
      makePick(`ev${i}`, 60200, 'early_payout', '1X2 - 1UP', 1.34),
    ])
  }

  // Duplicate event injection should be ignored (strictly one pick per match)
  events.splice(1, 0, [makePick('ev1', 18, 'goals', 'Over/Under', 1.40)])

  // 10-leg slip (<= 12 -> max 2 per balance group)
  const slip10 = selectBalancedSlipLegs(events, { targetLegs: 10, maxLegs: 12 })
  assert.equal(slip10.legs.length, 10)
  const check10 = validateSlipBalance(slip10.legs)
  assert.equal(check10.ok, true, JSON.stringify(check10))
  assert.equal(check10.backToBackRepeats, 0)
  assert.equal(check10.duplicateEvents.length, 0)
  assert.ok((check10.groupCounts.handicap || 0) >= 1 && (check10.groupCounts.handicap || 0) <= 2, 'handicap allowed (no blanket ban), capped at 2')
  assert.ok((check10.groupCounts.first_half || 0) <= 2, 'all 1H markets combined capped at 2')

  // 20-leg slip (> 12 -> max floor(20 * 0.20) = 4 per balance group)
  const events20 = []
  for (let i = 1; i <= 25; i++) {
    events20.push([
      makePick(`m${i}`, 14, 'handicap', 'Handicap 1:0', 1.28),
      makePick(`m${i}`, 75, 'halves', '1st Half - GG/NG', 1.27),
      makePick(`m${i}`, 18, 'goals', 'Over/Under', 1.30),
      makePick(`m${i}`, 10, 'double_chance', 'Double Chance', 1.29),
      makePick(`m${i}`, 29, 'btts', 'GG/NG', 1.45),
      makePick(`m${i}`, 11, 'dnb', 'Draw No Bet', 1.36),
      makePick(`m${i}`, 860, 'combos', 'Home Team or GG', 1.26),
    ])
  }
  const slip20 = selectBalancedSlipLegs(events20, { targetLegs: 20, maxLegs: 22 })
  assert.equal(slip20.legs.length, 20)
  const check20 = validateSlipBalance(slip20.legs)
  assert.equal(check20.ok, true, JSON.stringify(check20))
  assert.equal(check20.maxAllowed, 4)
  assert.equal(check20.backToBackRepeats, 0)
})

test('explicit market override bypasses default family cap while preserving one pick per match', () => {
  const events = []
  for (let i = 1; i <= 8; i++) {
    events.push([makePick(`h${i}`, 14, 'handicap', 'Handicap 1:0', 1.35)])
  }
  // Inject duplicate event
  events.push([makePick('h1', 14, 'handicap', 'Handicap 2:0', 1.22)])

  const res = selectBalancedSlipLegs(events, {
    targetLegs: 8,
    maxLegs: 10,
    explicitMarketOverride: true,
  })
  assert.equal(res.legs.length, 8)
  const check = validateSlipBalance(res.legs, { explicitMarketOverride: true })
  assert.equal(check.ok, true)
  assert.equal(check.groupCounts.handicap, 8)
  assert.equal(check.duplicateEvents.length, 0)
})

test('orderWithoutConsecutiveRepeats eliminates adjacent repeats whenever mathematically possible', () => {
  const clustered = [
    makePick('e1', 18, 'goals', 'Over/Under'),
    makePick('e2', 18, 'goals', 'Over/Under'),
    makePick('e3', 10, 'double_chance', 'Double Chance'),
    makePick('e4', 10, 'double_chance', 'Double Chance'),
    makePick('e5', 14, 'handicap', 'Handicap 1:0'),
    makePick('e6', 75, 'halves', '1st Half - GG/NG'),
  ]
  const ordered = orderWithoutConsecutiveRepeats(clustered)
  const check = validateSlipBalance(ordered)
  assert.equal(check.backToBackRepeats, 0)
  assert.equal(ordered.length, 6)
})
