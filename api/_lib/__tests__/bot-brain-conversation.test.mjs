import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendTurnHistory,
  buildBookingSelections,
  extractAuditedLegsFromShareData,
  formatNaturalChatReply,
  formatNaturalSlipMessage,
} from '../bot-brain.js'

test('appendTurnHistory maintains rolling multi-turn conversation memory', () => {
  let hist = []
  for (let i = 1; i <= 7; i++) {
    hist = appendTurnHistory(hist, 'user', `Question ${i}`, 6)
    hist = appendTurnHistory(hist, 'assistant', `Answer ${i}`, 6)
  }
  assert.equal(hist.length, 6)
  assert.equal(hist[0].role, 'user')
  assert.equal(hist[0].text, 'Question 5')
  assert.equal(hist[5].role, 'assistant')
  assert.equal(hist[5].text, 'Answer 7')

  // Ignores empty messages without corrupting history
  const unchanged = appendTurnHistory(hist, 'user', '   ', 6)
  assert.deepEqual(unchanged, hist)
})

test('formatNaturalSlipMessage leads with AI reply, drops robotic template spam, and deduplicates negative-EV warning', () => {
  const data = {
    success: true,
    reply: 'Locked in a tight 2-leg midnight NBA + NHL overs slip at 3.61x — both are market-based overnight lines. Warning: Negative expected return.',
    slip: {
      combinedOdds: 3.61,
      bookingCode: 'MNT99X',
      slipMetrics: {
        combinedOdds: 3.61,
        allWinChancePct: 25.5,
        expectedReturnPerUnit: 0.92,
        isNegativeExpectedReturn: true,
        warning: 'Warning: Negative expected return (0.92x per 1 unit staked).',
      },
      picks: [
        {
          eventId: 'sr:match:1',
          matchLabel: 'Lakers vs Celtics',
          market: 'Over 222.5 Points (incl. OT)',
          odds: 1.88,
          probability: 0.51,
          probabilitySource: 'market-based',
          sport: 'basketball',
          kickoff: '02:00 WAT',
          modelRationale: 'Basketball live line priced around 51% fair implied probability.',
        },
        {
          eventId: 'sr:match:2',
          matchLabel: 'Canada U20 vs Finland U20',
          market: 'Canada U20 Team Over 3.5 Goals (Reg.)',
          odds: 1.92,
          probability: 0.50,
          probabilitySource: 'market-based',
          sport: 'ice_hockey',
          kickoff: '03:30 WAT',
          modelRationale: 'Ice Hockey live line priced around 50% fair implied probability.',
        },
      ],
    },
  }

  const waOut = formatNaturalSlipMessage(data, { channel: 'whatsapp' })
  assert.ok(waOut.startsWith('Locked in a tight 2-leg midnight NBA + NHL overs slip'), 'Must lead with AI conversational reply')
  assert.doesNotMatch(waOut, /AI ANALYST SLIP/i, 'Must NOT inject robotic AI ANALYST SLIP banner')
  assert.doesNotMatch(waOut, /━━━━━━━━/, 'Must NOT inject decorative divider bars')
  assert.doesNotMatch(waOut, /Reply \*0\* for Menu/i, 'Must NOT spam menu footer on normal slips')
  assert.match(waOut, /MNT99X/)
  assert.match(waOut, /02:00 WAT/)
  // Negative expected return warning should appear ONLY once (already present in data.reply)
  const warnMatches = waOut.match(/Negative expected return/gi) || []
  assert.equal(warnMatches.length, 1, 'Should not duplicate negative expected return warning')

  // Telegram HTML mode escapes safely and formats links cleanly
  const tgOut = formatNaturalSlipMessage(data, { channel: 'telegram' })
  assert.match(tgOut, /<code>MNT99X<\/code>/)
  assert.match(tgOut, /<b>1\. Lakers vs Celtics<\/b>/)

  // Natural chat reply has zero forced menu footer
  const chatOut = formatNaturalChatReply('Yeah, Arsenal have conceded in 4 of their last 5 away games, so BTTS makes more sense than a clean sheet.')
  assert.doesNotMatch(chatOut, /Reply \*0\*|menu/i)
})

test('formatNaturalSlipMessage preserves user-confirmed booking failure recovery without dropping legs', () => {
  const failedData = {
    success: true,
    reply: 'Built a 2-leg ticket at 2.70x.',
    slip: {
      combinedOdds: 2.7,
      failedLegIndices: [1],
      picks: [
        { eventId: 'sr:match:10', matchLabel: 'Arsenal vs Chelsea', market: 'Over 1.5 Goals', odds: 1.5, probability: 0.72, probabilitySource: 'model' },
        { eventId: 'sr:match:11', matchLabel: 'Liverpool vs Everton', market: 'BTTS: Yes', odds: 1.8, probability: 0.62, probabilitySource: 'model' },
      ],
    },
  }
  const msg = formatNaturalSlipMessage(failedData, { channel: 'whatsapp' })
  assert.match(msg, /Booking failed on:/i)
  assert.match(msg, /No leg was dropped automatically/i)
  assert.match(msg, /Reply \*R\*/i)
})

test('extractAuditedLegsFromShareData & buildBookingSelections unify multi-sport extraction and kickoff guards', () => {
  const shareJson = {
    bizCode: 10000,
    data: {
      outcomes: [
        {
          eventId: 'sr:match:555',
          homeTeamName: 'Boston Celtics',
          awayTeamName: 'Miami Heat',
          estimateStartTime: 1800000000000,
          matchStatus: 'Not started',
          sport: { id: 'sr:sport:2', name: 'Basketball', category: { tournament: { name: 'NBA' } } },
          markets: [
            {
              id: '225',
              desc: 'Over/Under (incl. overtime)',
              specifier: 'total=218.5',
              outcomes: [{ id: '12', desc: 'Over 218.5', odds: '1.86' }],
            },
          ],
        },
        {
          eventId: 'sr:match:srl1',
          homeTeamName: 'Arsenal SRL',
          awayTeamName: 'Chelsea SRL',
          markets: [{ id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '1.90' }] }],
        },
      ],
      ticket: {
        selections: [
          { eventId: 'sr:match:555', marketId: '225', outcomeId: '12', specifier: 'total=218.5' },
          { eventId: 'sr:match:srl1', marketId: '1', outcomeId: '1' },
        ],
      },
    },
  }

  const legs = extractAuditedLegsFromShareData(shareJson, 'shared')
  assert.equal(legs.length, 1, 'Should extract real NBA leg and filter SRL simulated leg')
  assert.equal(legs[0].sport, 'basketball')
  assert.equal(legs[0].league, 'NBA')
  assert.equal(legs[0].estimateStartTime, 1800000000000)

  const selections = buildBookingSelections(legs)
  assert.equal(selections.length, 1)
  assert.equal(selections[0].specifier, 'total=218.5')
  assert.equal(selections[0].estimateStartTime, 1800000000000)
  assert.equal(selections[0].matchStatus, 'Not started')
})
