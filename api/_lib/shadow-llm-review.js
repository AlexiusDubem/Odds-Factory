/**
 * Shadow-Mode LLM Pick Reviewer (Strictly Grounded, Zero Pick Mutation).
 *
 * Produces structured shadow reviews for football picks using ONLY supplied facts:
 *   - reasonsFor: string[]
 *   - reasonsAgainst: string[]
 *   - missingInformation: string[]
 *   - cautionFlag: boolean
 *   - cautionReason: string | null
 *
 * Hard Guarantees:
 *   1. Shadow mode ONLY — NEVER adds, drops, reorders, or edits any pick, market,
 *      odds, probability, ratingLabel, or risk flag.
 *   2. Supplied facts ONLY — every LLM bullet is checked with `validateLlmNumberGrounding()`
 *      against numbers present in the supplied facts bundle; any ungrounded number or
 *      win-guarantee phrase is rejected and logged in `droppedHallucinations`.
 *   3. Deterministic grounded fallback when Gemini is unconfigured, times out, or fails.
 */

import { callGemini, hasConfiguredAiProvider } from './gemini-client.js'
import { validateLlmNumberGrounding } from './probability-engine.js'
import { getPickRatingLabel } from './probability-labels.js'

const FORBIDDEN_PROMISE_RE = /\b(guaranteed|100%\s*(?:win|sure|lock|certain)|cannot\s+lose|sure\s+win|free\s+money|banker\s+lock)\b/i

function collectAllowedNumbers(facts = {}) {
  const nums = new Set()
  const add = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) {
      nums.add(Number(v.toFixed(4)))
      nums.add(Number(v.toFixed(2)))
      nums.add(Number(v.toFixed(1)))
      nums.add(Math.round(v))
    }
  }
  add(facts.odds)
  if (typeof facts.modelProbability === 'number') {
    add(facts.modelProbability)
    add(facts.modelProbability * 100)
    add(Math.round(facts.modelProbability * 100))
  }
  if (typeof facts.marketProbability === 'number') {
    add(facts.marketProbability)
    add(facts.marketProbability * 100)
    add(Math.round(facts.marketProbability * 100))
  }
  if (typeof facts.modelVsMarketDiff === 'number') {
    add(Math.abs(facts.modelVsMarketDiff * 100))
    add(Math.round(Math.abs(facts.modelVsMarketDiff * 100)))
  }
  if (typeof facts.drawRefundProb === 'number') {
    add(facts.drawRefundProb * 100)
    add(Math.round(facts.drawRefundProb * 100))
  }
  add(facts.expectedHomeGoals)
  add(facts.expectedAwayGoals)
  add(facts.expectedTotalGoals)
  add(facts.homeRestDays)
  add(facts.awayRestDays)
  add(facts.homeMatches14d)
  add(facts.awayMatches14d)
  add(facts.homeRank)
  add(facts.awayRank)
  add(facts.homeHomeGaPerGame)
  add(facts.awayAwayGaPerGame)
  add(facts.homeHomeGfPerGame)
  add(facts.awayAwayGfPerGame)
  if (facts.h2h) {
    add(facts.h2h.sampleSize)
    add(facts.h2h.last5HomeWins)
    add(facts.h2h.last5Draws)
    add(facts.h2h.last5AwayWins)
    add(facts.h2h.homeUnbeatenLast5)
    add(facts.h2h.awayUnbeatenLast5)
    add(facts.h2h.avgGoals)
  }
  // Allow line numbers explicitly appearing in market text (e.g. 0.5, 1.5, 2.5, 8.5, 14)
  const textNumMatches = `${facts.market || ''} ${facts.settlementRule || ''} ${facts.h2hSummary || ''}`.match(/\d+(?:\.\d+)?/g) || []
  for (const m of textNumMatches) {
    add(parseFloat(m))
  }
  // Standard congestion threshold number 14 (14-day window)
  add(14)
  return [...nums]
}

export function buildSuppliedFactsBundle(pick = {}, extraFacts = {}) {
  const odds = typeof pick.odds === 'number' && Number.isFinite(pick.odds) ? Number(pick.odds.toFixed(2)) : null
  const modelProb =
    typeof pick.rawModelProbability === 'number' && Number.isFinite(pick.rawModelProbability)
      ? Number(pick.rawModelProbability.toFixed(4))
      : null
  const marketProb =
    typeof pick.marketProbability === 'number' && Number.isFinite(pick.marketProbability)
      ? Number(pick.marketProbability.toFixed(4))
      : odds && odds > 1
        ? Number((1 / odds).toFixed(4))
        : null
  const ratingLabel = pick.ratingLabel || getPickRatingLabel(pick)
  const fatigue = extraFacts.fatigue || pick.fatigue || pick.optaStats?.fatigue || null
  const newsTags = Array.isArray(extraFacts.shadowNewsTags)
    ? extraFacts.shadowNewsTags
    : Array.isArray(pick.shadowNewsTags)
      ? pick.shadowNewsTags
      : []

  const facts = {
    matchLabel: String(pick.matchLabel || `${pick.homeTeam || ''} vs ${pick.awayTeam || ''}`).trim(),
    homeTeam: String(pick.homeTeam || '').trim() || null,
    awayTeam: String(pick.awayTeam || '').trim() || null,
    league: String(pick.league || '').trim() || null,
    kickoff: pick.kickoff || pick.kickoffAt || null,
    market: String(pick.market || pick.marketName || '').trim(),
    marketFamily: String(pick.marketFamily || '').trim() || null,
    odds,
    ratingLabel,
    modelProbability: modelProb,
    marketProbability: marketProb,
    modelVsMarketDiff:
      modelProb != null && marketProb != null ? Number((modelProb - marketProb).toFixed(4)) : null,
    drawRefundProb:
      typeof pick.drawRefundProb === 'number' && Number.isFinite(pick.drawRefundProb)
        ? Number(pick.drawRefundProb.toFixed(4))
        : null,
    settlementRule: pick.settlementRule || null,
    expectedHomeGoals:
      typeof pick.optaStats?.homeXgPerGame === 'number' ? Number(pick.optaStats.homeXgPerGame.toFixed(2)) : null,
    expectedAwayGoals:
      typeof pick.optaStats?.awayXgPerGame === 'number' ? Number(pick.optaStats.awayXgPerGame.toFixed(2)) : null,
    expectedTotalGoals:
      typeof pick.optaStats?.projectedTotalXg === 'number' ? Number(pick.optaStats.projectedTotalXg.toFixed(2)) : null,
    homeRank: typeof pick.optaStats?.homeRank === 'number' && pick.optaStats.homeRank > 0 ? pick.optaStats.homeRank : null,
    awayRank: typeof pick.optaStats?.awayRank === 'number' && pick.optaStats.awayRank > 0 ? pick.optaStats.awayRank : null,
    homeForm: pick.optaStats?.homeFormStr || null,
    awayForm: pick.optaStats?.awayFormStr || null,
    homeVenueFormStr: pick.optaStats?.matchDossier?.homeVenueFormStr || pick.optaStats?.homeVenueFormStr || null,
    awayVenueFormStr: pick.optaStats?.matchDossier?.awayVenueFormStr || pick.optaStats?.awayVenueFormStr || null,
    homeHomeGfPerGame: pick.optaStats?.matchDossier?.homeHomeGfPerGame ?? pick.optaStats?.homeHomeGfPerGame ?? null,
    homeHomeGaPerGame: pick.optaStats?.matchDossier?.homeHomeGaPerGame ?? pick.optaStats?.homeHomeGaPerGame ?? null,
    awayAwayGfPerGame: pick.optaStats?.matchDossier?.awayAwayGfPerGame ?? pick.optaStats?.awayAwayGfPerGame ?? null,
    awayAwayGaPerGame: pick.optaStats?.matchDossier?.awayAwayGaPerGame ?? pick.optaStats?.awayAwayGaPerGame ?? null,
    moreLeakySide: pick.optaStats?.matchDossier?.moreLeakySide || pick.optaStats?.moreLeakySide || null,
    h2hSummary: pick.optaStats?.matchDossier?.h2h?.summary || pick.optaStats?.h2hSummary || null,
    h2h: pick.optaStats?.matchDossier?.h2h || pick.optaStats?.h2h || null,
    trapWarning: pick.optaStats?.trapWarning || pick.trapWarning || extraFacts.trapWarning || null,
    homeRestDays: typeof fatigue?.homeRestDays === 'number' ? fatigue.homeRestDays : null,
    awayRestDays: typeof fatigue?.awayRestDays === 'number' ? fatigue.awayRestDays : null,
    homeMatches14d: typeof fatigue?.homeMatches14d === 'number' ? fatigue.homeMatches14d : null,
    awayMatches14d: typeof fatigue?.awayMatches14d === 'number' ? fatigue.awayMatches14d : null,
    shadowNewsTags: newsTags,
    lineupsConfirmed: Boolean(extraFacts.lineupsConfirmed),
    refereeSupplied: Boolean(extraFacts.refereeSupplied),
    weatherSupplied: Boolean(extraFacts.weatherSupplied),
  }

  return {
    facts,
    allowedNumbers: collectAllowedNumbers(facts),
  }
}

export function buildDeterministicShadowReview(facts = {}) {
  const reasonsFor = []
  const reasonsAgainst = []
  const missingInformation = []
  const cautionTriggers = []

  if (facts.ratingLabel === 'model-rated' && facts.modelProbability != null) {
    const pct = Math.round(facts.modelProbability * 100)
    if (facts.marketProbability != null) {
      const mktPct = Math.round(facts.marketProbability * 100)
      const diffPts = Math.round((facts.modelProbability - facts.marketProbability) * 100)
      if (diffPts >= 2) {
        reasonsFor.push(`Calibrated model estimates ${pct}% vs ${mktPct}% market implied probability (+${diffPts}% gap).`)
      } else if (diffPts <= -3) {
        reasonsAgainst.push(`Calibrated model estimates ${pct}% vs ${mktPct}% market implied probability (${diffPts}% below market price).`)
        cautionTriggers.push('Model estimate sits below bookmaker implied probability.')
      } else {
        reasonsFor.push(`Calibrated model estimate (${pct}%) aligns closely with market implied probability (${mktPct}%).`)
      }
    } else {
      reasonsFor.push(`Calibrated model rates this selection at ${pct}%.`)
    }
  } else if (facts.ratingLabel === 'market-based') {
    const mktNote = facts.marketProbability != null ? ` (${Math.round(facts.marketProbability * 100)}% implied)` : ''
    reasonsAgainst.push(`Unmodelled market family (${facts.marketFamily || 'market-based'}): priced from bookmaker odds only${mktNote}.`)
    cautionTriggers.push('No calibrated ML model covers this market line.')
  } else {
    reasonsAgainst.push('Selection is not rated by the model or odds benchmark.')
    cautionTriggers.push('Selection lacks model probability coverage.')
  }

  if (facts.expectedTotalGoals != null && /over|under|goals|btts/i.test(facts.market || '')) {
    reasonsFor.push(`Supplied pre-match goal projection is ${facts.expectedTotalGoals} total expected goals.`)
  }

  if (facts.settlementRule) {
    if (/refund/i.test(facts.settlementRule)) {
      reasonsFor.push(`Settlement protection: ${facts.settlementRule}.`)
    } else if (/half-win|half-loss/i.test(facts.settlementRule)) {
      reasonsAgainst.push(`Split-stake settlement rule applies: ${facts.settlementRule}.`)
    }
  }

  if (facts.trapWarning) {
    reasonsAgainst.push(`Engine warning: ${facts.trapWarning}`)
    cautionTriggers.push(String(facts.trapWarning))
  }

  if (facts.homeMatches14d != null && facts.homeMatches14d >= 3) {
    reasonsAgainst.push(`Home fixture congestion: ${facts.homeMatches14d} domestic matches in the last 14 days.`)
    cautionTriggers.push('High recent match load for home side.')
  }
  if (facts.awayMatches14d != null && facts.awayMatches14d >= 3) {
    reasonsAgainst.push(`Away fixture congestion: ${facts.awayMatches14d} domestic matches in the last 14 days.`)
    cautionTriggers.push('High recent match load for away side.')
  }
  if (facts.homeRestDays != null && facts.awayRestDays != null && Math.abs(facts.homeRestDays - facts.awayRestDays) >= 3) {
    const fresher = facts.homeRestDays > facts.awayRestDays ? (facts.homeTeam || 'Home') : (facts.awayTeam || 'Away')
    reasonsFor.push(`${fresher} has a rest-day advantage (${facts.homeRestDays}d vs ${facts.awayRestDays}d).`)
  }

  if (Array.isArray(facts.shadowNewsTags) && facts.shadowNewsTags.length > 0) {
    const tagList = facts.shadowNewsTags.map((t) => (typeof t === 'string' ? t : t.tag)).filter(Boolean)
    if (tagList.some((t) => /injury|suspension|manager_change|rotation/i.test(t))) {
      reasonsAgainst.push(`Pre-match news tags flagged: ${tagList.join(', ')}.`)
      cautionTriggers.push(`Pre-match news tags: ${tagList.join(', ')}.`)
    }
  }

  if (facts.odds != null && facts.odds >= 2.2) {
    reasonsAgainst.push(`Higher-variance price (@${facts.odds}) implies lower single-leg hit frequency.`)
  }

  // Always explicitly state missing pre-match information
  if (!facts.lineupsConfirmed) missingInformation.push('Confirmed starting XI lineups not supplied.')
  if (!Array.isArray(facts.shadowNewsTags) || facts.shadowNewsTags.length === 0) {
    missingInformation.push('Verified pre-match injury/suspension news not supplied.')
  }
  if (facts.marketFamily === 'cards' && !facts.refereeSupplied) {
    missingInformation.push('Match referee card tendencies not supplied.')
  }
  if (facts.homeRestDays == null || facts.awayRestDays == null) {
    missingInformation.push('Team rest-day and 14-day schedule congestion data not supplied.')
  }
  if (!facts.weatherSupplied) {
    missingInformation.push('Pitch and weather conditions not supplied.')
  }

  if (reasonsFor.length === 0) {
    reasonsFor.push(`Selection ${facts.market || 'market'} priced at @${facts.odds ?? 'N/A'} on live slate.`)
  }
  if (reasonsAgainst.length === 0) {
    reasonsAgainst.push('Football outcomes remain subject to in-match variance, red cards, and unmodelled late team changes.')
  }

  return {
    shadowOnly: true,
    pickUnchanged: true,
    source: 'deterministic-grounded',
    grounded: true,
    droppedHallucinations: [],
    reasonsFor: reasonsFor.slice(0, 4),
    reasonsAgainst: reasonsAgainst.slice(0, 4),
    missingInformation: missingInformation.slice(0, 5),
    cautionFlag: cautionTriggers.length > 0,
    cautionReason: cautionTriggers.length > 0 ? cautionTriggers[0] : null,
  }
}

function hasUngroundedBareNumber(line, allowedNumbers) {
  const tokens = String(line || '').match(/\b\d+(?:\.\d+)?\b/g) || []
  const ungrounded = []
  for (const tok of tokens) {
    const val = parseFloat(tok)
    if (!Number.isFinite(val)) continue
    const matched = allowedNumbers.some((a) => Math.abs(Number(a) - val) <= 0.15)
    if (!matched) ungrounded.push(tok)
  }
  return ungrounded
}

function sanitizeGroundedList(items, allowedNumbers, droppedHallucinations) {
  if (!Array.isArray(items)) return []
  const kept = []
  for (const raw of items) {
    const line = String(raw || '').trim()
    if (!line || line.length < 6) continue
    if (FORBIDDEN_PROMISE_RE.test(line)) {
      droppedHallucinations.push(`promise_claim:${line}`)
      continue
    }
    const check = validateLlmNumberGrounding(line, allowedNumbers)
    const bareBad = hasUngroundedBareNumber(line, allowedNumbers)
    if (!check.valid || bareBad.length > 0) {
      const invented = [...new Set([...(check.invented || []), ...bareBad])]
      droppedHallucinations.push(`ungrounded_numbers(${invented.join(',')}):${line}`)
      continue
    }
    kept.push(line)
  }
  return kept
}

export async function generateShadowLlmReview(pick = {}, options = {}) {
  const { facts, allowedNumbers } = buildSuppliedFactsBundle(pick, options.extraFacts || {})
  const fallback = buildDeterministicShadowReview(facts)

  const llmFn = typeof options.callLlmFn === 'function'
    ? options.callLlmFn
    : (options.useLlm !== false && hasConfiguredAiProvider() ? callGemini : null)

  if (!llmFn) {
    return fallback
  }

  const prompt = [
    'You are a strict football risk reviewer operating in SHADOW MODE.',
    'Review the supplied pick using ONLY the JSON facts below.',
    'Rules:',
    '1. NEVER invent any number, percentage, xG, scoreline, injury, or statistic not present in SUPPLIED_FACTS.',
    '2. NEVER promise or imply a guaranteed win.',
    '3. Do NOT suggest replacing or dropping the pick from the slip — only document reasonsFor, reasonsAgainst, missingInformation, cautionFlag, and cautionReason.',
    '4. Return STRICT JSON only with keys: reasonsFor (string[]), reasonsAgainst (string[]), missingInformation (string[]), cautionFlag (boolean), cautionReason (string|null).',
    '',
    `SUPPLIED_FACTS=${JSON.stringify(facts)}`,
  ].join('\n')

  try {
    const raw = await llmFn({
      prompt,
      json: true,
      temperature: 0.1,
      maxOutputTokens: 450,
      timeoutMs: options.timeoutMs || 3500,
    })

    if (!raw || typeof raw !== 'object') {
      return fallback
    }

    const droppedHallucinations = []
    const reasonsFor = sanitizeGroundedList(raw.reasonsFor, allowedNumbers, droppedHallucinations)
    const reasonsAgainst = sanitizeGroundedList(raw.reasonsAgainst, allowedNumbers, droppedHallucinations)
    const missingInformation = sanitizeGroundedList(raw.missingInformation, allowedNumbers, droppedHallucinations)

    let cautionReason = raw.cautionReason ? String(raw.cautionReason).trim() : null
    if (cautionReason) {
      if (FORBIDDEN_PROMISE_RE.test(cautionReason) || !validateLlmNumberGrounding(cautionReason, allowedNumbers).valid) {
        droppedHallucinations.push(`ungrounded_caution:${cautionReason}`)
        cautionReason = fallback.cautionReason
      }
    }

    const llmFlag = typeof raw.cautionFlag === 'boolean' ? raw.cautionFlag : false
    const cautionFlag = llmFlag || fallback.cautionFlag

    return {
      shadowOnly: true,
      pickUnchanged: true,
      source: 'llm-grounded',
      grounded: true,
      droppedHallucinations,
      reasonsFor: (reasonsFor.length > 0 ? reasonsFor : fallback.reasonsFor).slice(0, 4),
      reasonsAgainst: (reasonsAgainst.length > 0 ? reasonsAgainst : fallback.reasonsAgainst).slice(0, 4),
      missingInformation: (missingInformation.length > 0 ? missingInformation : fallback.missingInformation).slice(0, 5),
      cautionFlag,
      cautionReason: cautionFlag ? (cautionReason || fallback.cautionReason || 'Caution flagged in shadow review.') : null,
    }
  } catch {
    return fallback
  }
}

/**
 * Attach shadow reviews to a list of picks WITHOUT mutating selection, order,
 * market, odds, probabilities, or risk status.
 */
export async function attachShadowReviewsToPicks(picks = [], options = {}) {
  if (!Array.isArray(picks) || picks.length === 0) return []
  const maxLlm = Number.isInteger(options.maxLlmPicks) ? options.maxLlmPicks : 6
  const reviewed = await Promise.all(
    picks.map(async (pick, idx) => {
      const review = await generateShadowLlmReview(pick, {
        ...options,
        useLlm: options.useLlm !== false && idx < maxLlm,
      })
      return {
        ...pick,
        shadowReview: review,
      }
    })
  )
  return reviewed
}
