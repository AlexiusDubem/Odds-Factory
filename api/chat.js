/**
 * Vercel Serverless Function: POST /api/chat
 *
 * Interactive Odds Factory Conversational Assistant:
 * 1. "build_ticket": Natural-language accumulator commands (e.g. "100 odds over 1.5 games today")
 * 2. "parse_slip": Paste matches + markets -> resolve live SportyBet lines, audit risk & stats,
 *    flag risky legs (Suggest REMOVE), and enable instant SportyBet booking code generation!
 * 3. "qa": Grounded conversational Q&A & analysis on matches, odds, and risk.
 */

import { callGemini } from './_lib/gemini-client.js'
import picksHandler from './today-sure-picks.js'
import {
  buildFixtureOptaProfile,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
  buildMarketDerivedFootballProfile,
  getEspnMatchesWindow,
  teamsMatch,
} from './_lib/opta-engine.js'
import { evaluateBasketballOutcome, getBasketballMarketFamily } from './_lib/basketball-engine.js'

const SB_HEADERS = {
  'Accept': 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Referer': 'https://www.sportybet.com/ng/',
}

function norm(s = '') {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function teamNameMatchesEvent(queryTeam = '', evHome = '', evAway = '') {
  if (!queryTeam) return false
  return teamsMatch(queryTeam, evHome, '') || teamsMatch(queryTeam, evAway, '')
}

async function fetchLiveSportyEventsDirectory() {
  const fetchList = async (sportId, pageNum = 1) => {
    try {
      const mId = sportId === 'sr:sport:2' ? '219%2C225%2C223' : '1%2C10%2C18'
      const resp = await fetch(
        `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=${encodeURIComponent(sportId)}&marketId=${mId}&pageSize=60&pageNum=${pageNum}&timeline=168&_t=${Date.now()}`,
        { headers: SB_HEADERS, signal: AbortSignal.timeout(9000) }
      )
      const txt = await resp.text()
      if (!txt || !txt.trim().startsWith('{')) return []
      const json = JSON.parse(txt)
      const list = []
      for (const t of (json?.data?.tournaments || [])) {
        for (const ev of (t.events || [])) {
          list.push({
            eventId: ev.eventId,
            homeTeam: ev.homeTeamName,
            awayTeam: ev.awayTeamName,
            league: t.name || ev.sport?.category?.tournament?.name || '',
            sport: sportId === 'sr:sport:2' ? 'basketball' : 'football',
            estimateStartTime: ev.estimateStartTime,
            markets: ev.markets || [],
          })
        }
      }
      return list
    } catch {
      return []
    }
  }

  const [fb1, fb2, fb3, bsk1] = await Promise.all([
    fetchList('sr:sport:1', 1),
    fetchList('sr:sport:1', 2),
    fetchList('sr:sport:1', 3),
    fetchList('sr:sport:2', 1),
  ])
  const seen = new Set()
  const merged = []
  for (const ev of [...fb1, ...fb2, ...fb3, ...bsk1]) {
    if (!seen.has(ev.eventId)) {
      seen.add(ev.eventId)
      merged.push(ev)
    }
  }
  return merged
}

function matchWantedMarketInEvent(wantedText = '', evData = {}, homeTeam = '', awayTeam = '') {
  const w = norm(wantedText)
  const hNorm = norm(homeTeam)
  const aNorm = norm(awayTeam)
  const candidates = []

  for (const m of (evData.markets || [])) {
    const mId = String(m.id)
    const mDesc = m.desc || ''
    const mLower = mDesc.toLowerCase()
    const spec = m.specifier || ''

    for (const o of (m.outcomes || [])) {
      const odds = parseFloat(o.odds)
      if (!odds || isNaN(odds) || odds <= 1.01) continue
      const oDesc = (o.desc || '').trim()
      const oLower = oDesc.toLowerCase()
      const label = `${mDesc}: ${oDesc}`

      let score = 0
      // Check Over/Under lines
      const numMatch = w.match(/(\d+(?:\.\d+)?)/)
      const lineNum = numMatch ? numMatch[1] : null

      if (w.includes('over 1 5') || w.includes('o1 5') || w.includes('over 1.5') || (w.includes('over') && lineNum === '1.5')) {
        if (mId === '18' && spec === 'total=1.5' && oLower.includes('over')) score = 100
      } else if (w.includes('over 2 5') || w.includes('o2 5') || w.includes('over 2.5') || (w.includes('over') && lineNum === '2.5')) {
        if (mId === '18' && spec === 'total=2.5' && oLower.includes('over')) score = 100
      } else if (w.includes('over 0 5') || w.includes('o0 5') || w.includes('over 0.5') || (w.includes('over') && lineNum === '0.5')) {
        if (mId === '18' && spec === 'total=0.5' && oLower.includes('over')) score = 100
      } else if (w.includes('corner') && lineNum) {
        if (mLower.includes('corner') && (spec.includes(lineNum) || oLower.includes(lineNum)) && oLower.includes('over')) score = 95
      } else if (w.includes('corner')) {
        if (mId === '166' && oLower.includes('over 8.5')) score = 80
      } else if (w.includes('btts') || w === 'gg' || w.includes('both teams')) {
        if ((mId === '29' || mLower.includes('gg/ng')) && oLower === 'yes') score = 100
      } else if (w.includes('1up')) {
        if (mId === '60200') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 100
          else if ((w.includes('home') || (hNorm && w.includes(hNorm))) && (oLower === 'home' || o.id === '1')) score = 100
          else if (!w.includes('away') && (oLower === 'home' || o.id === '1')) score = 85
        }
      } else if (w.includes('2up')) {
        if (mId === '60100') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 100
          else if (oLower === 'home' || o.id === '1') score = 90
        }
      } else if (w.includes('1x') || w.includes('home or draw')) {
        if (mId === '10' && (oLower === 'home/draw' || oLower === '1x' || oLower.includes('home or draw'))) score = 100
      } else if (w.includes('x2') || w.includes('away or draw') || w.includes('draw or away')) {
        if (mId === '10' && (oLower === 'draw/away' || oLower === 'x2' || oLower.includes('draw or away'))) score = 100
      } else if (w.includes('12') || w.includes('double chance')) {
        if (mId === '10' && (oLower === 'home/away' || oLower === '12')) score = 95
      } else if (w.includes('dnb') || w.includes('draw no bet')) {
        if (mId === '11') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '2')) score = 95
          else if (oLower === 'home' || o.id === '1') score = 95
        }
      } else if (w.includes('handicap') || w.includes('spread') || /[+-]\d+(?:\.\d+)?/.test(wantedText)) {
        if ((mId === '16' || mId === '223') && lineNum && oLower.includes(lineNum)) score = 90
      } else if (w.includes('over') && lineNum) {
        if ((mId === '18' || mId === '225') && spec.includes(lineNum) && oLower.includes('over')) score = 92
      } else if (w.includes('under') && lineNum) {
        if ((mId === '18' || mId === '225') && spec.includes(lineNum) && oLower.includes('under')) score = 92
      } else if (w === '1' || w === 'home' || w.includes('home win') || w.includes('straight win') || w === 'win' || (hNorm && w.includes(hNorm) && !w.includes('over') && !w.includes('corner'))) {
        if (mId === '1' && (oLower === 'home' || o.id === '1')) score = 96
        else if (mId === '219' && (oLower === 'home' || o.id === '1')) score = 96
      } else if (w === '2' || w === 'away' || w.includes('away win') || (aNorm && w.includes(aNorm) && !w.includes('over') && !w.includes('corner'))) {
        if (mId === '1' && (oLower === 'away' || o.id === '3')) score = 96
        else if (mId === '219' && (oLower === 'away' || o.id === '2')) score = 96
      } else if (w === 'x' || w === 'draw') {
        if (mId === '1' && (oLower === 'draw' || o.id === '2')) score = 96
      }

      // Token overlap backup if not matched specifically
      if (score === 0) {
        const comb = norm(`${mDesc} ${oDesc} ${spec}`)
        const wTokens = w.split(' ').filter((t) => t.length >= 2)
        const hits = wTokens.filter((t) => comb.includes(t)).length
        if (wTokens.length > 0 && hits >= Math.max(1, Math.ceil(wTokens.length * 0.6))) {
          score = 40 + hits * 10
        }
      }

      if (score > 0) {
        candidates.push({
          score,
          marketId: mId,
          marketName: mDesc,
          outcomeId: String(o.id),
          outcomeDesc: oDesc,
          specifier: spec,
          label,
          odds: Number(odds.toFixed(2)),
        })
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score)
  return candidates[0] || null
}

function parseTargetOddsFromText(text = '') {
  const lower = String(text || '').toLowerCase().replace(/,/g, '')
  const kMatch = lower.match(/(\d+(?:\.\d+)?)\s*k\b(?:\s*(?:odds|x|multiplier|acca|ticket))?/)
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000)
  const stdMatch = lower.match(/(\d+(?:\.\d+)?)\s*(?:odds|x|multiplier|odd\b)/)
  if (stdMatch) return parseFloat(stdMatch[1])
  if (/\b(?:two|2)\s*thousand\b/.test(lower)) return 2000
  if (/\b(?:one|1)\s*thousand\b/.test(lower)) return 1000
  if (/\bfive\s*hundred\b/.test(lower)) return 500
  return null
}

function heuristicParseIntent(message = '') {
  const lower = message.toLowerCase()
  const hasMultipleMatches =
    (message.match(/\bvs\b/gi) || []).length >= 1 ||
    (message.includes(',') && /\b(over|1x|x2|win|gg|btts|dnb|corner|1up|2up)\b/i.test(message)) ||
    message.split('\n').filter((l) => l.trim().length > 4).length >= 2

  if (hasMultipleMatches && !/(give me|build|generate|suggest|find)\s+.*?(odds|games|acca|picks|slip)/i.test(lower)) {
    return { mode: 'parse_slip' }
  }

  const parsedTargetOdds = parseTargetOddsFromText(lower)
  const isAskForSlip =
    /\b(give me|build|generate|create|find|drop|boom|booming|acca|ticket|slip|odds|picks|sure|make it)\b/i.test(lower) &&
    !/^(why|what|how|explain|is |can |should )/i.test(lower.trim())

  if (!isAskForSlip) return { mode: 'qa' }

  const gamesMatch = lower.match(/(\d+)\s*(?:games|legs|matches|picks)/)
  let markets = ['ALL']
  let exactMarketPhrase = ''
  if (lower.includes('over 1.5')) {
    markets = ['goals']
    exactMarketPhrase = 'Over 1.5'
  } else if (lower.includes('over 2.5')) {
    markets = ['goals']
    exactMarketPhrase = 'Over 2.5'
  } else if (lower.includes('corner')) {
    markets = ['corners']
  } else if (lower.includes('double chance') || /\b1x\b|\bx2\b/.test(lower)) {
    markets = ['double_chance']
  } else if (lower.includes('1up') || lower.includes('2up')) {
    markets = ['early_payout']
  } else if (lower.includes('btts') || /\bgg\b/.test(lower)) {
    markets = ['btts']
  } else if (lower.includes('1x2') || lower.includes('straight win')) {
    markets = ['match_result']
  }

  const sport = lower.includes('basketball') || lower.includes('nba') ? (lower.includes('football') ? 'all' : 'basketball') : lower.includes('football') ? 'football' : 'all'
  const duration = lower.includes('weekend') ? 'weekend' : lower.includes('tomorrow') ? 'today_tomorrow' : lower.includes('week') ? '1week' : 'today_tomorrow'

  return {
    mode: 'build_ticket',
    targetOdds: parsedTargetOdds,
    numGames: gamesMatch ? parseInt(gamesMatch[1], 10) : null,
    sport,
    duration,
    markets,
    exactMarketPhrase,
    riskProfile: lower.includes('safe') || lower.includes('banker') ? 'safe' : lower.includes('boom') || (parsedTargetOdds && parsedTargetOdds >= 30) ? 'booming' : 'balanced',
  }
}

function isTopCompetitionName(league = '') {
  const l = String(league || '').toLowerCase()
  return /(premier league|laliga|la liga|serie a|bundesliga|ligue 1|champions league|europa league|conference league|eredivisie|primeira liga|nba|euroleague|fa cup|copa del rey|dfb pokal)/i.test(l)
}

async function runBuildTicket(intent, userMessage) {
  const fetchSlate = async (dur) => {
    let payload
    await picksHandler(
      { method: 'GET', query: { duration: dur, sport: intent.sport || 'all' } },
      { status() { return this }, setHeader() {}, json(d) { payload = d } }
    )
    return payload?.picks || []
  }

  let effectiveDuration = intent.duration || 'today_tomorrow'
  let autoExtendedNote = ''
  let allPicks = await fetchSlate(effectiveDuration)

  const wantedMarkets = Array.isArray(intent.markets) && intent.markets.length > 0 ? intent.markets : ['ALL']
  const exactPhrase = String(intent.exactMarketPhrase || '').toLowerCase().trim()
  const rawTargetOdds = intent.targetOdds || parseTargetOddsFromText(userMessage)
  const targetOdds = rawTargetOdds ? Math.max(1.5, Math.min(10000, Number(rawTargetOdds))) : null
  const targetLegs = intent.numGames ? Math.max(2, Math.min(35, Number(intent.numGames))) : null

  const wantsMicroOdds =
    exactPhrase.includes('0.5') ||
    /\b(1\.10|1\.12|over\s*0\.5|ultra\s*safe|tiny\s*odds)\b/i.test(userMessage)
  const minLegOdds = wantsMicroOdds
    ? 1.12
    : targetOdds && targetOdds >= 80
    ? 1.24
    : intent.riskProfile === 'safe'
    ? 1.18
    : 1.21
  const maxLegOdds =
    intent.riskProfile === 'safe'
      ? 1.85
      : targetOdds && targetOdds >= 200
      ? 3.2
      : 2.75

  const maxLegs =
    targetLegs ||
    (targetOdds >= 1000
      ? 34
      : targetOdds >= 300
      ? 30
      : targetOdds >= 80
      ? 25
      : targetOdds >= 25
      ? 18
      : targetOdds >= 10
      ? 14
      : 10)
  const idealPerLeg = targetOdds
    ? Math.min(maxLegOdds, Math.max(minLegOdds, Math.pow(targetOdds, 1 / Math.max(3, Math.min(maxLegs, targetLegs || (targetOdds >= 500 ? 22 : targetOdds >= 80 ? 18 : 12))))))
    : intent.riskProfile === 'safe'
    ? 1.28
    : intent.riskProfile === 'booming'
    ? 1.58
    : 1.38

  const scoreCandidate = (p) => {
    const prob = p.probability || 0.65
    const edge = Math.max(-0.04, Math.min(0.16, p.edge || 0))
    const oddsRatio = Math.abs(Math.log(Math.max(1.05, p.odds) / Math.max(1.12, idealPerLeg)))
    const oddsFit = Math.max(0, 1 - oddsRatio / 0.72)
    const formBonus = p.optaStats?.homeFormStr && p.optaStats.homeFormStr !== 'N/A' ? 0.06 : 0
    const leagueBonus = isTopCompetitionName(p.league) ? 0.04 : 0
    const probWeight = targetOdds && targetOdds >= 100 ? 0.48 : 0.56
    const fitWeight = targetOdds && targetOdds >= 100 ? 0.42 : 0.30
    return prob * probWeight + oddsFit * fitWeight + edge * 1.1 + formBonus + leagueBonus
  }

  const groupEligibleByEvent = (sourcePicks, floorOdds) => {
    const matches = sourcePicks.filter((p) => {
      if (exactPhrase && !String(p.market || '').toLowerCase().includes(exactPhrase)) return false
      if (!wantedMarkets.includes('ALL')) {
        const fam = String(p.marketFamily || '').toLowerCase()
        if (!wantedMarkets.some((w) => w.toLowerCase() === fam)) return false
      }
      if (p.optaStats?.trapWarning && (p.probability || 0) < 0.54) return false
      if (intent.riskProfile === 'safe' && (p.odds > 1.80 || (p.probability || 0) < 0.60)) return false
      return p.odds >= floorOdds && p.odds <= maxLegOdds
    })

    const byEvent = new Map()
    for (const p of matches) {
      if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
      byEvent.get(p.eventId).push(p)
    }
    for (const list of byEvent.values()) {
      list.sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
    }
    return byEvent
  }

  let byEvent = groupEligibleByEvent(allPicks, minLegOdds)
  if (byEvent.size < (targetLegs || 8)) {
    // Soften floor slightly to include @1.16+ only when filtered pool is tight
    const softMap = groupEligibleByEvent(allPicks, 1.15)
    if (softMap.size > byEvent.size) byEvent = softMap
  }

  // If chasing big target odds or weekend games and pool isn't rich enough yet, expand cleanly up to 1week
  const currentMaxAchievable = [...byEvent.values()]
    .map((l) => l[0]?.odds || 1)
    .sort((a, b) => b - a)
    .slice(0, maxLegs)
    .reduce((acc, o) => acc * o, 1)

  if (
    byEvent.size === 0 ||
    (targetOdds && currentMaxAchievable < targetOdds * 0.85 && effectiveDuration !== '1week') ||
    (targetLegs && byEvent.size < targetLegs && effectiveDuration !== '1week')
  ) {
    const widerDur = effectiveDuration === 'today' ? '3days' : '1week'
    const widerPicks = await fetchSlate(widerDur)
    let widerMap = groupEligibleByEvent(widerPicks, minLegOdds)
    if (widerMap.size < (targetLegs || 8)) {
      const softWider = groupEligibleByEvent(widerPicks, 1.15)
      if (softWider.size > widerMap.size) widerMap = softWider
    }
    if (widerMap.size > byEvent.size) {
      byEvent = widerMap
      autoExtendedNote = `Extended to the ${widerDur === '3days' ? '72-hour' : '7-day'} live slate to maximize qualifying ${exactPhrase || 'high-value'} matches toward your ${targetOdds ? `${targetOdds}x ` : ''}target.`
    }
  }

  if (byEvent.size === 0) {
    return {
      success: true,
      mode: 'build_ticket',
      reply: `No qualifying upcoming picks matched those exact criteria (${exactPhrase || wantedMarkets.join(', ')}). Try broader market filters or a longer slate.`,
      slip: null,
    }
  }

  const rawPool = [...byEvent.values()].map((list) => list[0])
  const pool = [...rawPool].sort((a, b) => scoreCandidate(b) - scoreCandidate(a))

  const selected = []
  const familyCounts = {}
  let accOdds = 1.0

  for (const cand of pool) {
    if (selected.length >= maxLegs) break
    const fam = String(cand.marketFamily || 'other')
    // Keep 'ALL' market builds cleanly mixed rather than repeating 20 props of the same family
    const famCap = wantedMarkets.includes('ALL') ? Math.max(4, Math.ceil(maxLegs * 0.34)) : maxLegs
    if ((familyCounts[fam] || 0) >= famCap && pool.length - selected.length > 4) continue

    selected.push(cand)
    familyCounts[fam] = (familyCounts[fam] || 0) + 1
    accOdds *= cand.odds
    if (targetOdds && !targetLegs && accOdds >= targetOdds * 0.94 && selected.length >= 2) break
  }

  // Fill any remaining slots if diversity cap skipped too many while target not yet hit
  if (selected.length < maxLegs && (!targetOdds || accOdds < targetOdds * 0.94)) {
    const pickedIds = new Set(selected.map((s) => s.eventId))
    for (const cand of pool) {
      if (selected.length >= maxLegs) break
      if (pickedIds.has(cand.eventId)) continue
      selected.push(cand)
      pickedIds.add(cand.eventId)
      accOdds *= cand.odds
      if (targetOdds && !targetLegs && accOdds >= targetOdds * 0.94 && selected.length >= 2) break
    }
  }

  // Upgrade pass: if user requested a big target (e.g. 2000x) and accOdds is still below 88% of target,
  // step up selected legs to higher-odds verified lines (>=50% probability) on the same events.
  if (targetOdds && accOdds < targetOdds * 0.88) {
    const upgradeCandidates = []
    for (let i = 0; i < selected.length; i++) {
      const cur = selected[i]
      const alts = byEvent.get(cur.eventId) || []
      const stronger = alts
        .filter((a) => a.odds > cur.odds * 1.08 && (a.probability || 0) >= 0.48 && !a.optaStats?.trapWarning)
        .sort((a, b) => (b.probability || 0) * 0.65 + (b.edge || 0) - ((a.probability || 0) * 0.65 + (a.edge || 0)))[0]
      if (stronger) {
        upgradeCandidates.push({ index: i, cur, stronger, gain: stronger.odds / cur.odds })
      }
    }
    upgradeCandidates.sort((a, b) => (b.stronger.probability || 0) - (a.stronger.probability || 0))
    for (const up of upgradeCandidates) {
      if (accOdds >= targetOdds * 0.96) break
      accOdds = (accOdds / up.cur.odds) * up.stronger.odds
      selected[up.index] = up.stronger
    }
  }

  const combinedOdds = Number(accOdds.toFixed(2))
  const survivalProb = Number((selected.reduce((a, p) => a * (p.probability || 0.65), 1) * 100).toFixed(1))

  // Polish with Gemini Pro for crisp human reasoning + explicit risk callouts
  const legSummary = selected.map((p, i) =>
    `${i + 1}. ID:${p.id} | ${p.matchLabel} (${p.league}) | ${p.market} @${p.odds} | WinProb:${Math.round((p.probability || 0.65) * 100)}% | Base:${p.modelRationale || ''}`
  ).join('\n')

  const gem = await callGemini({
    prompt: `User asked: "${userMessage}"

Built Ticket: ${selected.length} legs, Total Odds ${combinedOdds}x, Survival ${survivalProb}%:
${legSummary}

Provide:
1. "reply": A warm, clear 2-sentence plain-text overview (NO asterisks or markdown) noting total odds (${combinedOdds}x), estimated hit chance (${survivalProb}%), and warning honestly if high leg count/odds raises upset risk.
2. "reasons": Map of leg ID -> clear, human-understandable 1-2 sentence explanation (no "Opta" mention, prefix with "⚠️ Risky (Suggest Remove): " if WinProb < 55% or odds >= 2.15).

Return ONLY JSON: { "reply": "...", "reasons": { "id": "..." } }`,
    json: true,
    temperature: 0.25,
    maxOutputTokens: 3500,
    timeoutMs: 11000,
  })

  const formattedLegs = selected.map((p) => {
    const probPct = Math.round((p.probability || 0.65) * 100)
    const isRisky = probPct < 55 || p.odds >= 2.15 || Boolean(p.optaStats?.trapWarning)
    const gemReason = gem?.reasons?.[p.id]
    const cleanReason = (typeof gemReason === 'string' && gemReason.length > 12 && !/opta/i.test(gemReason))
      ? gemReason
      : (p.modelRationale || `${p.matchLabel}: calibrated at ${probPct}% hit probability.`)
    return {
      ...p,
      probability: p.probability || 0.65,
      isRisky,
      riskNote: isRisky ? 'Consider removing or swapping for lower odds if chasing higher ticket safety.' : null,
      modelRationale: isRisky && !cleanReason.startsWith('⚠️') ? `⚠️ Risky (Suggest Remove): ${cleanReason}` : cleanReason,
    }
  })

  return {
    success: true,
    mode: 'build_ticket',
    reply: [autoExtendedNote, gem?.reply || `Built a ${formattedLegs.length}-leg ticket at @${combinedOdds.toFixed(2)}x combined odds (${survivalProb}% ticket win probability). Review any flagged legs below or hit Get SportyBet Code.`].filter(Boolean).join(' '),
    slip: {
      title: `Chat Builder · ${combinedOdds.toFixed(2)}x (${formattedLegs.length} Legs)`,
      combinedOdds,
      survivalProb,
      picks: formattedLegs,
    },
  }
}

async function runParseAndAuditSlip(userMessage, parsedLegsFromAi = []) {
  // Extract match/market pairs if Gemini didn't supply or reinforce
  let items = Array.isArray(parsedLegsFromAi) && parsedLegsFromAi.length > 0 ? parsedLegsFromAi : []
  if (items.length === 0) {
    const rawLines = userMessage
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 4 && !/^(give|code|sporty|please|pls|check|audit|book)/i.test(s))
    items = rawLines.map((line) => {
      const vsParts = line.split(/\s+vs\.?\s+/i)
      if (vsParts.length >= 2) {
        return { homeTeam: vsParts[0].trim(), awayTeam: vsParts[1].split(/\s+(?:over|under|1x|x2|win|gg|btts|dnb|corner|1up|2up)/i)[0].trim(), wantedMarket: line }
      }
      return { homeTeam: line.split(' ')[0], awayTeam: '', wantedMarket: line }
    })
  }

  const [directory, espnMatches] = await Promise.all([
    fetchLiveSportyEventsDirectory(),
    getEspnMatchesWindow(3).catch(() => []),
  ])
  // Merge picksHandler directory so recently fetched events are always matched immediately
  try {
    let cachedSlate
    await picksHandler(
      { method: 'GET', query: { duration: '3days', sport: 'all' } },
      { status() { return this }, setHeader() {}, json(d) { cachedSlate = d } }
    )
    const dirIds = new Set(directory.map((d) => d.eventId))
    for (const p of (cachedSlate?.picks || [])) {
      if (!dirIds.has(p.eventId)) {
        dirIds.add(p.eventId)
        directory.push({
          eventId: p.eventId,
          homeTeam: p.homeTeam,
          awayTeam: p.awayTeam,
          league: p.league,
          sport: p.sport || 'football',
          markets: [],
        })
      }
    }
  } catch {}

  const resolvedPicks = []
  const unmatched = []

  for (let i = 0; i < items.slice(0, 15).length; i++) {
    const item = items[i]
    const hQ = item.homeTeam || ''
    const aQ = item.awayTeam || ''
    const mQ = item.wantedMarket || item.rawQuery || ''

    const matchedEv = directory.find((ev) => {
      if (hQ && aQ) {
        return (teamNameMatchesEvent(hQ, ev.homeTeam, ev.awayTeam) && teamNameMatchesEvent(aQ, ev.homeTeam, ev.awayTeam))
      }
      return teamNameMatchesEvent(hQ || aQ, ev.homeTeam, ev.awayTeam)
    })

    if (!matchedEv) {
      unmatched.push(`${hQ}${aQ ? ` vs ${aQ}` : ''} (${mQ || 'pick'})`)
      continue
    }

    // Fetch full SportyBet markets for this exact event
    let fullEvData = { markets: matchedEv.markets || [] }
    try {
      const evResp = await fetch(
        `https://www.sportybet.com/api/ng/factsCenter/event?eventId=${encodeURIComponent(matchedEv.eventId)}&productId=3&_t=${Date.now()}`,
        { headers: SB_HEADERS, signal: AbortSignal.timeout(6000) }
      )
      const evJson = await evResp.json()
      if (evJson?.data?.markets) fullEvData = evJson.data
    } catch {}

    const matchedLine = matchWantedMarketInEvent(mQ, fullEvData, matchedEv.homeTeam, matchedEv.awayTeam)
    if (!matchedLine) {
      unmatched.push(`${matchedEv.homeTeam} vs ${matchedEv.awayTeam} (could not find market "${mQ}")`)
      continue
    }

    let prob = Math.max(0.08, Math.min(0.95, (1 / matchedLine.odds) * 0.945))
    let edge = 0
    let trapWarning = null
    let rationale = ''
    let optaStats = null

    if (matchedEv.sport === 'basketball') {
      const bEval = evaluateBasketballOutcome(
        matchedLine.marketId,
        matchedLine.marketName,
        matchedLine.specifier,
        matchedLine.outcomeId,
        matchedLine.outcomeDesc,
        matchedLine.odds,
        null,
        null,
        matchedEv.homeTeam,
        matchedEv.awayTeam,
        matchedEv.league
      )
      prob = bEval.calibratedProb
      edge = bEval.edge
      rationale = bEval.rationale
    } else {
      let profile = await buildFixtureOptaProfile(
        { homeTeam: matchedEv.homeTeam, awayTeam: matchedEv.awayTeam, leagueName: matchedEv.league },
        [],
        false,
        espnMatches
      ).catch(() => null)
      if (!profile) {
        profile = buildMarketDerivedFootballProfile({
          homeTeam: matchedEv.homeTeam,
          awayTeam: matchedEv.awayTeam,
          leagueName: matchedEv.league,
          eventObj: fullEvData,
        })
      }
      if (profile) {
        const evalRes = evaluateMarketWithOpta(
          profile,
          matchedLine.marketId,
          matchedLine.marketName,
          matchedLine.outcomeDesc,
          matchedLine.specifier,
          matchedLine.odds,
          matchedEv.homeTeam,
          matchedEv.awayTeam
        )
        prob = evalRes.blendedProb
        edge = evalRes.edge
        trapWarning = evalRes.trapWarning
        rationale = buildOptaPunditRationale(
          profile,
          matchedLine.marketName,
          matchedLine.outcomeDesc,
          matchedEv.homeTeam,
          matchedEv.awayTeam,
          matchedEv.league,
          matchedLine.specifier,
          matchedLine.odds
        )
        optaStats = {
          homeRank: profile.homeRank,
          awayRank: profile.awayRank,
          homeXgPerGame: profile.homeXgPerGame,
          awayXgPerGame: profile.awayXgPerGame,
          projectedTotalXg: profile.projectedTotalXg,
          homeFormStr: profile.homeFormStr,
          awayFormStr: profile.awayFormStr,
          optaProb: evalRes.optaProb,
          edge: evalRes.edge,
          trapWarning: evalRes.trapWarning,
        }
      } else {
        rationale = `SportyBet market price @${matchedLine.odds.toFixed(2)} (~${Math.round(prob * 100)}% implied hit rate).`
      }
    }

    const isRisky = Boolean(trapWarning) || edge < -0.04 || prob < 0.50 || (matchedLine.odds >= 2.25 && prob < 0.56)
    resolvedPicks.push({
      id: `chat-${matchedEv.eventId}-${matchedLine.marketId}-${matchedLine.outcomeId}-${matchedLine.specifier || '0'}`,
      eventId: matchedEv.eventId,
      matchLabel: `${matchedEv.homeTeam} vs ${matchedEv.awayTeam}`,
      homeTeam: matchedEv.homeTeam,
      awayTeam: matchedEv.awayTeam,
      league: matchedEv.league,
      sport: matchedEv.sport,
      kickoff: 'Upcoming',
      market: matchedLine.label,
      marketName: matchedLine.marketName,
      marketFamily: matchedEv.sport === 'basketball' ? getBasketballMarketFamily(matchedLine.marketId, matchedLine.marketName) : 'other',
      marketId: matchedLine.marketId,
      outcomeId: matchedLine.outcomeId,
      specifier: matchedLine.specifier,
      odds: matchedLine.odds,
      probability: prob,
      edge,
      ev: Number((prob * matchedLine.odds - 1).toFixed(3)),
      confidenceScore: Math.round(prob * 100),
      confidenceTier: prob >= 0.72 ? 1 : prob >= 0.55 ? 2 : 3,
      optaStats,
      isRisky,
      riskNote: isRisky ? 'High risk detected — consider removing this leg before booking.' : null,
      modelRationale: isRisky && !rationale.startsWith('⚠️') ? `⚠️ Risky (Suggest Remove): ${rationale}` : rationale,
    })
  }

  if (resolvedPicks.length === 0) {
    return {
      success: true,
      mode: 'parse_slip',
      reply: `I couldn't find live upcoming SportyBet fixtures matching: ${unmatched.join(', ')}. Double-check team names or confirm those matches haven't already kicked off.`,
      slip: null,
    }
  }

  const combinedOdds = Number(resolvedPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
  const survivalProb = Number((resolvedPicks.reduce((a, p) => a * p.probability, 1) * 100).toFixed(1))
  const riskyCount = resolvedPicks.filter((p) => p.isRisky).length

  return {
    success: true,
    mode: 'parse_slip',
    reply: `Matched and audited ${resolvedPicks.length} live SportyBet game${resolvedPicks.length > 1 ? 's' : ''}${unmatched.length > 0 ? ` (${unmatched.length} unavailable: ${unmatched.join('; ')})` : ''}. Combined odds: @${combinedOdds.toFixed(2)}x (${survivalProb}% ticket win chance). ${riskyCount > 0 ? `⚠️ ${riskyCount} risky pick${riskyCount > 1 ? 's' : ''} flagged for removal before generating your booking code.` : 'Every leg looks clean — ready to generate your SportyBet booking code!'}`,
    slip: {
      title: `Audited Custom Slip · ${combinedOdds.toFixed(2)}x`,
      combinedOdds,
      survivalProb,
      picks: resolvedPicks,
    },
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { message = '', history = [], currentPicks = [] } = req.body || {}
  const userText = String(message || '').trim()
  if (!userText) {
    return res.status(400).json({ success: false, error: 'Missing message' })
  }

  try {
    const recentHistory = (Array.isArray(history) ? history : [])
      .slice(-4)
      .map((h) => `${h.role}: ${String(h.text || '').slice(0, 220)}`)
      .join('\n')

    // Use Gemini Pro to understand natural language, slang ("2k odds", "booming", follow-ups) and classify intent cleanly
    const aiIntent = await callGemini({
      prompt: `You are the natural-language intent parser for Odds Factory, a Nigerian & global sports betting analyst assistant.
Classify the user's latest message into ONE of 3 modes:
1. "parse_slip": The user pasted one or more specific matches/teams and markets (asking to check, audit, analyze, or generate a SportyBet code for those games). Extract "legs": [{ "homeTeam": "...", "awayTeam": "...", "wantedMarket": "..." }].
2. "build_ticket": The user is asking Odds Factory to build/recommend/adjust picks or an accumulator (including follow-ups like "make it 2k odds", "give me 2,000 odds for the weekend", "sure 50 odds", "10x NBA + football", "booming weekend ticket").
   Extract:
   - targetOdds (number|null — IMPORTANT: expand shorthand! "2k odds" or "2k" = 2000, "1.5k" = 1500, "5k" = 5000, "500 odds" = 500, "10x" = 10)
   - numGames (number|null)
   - sport ("all"|"football"|"basketball")
   - duration ("today"|"today_tomorrow"|"weekend"|"3days"|"1week")
   - markets (array from ["ALL","early_payout","goals","double_chance","match_result","btts","team_goals","corners","combos","basketball_winner","basketball_totals","basketball_spread"])
   - exactMarketPhrase (e.g. "Over 1.5" if explicitly requested, else "")
   - riskProfile ("safe"|"balanced"|"booming")
3. "qa": User is asking a question, explanation, follow-up question about a pick/ticket, or general betting advice.

Recent conversation context:
${recentHistory || 'None'}

Latest user message: "${userText.replace(/"/g, '\\"')}"

Return ONLY valid JSON matching the selected mode fields.`,
      json: true,
      temperature: 0.1,
      maxOutputTokens: 1200,
      timeoutMs: 7000,
    })

    const heurIntent = heuristicParseIntent(userText)
    const intent = aiIntent && aiIntent.mode ? { ...aiIntent } : heurIntent
    if (intent.mode === 'build_ticket' && !intent.targetOdds && heurIntent.targetOdds) {
      intent.targetOdds = heurIntent.targetOdds
    }

    if (intent.mode === 'parse_slip') {
      const result = await runParseAndAuditSlip(userText, intent.legs)
      return res.status(200).json(result)
    }

    if (intent.mode === 'build_ticket') {
      const result = await runBuildTicket(intent, userText)
      return res.status(200).json(result)
    }

    // Conversational QA grounded in active slip / live picks
    const contextPicks = Array.isArray(currentPicks) && currentPicks.length > 0
      ? currentPicks.slice(0, 15).map((p) => `- ${p.matchLabel}: ${p.market} @${p.odds} (${Math.round((p.probability || 0.65) * 100)}% win chance) — ${p.modelRationale || ''}`).join('\n')
      : 'No active slip attached.'

    const qaAnswer = await callGemini({
      prompt: `You are Odds Factory's friendly, sharp sports betting analyst assistant.
Style rules:
- Write clearly in short paragraphs and clean numbered/bulleted lines when listing options (put each point on its own new line!).
- Do NOT use raw Markdown formatting like **bold** or *italic* asterisks unless necessary; clean plain prose with line breaks is preferred.
- Never mention "Opta". Never invent game scores, stats, or odds not in context.
- Odds Factory supports building tickets up to 2,000+ odds (e.g. "Build a 2k odds weekend acca") as well as conservative bankers or pasting custom slips for a SportyBet booking code.

Active Slip Context:
${contextPicks}

Conversation History:
${(history || []).slice(-6).map((h) => `${h.role}: ${h.text}`).join('\n')}

User: ${userText}`,
      json: false,
      temperature: 0.35,
      maxOutputTokens: 1000,
      timeoutMs: 8500,
    })

    return res.status(200).json({
      success: true,
      mode: 'qa',
      reply: qaAnswer || 'Ask me to build a ticket (e.g. "Give me 10x Over 1.5 football picks today") or paste your matches & markets and I will audit every leg and get your SportyBet booking code!',
      slip: null,
    })
  } catch (err) {
    console.error('Chat API error:', err)
    return res.status(500).json({ success: false, error: err?.message || 'Chat engine error' })
  }
}
