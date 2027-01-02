/**
 * Odds Factory — Slip Market Clash Detection, Log-Survival Efficiency & Punter-Slip Quality Policy
 *
 * Pure, deterministic helpers shared by Web Chat, Audit (/api/eval-legs), Booking (/api/book),
 * and the Selection Ranker so slips never contradict themselves, default slips stay disciplined,
 * and multi-leg target-odds tickets maximize mathematical survival probability.
 */

function normalizeTeamPart(raw = '') {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|afc|bc|hc|club|united|city)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export function getCanonicalFixtureKey(leg = {}) {
  const evId = String(leg?.eventId || leg?.rawSelection?.eventId || leg?.matchId || '').trim()
  if (evId) return `ev:${evId}`

  let home = normalizeTeamPart(leg?.homeTeam || '')
  let away = normalizeTeamPart(leg?.awayTeam || '')
  if ((!home || !away) && leg?.matchLabel) {
    const parts = String(leg.matchLabel).split(/\s+(?:vs\.?|v\.?|-)\s+/i)
    if (parts.length >= 2) {
      home = home || normalizeTeamPart(parts[0])
      away = away || normalizeTeamPart(parts[1])
    }
  }
  if (home && away) {
    const pair = [home, away].sort()
    return `pair:${pair[0]}||${pair[1]}`
  }
  return ''
}

function classifyLegOutcome(leg = {}) {
  const mId = String(leg?.marketId || leg?.rawSelection?.marketId || '').trim()
  const oId = String(leg?.outcomeId || leg?.rawSelection?.outcomeId || '').trim()
  const spec = String(leg?.specifier || leg?.rawSelection?.specifier || '').toLowerCase()
  const mName = String(leg?.marketName || '').toLowerCase()
  const mText = String(leg?.market || leg?.selection || '').toLowerCase()
  const combined = `${mName} ${mText}`.trim()
  const homeNorm = normalizeTeamPart(leg?.homeTeam || '')
  const awayNorm = normalizeTeamPart(leg?.awayTeam || '')

  const isHalf = /\b(1st\s+half|first\s+half|2nd\s+half|second\s+half|1h|2h|ht\b|half[-\s]?time)\b/.test(combined) ||
    ['60', '63', '68', '69', '70', '75', '76', '77', '78', '79', '83', '85', '90', '91', '92', '95', '96', '97'].includes(mId)
  const isCornerOrCard = /\b(corner|card|booking|shot|foul|throw)\b/.test(combined) ||
    ['136', '137', '162', '165', '166', '177', '800063', '800064', '800065', '900304', '900305', '900306', '900307'].includes(mId)

  const tags = new Set()
  let totalOverLine = null
  let totalUnderLine = null
  let awayZeroImplied = false
  let homeZeroImplied = false

  if (!isHalf && !isCornerOrCard) {
    // 1X2 / Straight winner / Basketball & Hockey Winner
    const isMoneyline = ['1', '219', '406', '11'].includes(mId) || /\b(1x2|straight\s+win|match\s+result|winner\s*\(incl|draw\s+no\s+bet|\bdnb\b)\b/.test(combined)
    if (isMoneyline && !/\bdouble\s+chance\b/.test(combined)) {
      if (oId === '1' || oId === '4' || /\bhome\s*win\b|\bhome\b(?!\s+or\s+)|\b1\b/.test(mText) || (homeNorm && normalizeTeamPart(mText).includes(homeNorm) && !normalizeTeamPart(mText).includes(awayNorm))) {
        if (!/\bdraw\b/.test(mText) && !/\bor\b/.test(mText)) {
          tags.add(mId === '219' || mId === '406' ? 'winner_home' : 'home_win')
        }
      } else if (oId === '3' || oId === '5' || /\baway\s*win\b|\baway\b|\b2\b/.test(mText) || (awayNorm && normalizeTeamPart(mText).includes(awayNorm) && !normalizeTeamPart(mText).includes(homeNorm))) {
        if (!/\bdraw\b/.test(mText) && !/\bor\b/.test(mText)) {
          tags.add(mId === '219' || mId === '406' ? 'winner_away' : 'away_win')
        }
      } else if (oId === '2' || /\bdraw\b|\bx\b/.test(mText)) {
        tags.add('draw')
      }
    }

    // Double chance
    if (mId === '10' || /\bdouble\s+chance\b|\b(1x|x2|12)\b|\b(home\s+or\s+draw|draw\s+or\s+away|away\s+or\s+draw|home\s+or\s+away)\b/.test(combined)) {
      if (oId === '9' || /\b1x\b|home\s*(?:or|\/)\s*draw|draw\s*(?:or|\/)\s*home/.test(mText)) tags.add('dc_1x')
      else if (oId === '11' || /\bx2\b|draw\s*(?:or|\/)\s*away|away\s*(?:or|\/)\s*draw/.test(mText)) tags.add('dc_x2')
      else if (oId === '10' || /\b12\b|home\s*(?:or|\/)\s*away|away\s*(?:or|\/)\s*home/.test(mText)) tags.add('dc_12')
    }

    // Total Over / Under (Goals or Basketball/Hockey Points/Goals)
    const isTeamTotal = ['19', '20', '227', '228'].includes(mId) || /\bteam\s+(?:over|under|total)\b/.test(combined)
    if (isTeamTotal) {
      const lineM = spec.match(/total=(\d+(?:\.\d+)?)/) || mText.match(/(?:over|under)\s+(\d+(?:\.\d+)?)/)
      const line = lineM ? parseFloat(lineM[1]) : null
      const isHomeTeam = mId === '19' || mId === '227' || /\bhome\b/.test(combined) || (homeNorm && normalizeTeamPart(combined).includes(homeNorm))
      const isAwayTeam = mId === '20' || mId === '228' || /\baway\b/.test(combined) || (awayNorm && normalizeTeamPart(combined).includes(awayNorm))
      if (line !== null) {
        if (/\bover\b/.test(mText)) {
          if (isHomeTeam && !isAwayTeam && line >= 0.5) tags.add('home_scores')
          if (isAwayTeam && !isHomeTeam && line >= 0.5) tags.add('away_scores')
        } else if (/\bunder\b/.test(mText)) {
          if (isHomeTeam && !isAwayTeam && line <= 0.5) homeZeroImplied = true
          if (isAwayTeam && !isHomeTeam && line <= 0.5) awayZeroImplied = true
        }
      }
    } else if (['18', '225'].includes(mId) || (/\b(over|under)\s+\d+(?:\.\d+)?\b/.test(mText) && !/\bteam\b/.test(mText))) {
      const lineM = spec.match(/total=(\d+(?:\.\d+)?)/) || mText.match(/(?:over|under)\s+(\d+(?:\.\d+)?)/)
      const line = lineM ? parseFloat(lineM[1]) : null
      if (line !== null) {
        if (/\bover\b/.test(mText)) totalOverLine = line
        else if (/\bunder\b/.test(mText)) totalUnderLine = line
      }
    }

    // BTTS / GG / NG
    if (mId === '29' || /\b(btts|gg\/?ng|both\s+teams\s+to\s+score)\b/.test(combined)) {
      if (oId === '74' || /\byes\b|\bgg\b(?!\/?ng)/.test(mText)) tags.add('btts_yes')
      else if (oId === '76' || /\bno\b|\bng\b/.test(mText)) tags.add('btts_no')
    }

    // Clean Sheet
    if (mId === '31' || (/\bclean\s+sheet\b/.test(combined) && (/\bhome\b/.test(combined) || (homeNorm && normalizeTeamPart(combined).includes(homeNorm))))) {
      if (!/\bno\b/.test(mText)) {
        tags.add('home_clean_sheet')
        awayZeroImplied = true
      } else {
        tags.add('away_scores')
      }
    }
    if (mId === '32' || (/\bclean\s+sheet\b/.test(combined) && (/\baway\b/.test(combined) || (awayNorm && normalizeTeamPart(combined).includes(awayNorm))))) {
      if (!/\bno\b/.test(mText)) {
        tags.add('away_clean_sheet')
        homeZeroImplied = true
      } else {
        tags.add('home_scores')
      }
    }

    // Win to Nil
    if (mId === '33' || (/\bwin\s+to\s+nil+/.test(combined) && (/\bhome\b/.test(combined) || (homeNorm && normalizeTeamPart(combined).includes(homeNorm))))) {
      if (!/\bno\b/.test(mText)) {
        tags.add('home_wtn')
        tags.add('home_win')
        awayZeroImplied = true
      }
    }
    if (mId === '34' || (/\bwin\s+to\s+nil+/.test(combined) && (/\baway\b/.test(combined) || (awayNorm && normalizeTeamPart(combined).includes(awayNorm))))) {
      if (!/\bno\b/.test(mText)) {
        tags.add('away_wtn')
        tags.add('away_win')
        homeZeroImplied = true
      }
    }
  }

  return {
    tags,
    totalOverLine,
    totalUnderLine,
    homeZeroImplied,
    awayZeroImplied,
    isHalf,
    isCornerOrCard,
  }
}

function checkPairContradiction(a, b) {
  const ca = classifyLegOutcome(a)
  const cb = classifyLegOutcome(b)

  const has = (cls, tag) => cls.tags.has(tag)

  // Opposing full-time match results / winners
  if ((has(ca, 'home_win') && has(cb, 'away_win')) || (has(ca, 'away_win') && has(cb, 'home_win'))) {
    return 'Opposing match winners (Home Win vs Away Win) on the same fixture.'
  }
  if ((has(ca, 'winner_home') && has(cb, 'winner_away')) || (has(ca, 'winner_away') && has(cb, 'winner_home'))) {
    return 'Opposing game winners (Home vs Away) on the same fixture.'
  }
  if ((has(ca, 'home_win') && has(cb, 'draw')) || (has(ca, 'draw') && has(cb, 'home_win'))) {
    return 'Home Win clashes with Draw on the same fixture.'
  }
  if ((has(ca, 'away_win') && has(cb, 'draw')) || (has(ca, 'draw') && has(cb, 'away_win'))) {
    return 'Away Win clashes with Draw on the same fixture.'
  }
  if ((has(ca, 'dc_1x') && has(cb, 'away_win')) || (has(ca, 'away_win') && has(cb, 'dc_1x'))) {
    return 'Double Chance 1X clashes with Away Win on the same fixture.'
  }
  if ((has(ca, 'dc_x2') && has(cb, 'home_win')) || (has(ca, 'home_win') && has(cb, 'dc_x2'))) {
    return 'Double Chance X2 clashes with Home Win on the same fixture.'
  }
  if ((has(ca, 'dc_12') && has(cb, 'draw')) || (has(ca, 'draw') && has(cb, 'dc_12'))) {
    return 'Double Chance 12 clashes with Draw on the same fixture.'
  }

  // Over / Under contradiction (e.g. Over 2.5 vs Under 2.5 or Over 2.5 vs Under 1.5)
  if (ca.totalOverLine !== null && cb.totalUnderLine !== null && ca.totalOverLine >= cb.totalUnderLine) {
    return `Over ${ca.totalOverLine} clashes with Under ${cb.totalUnderLine} on the same match.`
  }
  if (cb.totalOverLine !== null && ca.totalUnderLine !== null && cb.totalOverLine >= ca.totalUnderLine) {
    return `Over ${cb.totalOverLine} clashes with Under ${ca.totalUnderLine} on the same match.`
  }

  // BTTS Yes vs BTTS No / Clean Sheet / Win to Nil / Under 1.5
  if ((has(ca, 'btts_yes') && has(cb, 'btts_no')) || (has(ca, 'btts_no') && has(cb, 'btts_yes'))) {
    return 'BTTS Yes (GG) directly contradicts BTTS No (NG) on the same match.'
  }
  if (
    (has(ca, 'btts_yes') && (cb.homeZeroImplied || cb.awayZeroImplied || (cb.totalUnderLine !== null && cb.totalUnderLine <= 1.5))) ||
    (has(cb, 'btts_yes') && (ca.homeZeroImplied || ca.awayZeroImplied || (ca.totalUnderLine !== null && ca.totalUnderLine <= 1.5)))
  ) {
    return 'BTTS Yes (GG) clashes with Clean Sheet / Win to Nil / Under 1.5 on the same match.'
  }
  if ((has(ca, 'home_scores') && cb.homeZeroImplied) || (has(cb, 'home_scores') && ca.homeZeroImplied)) {
    return 'Home team to score clashes with Away Clean Sheet / Home Under 0.5 on the same match.'
  }
  if ((has(ca, 'away_scores') && cb.awayZeroImplied) || (has(cb, 'away_scores') && ca.awayZeroImplied)) {
    return 'Away team to score clashes with Home Clean Sheet / Away Under 0.5 on the same match.'
  }

  return null
}

/**
 * Detects duplicate-fixture selections and direct market contradictions inside a slip.
 * Uses both `eventId` AND normalized sorted team pairs so pasted/screenshot slips without eventId are caught.
 */
export function detectSlipMarketClashes(legs = []) {
  if (!Array.isArray(legs) || legs.length < 2) {
    return { hasClashes: false, clashes: [] }
  }

  const clashes = []
  for (let i = 0; i < legs.length; i++) {
    const keyA = getCanonicalFixtureKey(legs[i])
    if (!keyA) continue
    for (let j = i + 1; j < legs.length; j++) {
      const keyB = getCanonicalFixtureKey(legs[j])
      if (!keyB || keyA !== keyB) continue

      const matchLabel = String(
        legs[i]?.matchLabel ||
        legs[j]?.matchLabel ||
        `${legs[i]?.homeTeam || ''} vs ${legs[i]?.awayTeam || ''}`
      ).trim()
      const contradictionReason = checkPairContradiction(legs[i], legs[j])
      if (contradictionReason) {
        clashes.push({
          legIndices: [i, j],
          matchLabel,
          severity: 'contradiction',
          reason: contradictionReason,
        })
      } else {
        clashes.push({
          legIndices: [i, j],
          matchLabel,
          severity: 'duplicate_match',
          reason: `Same fixture (${matchLabel}) appears twice in the slip — correlated outcomes increase bust risk.`,
        })
      }
    }
  }

  return {
    hasClashes: clashes.length > 0,
    clashes,
  }
}

/**
 * Mathematical multi-leg survival efficiency: log(p) / log(odds).
 * At equal target odds, legs with a value closer to 0 (or positive for +EV)
 * produce strictly higher combined accumulator survival probability.
 */
export function computeLogSurvivalEfficiency(prob, odds) {
  const p = Number(prob)
  const o = Number(odds)
  if (!Number.isFinite(p) || !Number.isFinite(o) || p <= 0.01 || p >= 0.99 || o <= 1.02) {
    return null
  }
  return Number((Math.log(p) / Math.log(o)).toFixed(4))
}

/**
 * Flags high-variance trivia/longshot markets that should NOT appear in default ('ALL')
 * slips unless the user explicitly requested that market.
 */
export function isJunkOrTrapDefaultMarket(pick = {}) {
  const mId = String(pick?.marketId || '').trim()
  const mName = String(pick?.marketName || '').toLowerCase()
  const mText = String(pick?.market || pick?.selection || '').toLowerCase()
  const combined = `${mName} ${mText}`
  const sport = String(pick?.sport || 'football').toLowerCase()

  if (/\b(correct\s+score|exact\s+score|winning\s+margin|odd\/?even|multiscore|exact\s+goals|interval|1\s+min|minute\s+\d)\b/.test(combined)) {
    return true
  }
  if (['15', '45', '26', '27', '28', '13', '21', '22', '23'].includes(mId)) {
    return true
  }
  // Avoid straight 1X2 Draw picks in default mixed slips (very high variance)
  if ((mId === '1' || /\b1x2\b/.test(mName)) && sport === 'football' && (String(pick?.outcomeId || '') === '2' || /^draw\b|\bdraw\s*\(x\)/i.test(mText))) {
    return true
  }
  // Obscure OR-combos like "Home or Any Clean Sheet" / "Draw or GG"
  if (['860', '861', '862', '863', '864', '865'].includes(mId) || /\b(or\s+any\s+clean\s+sheet|draw\s+or\s+gg)\b/.test(combined)) {
    return true
  }
  // Low-confidence / unmodelled 1st-half BTTS in default football slips
  if (mId === '75' && sport === 'football' && pick?.probabilitySource !== 'model' && (Number(pick?.probability || 0) < 0.72)) {
    return true
  }
  return false
}

/**
 * Assesses whether a pick matches the discipline of the requested risk profile
 * ('safe' / punter slip, 'balanced', or 'booming') BEFORE slip assembly.
 */
export function assessPunterPickRisk(pick = {}, riskProfile = 'balanced') {
  const odds = Number(pick?.odds || 0)
  const sport = String(pick?.sport || 'football').toLowerCase()
  const isNonFootball = sport === 'basketball' || sport === 'ice_hockey'
  const prob = typeof pick?.probability === 'number' && Number.isFinite(pick.probability)
    ? pick.probability
    : typeof pick?.marketProbability === 'number' && Number.isFinite(pick.marketProbability)
      ? pick.marketProbability
      : odds > 1 ? 1 / odds : 0
  const edge = typeof pick?.edge === 'number' && Number.isFinite(pick.edge) ? pick.edge : null

  if (pick?.optaStats?.trapWarning) {
    return { allowed: false, reason: 'Trap warning flagged by match stats.' }
  }
  if (!Number.isFinite(odds) || odds <= 1.01) {
    return { allowed: false, reason: 'Invalid odds.' }
  }

  if (riskProfile === 'safe') {
    if (isNonFootball) {
      if (prob < 0.58) return { allowed: false, reason: 'Probability below safe multi-sport floor (58%).' }
      if (odds < 1.14 || odds > 1.68) return { allowed: false, reason: 'Odds outside safe multi-sport window (1.14–1.68).' }
      return { allowed: true, reason: null }
    }
    if (isJunkOrTrapDefaultMarket(pick)) return { allowed: false, reason: 'High-variance market excluded from punter/safe slip.' }
    if (prob < 0.66) return { allowed: false, reason: 'Probability below safe punter floor (66%).' }
    if (odds < 1.16 || odds > 1.58) return { allowed: false, reason: 'Odds outside safe punter window (1.16–1.58).' }
    if (edge !== null && edge < -0.015) return { allowed: false, reason: 'Negative model edge vs bookmaker price.' }
    return { allowed: true, reason: null }
  }

  if (riskProfile === 'booming') {
    if (isNonFootball) {
      if (prob < 0.36) return { allowed: false, reason: 'Probability below high-odds floor (36%).' }
      if (odds < 1.12 || odds > 3.40) return { allowed: false, reason: 'Odds outside high-odds window (1.12–3.40).' }
      return { allowed: true, reason: null }
    }
    if (isJunkOrTrapDefaultMarket(pick)) return { allowed: false, reason: 'Trivia/junk market excluded.' }
    if (prob < 0.48) return { allowed: false, reason: 'Probability below booming floor (48%).' }
    if (odds < 1.18 || odds > 2.65) return { allowed: false, reason: 'Odds outside booming window (1.18–2.65).' }
    return { allowed: true, reason: null }
  }

  // balanced
  if (isNonFootball) {
    if (prob < 0.48) return { allowed: false, reason: 'Probability below balanced multi-sport floor (48%).' }
    if (odds < 1.12 || odds > 2.15) return { allowed: false, reason: 'Odds outside balanced multi-sport window (1.12–2.15).' }
    return { allowed: true, reason: null }
  }
  if (isJunkOrTrapDefaultMarket(pick)) return { allowed: false, reason: 'High-variance market excluded from default balanced slip.' }
  if (prob < 0.56) return { allowed: false, reason: 'Probability below balanced floor (56%).' }
  if (odds < 1.18 || odds > 2.05) return { allowed: false, reason: 'Odds outside balanced window (1.18–2.05).' }
  if (edge !== null && edge < -0.015) return { allowed: false, reason: 'Negative model edge vs bookmaker price.' }
  return { allowed: true, reason: null }
}
