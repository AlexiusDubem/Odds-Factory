import test from 'node:test'
import assert from 'node:assert/strict'

import bookHandler from '../../book.js'
import { handleIncomingWhatsAppText } from '../../../apps/wa-gateway/src/leo-menu.js'

function invokeBook(body, deps) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code
        return this
      },
      json(payload) {
        resolve({ statusCode: this.statusCode, data: payload })
      },
    }
    bookHandler({ method: 'POST', headers: {}, body }, res, deps)
  })
}

test('api/book identifies the exact failed leg on batch rejection and NEVER silently books a partial slip', async () => {
  const selections = [
    { eventId: 'sr:match:101', marketId: '18', outcomeId: '12', specifier: 'total=1.5' },
    { eventId: 'sr:match:102', marketId: '1', outcomeId: '1' }, // suspended!
    { eventId: 'sr:match:103', marketId: '10', outcomeId: '9' },
  ]

  let bookedCodes = []
  const mockPostShare = async (sels) => {
    const hasBad = sels.some((s) => s.eventId === 'sr:match:102')
    if (hasBad) {
      return {
        ok: true,
        status: 200,
        data: { bizCode: 11000, message: 'Market suspended for event sr:match:102' },
      }
    }
    const code = `OK_${sels.length}`
    bookedCodes.push({ sels, code })
    return {
      ok: true,
      status: 200,
      data: { bizCode: 10000, data: { shareCode: code } },
    }
  }

  const out = await invokeBook({ selections }, { postShare: mockPostShare })
  assert.equal(out.statusCode, 200)
  assert.equal(out.data.success, false, 'Must NOT silently return a shareCode when a leg failed')
  assert.equal(out.data.shareCode, undefined)
  assert.deepEqual(out.data.failedLegIndices, [1])
  assert.equal(out.data.failedLegs.length, 1)
  assert.equal(out.data.failedLegs[0].eventId, 'sr:match:102')
  assert.equal(out.data.validCount, 2)
  assert.equal(out.data.totalCount, 3)
})

test('WhatsApp gateway shows failed leg, asks user before removing, and shows new total odds & games on confirmation', async () => {
  const picks = [
    { eventId: 'sr:match:101', matchLabel: 'Arsenal vs Chelsea', market: 'Over 1.5', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.40, probability: 0.75 },
    { eventId: 'sr:match:102', matchLabel: 'Real Madrid vs Barcelona', market: '1X2: Home', marketId: '1', outcomeId: '1', specifier: '', odds: 1.80, probability: 0.60 },
    { eventId: 'sr:match:103', matchLabel: 'Bayern Munich vs Dortmund', market: 'Double Chance: 1X', marketId: '10', outcomeId: '9', specifier: '', odds: 1.25, probability: 0.80 },
  ]

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/api/chat')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            success: true,
            mode: 'build_ticket',
            reply: 'Built 3 legs.',
            slip: { combinedOdds: 3.15, survivalProb: 36.0, picks },
          }
        },
      }
    }
    if (u.includes('/api/book')) {
      const payload = JSON.parse(init.body || '{}')
      const hasBad = (payload.selections || []).some((s) => s.eventId === 'sr:match:102')
      if (hasBad) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              success: false,
              error: 'Market suspended',
              failedLegIndices: [1],
              failedLegs: [{ index: 1, eventId: 'sr:match:102', reason: 'Market suspended' }],
              validCount: 2,
              totalCount: 3,
            }
          },
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { success: true, shareCode: 'CLEAN2', shareURL: 'https://www.sportybet.com/ng/?shareCode=CLEAN2' }
        },
      }
    }
    return { ok: true, status: 200, async json() { return {} } }
  }

  try {
    const jid = '2348055551234@s.whatsapp.net'

    // Step 1: Build slip -> booking fails on leg #2 -> bot names leg #2, previews new odds (1.40 * 1.25 = 1.75x), and ASKS before removing/replacing
    const firstReply = await handleIncomingWhatsAppText(jid, 'Give me 3 odds today', 'Tunde')
    assert.match(firstReply, /Booking failed on:.*#2 Real Madrid vs Barcelona/i)
    assert.match(firstReply, /No leg was dropped automatically/i)
    assert.match(firstReply, /2 games.*@1\.75x/i)
    assert.match(firstReply, /Reply \*R\* to remove.*\*S\* to replace/i)
    assert.doesNotMatch(firstReply, /CLEAN2/, 'Must NOT silently book without confirmation')

    // Step 2: User confirms "R" -> bot removes leg #2, shows new total odds (1.75x) and the 2 remaining games, and books cleanly
    const confirmReply = await handleIncomingWhatsAppText(jid, 'R', 'Tunde')
    assert.match(confirmReply, /2 GAMES · @1\.75x/i)
    assert.match(confirmReply, /Arsenal vs Chelsea/)
    assert.match(confirmReply, /Bayern Munich vs Dortmund/)
    assert.doesNotMatch(confirmReply, /Real Madrid vs Barcelona/)
    assert.match(confirmReply, /CLEAN2/)
  } finally {
    globalThis.fetch = origFetch
  }
})
