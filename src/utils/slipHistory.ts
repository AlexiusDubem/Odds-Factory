import type { SlipLeg } from '../types'

/**
 * Safely parses Firestore Timestamps, serialized { seconds, nanoseconds } / { _seconds },
 * Date objects, epoch milliseconds, or ISO strings into a valid Date or null.
 */
export function parseSlipTimestamp(raw: unknown): Date | null {
  if (!raw) return null
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw
  }
  if (typeof raw === 'number') {
    const d = new Date(raw)
    return Number.isNaN(d.getTime()) ? null : d
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const d = new Date(trimmed)
    return Number.isNaN(d.getTime()) ? null : d
  }
  if (typeof raw === 'object') {
    const obj = raw as { toDate?: () => Date; seconds?: number; _seconds?: number; nanoseconds?: number; _nanoseconds?: number }
    if (typeof obj.toDate === 'function') {
      try {
        const d = obj.toDate()
        return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null
      } catch {
        return null
      }
    }
    const secs = typeof obj.seconds === 'number' ? obj.seconds : typeof obj._seconds === 'number' ? obj._seconds : null
    if (secs !== null) {
      const nanos = typeof obj.nanoseconds === 'number' ? obj.nanoseconds : typeof obj._nanoseconds === 'number' ? obj._nanoseconds : 0
      const d = new Date(secs * 1000 + Math.floor(nanos / 1_000_000))
      return Number.isNaN(d.getTime()) ? null : d
    }
  }
  return null
}

/**
 * Formats any slip createdAt value without EVER returning "Invalid Date".
 */
export function formatSlipDate(raw: unknown): string {
  const d = parseSlipTimestamp(raw)
  if (!d) return 'Recent'
  try {
    const formatted = d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
    return formatted && !/invalid/i.test(formatted) ? formatted : 'Recent'
  } catch {
    return 'Recent'
  }
}

function legKey(leg: Partial<SlipLeg> & { eventId?: string; marketId?: string; outcomeId?: string; specifier?: string; homeTeam?: string; awayTeam?: string }): string {
  const match = String(leg.eventId || leg.matchLabel || `${leg.homeTeam || ''} vs ${leg.awayTeam || ''}`)
    .toLowerCase()
    .trim()
  const mkt = String(leg.marketId || leg.market || '').toLowerCase().trim()
  const out = String(leg.outcomeId || leg.specifier || leg.odds || '').toLowerCase().trim()
  return `${match}|${mkt}|${out}`
}

/**
 * Deterministic fingerprint for a slip based on its legs (or name + combinedOdds when legs are empty).
 */
export function buildSlipFingerprint(slip: {
  name?: string
  combinedOdds?: number
  legs?: Array<Partial<SlipLeg>>
}): string {
  const legs = Array.isArray(slip?.legs) ? slip.legs : []
  if (legs.length > 0) {
    return legs.map(legKey).sort().join('||')
  }
  return `${String(slip?.name || '').toLowerCase().trim()}|${Number(slip?.combinedOdds || 0).toFixed(2)}`
}

/**
 * Deterministic Firestore document ID for a slip so repeated saves of the same slip
 * overwrite/merge cleanly instead of creating duplicate entries.
 */
export function buildSlipDocId(slip: {
  name?: string
  combinedOdds?: number
  legs?: Array<Partial<SlipLeg>>
}): string {
  const fp = buildSlipFingerprint(slip)
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < fp.length; i++) {
    const ch = fp.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0
  }
  return `slip_${h1.toString(36)}_${h2.toString(36)}`
}

/**
 * Deduplicates saved slips by fingerprint, keeping the newest entry when duplicates exist.
 */
export function deduplicateSlips<T extends { id?: string; name?: string; combinedOdds?: number; legs?: Array<Partial<SlipLeg>>; createdAt?: unknown }>(
  slips: T[]
): T[] {
  if (!Array.isArray(slips) || slips.length <= 1) return Array.isArray(slips) ? slips : []
  const byFp = new Map<string, { slip: T; ts: number; idx: number }>()
  slips.forEach((slip, idx) => {
    const fp = buildSlipFingerprint(slip)
    const d = parseSlipTimestamp(slip.createdAt)
    const ts = d ? d.getTime() : 0
    const existing = byFp.get(fp)
    if (!existing || ts > existing.ts) {
      byFp.set(fp, { slip, ts, idx: existing ? existing.idx : idx })
    }
  })
  return [...byFp.values()]
    .sort((a, b) => a.idx - b.idx)
    .map((entry) => entry.slip)
}
