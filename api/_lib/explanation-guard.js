/**
 * Human-Pundit Explanation Guard (Single Sentence, <20 Words, Zero Templates, Draw-Coverage Safe).
 *
 * Enforces:
 * 1. Zero robotic template headers ("Matchup Profile:", "Goal Expectancy:", "Unbeaten Cushion:", etc.).
 * 2. Exactly one complete sentence ending in '.' or '!' and strictly under 20 words.
 * 3. Never claim a draw covers/wins/cashes unless the market genuinely wins on a draw.
 *    For DNB / Asian Handicap 0, only stake-refund wording is permitted.
 * 4. No "Opta", "FotMob", "N/A", or win-guarantee phrasing.
 * 5. Numeric grounding against engine-supplied numbers when provided.
 */

import { validateLlmNumberGrounding } from './probability-engine.js'

export const TEMPLATE_PREFIX_RE =
  /^(?:⚠️\s*Risky(?:\s*\([^)]*\))?:\s*|⚠️\s*Higher-Variance\s+Leg[^.]*\.\s*|Matchup\s+Profile:\s*|Market\s+Goal\s+Expectancy:\s*|Goal\s+Expectancy:\s*|Unbeaten\s+Cushion:\s*|Early\s+Lead\s+Profile:\s*|Attack\s+Profile:\s*|Shot\s+Creation:\s*|Shot\s+Accuracy:\s*|Combined\s+Shot\s+Volume:\s*|Team\s+Scoring\s+Focus:\s*|Combined\s+Match\s+Profile:\s*|Segment\s+Advantage:\s*|Defensive\s+Control:\s*|Mutual\s+Scoring\s+Threat:\s*|Match\s+Facts:\s*|Key\s+Fact:\s*|Head-to-Head:\s*)/i

const FORBIDDEN_SOURCE_RE = /\b(opta|fotmob|n\/a)\b/i
const FILLER_REASON_RE = /matched directly from live sportybet|selected as the highest-conviction play|recent form and tactical balance strongly validate/i
const FORBIDDEN_PROMISE_RE = /\b(guaranteed|100%\s*(?:win|sure|lock|certain)|cannot\s+lose|sure\s+win|free\s+money|banker\s+lock)\b/i
const DRAW_WIN_CLAIM_RE = /\b(draw\s+(?:also\s+|still\s+)?(?:wins|cashes|covers|lands|is\s+covered|pays\s+out)|both\s+win\s+and\s+draw|win\s+or\s+draw\s+(?:cashes|wins|covers)|reduces?\s+exposure\s+against\s+a\s+draw|covers?\s+(?:a|the)\s+draw)\b/i

/**
 * Classifies how a selection settles on a draw:
 *   - 'wins': draw makes the selection win
 *   - 'refunds': draw voids/refunds stake (DNB, AH 0 / 0.0)
 *   - 'loses': draw causes the selection to lose
 *   - 'unrelated': totals/BTTS/corners/cards/shots where draw doesn't determine settlement
 */
export function getDrawSettlementBehavior(marketId = '', marketDesc = '', outcomeDesc = '', specifier = '') {
  const mId = String(marketId || '').trim()
  const mLow = String(marketDesc || '').toLowerCase()
  const oLow = String(outcomeDesc || '').toLowerCase()
  const spec = String(specifier || '').toLowerCase()
  const txt = `${mLow} ${oLow} ${spec}`

  // Draw No Bet / AH 0
  if (mId === '11' || /\bdnb\b|draw\s+no\s+bet/.test(mLow)) return 'refunds'
  if (mId === '16' && /(?:^|\s|hcp=)0(?:\.0+)?(?:\s|$|\))/.test(`${spec} ${oLow}`) && !/[+-]\d/.test(oLow)) {
    return 'refunds'
  }

  // Double Chance (full-time 10, 1H 63, 2H 85)
  if (mId === '10' || mId === '63' || mId === '85' || mLow.includes('double chance')) {
    if (/\b12\b|home\s*\/\s*away|home\s+or\s+away/.test(oLow) && !/draw/.test(oLow)) return 'loses'
    if (/\b1x\b|\bx2\b|or\s+draw|draw\s+or|home\s*\/\s*draw|draw\s*\/\s*away/.test(oLow)) return 'wins'
  }

  // OR-combos explicitly containing Draw (856, 857, 861, 864)
  if (['856', '857', '861', '864'].includes(mId) || /\bdraw\s+or\b/.test(mLow)) {
    return oLow === 'no' ? 'loses' : 'wins'
  }

  // 1X2 / 1H 1X2 / 2H 1X2 / 1H or FT
  if (['1', '60', '83', '1179'].includes(mId) || /\b1x2\b|match\s+result/.test(mLow)) {
    if (oLow === 'draw' || oLow === 'x') return 'wins'
    return 'loses'
  }

  // Handicaps (European 14 & Asian 16)
  if (mId === '14' || mId === '16' || mLow.includes('handicap')) {
    if (/home\s*\(1:0\)|away\s*\(0:1\)|\+0\.5|\+1\.5|\+1\.0|\+1\b|\+2/.test(txt)) return 'wins'
    if (/home\s*\(0:1\)|away\s*\(1:0\)|-0\.5|-1\.5|-1\.0|-1\b|-2/.test(txt)) return 'loses'
    return 'unrelated'
  }

  // Win to Nil / Win & Over / Win & GG / DC 12 combos
  if (['33', '34', '37', '35'].includes(mId) || mLow.includes('win to nil')) {
    if (oLow.includes('draw') && !oLow.includes('home/draw') && !oLow.includes('draw/away')) return 'wins'
    return 'loses'
  }

  // DC & O1.5 / DC & GG (546, 547)
  if (mId === '546' || mId === '547') {
    if (oLow.includes('12') || oLow.includes('home/away')) return 'loses'
    return 'unrelated'
  }

  return 'unrelated'
}

export function sanitizePickExplanation(rawText, pick = {}, allowedNumbers = []) {
  if (typeof rawText !== 'string') return ''
  let text = rawText.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  if (FILLER_REASON_RE.test(text)) return ''
  if (FORBIDDEN_SOURCE_RE.test(text)) return ''
  if (FORBIDDEN_PROMISE_RE.test(text)) return ''

  // Strip any leading robotic template prefix
  let prev
  do {
    prev = text
    text = text.replace(TEMPLATE_PREFIX_RE, '').trim()
  } while (text !== prev)

  if (!text) return ''

  // Keep only the first complete sentence (do not cut decimals like 1.5!)
  const sentMatch = text.match(/^.+?[.!](?=\s|$)/)
  if (sentMatch) {
    text = sentMatch[0].trim()
  } else {
    text = `${text.replace(/[,;:\s]+$/, '')}.`
  }

  // Guard against multi-sentence leakage (excluding decimal dots inside numbers)
  const boundaryCount = (text.replace(/\d\.\d/g, 'NUM').match(/[.!?]+(?=\s|$)/g) || []).length
  if (boundaryCount > 1) return ''

  // Enforce strictly under 20 words
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length < 4 || words.length >= 20) return ''

  // Enforce accurate draw-coverage claims
  const drawBehavior = getDrawSettlementBehavior(
    pick.marketId,
    pick.marketName || pick.market,
    pick.outcomeDesc || pick.market,
    pick.specifier
  )
  if (DRAW_WIN_CLAIM_RE.test(text) && drawBehavior !== 'wins') {
    return ''
  }
  if (drawBehavior === 'refunds' && /\bdraw\s+(?:wins|cashes|covers)\b/i.test(text)) {
    return ''
  }

  // Enforce numeric grounding when allowedNumbers are supplied
  if (Array.isArray(allowedNumbers) && allowedNumbers.length > 0) {
    const check = validateLlmNumberGrounding(text, allowedNumbers)
    if (!check.valid) return ''
  }

  // Clean leading lowercase if prefix stripping revealed a fragment starting with a symbol
  text = text.replace(/^[-–—:•*]+\s*/, '').trim()
  if (!text) return ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}
