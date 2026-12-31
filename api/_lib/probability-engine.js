/**
 * Single Shared Probability Engine for Web, WhatsApp, Telegram, and Slips.
 *
 * Guarantees:
 * - One canonical function computes modelProbability and marketProbability separately.
 * - DNB uses OFI home / (home + away) with drawRefundProb = draw.
 * - Unmodelled markets (corners, cards, shots, combos, specials) return modelProbability: null, ratingSource: 'market-based'.
 * - Never fabricates 0.94/odds, 0.945/odds, or 65% defaults.
 * - Provides validateLlmNumberGrounding() so LLM prose can only quote engine-supplied numbers.
 */

import { predictFixtureWithOFI } from './ofi-runtime.js'
import { isUnmodelledMarket } from './probability-labels.js'

function detectSettlementRule(marketId = '', marketName = '', outcomeDesc = '', specifier = '') {
  const mId = String(marketId || '').trim()
  const txt = `${marketName || ''} ${outcomeDesc || ''} ${specifier || ''}`.toLowerCase()
  if (mId === '11' || txt.includes('draw no bet') || /\bdnb\b/.test(txt)) {
    return 'Draw = Refund (stake returned)'
  }
  if (mId === '60200' || txt.includes('1up')) {
    return 'Early Payout if team leads by 1+ goal'
  }
  if (mId === '60100' || txt.includes('2up')) {
    return 'Early Payout if team leads by 2+ goals'
  }
  if (mId === '16' || txt.includes('asian handicap')) {
    const m = txt.match(/([+-]?\d+(?:\.\d+)?)/)
    const line = m ? parseFloat(m[1]) : null
    if (line !== null) {
      const frac = Math.abs(line % 1)
      if (Math.abs(frac - 0.25) < 0.01 || Math.abs(frac - 0.75) < 0.01) {
        return 'Asian quarter line: Split stake (Half-Win / Half-Loss possible)'
      }
      if (frac < 0.01) {
        return 'Asian whole line: Exact margin = Void/Refund (1.00x)'
      }
    }
  }
  const totMatch = (specifier || outcomeDesc || '').toLowerCase().match(/(?:total=|over\s*|under\s*)(\d+(?:\.\d+)?)/)
  if (totMatch) {
    const line = parseFloat(totMatch[1])
    const frac = Math.abs(line % 1)
    if (Math.abs(frac - 0.25) < 0.01 || Math.abs(frac - 0.75) < 0.01) {
      return 'Asian quarter total: Split stake (Half-Win / Half-Loss possible)'
    }
    if (frac < 0.01) {
      return `Whole-line total: Exact ${line} = Void/Refund (1.00x)`
    }
  }
  return null
}

export function evaluateSelectionProbability({
  homeTeam = '',
  awayTeam = '',
  leagueKey = 'GLOBAL',
  matchDate = '',
  marketId = '',
  marketName = '',
  marketFamily = '',
  outcomeDesc = '',
  specifier = '',
  bookOdds = null,
  ofiPrediction = null,
} = {}) {
  const odds = typeof bookOdds === 'number' && Number.isFinite(bookOdds) && bookOdds > 1 ? bookOdds : null
  const marketProbability = odds ? Number((1 / odds).toFixed(6)) : null
  const settlementRule = detectSettlementRule(marketId, marketName, outcomeDesc, specifier)

  const famLow = String(marketFamily || '').toLowerCase().trim()
  const strictUnmodelledFam = ['corners', 'cards', 'cards_bookings', 'bookings', 'shots', 'early_payout'].includes(famLow)
  const strictUnmodelledText = /\b(corner|corners|card|cards|booking|bookings|shot|shots|sot|1up|2up)\b/i.test(`${marketName || ''} ${outcomeDesc || ''}`)

  if (strictUnmodelledFam || strictUnmodelledText) {
    const src = marketProbability !== null ? 'market-based' : 'not rated'
    return {
      modelProbability: null,
      marketProbability,
      modelVsMarketDiff: null,
      ratingSource: src,
      ratingLabel: src,
      modelVersion: null,
      drawRefundProb: null,
      settlementRule,
    }
  }

  const pred = ofiPrediction || predictFixtureWithOFI(homeTeam, awayTeam, leagueKey, { matchDate })
  if (!pred || !pred.probs) {
    return {
      modelProbability: null,
      marketProbability,
      modelVsMarketDiff: null,
      ratingSource: 'not rated',
      ratingLabel: 'not rated',
      modelVersion: null,
      drawRefundProb: null,
      settlementRule,
    }
  }

  const p = pred.probs
  const mId = String(marketId || '').trim()
  const mLow = String(marketName || '').toLowerCase().trim()
  const oLow = String(outcomeDesc || '').toLowerCase().trim()
  const spec = String(specifier || '').toLowerCase().trim()
  const hLow = String(homeTeam || '').toLowerCase().trim()
  const aLow = String(awayTeam || '').toLowerCase().trim()
  const isHomeSide = oLow === 'home' || oLow === '1' || oLow.includes('home') || (hLow && oLow.includes(hLow))
  const isAwaySide = oLow === 'away' || oLow === '2' || oLow.includes('away') || (aLow && oLow.includes(aLow))

  let modelProbability = null
  let drawRefundProb = null

  if (mId === '1') {
    if (oLow === 'home' || oLow === '1' || (hLow && oLow.includes(hLow))) modelProbability = p.homeWin
    else if (oLow === 'away' || oLow === '2' || (aLow && oLow.includes(aLow))) modelProbability = p.awayWin
    else if (oLow === 'draw' || oLow === 'x') modelProbability = p.draw
  } else if (mId === '11') {
    const denom = (p.homeWin || 0) + (p.awayWin || 0)
    if (denom > 0) {
      modelProbability = (oLow === 'home' || oLow === '1' || (hLow && oLow.includes(hLow)))
        ? p.homeWin / denom
        : p.awayWin / denom
    }
    drawRefundProb = Number((p.draw || 0).toFixed(6))
  } else if (mId === '10') {
    if (oLow.includes('home or draw') || oLow === '1x' || oLow === 'home/draw') modelProbability = p.dc1X
    else if (oLow.includes('draw or away') || oLow.includes('away or draw') || oLow === 'x2' || oLow === 'draw/away') modelProbability = p.dcX2
    else if (oLow.includes('home or away') || oLow === '12' || oLow === 'home/away') modelProbability = p.dc12
  } else if (mId === '18') {
    const isUnder = oLow.includes('under') || oLow === 'u'
    let overP = null
    if (spec === 'total=0.5' || oLow.includes('0.5')) overP = p.over05
    else if (spec === 'total=1.5' || oLow.includes('1.5')) overP = p.over15
    else if (spec === 'total=2.5' || oLow.includes('2.5')) overP = p.over25
    else if (spec === 'total=3.5' || oLow.includes('3.5')) overP = p.over35
    if (overP != null) modelProbability = isUnder ? Math.max(0.01, 1 - overP) : overP
  } else if (mId === '29' || mId === '30') {
    if (oLow === 'yes' || oLow.includes('gg')) modelProbability = p.bttsYes
    else if (oLow === 'no' || oLow.includes('ng')) modelProbability = p.bttsYes != null ? 1 - p.bttsYes : null
  } else if (mId === '68') {
    const isUnder = oLow.includes('under') || oLow === 'u'
    if (spec.includes('0.5') || oLow.includes('0.5')) {
      modelProbability = isUnder ? (p.htOver05 != null ? 1 - p.htOver05 : null) : p.htOver05
    } else if (spec.includes('1.5') || oLow.includes('1.5')) {
      modelProbability = isUnder ? (p.htOver15 != null ? 1 - p.htOver15 : null) : p.htOver15
    }
  } else if (mId === '60') {
    if (oLow === 'home' || oLow === '1' || (hLow && oLow.includes(hLow))) modelProbability = p.htHomeWin
    else if (oLow === 'draw' || oLow === 'x') modelProbability = p.htDraw
    else if (oLow === 'away' || oLow === '2' || (aLow && oLow.includes(aLow))) modelProbability = p.htAwayWin
  } else if (mId === '63') {
    if (oLow.includes('home or draw') || oLow === '1x' || oLow === 'home/draw') modelProbability = p.htDC1X
    else if (oLow.includes('draw or away') || oLow === 'x2' || oLow === 'draw/away') modelProbability = p.htDCX2
    else if (oLow.includes('home or away') || oLow === '12' || oLow === 'home/away') modelProbability = p.htDC12
  } else if (mId === '19') {
    const isUnder = oLow.includes('under') || oLow === 'u'
    const base = (spec.includes('0.5') || oLow.includes('0.5')) ? p.homeOver05 : (spec.includes('1.5') || oLow.includes('1.5')) ? p.homeOver15 : null
    if (base != null) modelProbability = isUnder ? Math.max(0.01, 1 - base) : base
  } else if (mId === '20') {
    const isUnder = oLow.includes('under') || oLow === 'u'
    const base = (spec.includes('0.5') || oLow.includes('0.5')) ? p.awayOver05 : (spec.includes('1.5') || oLow.includes('1.5')) ? p.awayOver15 : null
    if (base != null) modelProbability = isUnder ? Math.max(0.01, 1 - base) : base
  } else if (mId === '16' || mId === '14') {
    const hcpTxt = `${spec} ${oLow}`
    if (isHomeSide && !isAwaySide) {
      if (hcpTxt.includes('-1.5') || oLow.includes('0:1')) modelProbability = p.ahHomeMinus15
      else if (hcpTxt.includes('+1.5')) modelProbability = p.ahHomePlus15
      else if (hcpTxt.includes('-0.5')) modelProbability = p.homeWin
      else if (hcpTxt.includes('+0.5') || oLow.includes('1:0')) modelProbability = p.dc1X
    } else if (isAwaySide && !isHomeSide) {
      if (hcpTxt.includes('-1.5') || oLow.includes('1:0')) modelProbability = p.ahAwayMinus15
      else if (hcpTxt.includes('+1.5')) modelProbability = p.ahAwayPlus15
      else if (hcpTxt.includes('-0.5')) modelProbability = p.awayWin
      else if (hcpTxt.includes('+0.5') || oLow.includes('0:1')) modelProbability = p.dcX2
    }
  } else if (mId === '31' || mLow.includes('home team clean sheet')) {
    if (oLow === 'yes') modelProbability = p.homeCleanSheet
    else if (oLow === 'no') modelProbability = p.awayOver05
  } else if (mId === '32' || mLow.includes('away team clean sheet')) {
    if (oLow === 'yes') modelProbability = p.awayCleanSheet
    else if (oLow === 'no') modelProbability = p.homeOver05
  } else if (mId === '33' || mLow.includes('home win to nil')) {
    if (oLow === 'yes' || isHomeSide) modelProbability = p.homeWinToNil
    else if (oLow === 'no') modelProbability = p.homeWinToNil != null ? 1 - p.homeWinToNil : null
  } else if (mId === '34' || mLow.includes('away win to nil')) {
    if (oLow === 'yes' || isAwaySide) modelProbability = p.awayWinToNil
    else if (oLow === 'no') modelProbability = p.awayWinToNil != null ? 1 - p.awayWinToNil : null
  } else if (mId === '37' || mLow.includes('1x2 & over') || mLow.includes('result & over')) {
    if ((spec.includes('1.5') || oLow.includes('1.5')) && oLow.includes('over')) {
      if (isHomeSide && !isAwaySide) modelProbability = p.homeAndOver15
      else if (isAwaySide && !isHomeSide) modelProbability = p.awayAndOver15
    }
  } else if (mId === '546' || mId === '547' || mLow.includes('double chance & over')) {
    if ((spec.includes('1.5') || oLow.includes('1.5')) && oLow.includes('over')) {
      if (oLow.includes('1x') || oLow.includes('home/draw') || oLow.includes('home or draw')) modelProbability = p.dc1XAndOver15
      else if (oLow.includes('x2') || oLow.includes('draw/away') || oLow.includes('away or draw')) modelProbability = p.dcX2AndOver15
    }
  }

  if (typeof modelProbability !== 'number' || !Number.isFinite(modelProbability)) {
    const fallbackSrc =
      marketProbability !== null &&
      (isUnmodelledMarket({ marketFamily, marketName, market: outcomeDesc, marketId }) || ['18', '19', '20', '68', '14', '16', '37', '546', '547'].includes(mId))
        ? 'market-based'
        : 'not rated'
    return {
      modelProbability: null,
      marketProbability,
      modelVsMarketDiff: null,
      ratingSource: fallbackSrc,
      ratingLabel: fallbackSrc,
      modelVersion: null,
      drawRefundProb,
      settlementRule,
    }
  }

  const roundedModel = Number(Math.max(0.01, Math.min(0.99, modelProbability)).toFixed(6))
  const diff = marketProbability !== null ? Number((roundedModel - marketProbability).toFixed(6)) : null

  return {
    modelProbability: roundedModel,
    marketProbability,
    modelVsMarketDiff: diff,
    ratingSource: 'model',
    ratingLabel: 'model-rated',
    modelVersion: pred.version || null,
    drawRefundProb,
    settlementRule,
  }
}

/**
 * Verifies that every quantitative metric (decimal xG, percentage, odds, or scoreline)
 * mentioned in LLM text matches one of the engine-supplied numbers (within rounding tolerance).
 */
export function validateLlmNumberGrounding(llmText = '', allowedNumbers = [], options = {}) {
  const text = String(llmText || '')
  if (!text.trim()) return { valid: true, invented: [] }

  const allowed = new Set(
    (allowedNumbers || [])
      .filter((n) => typeof n === 'number' && Number.isFinite(n))
      .flatMap((n) => [
        Number(n.toFixed(2)),
        Number(n.toFixed(1)),
        Math.round(n),
        Math.round(n * 100),
      ])
  )

  const tol = typeof options?.tolerance === 'number' ? options.tolerance : 0.11
  const invented = []

  // Check percentages (e.g. "74%"), xG figures (e.g. "2.45 xG" / "xG 2.4"), and "@1.85" odds
  const metricPatterns = [
    /(\d+(?:\.\d+)?)\s*%/g,
    /(?:xg|expected\s+goals?)\s*(?:of\s+|:|=)?\s*(\d+(?:\.\d+)?)/gi,
    /(\d+(?:\.\d+)?)\s*(?:xg|goals?\/(?:game|match)|gf\/g|ga\/g)/gi,
    /@(\d+(?:\.\d+)?)/g,
  ]

  for (const re of metricPatterns) {
    let m
    while ((m = re.exec(text)) !== null) {
      const val = parseFloat(m[1])
      if (!Number.isFinite(val)) continue
      const matched = [...allowed].some((a) => Math.abs(a - val) <= tol)
      if (!matched) invented.push(m[0])
    }
  }

  // Flag invented exact scorelines (e.g. "2-1", "3-0") unless explicitly supplied in allowedScorelines
  const allowedScores = new Set((options?.allowedScorelines || []).map((s) => String(s).trim()))
  const scoreRe = /\b([0-6])\s*[-–:]\s*([0-6])\b/g
  let sm
  while ((sm = scoreRe.exec(text)) !== null) {
    const sc = `${sm[1]}-${sm[2]}`
    if (!allowedScores.has(sc)) {
      invented.push(sc)
    }
  }

  return { valid: invented.length === 0, invented }
}
