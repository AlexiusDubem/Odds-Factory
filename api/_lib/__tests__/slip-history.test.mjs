import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildSlipDocId,
  buildSlipFingerprint,
  deduplicateSlips,
  formatSlipDate,
  parseSlipTimestamp,
} from '../../../src/utils/slipHistory.ts'

test('formatSlipDate handles Firestore Timestamps, {seconds}, ISO strings, and bad inputs without ever returning "Invalid Date"', () => {
  // Firestore Timestamp-like object with .toDate()
  const firestoreTs = { toDate: () => new Date('2026-12-28T18:30:00Z') }
  const out1 = formatSlipDate(firestoreTs)
  assert.doesNotMatch(out1, /invalid/i)
  assert.match(out1, /Dec 28, 2026/)

  // Serialized { seconds, nanoseconds } and { _seconds }
  const serialized = { seconds: Math.floor(Date.parse('2026-12-27T12:00:00Z') / 1000), nanoseconds: 0 }
  const out2 = formatSlipDate(serialized)
  assert.doesNotMatch(out2, /invalid/i)
  assert.match(out2, /Dec 27, 2026/)

  const underscoreSec = { _seconds: Math.floor(Date.parse('2026-12-26T15:00:00Z') / 1000) }
  assert.match(formatSlipDate(underscoreSec), /Dec 26, 2026/)

  // ISO string & Date
  assert.match(formatSlipDate('2026-12-25T10:00:00Z'), /Dec 25, 2026/)
  assert.match(formatSlipDate(new Date('2026-12-24T10:00:00Z')), /Dec 24, 2026/)

  // Invalid / missing inputs -> safe 'Recent', NEVER 'Invalid Date'
  for (const bad of [null, undefined, '', 'not-a-date', {}, { toDate: () => new Date('bad') }, NaN]) {
    const out = formatSlipDate(bad)
    assert.equal(out, 'Recent', `Expected 'Recent' for ${JSON.stringify(bad)}, got ${out}`)
    assert.doesNotMatch(out, /invalid/i)
  }
  assert.equal(parseSlipTimestamp('garbage'), null)
})

test('buildSlipDocId and deduplicateSlips prevent duplicate saved slips', () => {
  const slipA = {
    id: 'doc-old',
    name: 'Audited Code X60VQ9',
    combinedOdds: 2.45,
    createdAt: { toDate: () => new Date('2026-12-28T10:00:00Z') },
    legs: [
      { matchLabel: 'Arsenal vs Chelsea', market: 'Over 1.5', odds: 1.32 },
      { matchLabel: 'Real Madrid vs Barcelona', market: 'BTTS: Yes', odds: 1.85 },
    ],
  }
  // Same legs in different order -> identical fingerprint and doc ID!
  const slipADup = {
    id: 'doc-new',
    name: 'Audited Code X60VQ9 (saved)',
    combinedOdds: 2.45,
    createdAt: { toDate: () => new Date('2026-12-28T10:05:00Z') },
    legs: [
      { matchLabel: 'Real Madrid vs Barcelona', market: 'BTTS: Yes', odds: 1.85 },
      { matchLabel: 'Arsenal vs Chelsea', market: 'Over 1.5', odds: 1.32 },
    ],
  }
  const slipB = {
    id: 'doc-b',
    name: 'Other Slip',
    combinedOdds: 1.9,
    createdAt: { toDate: () => new Date('2026-12-28T09:00:00Z') },
    legs: [{ matchLabel: 'Bayern Munich vs Dortmund', market: 'Home Win', odds: 1.9 }],
  }

  assert.equal(buildSlipFingerprint(slipA), buildSlipFingerprint(slipADup))
  assert.equal(buildSlipDocId(slipA), buildSlipDocId(slipADup))
  assert.notEqual(buildSlipDocId(slipA), buildSlipDocId(slipB))

  const deduped = deduplicateSlips([slipA, slipADup, slipB])
  assert.equal(deduped.length, 2)
  assert.equal(deduped[0].id, 'doc-new', 'Should keep the newest duplicate copy')
  assert.equal(deduped[1].id, 'doc-b')
})
