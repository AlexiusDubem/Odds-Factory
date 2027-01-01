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
  let json = null
  let sourceName = 'SportyBet'
  for (const [origin, label] of [
    ['https://www.sportybet.com', 'SportyBet'],
    ['https://www.football.com', 'Football.com'],
  ]) {
    const url = `${origin}/api/ng/factsCenter/event?eventId=${encodeURIComponent(eventId)}`
    const cand = await fetchJsonSafe(url, { Origin: origin, Referer: `${origin}/ng/` }, 6000)
    if (cand?.data) {
      json = cand
      sourceName = label
      break
    }
  }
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
      source: sourceName,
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
    source: sourceName,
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

    // Parse goal timeline (including sequence for Goals-in-a-Row, Never Down & EarlyGoals) + cards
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
      let curStreakSide = null
      let curStreakLen = 0
      let maxHomeStreak = 0
      let maxAwayStreak = 0
      const goalEvents = []
      const sorted = [...details]
        .filter((d) => d.scoringPlay)
        .sort((a, b) => (parseInt(a.clock?.displayValue || '0', 10) || 0) - (parseInt(b.clock?.displayValue || '0', 10) || 0))
      for (const d of sorted) {
        const min = parseInt(d.clock?.displayValue || '0', 10) || 0
        const tid = String(d.team?.id || '')
        let side = null
        if (tid === homeTeamId) {
          rh++
          side = 'home'
        } else if (tid === awayTeamId) {
          ra++
          side = 'away'
        }
        if (side) {
          goalEvents.push({ min, side })
          if (side === curStreakSide) {
            curStreakLen++
          } else {
            curStreakSide = side
            curStreakLen = 1
          }
          if (side === 'home' && curStreakLen > maxHomeStreak) maxHomeStreak = curStreakLen
          if (side === 'away' && curStreakLen > maxAwayStreak) maxAwayStreak = curStreakLen
        }
        if (min <= 45) {
          htHome = rh
          htAway = ra
        }
        if (rh - ra > maxHomeLead) maxHomeLead = rh - ra
        if (ra - rh > maxAwayLead) maxAwayLead = ra - rh
      }
      timeline = {
        maxHomeLead,
        maxAwayLead,
        htHome,
        htAway,
        goalEvents,
        maxHomeStreak,
        maxAwayStreak,
        maxAnyStreak: Math.max(maxHomeStreak, maxAwayStreak),
      }
    }

    const extractStat = (compSide, re) => {
      const stats = Array.isArray(compSide?.statistics) ? compSide.statistics : []
      const stat = stats.find((s) => re.test(String(s.name || s.abbreviation || '')))
      if (!stat) return null
      const val = parseFloat(stat.displayValue)
      return Number.isFinite(val) ? val : null
    }
    const hc = extractStat(home, /corner/i)
    const ac = extractStat(away, /corner/i)
    const hShots = extractStat(home, /^totalshots$|^shots$|shotsTotal/i)
    const aShots = extractStat(away, /^totalshots$|^shots$|shotsTotal/i)
    const hSot = extractStat(home, /shotsontarget|ontarget/i)
    const aSot = extractStat(away, /shotsontarget|ontarget/i)

    // Cards & red cards from ESPN details (yellow = 1 card / 10 pts, red = 2 cards / 25 pts) or team statistics
    let hCards = extractStat(home, /yellowcards|cards/i)
    let aCards = extractStat(away, /yellowcards|cards/i)
    let hRedCards = extractStat(home, /redcards/i)
    let aRedCards = extractStat(away, /redcards/i)
    if (details.length > 0 && homeTeamId && awayTeamId) {
      let hcEvt = 0
      let acEvt = 0
      let hRedEvt = 0
      let aRedEvt = 0
      let sawCardFlag = false
      for (const d of details) {
        if (d.yellowCard || d.redCard) {
          sawCardFlag = true
          const tid = String(d.team?.id || '')
          const cardWeight = d.redCard ? 2 : 1
          if (tid === homeTeamId) {
            hcEvt += cardWeight
            if (d.redCard) hRedEvt++
          } else if (tid === awayTeamId) {
            acEvt += cardWeight
            if (d.redCard) aRedEvt++
          }
        }
      }
      if (sawCardFlag) {
        if (hCards == null) hCards = hcEvt
        if (aCards == null) aCards = acEvt
        if (hRedCards == null) hRedCards = hRedEvt
        if (aRedCards == null) aRedCards = aRedEvt
      }
    }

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
      htHomeScore: timeline ? timeline.htHome : null,
      htAwayScore: timeline ? timeline.htAway : null,
      timeline,
      cornersTotal: hc != null && ac != null && !Number.isNaN(hc + ac) ? hc + ac : null,
      homeCorners: hc,
      awayCorners: ac,
      cardsTotal: hCards != null && aCards != null && !Number.isNaN(hCards + aCards) ? hCards + aCards : null,
      homeCards: hCards,
      awayCards: aCards,
      homeRedCards: hRedCards,
      awayRedCards: aRedCards,
      shotsTotal: hShots != null && aShots != null && !Number.isNaN(hShots + aShots) ? hShots + aShots : null,
      homeShots: hShots,
      awayShots: aShots,
      sotTotal: hSot != null && aSot != null && !Number.isNaN(hSot + aSot) ? hSot + aSot : null,
      homeSot: hSot,
      awaySot: aSot,
    }
  })
}

function isQuarterLine(line) {
  const frac = Math.abs(line % 1)
  return Math.abs(frac - 0.25) < 0.01 || Math.abs(frac - 0.75) < 0.01
}

function combineHalfStatuses(r1, r2) {
  if (r1 === 'won' && r2 === 'won') return 'won'
  if (r1 === 'lost' && r2 === 'lost') return 'lost'
  if ((r1 === 'won' && r2 === 'void') || (r1 === 'void' && r2 === 'won')) return 'half_won'
  if ((r1 === 'lost' && r2 === 'void') || (r1 === 'void' && r2 === 'lost')) return 'half_lost'
  return 'void'
}

export function settleOverUnderLine(actual, line, dir) {
  const gradeSingle = (l) => {
    if (Math.abs(actual - l) < 1e-9) return 'void'
    return dir === 'over' ? (actual > l ? 'won' : 'lost') : (actual < l ? 'won' : 'lost')
  }
  if (isQuarterLine(line)) {
    return combineHalfStatuses(gradeSingle(line - 0.25), gradeSingle(line + 0.25))
  }
  return gradeSingle(line)
}

export function settleAsianHandicap(margin, line) {
  const gradeSingle = (l) => {
    const diff = margin + l
    if (Math.abs(diff) < 1e-9) return 'void'
    return diff > 0 ? 'won' : 'lost'
  }
  if (isQuarterLine(line)) {
    return combineHalfStatuses(gradeSingle(line - 0.25), gradeSingle(line + 0.25))
  }
  return gradeSingle(line)
}

export function getLegEffectiveOddsMultiplier(status, odds) {
  const o = Number(odds) > 0 ? Number(odds) : 1
  if (status === 'won') return o
  if (status === 'void' || status === 'draw_refund' || status === 'postponed') return 1.0
  if (status === 'half_won') return (o + 1) / 2
  if (status === 'half_lost') return 0.5
  if (status === 'lost') return 0
  return o
}

function formatLineSettlementReason(label, actual, dir, line, status, scoreStr) {
  const pickTxt = `${dir} ${line}`
  if (status === 'won') return `${label} ${actual} (${scoreStr}) cleared ${pickTxt} — Won.`
  if (status === 'half_won') return `${label} ${actual} (${scoreStr}) split-settled ${pickTxt} — Half-Win (half won, half refunded).`
  if (status === 'half_lost') return `${label} ${actual} (${scoreStr}) split-settled ${pickTxt} — Half-Loss (half refunded, half lost).`
  if (status === 'void') return `${label} ${actual} matched exact line ${line} (${scoreStr}) — Void/Refund (1.00x).`
  return `${label} ${actual} (${scoreStr}) missed ${pickTxt}.`
}

function resolveHalfScores(matchRes) {
  const htH = matchRes.htHomeScore ?? matchRes.timeline?.htHome ?? null
  const htA = matchRes.htAwayScore ?? matchRes.timeline?.htAway ?? null
  if (htH == null || htA == null) return null
  const shH = matchRes.homeScore != null ? matchRes.homeScore - htH : null
  const shA = matchRes.awayScore != null ? matchRes.awayScore - htA : null
  return { htH, htA, shH, shA }
}

export function evaluateLegAgainstResult(leg, matchRes) {
  const mText = `${leg.market || ''} | ${leg.marketName || ''}`.toLowerCase()
  const marketOnly = String(leg.market || '').toLowerCase()
  const mNameOnly = String(leg.marketName || '').toLowerCase()
  const mId = String(leg.marketId || leg.rawSelection?.marketId || '').trim()
  const spec = String(leg.specifier || leg.rawSelection?.specifier || '').toLowerCase()
  const home = String(leg.homeTeam || matchRes.homeTeam || 'Home')
  const away = String(leg.awayTeam || matchRes.awayTeam || 'Away')

  if (matchRes.isCancelled || matchRes.isPostponed) {
    return { status: 'void', reason: `${home} vs ${away} was postponed/cancelled — leg treated as Void (1.00x).` }
  }

  const h = matchRes.homeScore
  const a = matchRes.awayScore
  const hasScore = h != null && a != null

  // Early-settlement winners while match is still live: e.g. Over 1.5 already hit 2 goals, GG already hit
  if (!matchRes.isFinished) {
    const isHalfMkt = /\b(1st half|first half|2nd half|second half|1h|2h)\b/.test(mText) || ['60', '63', '68', '69', '70', '75', '83', '85', '90', '91', '92'].includes(mId)
    if (hasScore && !isHalfMkt && !mText.includes('corner') && !mText.includes('card') && !mText.includes('shot') && !mText.includes('&') && (mText.includes('over 0.5') || mText.includes('over 1.5') || mText.includes('over 2.5') || mText.includes('over 3.5'))) {
      const lineMatch = marketOnly.match(/over\s*(\d+(?:\.\d+)?)/)
      const isTeamSpecific = mText.includes(home.toLowerCase()) || mText.includes(away.toLowerCase()) || mNameOnly.includes('team')
      if (lineMatch && !isTeamSpecific) {
        const line = parseFloat(lineMatch[1])
        if (h + a > line) {
          return { status: 'won', reason: `Already ${h}-${a} (${matchRes.detail}) — Over ${line} cleared!` }
        }
      }
    }
    if (hasScore && !isHalfMkt && !mText.includes('&') && !mText.includes('card') && (mText.includes('btts') || mText.includes('gg')) && (marketOnly.includes('yes') || marketOnly === 'gg') && h >= 1 && a >= 1) {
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
  const scoreStr = `FT ${h}-${a}`
  const homeNorm = normTeam(home)
  const awayNorm = normTeam(away)
  const mNorm = normTeam(marketOnly)

  const mentionsHome = marketOnly.includes('home') || (homeNorm && mNorm.includes(homeNorm)) || /\(1\)/.test(marketOnly)
  const mentionsAway = marketOnly.includes('away') || (awayNorm && mNorm.includes(awayNorm)) || /\(2\)/.test(marketOnly)
  const halfScores = resolveHalfScores(matchRes)

  // 1) Combos (1X2 & O/U, 1X2 & GG, GG & O/U, DC & O/U, DC & GG, Home/Draw/Away or O/U 2.5 / GG / Any Clean Sheet, GG or O2.5, Win to Nil, Clean Sheet, Win Either Half, Score Both Halves, 1H or FT Result)
  const isCombo =
    ['31', '32', '33', '34', '35', '36', '37', '50', '51', '56', '57', '58', '78', '79', '540', '541', '542', '543', '544', '545', '546', '547', '854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '1179', '800833'].includes(mId) ||
    mText.includes('&') ||
    mText.includes('win to nil') ||
    mText.includes('clean sheet') ||
    mText.includes('win either half') ||
    mText.includes('win both halves') ||
    mText.includes('score in both halves') ||
    mText.includes('score both halves') ||
    /\bboth halves\s+(over|under)\s*\d/i.test(mText) ||
    /\b(home|draw|away|gg|btts)\b.*\bor\b.*\b(over|under|gg|btts|clean sheet)/i.test(mText)

  if (isCombo) {
    // 1.0) No Draw & BTTS (Market 900041) — must run before generic "&" draw substring check
    if (mId === '900041' || (mText.includes('no draw') && (mText.includes('btts') || mText.includes('gg')))) {
      const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly.replace('no draw', '')) && !/\byes\b/.test(marketOnly)
      const hit = h !== a && h >= 1 && a >= 1
      const won = wantsNo ? !hit : hit
      return won
        ? { status: 'won', reason: `${scoreStr} — No Draw & BTTS settled Won.` }
        : { status: 'lost', reason: `${scoreStr} — No Draw & BTTS missed.` }
    }

    // 1a) OR-Combos: 854..865 (Home/Draw/Away or Over/Under 2.5 / GG / Any Clean Sheet) & 800833 (GG or Over 2.5)
    const isOrComboId = ['854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833'].includes(mId)
    const isOrComboText = /\b(home|draw|away|gg|btts)\b.*\bor\b.*\b(over|under|gg|btts|clean sheet)/i.test(mText)
    if (isOrComboId || isOrComboText) {
      const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const isGG = h >= 1 && a >= 1
      const isAnyCS = h === 0 || a === 0
      const isO25 = total >= 3
      const isU25 = total <= 2
      let conditionMet = null

      if (mId === '854') conditionMet = h > a || isO25
      else if (mId === '855') conditionMet = h > a || isU25
      else if (mId === '856') conditionMet = h === a || isO25
      else if (mId === '857') conditionMet = h === a || isU25
      else if (mId === '858') conditionMet = a > h || isO25
      else if (mId === '859') conditionMet = a > h || isU25
      else if (mId === '860') conditionMet = h > a || isGG
      else if (mId === '861') conditionMet = h === a || isGG
      else if (mId === '862') conditionMet = a > h || isGG
      else if (mId === '863') conditionMet = h > a || isAnyCS
      else if (mId === '864') conditionMet = h === a || isAnyCS
      else if (mId === '865') conditionMet = a > h || isAnyCS
      else if (mId === '800833' || /\b(gg|btts)\s+or\s+over\s*2\.5\b/i.test(mText)) conditionMet = isGG || isO25
      else {
        const part1 = /\bdraw\s+or\b/i.test(mText)
          ? h === a
          : (mentionsAway && !mentionsHome)
            ? a > h
            : h > a
        const part2 = mText.includes('clean sheet')
          ? isAnyCS
          : (mText.includes('gg') || mText.includes('btts'))
            ? isGG
            : mText.includes('under')
              ? isU25
              : isO25
        conditionMet = part1 || part2
      }

      const won = wantsNo ? !conditionMet : conditionMet
      return won
        ? { status: 'won', reason: `${scoreStr} — OR Combo cleared Won.` }
        : { status: 'lost', reason: `${scoreStr} — OR Combo missed.` }
    }

    // 1b) 1st Half Result or Match Result (Market 1179)
    if (mId === '1179' || mText.includes('1st half result or match result')) {
      if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle 1H or FT Result.` }
      const { htH, htA } = halfScores
      if (marketOnly.includes('draw') || marketOnly === 'x') {
        const won = htH === htA || h === a
        return won
          ? { status: 'won', reason: `HT ${htH}-${htA}, ${scoreStr} — 1H or FT Draw Won.` }
          : { status: 'lost', reason: `HT ${htH}-${htA}, ${scoreStr} — 1H or FT Draw missed.` }
      }
      if (mentionsAway && !mentionsHome) {
        const won = htA > htH || a > h
        return won
          ? { status: 'won', reason: `HT ${htH}-${htA}, ${scoreStr} — 1H or FT Away Won.` }
          : { status: 'lost', reason: `HT ${htH}-${htA}, ${scoreStr} — 1H or FT Away missed.` }
      }
      const won = htH > htA || h > a
      return won
        ? { status: 'won', reason: `HT ${htH}-${htA}, ${scoreStr} — 1H or FT Home Won.` }
        : { status: 'lost', reason: `HT ${htH}-${htA}, ${scoreStr} — 1H or FT Home missed.` }
    }

    if (mId === '33' || mId === '34' || mText.includes('win to nil')) {
      const pickAway = mId === '34' || (mentionsAway && !mentionsHome)
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const baseWon = pickAway ? (a > h && h === 0) : (h > a && a === 0)
      const won = isNo ? !baseWon : baseWon
      return won
        ? { status: 'won', reason: `${pickAway ? away : home} Win to Nil (${scoreStr}) — Green!` }
        : { status: 'lost', reason: `${scoreStr} — Win to Nil missed.` }
    }
    if (mId === '31' || mId === '32' || mText.includes('clean sheet')) {
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const isAny = mText.includes('any team clean sheet') || mText.includes('any clean sheet')
      const pickAway = mId === '32' || (mentionsAway && !mentionsHome)
      const keptClean = isAny ? (h === 0 || a === 0) : (pickAway ? h === 0 : a === 0)
      const won = isNo ? !keptClean : keptClean
      return won
        ? { status: 'won', reason: `${scoreStr} — Clean Sheet settled Won.` }
        : { status: 'lost', reason: `${scoreStr} — Clean Sheet missed.` }
    }
    if (mId === '50' || mId === '51' || mText.includes('win either half')) {
      if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Win Either Half.` }
      const pickAway = mId === '51' || (mentionsAway && !mentionsHome)
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const won1H = pickAway ? halfScores.htA > halfScores.htH : halfScores.htH > halfScores.htA
      const won2H = pickAway ? halfScores.shA > halfScores.shH : halfScores.shH > halfScores.shA
      const baseWon = won1H || won2H
      const won = isNo ? !baseWon : baseWon
      return won
        ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Win Either Half Won.` }
        : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Win Either Half missed.` }
    }
    if (mText.includes('win both halves')) {
      if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Win Both Halves.` }
      const pickAway = mentionsAway && !mentionsHome
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const won1H = pickAway ? halfScores.htA > halfScores.htH : halfScores.htH > halfScores.htA
      const won2H = pickAway ? halfScores.shA > halfScores.shH : halfScores.shH > halfScores.shA
      const baseWon = won1H && won2H
      const won = isNo ? !baseWon : baseWon
      return won
        ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Win Both Halves Won.` }
        : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Win Both Halves missed.` }
    }
    if (mId === '56' || mId === '57' || mText.includes('score in both halves') || mText.includes('score both halves')) {
      if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Score Both Halves.` }
      const pickAway = mId === '57' || (mentionsAway && !mentionsHome)
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const s1 = pickAway ? halfScores.htA >= 1 : halfScores.htH >= 1
      const s2 = pickAway ? halfScores.shA >= 1 : halfScores.shH >= 1
      const won = isNo ? !(s1 && s2) : (s1 && s2)
      return won
        ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Scored in Both Halves Won.` }
        : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Scored in Both Halves missed.` }
    }
    if (mId === '58' || /\bboth halves\s+(over|under)\s*\d/i.test(mText)) {
      if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Both Halves Over/Under.` }
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const bhMatch = mText.match(/both halves\s+(over|under)\s*(\d+(?:\.\d+)?)/i)
      const dir = bhMatch ? bhMatch[1].toLowerCase() : 'over'
      const line = bhMatch ? parseFloat(bhMatch[2]) : 1.5
      const g1 = halfScores.htH + halfScores.htA
      const g2 = halfScores.shH + halfScores.shA
      const ok = dir === 'under' ? (g1 < line && g2 < line) : (g1 > line && g2 > line)
      const won = isNo ? !ok : ok
      return won
        ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Both Halves ${dir} ${line} Won.` }
        : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Both Halves ${dir} ${line} missed.` }
    }
    // Generic "&" AND combos (including half combos 78, 79, 540..547, 35, 36, 37)
    if (mText.includes('&') || ['35', '36', '37', '78', '79', '540', '541', '542', '543', '544', '545', '546', '547'].includes(mId)) {
      const isHalf1Combo = ['78', '79', '542'].includes(mId) || (/\b(1st half|1h)\b/.test(mText) && !['540'].includes(mId))
      const isHalf2Combo = ['543', '544', '545'].includes(mId) || (/\b(2nd half|2h)\b/.test(mText) && !['541'].includes(mId))
      if ((isHalf1Combo || isHalf2Combo || mId === '540' || mId === '541') && !halfScores) {
        return { status: 'pending', reason: `${scoreStr} — half-time score required to settle half combo.` }
      }
      const ch = isHalf1Combo ? halfScores.htH : isHalf2Combo ? halfScores.shH : h
      const ca = isHalf1Combo ? halfScores.htA : isHalf2Combo ? halfScores.shA : a
      const cTot = ch + ca

      let part1Ok = null
      let part2Ok = null
      if (marketOnly.includes('1x') || marketOnly.includes('home/draw') || marketOnly.includes('home or draw')) part1Ok = ch >= ca
      else if (marketOnly.includes('x2') || marketOnly.includes('draw/away') || marketOnly.includes('draw or away')) part1Ok = ca >= ch
      else if (marketOnly.includes('12') || marketOnly.includes('home/away') || marketOnly.includes('home or away')) part1Ok = ch !== ca
      else if (mentionsHome && !mentionsAway) part1Ok = ch > ca
      else if (mentionsAway && !mentionsHome) part1Ok = ca > ch
      else if (marketOnly.includes('draw')) part1Ok = ch === ca
      else if (mText.includes('gg') || mText.includes('btts') || mId === '36') part1Ok = ch >= 1 && ca >= 1

      const ouMatch = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
      if (ouMatch) {
        const st = settleOverUnderLine(cTot, parseFloat(ouMatch[2]), ouMatch[1])
        part2Ok = st === 'won'
      } else if (mText.includes('gg') || mText.includes('btts') || ['35', '78', '540', '541', '542', '543', '545', '546'].includes(mId)) {
        const wantsNo = /\bno\b|\bng\b/.test(marketOnly)
        const gh = mId === '540' ? halfScores.htH : mId === '541' ? halfScores.shH : ch
        const ga = mId === '540' ? halfScores.htA : mId === '541' ? halfScores.shA : ca
        const ggHit = gh >= 1 && ga >= 1
        part2Ok = wantsNo ? !ggHit : ggHit
      }

      if (part1Ok !== null && part2Ok !== null) {
        return (part1Ok && part2Ok)
          ? { status: 'won', reason: `${scoreStr} — both combo conditions cleared Won.` }
          : { status: 'lost', reason: `${scoreStr} — combo condition missed.` }
      }
    }
  }

  // 2a) 1X2 - Never Down (60210)
  if (mId === '60210' || mText.includes('never down')) {
    if (marketOnly.includes('draw') || marketOnly === 'x') {
      return h === a
        ? { status: 'won', reason: `${scoreStr} — 1X2 Never Down Draw Won.` }
        : { status: 'lost', reason: `${scoreStr} — 1X2 Never Down Draw missed.` }
    }
    const pickAway = mentionsAway && !mentionsHome
    const teamWon = pickAway ? a > h : h > a
    if (!teamWon) {
      return { status: 'lost', reason: `${scoreStr} — ${pickAway ? away : home} did not win (Never Down missed).` }
    }
    if ((pickAway && h === 0) || (!pickAway && a === 0)) {
      return { status: 'won', reason: `${scoreStr} — ${pickAway ? away : home} won to nil without ever trailing (Never Down Won).` }
    }
    if (matchRes.timeline) {
      const everTrailed = pickAway ? (matchRes.timeline.maxHomeLead || 0) > 0 : (matchRes.timeline.maxAwayLead || 0) > 0
      return !everTrailed
        ? { status: 'won', reason: `${scoreStr} — ${pickAway ? away : home} won without ever trailing (Never Down Won).` }
        : { status: 'lost', reason: `${scoreStr} — ${pickAway ? away : home} trailed during play (Never Down missed).` }
    }
    return { status: 'pending', reason: `${scoreStr} — confirm goal timeline to verify Never Down.` }
  }

  // 2b) Over/Under EarlyGoals & Team EarlyGoals (60180, 60181, 60182)
  // Official rules: Over 1.5 -> 1 goal by 9:59; Over 2.5 -> 2 goals by 29:59; Over 3.5 -> 3 goals by 49:59; else FT.
  if (['60180', '60181', '60182'].includes(mId) || mText.includes('earlygoal') || mText.includes('early goal')) {
    const lm = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lm) {
      const dir = lm[1]
      const line = parseFloat(lm[2])
      const isHomeOnly = mId === '60181' || (mentionsHome && !mentionsAway)
      const isAwayOnly = mId === '60182' || (mentionsAway && !mentionsHome)
      const actualFt = isHomeOnly ? h : isAwayOnly ? a : total
      if (dir === 'over' && Array.isArray(matchRes.timeline?.goalEvents)) {
        const relevantGoals = matchRes.timeline.goalEvents.filter((g) =>
          isHomeOnly ? g.side === 'home' : isAwayOnly ? g.side === 'away' : true
        )
        const triggerMap = { 1.5: { goals: 1, maxMin: 9 }, 2.5: { goals: 2, maxMin: 29 }, 3.5: { goals: 3, maxMin: 49 } }
        const trig = triggerMap[line]
        if (trig) {
          const countBeforeCutoff = relevantGoals.filter((g) => g.min <= trig.maxMin).length
          if (countBeforeCutoff >= trig.goals) {
            return {
              status: 'won',
              reason: `EarlyGoals trigger hit (${countBeforeCutoff} goal(s) by min ${trig.maxMin}:59, ${scoreStr}) — Over ${line} settled early Won!`,
            }
          }
        }
      }
      const status = settleOverUnderLine(actualFt, line, dir)
      return { status, reason: formatLineSettlementReason('EarlyGoals FT', actualFt, dir, line, status, scoreStr) }
    }
  }

  // 2c) Goals in a Row / Goal Streaks (60010..60022)
  if (['60010', '60011', '60012', '60020', '60021', '60022'].includes(mId) || /\bgoals?\s+in\s+a\s+row\b|\bconsecutive\s+goals?\b|\bgoal\s+streak\b/.test(mText)) {
    const reqStreak = (['60020', '60021', '60022'].includes(mId) || /\b3\b|\b3\+/.test(mText)) ? 3 : 2
    const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
    const scope =
      ['60011', '60021'].includes(mId) || (mentionsHome && !mentionsAway && !mText.includes('any team'))
        ? 'home'
        : ['60012', '60022'].includes(mId) || (mentionsAway && !mentionsHome && !mText.includes('any team'))
          ? 'away'
          : 'any'

    // Deterministic shortcuts when opponent scored 0 (all goals by team were automatically unanswered!)
    if (scope === 'home' && h < reqStreak) {
      return wantsNo
        ? { status: 'won', reason: `${scoreStr} — ${home} scored ${h} (< ${reqStreak}), No Won.` }
        : { status: 'lost', reason: `${scoreStr} — ${home} scored ${h} (< ${reqStreak} in a row).` }
    }
    if (scope === 'away' && a < reqStreak) {
      return wantsNo
        ? { status: 'won', reason: `${scoreStr} — ${away} scored ${a} (< ${reqStreak}), No Won.` }
        : { status: 'lost', reason: `${scoreStr} — ${away} scored ${a} (< ${reqStreak} in a row).` }
    }
    if (scope === 'any' && h < reqStreak && a < reqStreak) {
      return wantsNo
        ? { status: 'won', reason: `${scoreStr} — neither team reached ${reqStreak} goals, No Won.` }
        : { status: 'lost', reason: `${scoreStr} — neither team reached ${reqStreak} goals in a row.` }
    }
    if ((scope === 'home' && a === 0 && h >= reqStreak) || (scope === 'away' && h === 0 && a >= reqStreak) || (scope === 'any' && ((a === 0 && h >= reqStreak) || (h === 0 && a >= reqStreak)))) {
      return wantsNo
        ? { status: 'lost', reason: `${scoreStr} — ${reqStreak}+ unanswered goals hit (No missed).` }
        : { status: 'won', reason: `${scoreStr} — ${reqStreak}+ unanswered goals in a row Won!` }
    }

    // Use goal timeline sequence if present
    if (matchRes.timeline) {
      let maxStreak = null
      if (scope === 'home' && typeof matchRes.timeline.maxHomeStreak === 'number') maxStreak = matchRes.timeline.maxHomeStreak
      else if (scope === 'away' && typeof matchRes.timeline.maxAwayStreak === 'number') maxStreak = matchRes.timeline.maxAwayStreak
      else if (scope === 'any' && typeof matchRes.timeline.maxAnyStreak === 'number') maxStreak = matchRes.timeline.maxAnyStreak
      else if (Array.isArray(matchRes.timeline.goalEvents)) {
        let curSide = null
        let curLen = 0
        let mh = 0
        let ma = 0
        for (const g of matchRes.timeline.goalEvents) {
          if (g.side === curSide) curLen++
          else { curSide = g.side; curLen = 1 }
          if (g.side === 'home' && curLen > mh) mh = curLen
          if (g.side === 'away' && curLen > ma) ma = curLen
        }
        maxStreak = scope === 'home' ? mh : scope === 'away' ? ma : Math.max(mh, ma)
      }
      if (maxStreak != null) {
        const hit = maxStreak >= reqStreak
        const won = wantsNo ? !hit : hit
        return won
          ? { status: 'won', reason: `Max unanswered goal streak ${maxStreak} (${scoreStr}) — ${reqStreak}+ Goals in a Row Won.` }
          : { status: 'lost', reason: `Max unanswered goal streak ${maxStreak} (${scoreStr}) — ${reqStreak}+ Goals in a Row missed.` }
      }
    }
    return { status: 'pending', reason: `${scoreStr} — confirm goal scoring order for ${reqStreak}+ Goals in a Row.` }
  }

  // 2) 1UP / 2UP / 3UP Early Payout & Lead Specials
  if (mText.includes('1up') || mText.includes('2up') || mText.includes('3up') || mText.includes('leads by') || ['60100', '60200', '60110', '60300', '60301', '60302', '60303', '60304', '60305', '60306', '60307', '60308'].includes(mId)) {
    const reqLead =
      mText.includes('3up') || mText.includes('3+') || mText.includes('3 goal') || ['60302', '60305', '60308'].includes(mId)
        ? 3
        : mText.includes('2up') || mText.includes('2+') || mText.includes('2 goal') || ['60100', '60301', '60304', '60307'].includes(mId)
          ? 2
          : 1
    const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
    if (mText.includes('any team leads') || mText.includes('any team 1up') || mText.includes('any team 2up') || mText.includes('any team 3up') || ['60300', '60301', '60302'].includes(mId)) {
      if (Math.abs(h - a) >= reqLead) {
        return wantsNo
          ? { status: 'lost', reason: `${scoreStr} — a team led by ${reqLead}+ goals (No missed).` }
          : { status: 'won', reason: `${scoreStr} — a team led by ${reqLead}+ goals (Any Team ${reqLead}UP Won).` }
      }
      if (matchRes.timeline) {
        const maxAny = Math.max(matchRes.timeline.maxHomeLead || 0, matchRes.timeline.maxAwayLead || 0)
        const hit = maxAny >= reqLead
        const won = wantsNo ? !hit : hit
        return won
          ? { status: 'won', reason: `In-play max lead ${maxAny} (${scoreStr}) — Any Team ${reqLead}UP settled Won.` }
          : { status: 'lost', reason: `In-play max lead ${maxAny} (${scoreStr}) — Any Team ${reqLead}UP missed.` }
      }
      return { status: 'pending', reason: `${scoreStr} — confirm in-play lead timeline in SportyBet / Football.com.` }
    }
    if (marketOnly.includes('home or draw') || marketOnly.includes('1x')) {
      if (h >= a) return { status: 'won', reason: `${scoreStr} covered Home or Draw 1UP.` }
    }
    if (marketOnly.includes('draw or away') || marketOnly.includes('x2')) {
      if (a >= h) return { status: 'won', reason: `${scoreStr} covered Draw or Away 1UP.` }
    }
    const isHomeLeadSpecial = ['60303', '60304', '60305'].includes(mId) || mentionsHome
    const isAwayLeadSpecial = ['60306', '60307', '60308'].includes(mId) || (mentionsAway && !mentionsHome)
    if (isHomeLeadSpecial && h - a >= reqLead) {
      return wantsNo
        ? { status: 'lost', reason: `${home} led by ${h - a} FT (${scoreStr}) — No missed.` }
        : { status: 'won', reason: `${home} won ${h}-${a} FT (${reqLead}+ goal margin) — ${reqLead}UP settled Green!` }
    }
    if (isAwayLeadSpecial && a - h >= reqLead) {
      return wantsNo
        ? { status: 'lost', reason: `${away} led by ${a - h} FT (${scoreStr}) — No missed.` }
        : { status: 'won', reason: `${away} won ${h}-${a} FT (${reqLead}+ goal margin) — ${reqLead}UP settled Green!` }
    }
    if (matchRes.timeline) {
      if (isHomeLeadSpecial) {
        const hit = matchRes.timeline.maxHomeLead >= reqLead
        const won = wantsNo ? !hit : hit
        return won
          ? { status: 'won', reason: `${home} max lead ${matchRes.timeline.maxHomeLead} (${scoreStr}) — ${reqLead}UP settled Green!` }
          : { status: 'lost', reason: `${home} max lead ${matchRes.timeline.maxHomeLead} (${scoreStr}) — ${reqLead}UP missed.` }
      }
      if (isAwayLeadSpecial) {
        const hit = matchRes.timeline.maxAwayLead >= reqLead
        const won = wantsNo ? !hit : hit
        return won
          ? { status: 'won', reason: `${away} max lead ${matchRes.timeline.maxAwayLead} (${scoreStr}) — ${reqLead}UP settled Green!` }
          : { status: 'lost', reason: `${away} max lead ${matchRes.timeline.maxAwayLead} (${scoreStr}) — ${reqLead}UP missed.` }
      }
    }
    return { status: 'pending', reason: `${scoreStr} — confirm in SportyBet / Football.com whether your team led by ${reqLead}+ goal(s) in-play.` }
  }

  // 2d) Any Team Over x.5 (60045), No Draw & BTTS (900041), Highest Scoring Half (52/53/54), Goal/BTTS in Both Halves (900984, 900027)
  if (mId === '60045' || /\bany team over\b/.test(mText)) {
    const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
    const lm = mText.match(/any team over\s*(\d+(?:\.\d+)?)/)
    const line = lm ? parseFloat(lm[1]) : 1.5
    const hit = h > line || a > line
    const won = wantsNo ? !hit : hit
    return won
      ? { status: 'won', reason: `${scoreStr} — Any Team Over ${line} settled Won.` }
      : { status: 'lost', reason: `${scoreStr} — Any Team Over ${line} missed.` }
  }
  if (mId === '900041' || (mText.includes('no draw') && (mText.includes('btts') || mText.includes('gg')))) {
    const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly.replace('no draw', '')) && !/\byes\b/.test(marketOnly)
    const hit = h !== a && h >= 1 && a >= 1
    const won = wantsNo ? !hit : hit
    return won
      ? { status: 'won', reason: `${scoreStr} — No Draw & BTTS settled Won.` }
      : { status: 'lost', reason: `${scoreStr} — No Draw & BTTS missed.` }
  }
  if (['52', '53', '54'].includes(mId) || mText.includes('highest scoring half')) {
    if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Highest Scoring Half.` }
    const isHomeHsh = mId === '53' || (mNameOnly.includes('home') && !mNameOnly.includes('away'))
    const isAwayHsh = mId === '54' || (mNameOnly.includes('away') && !mNameOnly.includes('home'))
    const g1 = isHomeHsh ? halfScores.htH : isAwayHsh ? halfScores.htA : (halfScores.htH + halfScores.htA)
    const g2 = isHomeHsh ? halfScores.shH : isAwayHsh ? halfScores.shA : (halfScores.shH + halfScores.shA)
    const won = marketOnly.includes('1st') || marketOnly.includes('first')
      ? g1 > g2
      : marketOnly.includes('2nd') || marketOnly.includes('second')
        ? g2 > g1
        : g1 === g2
    return won
      ? { status: 'won', reason: `1H ${g1} goals vs 2H ${g2} goals (${scoreStr}) — Highest Scoring Half Won.` }
      : { status: 'lost', reason: `1H ${g1} goals vs 2H ${g2} goals (${scoreStr}) — Highest Scoring Half missed.` }
  }
  if (mId === '900984' || mText.includes('goal in both halves') || mText.includes('goals in both halves')) {
    if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Goal in Both Halves.` }
    const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
    const hit = (halfScores.htH + halfScores.htA >= 1) && (halfScores.shH + halfScores.shA >= 1)
    const won = wantsNo ? !hit : hit
    return won
      ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Goal in Both Halves Won.` }
      : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Goal in Both Halves missed.` }
  }
  if (mId === '900027' || mText.includes('btts in both halves')) {
    if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle BTTS in Both Halves.` }
    const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
    const hit = (halfScores.htH >= 1 && halfScores.htA >= 1) && (halfScores.shH >= 1 && halfScores.shA >= 1)
    const won = wantsNo ? !hit : hit
    return won
      ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — BTTS in Both Halves Won.` }
      : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — BTTS in Both Halves missed.` }
  }

  // 3) Corners (1X2, Handicap, Odd/Even, Range, Full Match, 1H, Team Corners)
  if (mText.includes('corner') || ['162', '165', '166', '177', '900300', '900301', '900302', '900303'].includes(mId)) {
    const is1HCorner = /\b(1h|1st half|first half)\b/.test(mText) || ['177', '900302', '900303'].includes(mId)
    const hcVal = is1HCorner ? (matchRes.htHomeCorners ?? null) : (matchRes.homeCorners ?? null)
    const acVal = is1HCorner ? (matchRes.htAwayCorners ?? null) : (matchRes.awayCorners ?? null)
    const totCorners = is1HCorner ? (matchRes.htCornersTotal ?? null) : (matchRes.cornersTotal ?? null)

    if (mId === '162' || (mText.includes('1x2') && mText.includes('corner'))) {
      if (hcVal != null && acVal != null) {
        if (marketOnly.includes('draw') || marketOnly.includes('tie') || marketOnly === 'x') {
          return hcVal === acVal
            ? { status: 'won', reason: `Corners ${hcVal}-${acVal} — Corners 1X2 Draw Won.` }
            : { status: 'lost', reason: `Corners ${hcVal}-${acVal} — Corners 1X2 Draw missed.` }
        }
        const won = (mentionsAway && !mentionsHome) ? acVal > hcVal : hcVal > acVal
        return won
          ? { status: 'won', reason: `Corners ${hcVal}-${acVal} — Corners 1X2 Won.` }
          : { status: 'lost', reason: `Corners ${hcVal}-${acVal} — Corners 1X2 missed.` }
      }
    }
    if (mText.includes('odd/even') || mText.includes('odd or even')) {
      if (totCorners != null) {
        const isOdd = totCorners % 2 === 1
        const choiceOnly = marketOnly.replace(/odd\s*\/\s*even|odd\s+or\s+even/g, '').trim()
        if (/\bodd\b/.test(choiceOnly)) return isOdd ? { status: 'won', reason: `Corners ${totCorners} is Odd — Won.` } : { status: 'lost', reason: `Corners ${totCorners} is Even.` }
        if (/\beven\b/.test(choiceOnly)) return !isOdd ? { status: 'won', reason: `Corners ${totCorners} is Even — Won.` } : { status: 'lost', reason: `Corners ${totCorners} is Odd.` }
      }
    }
    const lineMatch = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lineMatch) {
      const dir = lineMatch[1]
      const line = parseFloat(lineMatch[2])
      let actual = totCorners
      if (mentionsHome && !mentionsAway) actual = hcVal
      else if (mentionsAway && !mentionsHome) actual = acVal
      if (actual != null) {
        const status = settleOverUnderLine(actual, line, dir)
        return { status, reason: formatLineSettlementReason('Corners', actual, dir, line, status, scoreStr) }
      }
    }
    return { status: 'pending', reason: `${scoreStr} — official corner count unavailable on summary feed; confirm in SportyBet / Football.com.` }
  }

  // 4) Cards / Bookings / Sending Off
  if (mText.includes('sending off') || mText.includes('red card') || mText.includes('card') || mText.includes('booking') || ['136', '137', '138', '800063', '800064', '800065', '900304', '900305', '900306', '900307'].includes(mId)) {
    if (mText.includes('sending off') || mText.includes('red card')) {
      const hRed = matchRes.homeRedCards
      const aRed = matchRes.awayRedCards
      if (hRed != null && aRed != null) {
        const wantsNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
        const hit = (mentionsHome && !mentionsAway) ? hRed >= 1 : (mentionsAway && !mentionsHome) ? aRed >= 1 : (hRed + aRed >= 1)
        const won = wantsNo ? !hit : hit
        return won
          ? { status: 'won', reason: `Red cards ${hRed}-${aRed} (${scoreStr}) — Sending Off Won.` }
          : { status: 'lost', reason: `Red cards ${hRed}-${aRed} (${scoreStr}) — Sending Off missed.` }
      }
      return { status: 'pending', reason: `${scoreStr} — official red-card feed unavailable; confirm in SportyBet / Football.com.` }
    }
    if (mText.includes('booking 1x2') || (mText.includes('1x2') && (mText.includes('booking') || mText.includes('card')))) {
      if (matchRes.homeCards != null && matchRes.awayCards != null) {
        if (marketOnly.includes('draw') || marketOnly.includes('tie') || marketOnly === 'x') {
          return matchRes.homeCards === matchRes.awayCards
            ? { status: 'won', reason: `Cards ${matchRes.homeCards}-${matchRes.awayCards} — Booking 1X2 Draw Won.` }
            : { status: 'lost', reason: `Cards ${matchRes.homeCards}-${matchRes.awayCards} — Booking 1X2 Draw missed.` }
        }
        const won = (mentionsAway && !mentionsHome) ? matchRes.awayCards > matchRes.homeCards : matchRes.homeCards > matchRes.awayCards
        return won
          ? { status: 'won', reason: `Cards ${matchRes.homeCards}-${matchRes.awayCards} — Booking 1X2 Won.` }
          : { status: 'lost', reason: `Cards ${matchRes.homeCards}-${matchRes.awayCards} — Booking 1X2 missed.` }
      }
    }
    const isBothCards = mText.includes('both') && (mText.includes('card') || mText.includes('booking'))
    if (isBothCards) {
      if (matchRes.homeCards != null && matchRes.awayCards != null) {
        const both = matchRes.homeCards >= 1 && matchRes.awayCards >= 1
        const wantsNo = /\bno\b/.test(marketOnly)
        const won = wantsNo ? !both : both
        return won
          ? { status: 'won', reason: `Cards ${matchRes.homeCards}-${matchRes.awayCards} (${scoreStr}) — Both Teams Card Won.` }
          : { status: 'lost', reason: `Cards ${matchRes.homeCards}-${matchRes.awayCards} (${scoreStr}) — Both Teams Card missed.` }
      }
      return { status: 'pending', reason: `${scoreStr} — official per-team card count unavailable; confirm in SportyBet / Football.com.` }
    }
    const lineMatch = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lineMatch) {
      const dir = lineMatch[1]
      const line = parseFloat(lineMatch[2])
      let actual = matchRes.cardsTotal ?? null
      if (mentionsHome && matchRes.homeCards != null && !mentionsAway) actual = matchRes.homeCards
      else if (mentionsAway && matchRes.awayCards != null && !mentionsHome) actual = matchRes.awayCards
      if (actual != null) {
        const status = settleOverUnderLine(actual, line, dir)
        return { status, reason: formatLineSettlementReason('Cards', actual, dir, line, status, scoreStr) }
      }
    }
    return { status: 'pending', reason: `${scoreStr} — official card count unavailable on summary feed; confirm in SportyBet / Football.com.` }
  }

  // 5) Shots & Shots on Target
  if (mText.includes('shot') || /\bsot\b/.test(mText) || ['900393', '900394', '900546', '900547', '900552', '900553'].includes(mId)) {
    const isSot = mText.includes('on target') || /\bsot\b/.test(mText) || ['900393', '900546', '900547'].includes(mId)
    const lineMatch = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lineMatch) {
      const dir = lineMatch[1]
      const line = parseFloat(lineMatch[2])
      let actual = null
      if (isSot) {
        if ((mId === '900546' || (mentionsHome && !mentionsAway)) && matchRes.homeSot != null) actual = matchRes.homeSot
        else if ((mId === '900547' || (mentionsAway && !mentionsHome)) && matchRes.awaySot != null) actual = matchRes.awaySot
        else actual = matchRes.sotTotal ?? null
      } else {
        if ((mId === '900552' || (mentionsHome && !mentionsAway)) && matchRes.homeShots != null) actual = matchRes.homeShots
        else if ((mId === '900553' || (mentionsAway && !mentionsHome)) && matchRes.awayShots != null) actual = matchRes.awayShots
        else actual = matchRes.shotsTotal ?? null
      }
      if (actual != null) {
        const status = settleOverUnderLine(actual, line, dir)
        return { status, reason: formatLineSettlementReason(isSot ? 'Shots on Target' : 'Shots', actual, dir, line, status, scoreStr) }
      }
    }
    return { status: 'pending', reason: `${scoreStr} — official shot stats unavailable on summary feed; confirm in SportyBet.` }
  }

  // 6) Halves (1st Half & 2nd Half: 1X2, DC, O/U, BTTS, Team Goals, Half Multigoals)
  const is1H = /\b(1st half|first half|1h|half-?time)\b/.test(mText) && !mText.includes('ht/ft') && !mText.includes('both halves')
  const is2H = /\b(2nd half|second half|2h)\b/.test(mText) && !mText.includes('both halves')
  if (is1H || is2H || ['60', '63', '68', '69', '70', '75', '83', '85', '90', '91', '92', '552', '553'].includes(mId)) {
    if (!halfScores) {
      return { status: 'pending', reason: `${scoreStr} — official half-time score unavailable to settle half market.` }
    }
    const use2H = is2H || ['83', '85', '90', '91', '92', '553'].includes(mId)
    const hh = use2H ? halfScores.shH : halfScores.htH
    const ha = use2H ? halfScores.shA : halfScores.htA
    const hTot = hh + ha
    const hTag = use2H ? `2H ${hh}-${ha}` : `1H ${hh}-${ha}`

    if (mText.includes('clean sheet') || ['76', '77', '96', '97'].includes(mId)) {
      const isNo = /\(\s*no\s*\)|\bno\b/.test(marketOnly) && !/\byes\b/.test(marketOnly)
      const pickAway = ['77', '97'].includes(mId) || (mentionsAway && !mentionsHome)
      const keptClean = pickAway ? hh === 0 : ha === 0
      const won = isNo ? !keptClean : keptClean
      return won
        ? { status: 'won', reason: `${hTag} — Half Clean Sheet Won.` }
        : { status: 'lost', reason: `${hTag} — Half Clean Sheet missed.` }
    }
    if (mText.includes('draw no bet') || /\bdnb\b/.test(mText)) {
      if (hh === ha) return { status: 'void', reason: `${hTag} Draw — Half DNB refunded (Void 1.00x).` }
      const won = (mentionsAway && !mentionsHome) ? ha > hh : hh > ha
      return won
        ? { status: 'won', reason: `${hTag} — Half DNB Won.` }
        : { status: 'lost', reason: `${hTag} — Half DNB missed.` }
    }
    if (mText.includes('odd/even') || mText.includes('odd or even')) {
      const isOdd = hTot % 2 === 1
      const choiceOnly = marketOnly.replace(/odd\s*\/\s*even|odd\s+or\s+even/g, '').trim()
      if (/\bodd\b/.test(choiceOnly)) return isOdd ? { status: 'won', reason: `${hTag} (${hTot} goals) is Odd — Won.` } : { status: 'lost', reason: `${hTag} (${hTot} goals) is Even.` }
      if (/\beven\b/.test(choiceOnly)) return !isOdd ? { status: 'won', reason: `${hTag} (${hTot} goals) is Even — Won.` } : { status: 'lost', reason: `${hTag} (${hTot} goals) is Odd.` }
    }
    if (mText.includes('exact goals')) {
      const actual = (mentionsHome && !mentionsAway) ? hh : (mentionsAway && !mentionsHome) ? ha : hTot
      const plusM = marketOnly.match(/(\d+)\s*\+/)
      if (plusM) {
        const minG = parseInt(plusM[1], 10)
        return actual >= minG
          ? { status: 'won', reason: `${hTag} (${actual} goals) cleared ${minG}+ — Won.` }
          : { status: 'lost', reason: `${hTag} (${actual} goals) below ${minG}+.` }
      }
      const exM = marketOnly.match(/(?:^|[:\s])(\d+)(?:\s*goals?)?$/)
      if (exM) {
        const target = parseInt(exM[1], 10)
        return actual === target
          ? { status: 'won', reason: `${hTag} matched exact ${target} goals — Won.` }
          : { status: 'lost', reason: `${hTag} had ${actual} goals (needed ${target}).` }
      }
    }
    if (mText.includes('multigoal') || mText.includes('goal range') || mText.includes('goal bounds') || mId === '552' || mId === '553') {
      const mg = marketOnly.match(/(\d+)\s*[-–]\s*(\d+)/)
      if (mg) {
        const lo = parseInt(mg[1], 10)
        const hi = parseInt(mg[2], 10)
        return hTot >= lo && hTot <= hi
          ? { status: 'won', reason: `${hTag} (${hTot} goals) landed in ${lo}-${hi} — Won.` }
          : { status: 'lost', reason: `${hTag} (${hTot} goals) outside ${lo}-${hi}.` }
      }
      const plusM = marketOnly.match(/(\d+)\s*\+/)
      if (plusM) {
        const lo = parseInt(plusM[1], 10)
        return hTot >= lo
          ? { status: 'won', reason: `${hTag} (${hTot} goals) cleared ${lo}+ — Won.` }
          : { status: 'lost', reason: `${hTag} (${hTot} goals) below ${lo}+.` }
      }
    }
    if (mId === '75' || mId === '95' || mText.includes('btts') || mText.includes('gg') || mText.includes('both teams')) {
      const both = hh >= 1 && ha >= 1
      const wantsNo = /\bno\b|\bng\b/.test(marketOnly)
      const won = wantsNo ? !both : both
      return won
        ? { status: 'won', reason: `${hTag} — Half BTTS Won.` }
        : { status: 'lost', reason: `${hTag} — Half BTTS missed.` }
    }
    if (mId === '63' || mId === '85' || mText.includes('double chance') || /\b(1x|x2|12)\b/.test(marketOnly)) {
      if (marketOnly.includes('home or draw') || marketOnly.includes('home/draw') || /\b1x\b/.test(marketOnly)) {
        return hh >= ha ? { status: 'won', reason: `${hTag} — Half 1X Won.` } : { status: 'lost', reason: `${hTag} — Half 1X missed.` }
      }
      if (marketOnly.includes('draw or away') || marketOnly.includes('away or draw') || marketOnly.includes('draw/away') || /\bx2\b/.test(marketOnly)) {
        return ha >= hh ? { status: 'won', reason: `${hTag} — Half X2 Won.` } : { status: 'lost', reason: `${hTag} — Half X2 missed.` }
      }
      if (marketOnly.includes('home or away') || marketOnly.includes('home/away') || /\b12\b/.test(marketOnly)) {
        return hh !== ha ? { status: 'won', reason: `${hTag} — Half 12 Won.` } : { status: 'lost', reason: `${hTag} — Half 12 missed.` }
      }
    }
    if (marketOnly.includes('over') || marketOnly.includes('under') || ['68', '69', '70', '90', '91', '92'].includes(mId)) {
      const lm = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
      if (lm) {
        const dir = lm[1]
        const line = parseFloat(lm[2])
        let actual = hTot
        if (mId === '69' || mId === '91' || (mentionsHome && !mentionsAway)) actual = hh
        else if (mId === '70' || mId === '92' || (mentionsAway && !mentionsHome)) actual = ha
        const status = settleOverUnderLine(actual, line, dir)
        return { status, reason: formatLineSettlementReason(use2H ? '2H goals' : '1H goals', actual, dir, line, status, hTag) }
      }
    }
    // 1H / 2H 1X2
    if (marketOnly.includes('draw') || marketOnly === 'x') {
      return hh === ha ? { status: 'won', reason: `${hTag} — Half Draw Won.` } : { status: 'lost', reason: `${hTag} — Half Draw missed.` }
    }
    if (mentionsHome && !mentionsAway) {
      return hh > ha ? { status: 'won', reason: `${hTag} — ${home} won half.` } : { status: 'lost', reason: `${hTag} — ${home} half win missed.` }
    }
    if (mentionsAway && !mentionsHome) {
      return ha > hh ? { status: 'won', reason: `${hTag} — ${away} won half.` } : { status: 'lost', reason: `${hTag} — ${away} half win missed.` }
    }
    return { status: 'pending', reason: `${hTag} (${scoreStr}) — confirm half selection settlement.` }
  }

  // 7) Handicaps (European 3-Way Handicap 14 & Asian Handicap 16 with half-win / half-loss / push)
  if (mId === '14' || mId === '16' || mText.includes('handicap') || /\bhcp\b/.test(mText)) {
    // European 3-way handicap format e.g. "(0:1)" or "0:1" or "1:0"
    const euroMatch = `${marketOnly} ${mNameOnly} ${spec}`.match(/(\d+)\s*:\s*(\d+)/)
    if (mId === '14' || (euroMatch && !mText.includes('asian'))) {
      if (euroMatch) {
        const hStart = parseInt(euroMatch[1], 10)
        const aStart = parseInt(euroMatch[2], 10)
        const adjH = h + hStart
        const adjA = a + aStart
        if (marketOnly.includes('draw') || /\bx\b/.test(marketOnly)) {
          return adjH === adjA
            ? { status: 'won', reason: `Adjusted ${adjH}-${adjA} (${scoreStr}, hcp ${hStart}:${aStart}) — Handicap Draw Won.` }
            : { status: 'lost', reason: `Adjusted ${adjH}-${adjA} (${scoreStr}, hcp ${hStart}:${aStart}) — Handicap Draw missed.` }
        }
        if (mentionsHome && !mentionsAway) {
          return adjH > adjA
            ? { status: 'won', reason: `Adjusted ${adjH}-${adjA} (${scoreStr}, hcp ${hStart}:${aStart}) — Home Handicap Won.` }
            : { status: 'lost', reason: `Adjusted ${adjH}-${adjA} (${scoreStr}, hcp ${hStart}:${aStart}) — Home Handicap missed.` }
        }
        if (mentionsAway && !mentionsHome) {
          return adjA > adjH
            ? { status: 'won', reason: `Adjusted ${adjH}-${adjA} (${scoreStr}, hcp ${hStart}:${aStart}) — Away Handicap Won.` }
            : { status: 'lost', reason: `Adjusted ${adjH}-${adjA} (${scoreStr}, hcp ${hStart}:${aStart}) — Away Handicap missed.` }
        }
      }
    }
    // Asian Handicap (decimal/whole/quarter lines e.g. Home -0.25, Away +0.75, Home -1.0, Home 0)
    const lineMatch = marketOnly.match(/([+-]\d+(?:\.\d+)?|\b0(?:\.0)?\b)/) || spec.match(/hcp=([+-]?\d+(?:\.\d+)?)/)
    if (lineMatch && (mentionsHome || mentionsAway)) {
      const line = parseFloat(lineMatch[1])
      const backedHome = mentionsHome && !mentionsAway
      const margin = backedHome ? (h - a) : (a - h)
      const status = settleAsianHandicap(margin, line)
      const sideLabel = backedHome ? home : away
      if (status === 'won') return { status, reason: `${sideLabel} (${line >= 0 ? `+${line}` : line}) cleared (${scoreStr}) — Won.` }
      if (status === 'half_won') return { status, reason: `${sideLabel} (${line >= 0 ? `+${line}` : line}) split-settled (${scoreStr}) — Half-Win.` }
      if (status === 'half_lost') return { status, reason: `${sideLabel} (${line >= 0 ? `+${line}` : line}) split-settled (${scoreStr}) — Half-Loss.` }
      if (status === 'void') return { status, reason: `${sideLabel} (${line >= 0 ? `+${line}` : line}) pushed exact margin (${scoreStr}) — Void/Refund (1.00x).` }
      return { status, reason: `${sideLabel} (${line >= 0 ? `+${line}` : line}) missed (${scoreStr}).` }
    }
    return { status: 'pending', reason: `${scoreStr} — could not parse handicap line (${leg.market}).` }
  }

  // 8) Double Chance
  if (mId === '10' || mText.includes('double chance') || /\b(1x|x2|12)\b/.test(marketOnly) || marketOnly.includes('or draw') || marketOnly.includes('home or away') || marketOnly.includes('home/draw') || marketOnly.includes('draw/away') || marketOnly.includes('home/away')) {
    if (marketOnly.includes('home or draw') || marketOnly.includes('draw or home') || marketOnly.includes('home/draw') || /\b1x\b/.test(marketOnly)) {
      return h >= a
        ? { status: 'won', reason: `${home} ${h}-${a} ${away} FT — Home or Draw (1X) Green!` }
        : { status: 'lost', reason: `${home} lost ${h}-${a} to ${away} FT — 1X missed.` }
    }
    if (marketOnly.includes('draw or away') || marketOnly.includes('away or draw') || marketOnly.includes('draw/away') || /\bx2\b/.test(marketOnly)) {
      return a >= h
        ? { status: 'won', reason: `${home} ${h}-${a} ${away} FT — Draw or Away (X2) Green!` }
        : { status: 'lost', reason: `${away} lost ${h}-${a} to ${home} FT — X2 missed.` }
    }
    if (marketOnly.includes('home or away') || marketOnly.includes('home/away') || /\b12\b/.test(marketOnly)) {
      return h !== a
        ? { status: 'won', reason: `${home} ${h}-${a} ${away} FT — decisive winner settled 12 Green!` }
        : { status: 'lost', reason: `${home} vs ${away} finished ${h}-${a} draw — 12 missed.` }
    }
  }

  // 9) Draw No Bet, Home No Bet, Away No Bet
  if (mId === '12' || mText.includes('home no bet')) {
    if (h > a) return { status: 'void', reason: `${home} won ${h}-${a} FT — Home No Bet refunded (Void 1.00x).` }
    if (marketOnly.includes('draw') || marketOnly === 'x') {
      return h === a
        ? { status: 'won', reason: `${scoreStr} — Home No Bet (Draw) Won!` }
        : { status: 'lost', reason: `${scoreStr} — Home No Bet (Draw) missed.` }
    }
    return a > h
      ? { status: 'won', reason: `${away} won ${h}-${a} FT — Home No Bet (Away) Won!` }
      : { status: 'lost', reason: `${scoreStr} — Home No Bet (Away) missed.` }
  }
  if (mId === '13' || mText.includes('away no bet')) {
    if (a > h) return { status: 'void', reason: `${away} won ${h}-${a} FT — Away No Bet refunded (Void 1.00x).` }
    if (marketOnly.includes('draw') || marketOnly === 'x') {
      return h === a
        ? { status: 'won', reason: `${scoreStr} — Away No Bet (Draw) Won!` }
        : { status: 'lost', reason: `${scoreStr} — Away No Bet (Draw) missed.` }
    }
    return h > a
      ? { status: 'won', reason: `${home} won ${h}-${a} FT — Away No Bet (Home) Won!` }
      : { status: 'lost', reason: `${scoreStr} — Away No Bet (Home) missed.` }
  }
  if (mId === '11' || mText.includes('draw no bet') || /\bdnb\b/.test(mText)) {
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

  // 10) Teams to Score (30), BTTS / GG / NG (29) & BTTS 2+ (60000)
  if (mId === '30' || mText.includes('teams to score') || mText.includes('which team to score')) {
    if (marketOnly.includes('only home') || marketOnly.includes('home only')) {
      return (h >= 1 && a === 0) ? { status: 'won', reason: `${scoreStr} — Only Home scored Won.` } : { status: 'lost', reason: `${scoreStr} — Only Home to Score missed.` }
    }
    if (marketOnly.includes('only away') || marketOnly.includes('away only')) {
      return (a >= 1 && h === 0) ? { status: 'won', reason: `${scoreStr} — Only Away scored Won.` } : { status: 'lost', reason: `${scoreStr} — Only Away to Score missed.` }
    }
    if (marketOnly.includes('neither') || marketOnly.includes('none') || marketOnly.includes('no goal')) {
      return (h === 0 && a === 0) ? { status: 'won', reason: `${scoreStr} — Neither Team Scored Won.` } : { status: 'lost', reason: `${scoreStr} — Neither Team Scored missed.` }
    }
    if (marketOnly.includes('both')) {
      return (h >= 1 && a >= 1) ? { status: 'won', reason: `${scoreStr} — Both Teams Scored Won.` } : { status: 'lost', reason: `${scoreStr} — Both Teams Scored missed.` }
    }
  }
  if (mId === '60000' || mText.includes('score 2+ goals') || mText.includes('gg 2+')) {
    const ok = h >= 2 && a >= 2
    return ok ? { status: 'won', reason: `${scoreStr} — Both Teams Scored 2+ Won.` } : { status: 'lost', reason: `${scoreStr} — BTTS 2+ missed.` }
  }
  if (mId === '29' || ((mText.includes('btts') || mText.includes('gg') || mText.includes('both teams')) && !mText.includes('&') && !mText.includes('or'))) {
    const bothScored = h >= 1 && a >= 1
    if (/\bno\b|\bng\b/.test(marketOnly)) {
      return !bothScored
        ? { status: 'won', reason: `${scoreStr} — No Goal (NG) Green!` }
        : { status: 'lost', reason: `Both teams scored (${scoreStr}) — NG missed.` }
    }
    return bothScored
      ? { status: 'won', reason: `${scoreStr} — Both Teams Scored (GG) Green!` }
      : { status: 'lost', reason: `${scoreStr} — at least one side failed to score (GG missed).` }
  }

  // 11) Team Goals / Team Points Over/Under (supports half, whole=void, quarter=half_won/half_lost)
  if (mId === '19' || mId === '20' || mId === '227' || mId === '228' || ((mentionsHome || mentionsAway) && (marketOnly.includes('over') || marketOnly.includes('under')) && !mentionsAway !== !mentionsHome)) {
    const lm = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lm) {
      const dir = lm[1]
      const line = parseFloat(lm[2])
      const isHomeTeam = mId === '19' || mId === '227' || (mentionsHome && !mentionsAway)
      const teamScore = isHomeTeam ? h : a
      const teamLabel = isHomeTeam ? home : away
      const unitLabel = mId === '227' || mId === '228' || marketOnly.includes('point') ? 'points' : 'goals'
      const status = settleOverUnderLine(teamScore, line, dir)
      return { status, reason: formatLineSettlementReason(`${teamLabel} ${unitLabel}`, teamScore, dir, line, status, scoreStr) }
    }
  }

  // 12) Full-Time Match Over/Under Goals or Points (supports half, whole=void, quarter=half_won/half_lost)
  if (mId === '18' || mId === '225' || marketOnly.includes('over') || marketOnly.includes('under')) {
    const lm = marketOnly.match(/(over|under)\s*(\d+(?:\.\d+)?)/)
    if (lm) {
      const dir = lm[1]
      const line = parseFloat(lm[2])
      const unitLabel = mId === '225' || marketOnly.includes('point') ? 'Total points' : 'Total goals'
      const status = settleOverUnderLine(total, line, dir)
      return { status, reason: formatLineSettlementReason(unitLabel, total, dir, line, status, scoreStr) }
    }
  }

  // 13) Specials: Winning Margin, Exact Goals, Goal Range/Bounds/Multigoals, Odd/Even (Match & Team), Multiscores, Correct Score, HT/FT
  if (mId === '15' || mText.includes('winning margin')) {
    const diff = h - a
    if (marketOnly.includes('no goal') || marketOnly.includes('0-0') || marketOnly.includes('0:0')) {
      return (h === 0 && a === 0) ? { status: 'won', reason: `${scoreStr} — No Goal Winning Margin Won.` } : { status: 'lost', reason: `${scoreStr} — No Goal Winning Margin missed.` }
    }
    if (marketOnly.includes('draw')) {
      return diff === 0 ? { status: 'won', reason: `${scoreStr} — Winning Margin Draw Won.` } : { status: 'lost', reason: `${scoreStr} — Winning Margin Draw missed.` }
    }
    const marginPlus = marketOnly.match(/(\d+)\s*\+/)
    const marginExact = marketOnly.match(/\b(\d+)\b/)
    const pickAway = mentionsAway && !mentionsHome
    const teamDiff = pickAway ? (a - h) : (h - a)
    if (marginPlus) {
      const minM = parseInt(marginPlus[1], 10)
      return teamDiff >= minM
        ? { status: 'won', reason: `${scoreStr} — Winning Margin ${minM}+ Won.` }
        : { status: 'lost', reason: `${scoreStr} — Winning Margin ${minM}+ missed.` }
    }
    if (marginExact) {
      const exactM = parseInt(marginExact[1], 10)
      return teamDiff === exactM
        ? { status: 'won', reason: `${scoreStr} — Winning Margin by ${exactM} Won.` }
        : { status: 'lost', reason: `${scoreStr} — Winning Margin by ${exactM} missed.` }
    }
  }
  if (mText.includes('exact goals')) {
    const actual = (mentionsHome && !mentionsAway) ? h : (mentionsAway && !mentionsHome) ? a : total
    const plusM = marketOnly.match(/(\d+)\s*\+/)
    if (plusM) {
      const minG = parseInt(plusM[1], 10)
      return actual >= minG
        ? { status: 'won', reason: `${scoreStr} (${actual} goals) cleared ${minG}+ — Won.` }
        : { status: 'lost', reason: `${scoreStr} (${actual} goals) below ${minG}+.` }
    }
    const exM = marketOnly.match(/(?:^|[:\s])(\d+)(?:\s*goals?)?$/)
    if (exM) {
      const target = parseInt(exM[1], 10)
      return actual === target
        ? { status: 'won', reason: `${scoreStr} matched Exact Goals (${target}) — Won.` }
        : { status: 'lost', reason: `${scoreStr} had ${actual} goals (needed ${target}).` }
    }
  }
  if (mText.includes('multigoal') || mText.includes('goal range') || mText.includes('goal bounds') || ['548', '549', '550'].includes(mId)) {
    const actual = mId === '549' || (mentionsHome && !mentionsAway) ? h : mId === '550' || (mentionsAway && !mentionsHome) ? a : total
    const mg = marketOnly.match(/(\d+)\s*[-–]\s*(\d+)/)
    if (mg) {
      const lo = parseInt(mg[1], 10)
      const hi = parseInt(mg[2], 10)
      return actual >= lo && actual <= hi
        ? { status: 'won', reason: `${scoreStr} (${actual} goals) landed in ${lo}-${hi} range — Green!` }
        : { status: 'lost', reason: `${scoreStr} (${actual} goals) outside ${lo}-${hi} range.` }
    }
    const plusM = marketOnly.match(/(\d+)\s*\+/)
    if (plusM) {
      const lo = parseInt(plusM[1], 10)
      return actual >= lo
        ? { status: 'won', reason: `${scoreStr} (${actual} goals) cleared ${lo}+ — Green!` }
        : { status: 'lost', reason: `${scoreStr} (${actual} goals) below ${lo}+.` }
    }
  }
  if (mId === '900984' || mText.includes('goal in both halves')) {
    if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle Goal in Both Halves.` }
    const ok = (halfScores.htH + halfScores.htA >= 1) && (halfScores.shH + halfScores.shA >= 1)
    const wantsNo = /\bno\b/.test(marketOnly)
    const won = wantsNo ? !ok : ok
    return won ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Goal in Both Halves Won.` } : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — Goal in Both Halves missed.` }
  }
  if (mText.includes('odd/even') || mText.includes('odd or even')) {
    const actual = (mentionsHome && !mentionsAway) ? h : (mentionsAway && !mentionsHome) ? a : total
    const isOdd = actual % 2 === 1
    const choiceOnly = marketOnly.replace(/odd\s*\/\s*even|odd\s+or\s+even/g, '').trim()
    if (/\bodd\b/.test(choiceOnly)) return isOdd ? { status: 'won', reason: `${scoreStr} (${actual} goals) is Odd — Won.` } : { status: 'lost', reason: `${scoreStr} (${actual} goals) is Even.` }
    if (/\beven\b/.test(choiceOnly)) return !isOdd ? { status: 'won', reason: `${scoreStr} (${actual} goals) is Even — Won.` } : { status: 'lost', reason: `${scoreStr} (${actual} goals) is Odd.` }
  }
  if (mText.includes('multiscore') || mText.includes('multi score')) {
    const scores = [...marketOnly.matchAll(/(\d+)\s*[:\-]\s*(\d+)/g)]
    if (scores.length > 0) {
      const hit = scores.some((m) => h === parseInt(m[1], 10) && a === parseInt(m[2], 10))
      return hit
        ? { status: 'won', reason: `${scoreStr} matched Multiscores group — Won.` }
        : { status: 'lost', reason: `${scoreStr} did not match Multiscores group.` }
    }
  }
  if (mText.includes('correct score')) {
    const cs = marketOnly.match(/(\d+)\s*[:\-]\s*(\d+)/)
    if (cs) {
      const ok = h === parseInt(cs[1], 10) && a === parseInt(cs[2], 10)
      return ok ? { status: 'won', reason: `${scoreStr} matched Correct Score ${cs[1]}-${cs[2]} — Won.` } : { status: 'lost', reason: `${scoreStr} missed Correct Score ${cs[1]}-${cs[2]}.` }
    }
  }
  if (mId === '47' || mText.includes('ht/ft') || mText.includes('halftime/fulltime') || mText.includes('half time/full time')) {
    if (!halfScores) return { status: 'pending', reason: `${scoreStr} — half-time score required to settle HT/FT.` }
    const htRes = halfScores.htH > halfScores.htA ? '1' : halfScores.htH === halfScores.htA ? 'x' : '2'
    const ftRes = h > a ? '1' : h === a ? 'x' : '2'
    const htftMatch = marketOnly.match(/\b(home|draw|away|1|x|2)\s*\/\s*(home|draw|away|1|x|2)\b/)
    if (htftMatch) {
      const toCode = (s) => (s === 'home' || s === '1' ? '1' : s === 'away' || s === '2' ? '2' : 'x')
      const ok = toCode(htftMatch[1]) === htRes && toCode(htftMatch[2]) === ftRes
      return ok ? { status: 'won', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — HT/FT Won.` } : { status: 'lost', reason: `HT ${halfScores.htH}-${halfScores.htA}, ${scoreStr} — HT/FT missed.` }
    }
  }

  // 14) Straight Win / 1X2 / Basketball & Ice Hockey Winner (incl. OT/SO)
  if (
    mId === '1' ||
    mId === '219' ||
    mId === '406' ||
    mText.includes('1x2') ||
    mText.includes('straight win') ||
    mText.includes('winner')
  ) {
    if (marketOnly.includes('draw') || marketOnly === 'x') {
      return h === a ? { status: 'won', reason: `Draw ${h}-${a} FT — Green!` } : { status: 'lost', reason: `${scoreStr} — Draw missed.` }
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
      effectiveOdds: 1,
      results: [],
      wonCount: 0,
      lostCount: 0,
      halfWonCount: 0,
      halfLostCount: 0,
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

  const detectSettlementSport = (l) => {
    const s = String(l?.sport || '').toLowerCase()
    if (s === 'basketball' || s === 'ice_hockey' || s === 'football') return s
    const mId = String(l?.marketId || l?.rawSelection?.marketId || '')
    if (['219', '223', '225', '227', '228'].includes(mId)) return 'basketball'
    if (mId === '406') return 'ice_hockey'
    const txt = `${l?.league || ''} ${l?.market || ''}`.toLowerCase()
    if (/\b(nba|ncaa|basketball|points\s*\(incl\.?\s*ot\))\b/.test(txt)) return 'basketball'
    if (/\b(nhl|hockey|iihf|incl\.?\s*ot\s*&\s*so)\b/.test(txt)) return 'ice_hockey'
    return 'football'
  }

  const legSports = legs.map(detectSettlementSport)
  const needFootball = legSports.includes('football')
  const needBasketball = legSports.includes('basketball')
  const needHockey = legSports.includes('ice_hockey')

  const [soccerBoards, basketballBoards, hockeyBoards, sbResults] = await Promise.all([
    needFootball ? Promise.all(dates.map((d) => fetchEspnBoard('soccer/all', d))).then((a) => a.flat()) : Promise.resolve([]),
    needBasketball
      ? Promise.all([
          ...dates.map((d) => fetchEspnBoard('basketball/nba', d)),
          ...dates.map((d) => fetchEspnBoard('basketball/mens-college-basketball', d)),
        ]).then((a) => a.flat())
      : Promise.resolve([]),
    needHockey ? Promise.all(dates.map((d) => fetchEspnBoard('hockey/nhl', d))).then((a) => a.flat()) : Promise.resolve([]),
    Promise.all(legs.map((l) => fetchSportyBetEventResult(l.eventId))),
  ])

  const results = legs.map((leg, i) => {
    const sb = sbResults[i]
    const sp = legSports[i]
    const pool = sp === 'basketball' ? basketballBoards : sp === 'ice_hockey' ? hockeyBoards : soccerBoards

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

    // Merge SportyBet & ESPN records cleanly (prefer finished + timeline/corners/cards/shots)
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
      matchResult: resolved,
    }
  })

  const wonCount = results.filter((r) => r.status === 'won').length
  const lostCount = results.filter((r) => r.status === 'lost').length
  const halfWonCount = results.filter((r) => r.status === 'half_won').length
  const halfLostCount = results.filter((r) => r.status === 'half_lost').length
  const voidCount = results.filter((r) => r.status === 'void').length
  const pendingCount = results.filter((r) => r.status === 'pending').length

  let overallStatus = 'IN_PROGRESS'
  if (lostCount > 0) overallStatus = 'CUT'
  else if (pendingCount === 0 && voidCount === results.length) overallStatus = 'VOID'
  else if (pendingCount === 0 && (wonCount + halfWonCount + halfLostCount) > 0) overallStatus = 'WON'

  const effectiveOdds = Number(
    results
      .reduce((acc, r) => acc * getLegEffectiveOddsMultiplier(r.status, r.odds), 1)
      .toFixed(2)
  )

  return {
    overallStatus,
    effectiveOdds,
    wonCount,
    lostCount,
    halfWonCount,
    halfLostCount,
    voidCount,
    pendingCount,
    results,
  }
}
