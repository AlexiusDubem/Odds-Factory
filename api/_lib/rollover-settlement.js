/**
 * Odds Factory — Live Rollover Match Settlement Verifier
 * Uses live ESPN Scoreboards (soccer/all + basketball) + SportyBet factsCenter/event
 * to accurately verify whether issued Day X Rollover legs WON, CUT, VOIDED, or remain PENDING.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

function normTeam(name = '') {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|cf|sc|ac|afc|fk|sk|bk|ik|nk|cd|ud|sd|rc|ca|sv|tsv|vfl|vfb|rb|club|deportivo|atletico|united|city)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function teamMatchScore(a = '', b = '') {
  const na = normTeam(a)
  const nb = normTeam(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.includes(nb) || nb.includes(na)) return 0.9
  const ta = new Set(na.split(' ').filter((w) => w.length >= 3))
  const tb = new Set(nb.split(' ').filter((w) => w.length >= 3))
  if (ta.size === 0 || tb.size === 0) return 0
  let overlap = 0
  for (const w of ta) if (tb.has(w)) overlap++
  return overlap / Math.max(ta.size, tb.size)
}

function toYYYYMMDD(d) {
  const dt = d instanceof Date ? d : new Date(d)
  if (Number.isNaN(dt.getTime())) return null
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const day = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

async function fetchJsonSafe(url, headers = {}, timeoutMs = 9500, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          ...headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) continue
      return await res.json()
    } catch {
      if (attempt === retries) return null
    }
  }
  return null
}

async function fetchSportyBetEventResult(eventId) {
  if (!eventId) return null
  const url = `https://www.sportybet.com/api/ng/factsCenter/event?eventId=${encodeURIComponent(eventId)}`
  const json = await fetchJsonSafe(url, {
    Origin: 'https://www.sportybet.com',
    Referer: 'https://www.sportybet.com/ng/',
  }, 6000)
  const ev = json?.data
  if (!ev) return null

  const statusNum = Number(ev.status) // 0=not started, 1=live, 2=ended, 3=postponed/cancelled, etc.
  const matchStatusStr = String(ev.matchStatus || '').toLowerCase()
  const isFinished =
    statusNum === 2 ||
    matchStatusStr.includes('ended') ||
    matchStatusStr.includes('full time') ||
    matchStatusStr === 'ft' ||
    matchStatusStr.includes('after ot') ||
    matchStatusStr.includes('aet')
  const isLive = statusNum === 1 || matchStatusStr.includes('half') || matchStatusStr.includes('live') || /^\d+'/.test(matchStatusStr)
  const isCancelled = statusNum >= 3 && (matchStatusStr.includes('postpon') || matchStatusStr.includes('cancel') || matchStatusStr.includes('abandon'))

  const scoreStr = String(ev.setScore || ev.gameScore?.[0] || '').trim()
  const m = scoreStr.match(/^(\d+)\s*[:\-]\s*(\d+)$/)
  if (!m) {
    return {
      source: 'SportyBet',
      homeTeam: ev.homeTeamName,
      awayTeam: ev.awayTeamName,
      isFinished,
      isLive,
      isCancelled,
      detail: ev.matchStatus || (isFinished ? 'FT' : isLive ? 'Live' : 'Scheduled'),
      homeScore: null,
      awayScore: null,
      timeline: null,
      cornersTotal: null,
    }
  }

  return {
    source: 'SportyBet',
    homeTeam: ev.homeTeamName,
    awayTeam: ev.awayTeamName,
    isFinished,
    isLive,
    isCancelled,
    detail: ev.matchStatus || (isFinished ? 'FT' : `${m[1]}-${m[2]} Live`),
    homeScore: parseInt(m[1], 10),
    awayScore: parseInt(m[2], 10),
    timeline: null,
    cornersTotal: null,
  }
}

async function fetchEspnBoard(sportPath, dateStr) {
  const q = dateStr ? `?dates=${dateStr}` : ''
  const json = await fetchJsonSafe(`https://site.api.espn.com/apis/site/v2/sports/${sportPath}/scoreboard${q}`)
  const events = json?.events || []
  return events.map((ev) => {
    const comp = ev.competitions?.[0] || {}
    const home = (comp.competitors || []).find((c) => c.homeAway === 'home') || comp.competitors?.[0]
    const away = (comp.competitors || []).find((c) => c.homeAway === 'away') || comp.competitors?.[1]
    const state = String(ev.status?.type?.state || '').toLowerCase()
    const completed = Boolean(ev.status?.type?.completed) || state === 'post'
    const isLive = state === 'in'
    const isCancelled = state === 'post' && /postpon|cancel/i.test(String(ev.status?.type?.description || ''))
    const homeScore = home?.score != null && home.score !== '' ? parseInt(home.score, 10) : null
    const awayScore = away?.score != null && away.score !== '' ? parseInt(away.score, 10) : null

    // Parse goal timeline + corners if available on ESPN soccer
    const homeTeamId = String(home?.team?.id || '')
    const awayTeamId = String(away?.team?.id || '')
    const details = Array.isArray(comp.details) ? comp.details : []
    let timeline = null
    if (details.length > 0 && homeTeamId && awayTeamId) {
      let rh = 0
      let ra = 0
      let maxHomeLead = 0
      let maxAwayLead = 0
      let htHome = 0
      let htAway = 0
      const sorted = [...details]
        .filter((d) => d.scoringPlay)
        .sort((a, b) => (parseInt(a.clock?.displayValue || '0', 10) || 0) - (parseInt(b.clock?.displayValue || '0', 10) || 0))
      for (const d of sorted) {
        const min = parseInt(d.clock?.displayValue || '0', 10) || 0
        const tid = String(d.team?.id || '')
        if (tid === homeTeamId) rh++
        else if (tid === awayTeamId) ra++
        if (min <= 45) {
          htHome = rh
          htAway = ra
        }
        if (rh - ra > maxHomeLead) maxHomeLead = rh - ra
        if (ra - rh > maxAwayLead) maxAwayLead = ra - rh
      }
      timeline = { maxHomeLead, maxAwayLead, htHome, htAway }
    }

    const extractCorners = (compSide) => {
      const stats = Array.isArray(compSide?.statistics) ? compSide.statistics : []
      const cStat = stats.find((s) => /corner/i.test(String(s.name || s.abbreviation || '')))
      return cStat ? parseFloat(cStat.displayValue) : null
    }
    const hc = extractCorners(home)
    const ac = extractCorners(away)

    return {
      source: 'ESPN',
      homeTeam: home?.team?.displayName || '',
      awayTeam: away?.team?.displayName || '',
      isFinished: completed,
      isLive,
      isCancelled,
      detail: ev.status?.type?.shortDetail || (completed ? 'FT' : isLive ? 'Live' : 'Scheduled'),
      homeScore: Number.isNaN(homeScore) ? null : homeScore,
      awayScore: Number.isNaN(awayScore) ? null : awayScore,
      timeline,
      cornersTotal: hc != null && ac != null && !Number.isNaN(hc + ac) ? hc + ac : null,
      homeCorners: hc,
      awayCorners: ac,
    }
  })
}

export function evaluateLegAgainstResult(leg, matchRes) {
  const mText = `${leg.market || ''} | ${leg.marketName || ''}`.toLowerCase()
  const marketOnly = String(leg.market || '').toLowerCase()
  const mNameOnly = String(leg.marketName || '').toLowerCase()
  const home = String(leg.homeTeam || matchRes.homeTeam || 'Home')
  const away = String(leg.awayTeam || matchRes.awayTeam || 'Away')

  if (matchRes.isCancelled) {
    return { status: 'void', reason: `${home} vs ${away} was postponed/cancelled — leg treated as Void (1.00x).` }
  }

  const h = matchRes.homeScore
  const a = matchRes.awayScore
  const hasScore = h != null && a != null

  // Early-settlement winners while match is still live: e.g. Over 1.5 already hit 2 goals, GG already hit, 1UP led!
  if (!matchRes.isFinished) {
    if (hasScore && (mText.includes('over 0.5') || mText.includes('over 1.5') || mText.includes('over 2.5') || mText.includes('over 3.5'))) {
      const lineMatch = marketOnly.match(/over\s*(\d+(?:\.\d+)?)/)
      const isTeamSpecific = mText.includes(home.toLowerCase()) || mText.includes(away.toLowerCase()) || mNameOnly.includes('team')
      if (lineMatch && !isTeamSpecific) {
        const line = parseFloat(lineMatch[1])
        if (h + a > line) {
          return { status: 'won', reason: `Already ${h}-${a} (${matchRes.detail}) — Over ${line} cleared!` }
        }
      }
    }
    if (hasScore && (mText.includes('btts') || mText.includes('gg')) && (marketOnly.includes('yes') || marketOnly === 'gg') && h >= 1 && a >= 1) {
      return { status: 'won', reason: `Both teams scored (${h}-${a} ${matchRes.detail}) — GG settled!` }
    }
    return {
      status: 'pending',
      reason: matchRes.isLive && hasScore ? `In progress: ${home} ${h}-${a} ${away} (${matchRes.detail})` : `Upcoming (${matchRes.detail || 'Scheduled'})`,
    }
  }

  if (!hasScore) {
    return { status: 'pending', reason: `Match status: ${matchRes.detail || 'Awaiting final official box score'}` }
  }

  const total = h + a
  const homeNorm = normTeam(home)
  const awayNorm = normTeam(away)
  const mNorm = normTeam(marketOnly)

  const mentionsHome = marketOnly.includes('home') || (homeNorm && mNorm.includes(homeNorm)) || /\(1\)/.test(marketOnly)
  const mentionsAway = marketOnly.includes('away') || (awayNorm && mNorm.includes(awayNorm)) || /\(2\)/.test(marketOnly)

  // 1) 1UP / 2UP Early Payout
  if (mText.includes('1up') || mText.includes('2up') || mText.includes('leads by')) {
    const reqLead = mText.includes('2up') || mText.includes('2+') ? 2 : 1
    // Full-time win naturally satisfied the required lead unless 2UP needed 2 goals
    if (reqLead === 1 && mentionsHome && h > a) {
      return { status: 'won', reason: `${home} won ${h}-${a} FT — 1UP settled Green!` }
    }
    if (reqLead === 1 && mentionsAway && a > h) {
      return { status: 'won', reason: `${away} won ${h}-${a} FT — 1UP settled Green!` }
    }
    if (reqLead === 2 && mentionsHome && h - a >= 2) {
      return { status: 'won', reason: `${home} won ${h}-${a} FT (2+ goal margin) — 2UP settled Green!` }
    }
    if (reqLead === 2 && mentionsAway && a - h >= 2) {
      return { status: 'won', reason: `${away} won ${h}-${a} FT (2+ goal margin) — 2UP settled Green!` }
    }
    // Check ESPN scoring timeline for in-play leads
    if (matchRes.timeline) {
      if (mentionsHome) {
        const hit = matchRes.timeline.maxHomeLead >= reqLead
        return hit
          ? { status: 'won', reason: `${home} held a ${reqLead}+ goal lead in-play (FT ${h}-${a}) — Early Payout Green!` }
          : { status: 'lost', reason: `${home} never led by ${reqLead}+ goals (FT ${h}-${a}).` }
      }
      if (mentionsAway) {
        const hit = matchRes.timeline.maxAwayLead >= reqLead
        return hit
          ? { status: 'won', reason: `${away} held a ${reqLead}+ goal lead in-play (FT ${h}-${a}) — Early Payout Green!` }
          : { status: 'lost', reason: `${away} never led by ${reqLead}+ goals (FT ${h}-${a}).` }
      }
    }
    // DC 1UP (1X or X2)
    if (marketOnly.includes('home or draw') || marketOnly.includes('1x')) {
      if (h >= a) return { status: 'won', reason: `FT ${h}-${a} covered Home or Draw 1UP.` }
    }
    if (marketOnly.includes('draw or away') || marketOnly.includes('x2')) {
      if (a >= h) return { status: 'won', reason: `FT ${h}-${a} covered Draw or Away 1UP.` }
    }
    return {
      status: 'pending',
      reason: `FT ${h}-${a} — confirm in SportyBet whether your team briefly led by ${reqLead}+ goal(s) in-play.`,
    }
  }

  // 2) Corners
  if (mText.includes('corner')) {
    const lineMatch = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lineMatch && matchRes.cornersTotal != null) {
      const dir = lineMatch[1]
      const line = parseFloat(lineMatch[2])
      let actual = matchRes.cornersTotal
      if (mentionsHome && matchRes.homeCorners != null && !mentionsAway) actual = matchRes.homeCorners
      else if (mentionsAway && matchRes.awayCorners != null && !mentionsHome) actual = matchRes.awayCorners
      const won = dir === 'over' ? actual > line : actual < line
      return won
        ? { status: 'won', reason: `${actual} corners recorded (FT ${h}-${a}) — cleared ${lineMatch[0]}!` }
        : { status: 'lost', reason: `Only ${actual} corners recorded (FT ${h}-${a}) — missed ${lineMatch[0]}.` }
    }
    return { status: 'pending', reason: `FT ${h}-${a} — official corner count unavailable on summary feed; confirm in SportyBet.` }
  }

  // 3) Double Chance
  if (mText.includes('double chance') || /\b(1x|x2|12)\b/.test(marketOnly) || marketOnly.includes('or draw') || marketOnly.includes('home or away')) {
    if (marketOnly.includes('home or draw') || marketOnly.includes('draw or home') || /\b1x\b/.test(marketOnly)) {
      return h >= a
        ? { status: 'won', reason: `${home} ${h}-${a} ${away} FT — Home or Draw (1X) Green!` }
        : { status: 'lost', reason: `${home} lost ${h}-${a} to ${away} FT — 1X missed.` }
    }
    if (marketOnly.includes('draw or away') || marketOnly.includes('away or draw') || /\bx2\b/.test(marketOnly)) {
      return a >= h
        ? { status: 'won', reason: `${home} ${h}-${a} ${away} FT — Draw or Away (X2) Green!` }
        : { status: 'lost', reason: `${away} lost ${h}-${a} to ${home} FT — X2 missed.` }
    }
    if (marketOnly.includes('home or away') || /\b12\b/.test(marketOnly)) {
      return h !== a
        ? { status: 'won', reason: `${home} ${h}-${a} ${away} FT — decisive winner settled 12 Green!` }
        : { status: 'lost', reason: `${home} vs ${away} finished ${h}-${a} draw — 12 missed.` }
    }
  }

  // 4) Draw No Bet
  if (mText.includes('draw no bet') || mText.includes('dnb')) {
    if (h === a) return { status: 'void', reason: `${home} ${h}-${a} ${away} Draw — DNB refunded (Void 1.00x).` }
    if (mentionsHome) {
      return h > a
        ? { status: 'won', reason: `${home} won ${h}-${a} FT — DNB Green!` }
        : { status: 'lost', reason: `${home} lost ${h}-${a} FT — DNB missed.` }
    }
    if (mentionsAway) {
      return a > h
        ? { status: 'won', reason: `${away} won ${h}-${a} FT — DNB Green!` }
        : { status: 'lost', reason: `${away} lost ${h}-${a} FT — DNB missed.` }
    }
  }

  // 5) BTTS / GG / NG
  if ((mText.includes('btts') || mText.includes('gg') || mText.includes('both teams')) && !mText.includes('&') && !mText.includes('or')) {
    const bothScored = h >= 1 && a >= 1
    if (marketOnly.includes('no') || marketOnly.includes('ng')) {
      return !bothScored
        ? { status: 'won', reason: `FT ${h}-${a} — No Goal (NG) Green!` }
        : { status: 'lost', reason: `Both teams scored (${h}-${a} FT) — NG missed.` }
    }
    return bothScored
      ? { status: 'won', reason: `FT ${h}-${a} — Both Teams Scored (GG) Green!` }
      : { status: 'lost', reason: `FT ${h}-${a} — at least one side failed to score (GG missed).` }
  }

  // 6) Team Goals Over/Under
  if ((mentionsHome || mentionsAway) && (marketOnly.includes('over') || marketOnly.includes('under')) && !mentionsAway !== !mentionsHome) {
    const lm = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lm) {
      const dir = lm[1]
      const line = parseFloat(lm[2])
      const teamGoals = mentionsHome ? h : a
      const teamLabel = mentionsHome ? home : away
      const won = dir === 'over' ? teamGoals > line : teamGoals < line
      return won
        ? { status: 'won', reason: `${teamLabel} scored ${teamGoals} (${h}-${a} FT) — ${lm[0]} Green!` }
        : { status: 'lost', reason: `${teamLabel} scored ${teamGoals} (${h}-${a} FT) — missed ${lm[0]}.` }
    }
  }

  // 7) Asian Total / Match Over/Under (Football + Basketball Totals)
  if (marketOnly.includes('over') || marketOnly.includes('under')) {
    const lm = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lm && !mText.includes('1h') && !mText.includes('1st half')) {
      const dir = lm[1]
      const line = parseFloat(lm[2])
      if (Number.isInteger(line) && total === line) {
        return { status: 'void', reason: `Total ${total} matched exact line ${line} (${h}-${a} FT) — Void/Refund (1.00x).` }
      }
      const won = dir === 'over' ? total > line : total < line
      return won
        ? { status: 'won', reason: `Total ${total} (${h}-${a} FT) cleared ${lm[0]} Green!` }
        : { status: 'lost', reason: `Total ${total} (${h}-${a} FT) missed ${lm[0]}.` }
    }
  }

  // 8) Multigoals e.g. "Multigoals 1-3"
  if (mText.includes('multigoal')) {
    const mg = marketOnly.match(/(\d+)\s*[-–]\s*(\d+)/)
    if (mg) {
      const lo = parseInt(mg[1], 10)
      const hi = parseInt(mg[2], 10)
      return total >= lo && total <= hi
        ? { status: 'won', reason: `FT ${h}-${a} (${total} goals) landed in ${lo}-${hi} range — Green!` }
        : { status: 'lost', reason: `FT ${h}-${a} (${total} goals) outside ${lo}-${hi} range.` }
    }
  }

  // 9) Straight Win / 1X2 / Basketball Moneyline
  if (
    mText.includes('1x2') ||
    mText.includes('straight win') ||
    mText.includes('winner') ||
    mText.includes('moneyline')
  ) {
    if (marketOnly.includes('draw') || marketOnly === 'x') {
      return h === a ? { status: 'won', reason: `Draw ${h}-${a} FT — Green!` } : { status: 'lost', reason: `FT ${h}-${a} — Draw missed.` }
    }
    if (mentionsHome) {
      return h > a
        ? { status: 'won', reason: `${home} won ${h}-${a} FT — Green!` }
        : { status: 'lost', reason: `${home} ${h}-${a} ${away} FT — Home Win missed.` }
    }
    if (mentionsAway) {
      return a > h
        ? { status: 'won', reason: `${away} won ${h}-${a} FT — Green!` }
        : { status: 'lost', reason: `${home} ${h}-${a} ${away} FT — Away Win missed.` }
    }
  }

  return {
    status: 'pending',
    reason: `Match finished ${home} ${h}-${a} ${away} (${matchRes.detail}) — confirm specialized market (${leg.market}) settlement.`,
  }
}

export async function verifyRolloverLegsResults(legs = [], issuedDate = null) {
  if (!Array.isArray(legs) || legs.length === 0) {
    return {
      overallStatus: 'IN_PROGRESS',
      results: [],
      wonCount: 0,
      lostCount: 0,
      voidCount: 0,
      pendingCount: 0,
    }
  }

  const now = new Date()
  const yest = new Date(now.getTime() - 24 * 3600 * 1000)
  const dateSet = new Set([toYYYYMMDD(now), toYYYYMMDD(yest)].filter(Boolean))
  if (issuedDate) {
    const d0 = toYYYYMMDD(issuedDate)
    const d1 = toYYYYMMDD(new Date(new Date(issuedDate).getTime() + 24 * 3600 * 1000))
    if (d0) dateSet.add(d0)
    if (d1) dateSet.add(d1)
  }
  const dates = [...dateSet]

  const hasFootball = legs.some((l) => (l.sport || 'football') === 'football')
  const hasBasket = legs.some((l) => l.sport === 'basketball')

  const [soccerBoards, basketBoards, sbResults] = await Promise.all([
    hasFootball
      ? Promise.all(dates.map((d) => fetchEspnBoard('soccer/all', d))).then((a) => a.flat())
      : Promise.resolve([]),
    hasBasket
      ? Promise.all(
          dates.flatMap((d) => [
            fetchEspnBoard('basketball/nba', d),
            fetchEspnBoard('basketball/mens-college-basketball', d),
          ])
        ).then((a) => a.flat())
      : Promise.resolve([]),
    Promise.all(legs.map((l) => fetchSportyBetEventResult(l.eventId))),
  ])

  const results = legs.map((leg, i) => {
    const sb = sbResults[i]
    const pool = leg.sport === 'basketball' ? basketBoards : soccerBoards

    let bestEspn = null
    let bestScore = 0
    for (const ev of pool) {
      const hs = teamMatchScore(leg.homeTeam || '', ev.homeTeam)
      const as = teamMatchScore(leg.awayTeam || '', ev.awayTeam)
      const combined = (hs + as) / 2
      if (hs >= 0.5 && as >= 0.5 && combined > bestScore) {
        bestScore = combined
        bestEspn = ev
      }
    }

    // Merge SportyBet & ESPN records cleanly (prefer finished + timeline/corners)
    let resolved = bestEspn || sb
    if (sb && bestEspn) {
      resolved = {
        ...bestEspn,
        isFinished: bestEspn.isFinished || sb.isFinished,
        isLive: bestEspn.isLive || sb.isLive,
        isCancelled: bestEspn.isCancelled || sb.isCancelled,
        homeScore: bestEspn.homeScore != null ? bestEspn.homeScore : sb.homeScore,
        awayScore: bestEspn.awayScore != null ? bestEspn.awayScore : sb.awayScore,
        detail: bestEspn.detail || sb.detail,
      }
    }

    if (!resolved) {
      return {
        legId: leg.id,
        eventId: leg.eventId,
        matchLabel: leg.matchLabel,
        market: leg.market,
        odds: leg.odds,
        status: 'pending',
        scoreText: 'Pending',
        reason: 'Live result feed not settled yet for this fixture.',
      }
    }

    const evalRes = evaluateLegAgainstResult(leg, resolved)
    const scoreText =
      resolved.homeScore != null && resolved.awayScore != null
        ? `${resolved.homeScore}-${resolved.awayScore} (${resolved.detail})`
        : resolved.detail || 'Scheduled'

    return {
      legId: leg.id,
      eventId: leg.eventId,
      matchLabel: leg.matchLabel,
      market: leg.market,
      odds: leg.odds,
      status: evalRes.status,
      scoreText,
      reason: evalRes.reason,
    }
  })

  const wonCount = results.filter((r) => r.status === 'won').length
  const lostCount = results.filter((r) => r.status === 'lost').length
  const voidCount = results.filter((r) => r.status === 'void').length
  const pendingCount = results.filter((r) => r.status === 'pending').length

  let overallStatus = 'IN_PROGRESS'
  if (lostCount > 0) overallStatus = 'CUT'
  else if (pendingCount === 0 && wonCount + voidCount === results.length && wonCount > 0) overallStatus = 'WON'

  const effectiveOdds = Number(
    results
      .reduce((acc, r) => acc * (r.status === 'void' ? 1.0 : Number(r.odds) || 1), 1)
      .toFixed(2)
  )

  return {
    overallStatus,
    effectiveOdds,
    wonCount,
    lostCount,
    voidCount,
    pendingCount,
    results,
  }
}
