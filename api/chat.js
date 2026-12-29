/**
 * Vercel Serverless Function: POST /api/chat
 *
 * Interactive Odds Factory Conversational Assistant:
 * 1. "build_ticket": Natural-language accumulator commands (e.g. "100 odds over 1.5 games today")
 * 2. "parse_slip": Paste matches + markets -> resolve live SportyBet lines, audit risk & stats,
 *    flag risky legs (Suggest REMOVE), and enable instant SportyBet booking code generation!
 * 3. "qa": Grounded conversational Q&A & analysis on matches, odds, and risk.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import { callGemini } from './_lib/gemini-client.js'
import picksHandler from './today-sure-picks.js'
import { batchAnalyzeWithOFIAndScraper } from './_lib/ofi-unified-intel.js'
import { CORE_SPORTYBET_MARKET_IDS } from './_lib/allowed-markets.js'
import { verifyGatewayRequest } from './_lib/wa-auth.js'
import { logPicksToLedger } from './_lib/prediction-ledger.js'
import {
  buildFixtureOptaProfile,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
  buildMarketDerivedFootballProfile,
  getEspnMatchesWindow,
  teamsMatch,
} from './_lib/opta-engine.js'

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
  const fetchPage = async (pageNum = 1) => {
    try {
      const mId = CORE_SPORTYBET_MARKET_IDS.join('%2C')
      const resp = await fetch(
        `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${mId}&pageSize=100&pageNum=${pageNum}&timeline=168&_t=${Date.now()}`,
        { headers: SB_HEADERS, signal: AbortSignal.timeout(9000) }
      )
      const txt = await resp.text()
      if (!txt || !txt.trim().startsWith('{')) return { list: [], totalNum: 0 }
      const json = JSON.parse(txt)
      const list = []
      for (const t of (json?.data?.tournaments || [])) {
        const cat = t.categoryName || ''
        for (const ev of (t.events || [])) {
          list.push({
            eventId: ev.eventId,
            homeTeam: ev.homeTeamName,
            awayTeam: ev.awayTeamName,
            league: cat && !String(t.name || '').toLowerCase().includes(cat.toLowerCase()) ? `${cat} · ${t.name}` : (t.name || ''),
            sport: 'football',
            estimateStartTime: ev.estimateStartTime,
            markets: ev.markets || [],
          })
        }
      }
      return { list, totalNum: Number(json?.data?.totalNum || 0) }
    } catch {
      return { list: [], totalNum: 0 }
    }
  }

  const p1 = await fetchPage(1)
  const totalPages = p1.totalNum > 0 ? Math.min(50, Math.max(1, Math.ceil(p1.totalNum / 100))) : 6
  const allLists = [p1.list]
  const BATCH_SIZE = 10
  for (let startPg = 2; startPg <= totalPages; startPg += BATCH_SIZE) {
    const reqs = []
    for (let pg = startPg; pg < Math.min(totalPages + 1, startPg + BATCH_SIZE); pg++) {
      reqs.push(fetchPage(pg))
    }
    const resList = await Promise.all(reqs)
    for (const r of resList) {
      if (r?.list?.length) allLists.push(r.list)
    }
  }

  const seen = new Set()
  const merged = []
  for (const ev of allLists.flat()) {
    if (ev?.eventId && !seen.has(ev.eventId)) {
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
      } else if (w.includes('12') || w.includes('home or away') || w.includes('double chance')) {
        if (mId === '10' && (oLower === 'home/away' || oLower === '12' || oLower.includes('home or away'))) score = 100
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
  const kMatch = lower.match(/(\d+(?:\.\d+)?)\s*k\b(?:\s*(?:odds?|x|multiplier|acca|ticket))?/)
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000)
  const stdMatch = lower.match(/(\d+(?:\.\d+)?)\s*(?:odds?|x|multiplier)\b/)
  if (stdMatch) return parseFloat(stdMatch[1])
  const actionNumMatch = lower.match(/\b(?:book|build|give(?:\s+me)?|make|drop|generate|create)\s+(\d+(?:\.\d+)?)\b/)
  if (actionNumMatch) return parseFloat(actionNumMatch[1])
  if (/\b(?:two|2)\s*thousand\b/.test(lower)) return 2000
  if (/\b(?:one|1)\s*thousand\b/.test(lower)) return 1000
  if (/\bfive\s*hundred\b/.test(lower)) return 500
  return null
}

function extractRequestedMarkets(text = '') {
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/1\s*[*×x]\s*2/g, '1x2')
    .replace(/\bover\s+goals\b/g, 'goals over')

  const markets = []
  const addMarket = (m) => {
    if (!markets.includes(m)) markets.push(m)
  }
  let exactMarketPhrase = ''
  const strictMarketIds = []

  if (normalized.includes('over 1.5') || /\bo1\.?5\b/.test(normalized)) {
    addMarket('goals')
    exactMarketPhrase = 'Over 1.5'
  } else if (normalized.includes('over 2.5') || /\bo2\.?5\b/.test(normalized)) {
    addMarket('goals')
    exactMarketPhrase = 'Over 2.5'
  } else if (normalized.includes('over 0.5') || /\bo0\.?5\b/.test(normalized)) {
    addMarket('goals')
    exactMarketPhrase = 'Over 0.5'
  } else if (normalized.includes('under 2.5') || /\bu2\.?5\b/.test(normalized)) {
    addMarket('goals')
    exactMarketPhrase = 'Under 2.5'
  } else if (normalized.includes('under 3.5') || /\bu3\.?5\b/.test(normalized)) {
    addMarket('goals')
    exactMarketPhrase = 'Under 3.5'
  } else if (/\b(over|under|o\/u|goals?)\b/.test(normalized) && !normalized.includes('corner')) {
    addMarket('goals')
  }

  if (normalized.includes('1h 1x2') || /\b(1st half|first half|half time|halftime|1h)\b/.test(normalized)) {
    addMarket('halves')
    strictMarketIds.push('60')
  }
  if (normalized.includes('double chance') || /\b(1x|x2|12|dc|home or draw|draw or away|away or draw|home or away)\b/.test(normalized)) {
    addMarket('double_chance')
    strictMarketIds.push('10')
    if (/\b(home or away|12)\b/.test(normalized)) {
      exactMarketPhrase = 'Home or Away'
    } else if (/\b(home or draw|1x)\b/.test(normalized)) {
      exactMarketPhrase = 'Home or Draw'
    } else if (/\b(draw or away|away or draw|x2)\b/.test(normalized)) {
      exactMarketPhrase = 'Draw or Away'
    }
  }
  if (
    (normalized.includes('1x2') && !normalized.includes('1h 1x2')) ||
    /\b(straight win|home win|away win|match result|full time result|win only|direct win)\b/.test(normalized)
  ) {
    addMarket('match_result')
    strictMarketIds.push('1')
  }
  if (normalized.includes('1up') || normalized.includes('2up') || normalized.includes('1-up') || normalized.includes('2-up') || normalized.includes('early payout')) {
    addMarket('early_payout')
  }
  if (normalized.includes('corner')) {
    addMarket('corners')
    if (/\b(1st half|first half|1h)\b/.test(normalized)) {
      strictMarketIds.push('177', '900302', '900303')
    } else {
      strictMarketIds.push('166')
    }
  }
  if (/\b(btts|gg|ng|both\s+teams?\s+to\s+score|goal\s*goal)\b/.test(normalized)) {
    addMarket('btts')
    strictMarketIds.push('29')
  }
  if (/\b(dnb|draw\s+no\s+bet)\b/.test(normalized)) {
    addMarket('dnb')
    strictMarketIds.push('11')
  }
  if (/\b(handicap|asian\s+handicap|hcp)\b/.test(normalized)) {
    addMarket('handicap')
    strictMarketIds.push('14', '16')
  }
  if (/\b(card|cards|booking|bookings|yellow\s+card|red\s+card)\b/.test(normalized)) {
    addMarket('cards')
    strictMarketIds.push('136', '137')
  }
  if (/\b(shot|shots|sot|shots\s+on\s+target)\b/.test(normalized)) {
    addMarket('shots')
  }
  if (/\b(combo|1x2\s*&\s*|dc\s*&\s*|win\s*&\s*over|win\s*&\s*gg)\b/.test(normalized)) {
    addMarket('combos')
  }
  if (/\b(team\s+goals?|home\s+over|away\s+over)\b/.test(normalized)) {
    addMarket('team_goals')
  }
  if (/\b(goal\s+streak|in\s+a\s+row|correct\s+score|winning\s+margin|multigoal|odd\/?even|clean\s+sheet|win\s+to\s+nil|both\s+halves)\b/.test(normalized)) {
    addMarket('specials')
  }

  const openEndedMixed = /\b(etc|options|market options|mixed|variety|others|or more|and more|any safe|combine|combo)\b/.test(normalized)
  const explicitStrict = /\bonly\b|\bjust\b|\bstrict(?:ly)?\b|\bno\s+handicap\b|\bdon'?t\s+add\b|\bdon'?t\s+change\s+(?:the\s+)?(?:market|options?)\b|\bkeep\s+(?:the\s+)?(?:market|options?)\b|\bnothing else\b/.test(normalized)

  // If user asks for a single strict market (e.g. "1x2 only") without "etc/options", enforce strictly.
  // If user asks for multiple markets OR mentions "etc/options/mixed", prefer those markets without locking out high-odds builds!
  const strictMarketsOnly =
    explicitStrict ||
    (markets.length === 1 && !openEndedMixed)

  return {
    markets: markets.length > 0 ? markets : ['ALL'],
    exactMarketPhrase: markets.length === 1 ? exactMarketPhrase : '',
    strictMarketIds: strictMarketsOnly && markets.length === 1 ? strictMarketIds : [],
    strictMarketsOnly,
  }
}

const LEAGUE_ALIAS_MAP = [
  { pattern: /\b(turkish|turkey|s[uü]per\s*lig|tff)\b/i, tokens: ['turkey', 'super lig', '1. lig'] },
  { pattern: /\b(epl|english\s+premier|premier\s+league)\b/i, tokens: ['england', 'premier league'] },
  { pattern: /\b(championship|efl\s+championship)\b/i, tokens: ['england', 'championship'] },
  { pattern: /\b(la\s*liga|spanish\s+league|spain)\b/i, tokens: ['spain', 'laliga', 'la liga'] },
  { pattern: /\b(serie\s*a|italian\s+league|italy)\b/i, tokens: ['italy', 'serie a'] },
  { pattern: /\b(bundesliga|german\s+league|germany)\b/i, tokens: ['germany', 'bundesliga'] },
  { pattern: /\b(ligue\s*1|french\s+league|france)\b/i, tokens: ['france', 'ligue 1'] },
  { pattern: /\b(champions\s+league|ucl)\b/i, tokens: ['champions league'] },
  { pattern: /\b(europa\s+league|uel)\b/i, tokens: ['europa league'] },
  { pattern: /\b(conference\s+league|uecl)\b/i, tokens: ['conference league'] },
  { pattern: /\b(saudi|roshn)\b/i, tokens: ['saudi'] },
  { pattern: /\b(nigeria|nigerian|npfl)\b/i, tokens: ['nigeria', 'npfl'] },
  { pattern: /\b(eredivisie|dutch|netherlands|holland)\b/i, tokens: ['netherlands', 'eredivisie'] },
  { pattern: /\b(portugal|portuguese|primeira\s*liga)\b/i, tokens: ['portugal', 'primeira'] },
  { pattern: /\b(scotland|scottish|spfl)\b/i, tokens: ['scotland'] },
  { pattern: /\b(belgium|belgian|jupiler)\b/i, tokens: ['belgium', 'pro league'] },
  { pattern: /\b(brazil|brazilian|brasileir[aã]o)\b/i, tokens: ['brazil'] },
  { pattern: /\b(mls|usa|american\s+league)\b/i, tokens: ['usa', 'mls'] },
  { pattern: /\b(norway|norwegian|eliteserien)\b/i, tokens: ['norway', 'eliteserien'] },
  { pattern: /\b(sweden|swedish|allsvenskan)\b/i, tokens: ['sweden', 'allsvenskan'] },
  { pattern: /\b(japan|japanese|j-?league)\b/i, tokens: ['japan'] },
  { pattern: /\b(south\s+africa|psl)\b/i, tokens: ['south africa'] },
  { pattern: /\b(egypt|egyptian)\b/i, tokens: ['egypt'] },
  { pattern: /\b(morocco|moroccan|botola)\b/i, tokens: ['morocco'] },
  { pattern: /\b(ghana|ghanaian)\b/i, tokens: ['ghana'] },
  { pattern: /\b(austria|austrian)\b/i, tokens: ['austria'] },
  { pattern: /\b(switzerland|swiss)\b/i, tokens: ['switzerland'] },
  { pattern: /\b(denmark|danish|superliga)\b/i, tokens: ['denmark'] },
  { pattern: /\b(greece|greek)\b/i, tokens: ['greece'] },
  { pattern: /\b(poland|polish|ekstraklasa)\b/i, tokens: ['poland'] },
  { pattern: /\b(romania|romanian)\b/i, tokens: ['romania'] },
  { pattern: /\b(argentina|argentine)\b/i, tokens: ['argentina'] },
  { pattern: /\b(mexico|mexican|liga\s*mx)\b/i, tokens: ['mexico'] },
  { pattern: /\b(colombia|colombian)\b/i, tokens: ['colombia'] },
  { pattern: /\b(china|chinese)\b/i, tokens: ['china'] },
  { pattern: /\b(korea|korean|k-?league)\b/i, tokens: ['korea'] },
]

function extractRequestedLeagues(text = '') {
  const tokens = []
  for (const entry of LEAGUE_ALIAS_MAP) {
    if (entry.pattern.test(text)) {
      for (const tok of entry.tokens) {
        if (!tokens.includes(tok)) tokens.push(tok)
      }
    }
  }
  return tokens
}

function pickMatchesLeagueFilters(pick, leagueFilters = []) {
  if (!Array.isArray(leagueFilters) || leagueFilters.length === 0) return true
  const leagueLow = String(pick?.league || '').toLowerCase()
  return leagueFilters.some((f) => {
    const token = String(f || '').toLowerCase().trim()
    return token && leagueLow.includes(token)
  })
}

function heuristicParseIntent(message = '', hasCurrentPicks = false) {
  const lower = message.toLowerCase()
  const isEditCommand =
    hasCurrentPicks &&
    /\b(edit|modify|adjust|update|change|remove\s+risky|drop\s+risky|keep\s+(?:only\s+)?(?:safe|green)|only\s+green|don'?t\s+change\s+(?:the\s+)?(?:market|options?)|keep\s+(?:the\s+)?(?:market|options?)|this\s+slip|game\s+i\s+sent|code\s+i\s+sent)\b/i.test(lower)

  if (isEditCommand) {
    const { markets, exactMarketPhrase, strictMarketIds, strictMarketsOnly } = extractRequestedMarkets(lower)
    return {
      mode: 'edit_slip',
      targetOdds: parseTargetOddsFromText(lower),
      keepGreenOnly: /\b(remove\s+risky|drop\s+risky|keep\s+(?:only\s+)?(?:safe|green)|only\s+green|green\s+only)\b/i.test(lower),
      keepSameMarket: /\b(don'?t\s+change\s+(?:the\s+)?(?:market|options?)|keep\s+(?:the\s+)?(?:same\s+)?(?:market|options?)|same\s+(?:market|options?))\b/i.test(lower) && markets[0] === 'ALL',
      markets,
      strictMarketIds,
      strictMarketsOnly: true,
      exactMarketPhrase,
      leagueFilters: extractRequestedLeagues(message),
    }
  }
  const hasMultipleMatches =
    (message.match(/\bvs\b/gi) || []).length >= 1 ||
    (message.includes(',') && /\b(over|1x|x2|win|gg|btts|dnb|corner|1up|2up)\b/i.test(message) && !/(book|build|give me|generate|odds|markets?\s*options)/i.test(lower)) ||
    message.split('\n').filter((l) => l.trim().length > 4).length >= 2

  if (hasMultipleMatches && !/(give me|build|generate|suggest|find|book)\s+.*?(odds|games|acca|picks|slip)/i.test(lower)) {
    return { mode: 'parse_slip' }
  }

  const parsedTargetOdds = parseTargetOddsFromText(lower)
  const isAskForSlip =
    /\b(give me|build|generate|create|find|drop|book|boom|booming|acca|ticket|slip|odds|picks|sure|make it|rollover)\b/i.test(lower) &&
    !/^(why|what|how|explain|is |can |should )/i.test(lower.trim())

  if (!isAskForSlip && !parsedTargetOdds) return { mode: 'qa' }

  const gamesMatch = lower.match(/(\d+)\s*(?:games|legs|matches|picks)/)
  const { markets, exactMarketPhrase, strictMarketIds, strictMarketsOnly } = extractRequestedMarkets(lower)
  const leagueFilters = extractRequestedLeagues(message)

  const duration = lower.includes('weekend')
    ? 'weekend'
    : lower.includes('today only') || /\btoday\b/.test(lower)
      ? 'today'
      : lower.includes('tomorrow')
        ? 'today_tomorrow'
        : lower.includes('3 days') || lower.includes('72h')
          ? '3days'
          : lower.includes('week')
            ? '1week'
            : 'today_tomorrow'

  return {
    mode: 'build_ticket',
    targetOdds: parsedTargetOdds,
    numGames: gamesMatch ? parseInt(gamesMatch[1], 10) : null,
    sport: 'football',
    duration,
    markets,
    strictMarketIds,
    strictMarketsOnly,
    exactMarketPhrase,
    leagueFilters,
    top10Only: /top\s*10|major\s*leagues?/i.test(lower),
    riskProfile: lower.includes('safe') || lower.includes('banker') || lower.includes('rollover') || lower.includes('low risk') || lower.includes('conservative') || lower.includes('lower-odds')
      ? 'safe'
      : lower.includes('risky') || lower.includes('boom') || lower.includes('high risk') || (parsedTargetOdds && parsedTargetOdds >= 30)
        ? 'booming'
        : 'balanced',
  }
}

function isTopCompetitionName(league = '') {
  const l = String(league || '').toLowerCase()
  return (
    (l.includes('england') && l.includes('premier league')) ||
    (l.includes('spain') && /laliga|la liga/i.test(l)) ||
    (l.includes('italy') && l.includes('serie a')) ||
    (l.includes('germany') && l.includes('bundesliga') && !l.includes('2.')) ||
    (l.includes('france') && l.includes('ligue 1')) ||
    (/champions league|europa league|conference league/i.test(l) && !/afc|caf|concacaf/i.test(l)) ||
    l.includes('eredivisie') ||
    l.includes('primeira liga')
  )
}

async function runBuildTicket(intent, userMessage) {
  const fetchSlate = async (dur) => {
    let payload
    await picksHandler(
      { method: 'GET', query: { duration: dur } },
      { status() { return this }, setHeader() {}, json(d) { payload = d } }
    )
    return payload?.picks || []
  }

  let effectiveDuration = intent.duration || 'today_tomorrow'
  let autoExtendedNote = ''
  let allPicks = await fetchSlate(effectiveDuration)

  const wantedMarkets = Array.isArray(intent.markets) && intent.markets.length > 0 ? intent.markets : ['ALL']
  const strictIds = Array.isArray(intent.strictMarketIds) ? intent.strictMarketIds.map(String) : []
  const strictOnly = Boolean(intent.strictMarketsOnly) || strictIds.length > 0
  const exactPhrase = String(intent.exactMarketPhrase || '').toLowerCase().trim()
  const rawTargetOdds = intent.targetOdds || parseTargetOddsFromText(userMessage)
  const targetOdds = rawTargetOdds ? Math.max(1.5, Math.min(10000, Number(rawTargetOdds))) : null
  const targetLegs = intent.numGames ? Math.max(2, Math.min(35, Number(intent.numGames))) : null

  const wantsMicroOdds =
    exactPhrase.includes('0.5') ||
    /\b(1\.10|1\.12|over\s*0\.5|ultra\s*safe|tiny\s*odds)\b/i.test(userMessage)
  const minQualityProb =
    intent.riskProfile === 'safe'
      ? 0.68
      : targetOdds && targetOdds >= 50
      ? 0.54
      : 0.58
  const minLegOdds = wantsMicroOdds
    ? 1.12
    : targetOdds && targetOdds >= 80
    ? 1.24
    : intent.riskProfile === 'safe'
    ? 1.18
    : 1.21
  const maxLegOdds =
    intent.riskProfile === 'safe'
      ? 1.75
      : targetOdds && targetOdds >= 200
      ? 2.85
      : 2.35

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
    ? 1.54
    : 1.38

  const scoreCandidate = (p) => {
    const prob = p.probability || 0.65
    const edge = Math.max(-0.02, Math.min(0.16, p.edge || 0))
    const oddsRatio = Math.abs(Math.log(Math.max(1.05, p.odds) / Math.max(1.12, idealPerLeg)))
    const oddsFit = Math.max(0, 1 - oddsRatio / 0.72)
    const formBonus = p.optaStats?.homeFormStr && p.optaStats.homeFormStr !== 'N/A' ? 0.09 : 0
    const ofiBonus = p.ofiVersion ? 0.05 : 0
    const fam = String(p.marketFamily || '').toLowerCase()
    const prefBonus = !wantedMarkets.includes('ALL') && wantedMarkets.some((w) => w.toLowerCase() === fam) ? 0.14 : 0
    const volatilePenalty =
      !wantedMarkets.some((w) => w === 'cards' || w === 'combos') && (fam === 'cards' || fam === 'combos')
        ? -0.15
        : 0
    const probWeight = targetOdds && targetOdds >= 100 ? 0.50 : 0.58
    const fitWeight = targetOdds && targetOdds >= 100 ? 0.38 : 0.28
    const isOver05Market = String(p.market || '').toLowerCase().includes('over 0.5')
    const microPenalty = isOver05Market && !wantsMicroOdds ? -0.35 : 0
    return prob * probWeight + oddsFit * fitWeight + edge * 1.15 + formBonus + ofiBonus + prefBonus + volatilePenalty + microPenalty
  }

  const leagueFilters = Array.isArray(intent.leagueFilters) ? intent.leagueFilters.filter(Boolean) : []
  const teamFilters = Array.isArray(intent.teamFilters) ? intent.teamFilters.map((t) => String(t || '').toLowerCase().trim()).filter(Boolean) : []

  const groupEligibleByEvent = (sourcePicks, floorOdds, enforceStrict = strictOnly) => {
    const matches = sourcePicks.filter((p) => {
      if (intent.top10Only && !p.isTop10League && !isTopCompetitionName(p.league)) return false
      if (leagueFilters.length > 0 && !pickMatchesLeagueFilters(p, leagueFilters)) return false
      if (teamFilters.length > 0) {
        const label = `${p.homeTeam || ''} ${p.awayTeam || ''} ${p.matchLabel || ''}`.toLowerCase()
        if (!teamFilters.some((tf) => label.includes(tf))) return false
      }
      const mText = String(p.market || '').toLowerCase()
      if (!wantsMicroOdds && (mText === 'over 0.5 goals' || (mText.includes('over 0.5') && !mText.includes('1h') && !mText.includes('2h') && String(p.marketId || '') === '18'))) {
        return false
      }
      if (exactPhrase) {
        if (exactPhrase === 'home or away') {
          if (!mText.includes('home or away') && !mText.includes('home/away') && !/\b12\b/.test(mText)) return false
        } else if (exactPhrase === 'home or draw') {
          if (!mText.includes('home or draw') && !mText.includes('home/draw') && !/\b1x\b/.test(mText)) return false
        } else if (exactPhrase === 'draw or away') {
          if (!mText.includes('draw or away') && !mText.includes('away or draw') && !mText.includes('draw/away') && !/\bx2\b/.test(mText)) return false
        } else if (!mText.includes(exactPhrase)) {
          return false
        }
      }
      if (enforceStrict && strictIds.length > 0 && !strictIds.includes(String(p.marketId || ''))) return false
      if (enforceStrict && !wantedMarkets.includes('ALL')) {
        const fam = String(p.marketFamily || '').toLowerCase()
        if (!wantedMarkets.some((w) => w.toLowerCase() === fam)) return false
      }
      if (p.optaStats?.trapWarning) return false
      if (typeof p.edge === 'number' && p.edge < -0.015) return false
      if ((p.probability || 0) < minQualityProb) return false
      if (intent.riskProfile === 'safe' && p.odds > 1.75) return false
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
      autoExtendedNote = `Extended to the ${widerDur === '3days' ? '72-hour' : '7-day'} live slate to maximize qualifying ${exactPhrase || 'eligible'} matches toward your ${targetOdds ? `${targetOdds}x ` : ''}target.`
    }
  }

  if (byEvent.size === 0 && (wantedMarkets.some((m) => m !== 'ALL') || exactPhrase || /\b(streak|in\s+a\s+row|corner|card|red\s+card|correct\s+score|margin|multigoal|clean\s+sheet|win\s+to\s+nil|odd\/?even|handicap|shot|combo|team\s+goal)\b/i.test(userMessage))) {
    // Exotic / Specific Market Live Fallback: inspect full SportyBet event markets for matching fixtures
    const uniqueCandidates = []
    const seenCand = new Set()
    for (const p of allPicks) {
      if (seenCand.has(p.eventId)) continue
      if (intent.top10Only && !p.isTop10League && !isTopCompetitionName(p.league)) continue
      if (leagueFilters.length > 0 && !pickMatchesLeagueFilters(p, leagueFilters)) continue
      if (teamFilters.length > 0) {
        const label = `${p.homeTeam || ''} ${p.awayTeam || ''} ${p.matchLabel || ''}`.toLowerCase()
        if (!teamFilters.some((tf) => label.includes(tf))) continue
      }
      seenCand.add(p.eventId)
      uniqueCandidates.push(p)
      if (uniqueCandidates.length >= 12) break
    }
    const fetchedFull = await Promise.all(
      uniqueCandidates.map(async (cand) => {
        try {
          const resp = await fetch(
            `https://www.sportybet.com/api/ng/factsCenter/event?eventId=${encodeURIComponent(cand.eventId)}&productId=3`,
            { headers: SB_HEADERS, signal: AbortSignal.timeout(4500) }
          )
          const txt = await resp.text()
          if (!txt || !txt.trim().startsWith('{')) return null
          const evData = JSON.parse(txt)?.data
          if (!evData) return null
          const matchedLine = matchWantedMarketInEvent(userMessage, evData, cand.homeTeam, cand.awayTeam)
          if (!matchedLine) return null
          return {
            ...cand,
            id: `chat-exotic-${cand.eventId}-${matchedLine.marketId}-${matchedLine.outcomeId}-${matchedLine.specifier || '0'}`,
            market: matchedLine.label,
            marketName: matchedLine.marketName,
            marketFamily: 'specials',
            marketId: matchedLine.marketId,
            outcomeId: matchedLine.outcomeId,
            specifier: matchedLine.specifier,
            odds: matchedLine.odds,
            probability: Math.max(0.08, Math.min(0.92, (1 / matchedLine.odds) * 0.94)),
            edge: 0,
            modelRationale: `${matchedLine.label} (@${matchedLine.odds.toFixed(2)}) matched directly from live SportyBet markets.`,
          }
        } catch {
          return null
        }
      })
    )
    for (const item of fetchedFull) {
      if (item) byEvent.set(item.eventId, [item])
    }
  }

  if (byEvent.size === 0) {
    const scopeText = leagueFilters.length > 0
      ? `requested league (${leagueFilters.join(', ')})`
      : exactPhrase || wantedMarkets.join(', ')
    return {
      success: true,
      mode: 'build_ticket',
      reply: `No qualifying upcoming picks matched ${scopeText} on the live slate right now. Want me to widen to other leagues or adjust your odds/market filters?`,
      slip: null,
    }
  }

  const rawPool = [...byEvent.values()].map((list) => list[0])
  // Add controlled score jitter (±0.0275) among qualified picks so concurrent users requesting the same target odds receive distinct valid slips
  const pool = [...rawPool]
    .map((pick) => ({ pick, rank: scoreCandidate(pick) + (Math.random() - 0.5) * 0.055 }))
    .sort((a, b) => b.rank - a.rank)
    .map((entry) => entry.pick)

  const selected = []
  const familyCounts = {}
  const badgeCounts = {}
  let accOdds = 1.0

  for (const cand of pool) {
    if (selected.length >= maxLegs) break
    const fam = String(cand.marketFamily || 'other')
    const badge = String(cand.badgeLabel || cand.market || fam).toLowerCase()
    const famCap = wantedMarkets.includes('ALL') ? Math.max(2, Math.ceil(maxLegs * 0.25)) : maxLegs
    const badgeCap = wantedMarkets.includes('ALL') ? Math.max(2, Math.ceil(maxLegs * 0.20)) : maxLegs
    // If default line hits family/badge cap, rotate to the event's best alternative from a fresher market
    let chosen = cand
    if (wantedMarkets.includes('ALL') && ((familyCounts[fam] || 0) >= famCap || (badgeCounts[badge] || 0) >= badgeCap)) {
      const evAlts = byEvent.get(cand.eventId) || []
      const diverseAlt = evAlts.find((alt) => {
        const aFam = String(alt.marketFamily || 'other')
        const aBadge = String(alt.badgeLabel || alt.market || aFam).toLowerCase()
        return (familyCounts[aFam] || 0) < famCap && (badgeCounts[aBadge] || 0) < badgeCap
      })
      if (diverseAlt) chosen = diverseAlt
      else if (pool.length - selected.length > 4) continue
    }

    const cFam = String(chosen.marketFamily || 'other')
    const cBadge = String(chosen.badgeLabel || chosen.market || cFam).toLowerCase()
    selected.push(chosen)
    familyCounts[cFam] = (familyCounts[cFam] || 0) + 1
    badgeCounts[cBadge] = (badgeCounts[cBadge] || 0) + 1
    accOdds *= chosen.odds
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
        .filter((a) => a.odds > cur.odds * 1.08 && (a.probability || 0) >= 0.54 && (a.edge ?? 0) >= -0.015 && !a.optaStats?.trapWarning)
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

  const newsMap = await batchAnalyzeWithOFIAndScraper(selected, { maxFixtures: Math.min(10, selected.length), timeoutMs: 2600 }).catch(() => new Map())

  // Gemini ONLY translates OFI structured picks + Scraped News/Form/Stats into human-understandable reasons
  const legSummary = selected.map((p, i) => {
    const newsCtx = newsMap.get(p.eventId) || newsMap.get(`${p.homeTeam} vs ${p.awayTeam}`)
    const formNote = (newsCtx?.homeFormStr || newsCtx?.awayFormStr) ? ` | ScrapedForm:${p.homeTeam}(${newsCtx.homeFormStr || '—'}) vs ${p.awayTeam}(${newsCtx.awayFormStr || '—'})` : ''
    const injuryNote = newsCtx?.injuries?.[0] ? ` | Injury:${newsCtx.injuries[0]}` : ''
    const newsNote = !injuryNote && newsCtx?.bullets?.[0] ? ` | News:${newsCtx.bullets[0]}` : ''
    return `${i + 1}. ID:${p.id} | ${p.matchLabel} (${p.league}) | OFI Pick: ${p.market} @${p.odds} | OFI WinProb:${Math.round((p.probability || 0.65) * 100)}% | Facts:${p.modelRationale || ''}${formNote}${injuryNote}${newsNote}`
  }).join('\n')

  const gem = await callGemini({
    prompt: `User asked: "${userMessage}"
You are the translator for Odds Factory Intelligence (OFI) ML picks.

OFI Built Ticket: ${selected.length} legs, Total Odds ${combinedOdds}x, Survival ${survivalProb}%:
${legSummary}

Provide:
1. "reply": A crisp 2-sentence plain-text overview (NO asterisks or markdown) citing total odds (${combinedOdds}x), hit chance (${survivalProb}%), and honoring strict user constraints${strictOnly ? ' (strictly matched requested market only)' : ''}.
2. "reasons": Map of leg ID -> clear 1-2 sentence human explanation citing only supplied OFI facts & News (never mention "Opta" or "FotMob", prefix with "⚠️ Risky (Consider Swapping): " if WinProb < 55% or odds >= 2.15).

Return ONLY JSON: { "reply": "...", "reasons": { "id": "..." } }`,
    json: true,
    temperature: 0.2,
    maxOutputTokens: 3200,
    timeoutMs: 9500,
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

  await logPicksToLedger(formattedLegs, 'chat-build').catch(() => {})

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
      { method: 'GET', query: { duration: '3days' } },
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
      const txt = await evResp.text()
      const evJson = txt && txt.trim().startsWith('{') ? JSON.parse(txt) : null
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
        rawOfiProb: evalRes.rawOfiProb ?? null,
        edge: evalRes.edge,
        trapWarning: evalRes.trapWarning,
      }
    } else {
      rationale = `OFI market check @${matchedLine.odds.toFixed(2)} (~${Math.round(prob * 100)}% implied hit rate).`
    }

    const isRisky = Boolean(trapWarning) || edge < -0.04 || prob < 0.50 || (matchedLine.odds >= 2.25 && prob < 0.56)
    resolvedPicks.push({
      id: `chat-${matchedEv.eventId}-${matchedLine.marketId}-${matchedLine.outcomeId}-${matchedLine.specifier || '0'}`,
      eventId: matchedEv.eventId,
      matchLabel: `${matchedEv.homeTeam} vs ${matchedEv.awayTeam}`,
      homeTeam: matchedEv.homeTeam,
      awayTeam: matchedEv.awayTeam,
      league: matchedEv.league,
      sport: 'football',
      kickoff: 'Upcoming',
      estimateStartTime: matchedEv.estimateStartTime || fullEvData.estimateStartTime || null,
      ofiVersion: profile?.ofiProfile?.version || null,
      rawModelProbability: optaStats?.rawOfiProb ?? null,
      marketProbability: Number((1 / matchedLine.odds).toFixed(6)),
      market: matchedLine.label,
      marketName: matchedLine.marketName,
      marketFamily: 'other',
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

  await logPicksToLedger(resolvedPicks, 'chat-parse').catch(() => {})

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

async function runEditSlip(intent, userMessage, currentPicks = []) {
  const baseLegs = Array.isArray(currentPicks) ? currentPicks.filter(Boolean) : []
  if (baseLegs.length === 0) {
    return runBuildTicket({ ...intent, mode: 'build_ticket' }, userMessage)
  }

  // 1. Optional filter: keep only green/safe legs
  let workingLegs = intent.keepGreenOnly
    ? baseLegs.filter((p) => !p.isRisky && p.status !== 'RISKY' && p.status !== 'NO_DATA')
    : [...baseLegs]
  if (intent.keepGreenOnly && workingLegs.length === 0) {
    workingLegs = baseLegs.filter((p) => !p.isRisky)
  }
  if (workingLegs.length === 0) {
    return {
      success: true,
      mode: 'edit_slip',
      reply: 'No safe (green) legs remained after removing risky picks. Want me to build a fresh slip instead?',
      slip: null,
    }
  }

  // 2. If user specified a market/outcome (e.g. "home or away") and did NOT say keepSameMarket,
  // convert existing matches strictly to that requested market via live SportyBet event lookup.
  const exactPhrase = String(intent.exactMarketPhrase || '').trim()
  const wantedMarkets = Array.isArray(intent.markets) && intent.markets.length > 0 ? intent.markets : ['ALL']
  const hasMarketChange = !intent.keepSameMarket && (Boolean(exactPhrase) || wantedMarkets[0] !== 'ALL')

  if (hasMarketChange) {
    const wantedDesc = exactPhrase || wantedMarkets.join(' ')
    const converted = await Promise.all(
      workingLegs.map(async (leg) => {
        if (!leg.eventId) return null
        try {
          const resp = await fetch(
            `https://www.sportybet.com/api/ng/factsCenter/event?eventId=${encodeURIComponent(leg.eventId)}&productId=3`,
            { headers: SB_HEADERS, signal: AbortSignal.timeout(4500) }
          )
          const txt = await resp.text()
          if (!txt || !txt.trim().startsWith('{')) return null
          const evData = JSON.parse(txt)?.data
          if (!evData) return null
          const matchedLine = matchWantedMarketInEvent(wantedDesc, evData, leg.homeTeam, leg.awayTeam)
          if (!matchedLine) return null
          if (exactPhrase) {
            const lbl = matchedLine.label.toLowerCase()
            const ep = exactPhrase.toLowerCase()
            if (ep === 'home or away') {
              if (!lbl.includes('home or away') && !lbl.includes('home/away') && !/\b12\b/.test(lbl)) return null
            } else if (!lbl.includes(ep)) {
              return null
            }
          }
          return {
            ...leg,
            market: matchedLine.label,
            marketName: matchedLine.marketName,
            marketId: matchedLine.marketId,
            outcomeId: matchedLine.outcomeId,
            specifier: matchedLine.specifier,
            odds: matchedLine.odds,
            probability: Math.max(0.08, Math.min(0.95, (1 / matchedLine.odds) * 0.945)),
            isRisky: false,
            modelRationale: `Updated to ${matchedLine.label} (@${matchedLine.odds.toFixed(2)}) as requested.`,
          }
        } catch {
          return null
        }
      })
    )
    const validConverted = converted.filter(Boolean)
    if (validConverted.length > 0) {
      workingLegs = validConverted
    }
  }

  let accOdds = workingLegs.reduce((a, p) => a * Number(p.odds || 1), 1)
  const targetOdds = intent.targetOdds ? Math.max(1.2, Math.min(10000, Number(intent.targetOdds))) : null

  // 3. If targetOdds is requested and current legs haven't reached 90% of target,
  // top up with additional fixtures strictly respecting the SAME market/outcome constraint.
  if (targetOdds && accOdds < targetOdds * 0.90) {
    const existingIds = new Set(workingLegs.map((l) => String(l.eventId || '')))
    const dominantPhrase =
      exactPhrase ||
      (intent.keepSameMarket && workingLegs.length > 0
        ? String(workingLegs[0].market || '').split(':').pop()?.trim() || ''
        : '')
    const topUpRes = await runBuildTicket(
      {
        mode: 'build_ticket',
        targetOdds: Number((targetOdds / Math.max(1, accOdds)).toFixed(2)),
        duration: 'today_tomorrow',
        markets: wantedMarkets[0] !== 'ALL' ? wantedMarkets : ['ALL'],
        strictMarketIds: intent.strictMarketIds || [],
        strictMarketsOnly: true,
        exactMarketPhrase: dominantPhrase,
        leagueFilters: intent.leagueFilters || [],
        riskProfile: 'balanced',
      },
      userMessage
    )
    const extraPicks = (topUpRes?.slip?.picks || []).filter((p) => !existingIds.has(String(p.eventId || '')))
    for (const extra of extraPicks) {
      if (accOdds >= targetOdds * 0.94 || workingLegs.length >= 30) break
      workingLegs.push(extra)
      existingIds.add(String(extra.eventId || ''))
      accOdds *= Number(extra.odds || 1)
    }
  }

  const combinedOdds = Number(workingLegs.reduce((a, p) => a * Number(p.odds || 1), 1).toFixed(2))
  const survivalProb = Number((workingLegs.reduce((a, p) => a * (p.probability || 0.62), 1) * 100).toFixed(1))

  await logPicksToLedger(workingLegs, 'chat-edit').catch(() => {})

  return {
    success: true,
    mode: 'edit_slip',
    reply: `Edited your slip (${workingLegs.length} legs · @${combinedOdds.toFixed(2)}x · ~${survivalProb}% hit chance)${exactPhrase ? ` strictly using ${exactPhrase}` : ''}. Ready to book on SportyBet!`,
    slip: {
      title: `Edited Slip · ${combinedOdds.toFixed(2)}x`,
      combinedOdds,
      survivalProb,
      picks: workingLegs,
    },
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const gwAuth = verifyGatewayRequest(req)
  if (!gwAuth.ok) {
    return res.status(401).json({ success: false, error: gwAuth.error })
  }

  let body = req.body || {}
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  const { message = '', history = [], currentPicks = [] } = body
  const userText = String(message || '').trim()
  if (!userText) {
    return res.status(400).json({ success: false, error: 'Missing message' })
  }

  try {
    const recentHistory = (Array.isArray(history) ? history : [])
      .slice(-4)
      .map((h) => `${h.role}: ${String(h.text || '').slice(0, 220)}`)
      .join('\n')

    // Use Gemini as natural-language intent parser + OFI translator
    const aiIntent = await callGemini({
      prompt: `You are the smart natural-language intent parser for Odds Factory (pure Football intelligence).
Understand casual human phrasing, slang, typos, and multi-market requests — never take phrasing overly literally.
Examples:
- "book 100 odds with markets options, over goals, 1 X2, double chance and etc" -> mode:"build_ticket", targetOdds:100, markets:["goals","match_result","double_chance"], strictMarketsOnly:false
- "only 1*2" or "1x2 only" -> mode:"build_ticket", markets:["match_result"], strictMarketIds:["1"], strictMarketsOnly:true
- "safe 5 odds" -> mode:"build_ticket", targetOdds:5, riskProfile:"safe", markets:["ALL"], strictMarketsOnly:false

Classify the user's latest message into ONE of 3 modes:
1. "parse_slip": The user pasted specific matches/teams and markets (to audit or book). Extract "legs": [{ "homeTeam": "...", "awayTeam": "...", "wantedMarket": "..." }].
2. "build_ticket": The user wants Odds Factory to build/book/adjust picks.
   CRITICAL: Only set strictMarketsOnly=true when the user clearly says "only", "just", "strictly", or names ONE single exact market without "etc/options/mixed". If they list multiple markets or say "etc/options/mixed", include ALL named markets and set strictMarketsOnly=false!
   Extract:
   - targetOdds (number|null — expand shorthand: "2k" = 2000, "1.5k" = 1500, "500 odds" = 500, "10x" = 10, "book 100" = 100)
   - numGames (number|null)
   - duration ("today"|"today_tomorrow"|"weekend"|"3days"|"1week")
   - markets (array from ["ALL","match_result","early_payout","double_chance","goals","btts","dnb","handicap","corners","halves","team_goals","cards","shots","combos","specials"] — ALL SportyBet football markets are supported!)
   - strictMarketIds (array: ["1"] ONLY if user strictly wants 1X2 straight win only; ["10"] ONLY if strictly Double Chance only; ["60"] ONLY if strictly 1H 1X2 only; ["166"] ONLY if strictly full-match Corners only; ["177"] ONLY if strictly 1H Corners only; ["29"] ONLY if strictly BTTS/GG only; ["11"] ONLY if strictly Draw No Bet only; else [])
   - strictMarketsOnly (boolean)
   - leagueFilters (array of lowercase country/league names if user asked for specific league(s), e.g. ["turkey", "super lig"] for "Turkish League", ["england", "premier league"] for "EPL", ["saudi"] for "Saudi League"; [] if no specific league requested)
   - teamFilters (array of lowercase team names if user asked for specific team(s) in a build request, else [])
   - top10Only (boolean — true ONLY if user specifically requests Top 10 / major leagues)
   - exactMarketPhrase (e.g. "Over 1.5" ONLY if user asked for an exact line like "over 1.5", else "" for generic "over goals")
   - riskProfile ("safe"|"balanced"|"booming")
3. "qa": User asks a question or explanation.

Recent conversation context:
${recentHistory || 'None'}

Latest user message: "${userText.replace(/"/g, '\\"')}"

Return ONLY valid JSON matching the selected mode fields.`,
      json: true,
      temperature: 0.1,
      maxOutputTokens: 1200,
      timeoutMs: 7000,
    })

    const hasCurrentPicks = Array.isArray(currentPicks) && currentPicks.length > 0
    const heurIntent = heuristicParseIntent(userText, hasCurrentPicks)
    const intent = heurIntent.mode === 'edit_slip'
      ? heurIntent
      : (aiIntent && aiIntent.mode ? { ...aiIntent, sport: 'football' } : heurIntent)
    if (intent.mode === 'build_ticket') {
      if (!intent.targetOdds && heurIntent.targetOdds) intent.targetOdds = heurIntent.targetOdds
      if (!intent.numGames && heurIntent.numGames) intent.numGames = heurIntent.numGames
      // Merge deterministically detected multi-market preferences so casual phrasing like "over goals, 1 X2, double chance and etc" never drops markets
      if (Array.isArray(heurIntent.markets) && heurIntent.markets[0] !== 'ALL') {
        const aiMarkets = Array.isArray(intent.markets) && intent.markets[0] !== 'ALL' ? intent.markets : []
        intent.markets = [...new Set([...heurIntent.markets, ...aiMarkets])]
      }
      if (heurIntent.markets?.length > 1 || /\b(etc|options|mixed|variety)\b/i.test(userText)) {
        intent.strictMarketsOnly = false
        intent.strictMarketIds = []
      }
      // Never lose strict single-market constraints detected deterministically (e.g. "only 1*2")
      if (heurIntent.strictMarketIds?.length && (!intent.strictMarketIds || intent.strictMarketIds.length === 0) && heurIntent.strictMarketsOnly) {
        intent.strictMarketIds = heurIntent.strictMarketIds
        intent.markets = heurIntent.markets
        intent.strictMarketsOnly = true
      }
      if (heurIntent.exactMarketPhrase && !intent.exactMarketPhrase && heurIntent.markets?.length === 1) {
        intent.exactMarketPhrase = heurIntent.exactMarketPhrase
      }
      if (heurIntent.strictMarketsOnly) intent.strictMarketsOnly = true
      if (Array.isArray(heurIntent.leagueFilters) && heurIntent.leagueFilters.length > 0) {
        const aiLeagues = Array.isArray(intent.leagueFilters) ? intent.leagueFilters : []
        intent.leagueFilters = [...new Set([...heurIntent.leagueFilters, ...aiLeagues])]
      }
    }

    if (intent.mode === 'edit_slip') {
      const result = await runEditSlip(intent, userText, currentPicks)
      return res.status(200).json(result)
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
      prompt: `You are Odds Factory's sharp, honest football betting analyst assistant.

ODDS FACTORY KNOWLEDGE BASE (STRICT RULES — NEVER CONTRADICT):
- WHAT WE DO:
  1. Scan live upcoming FOOTBALL matches on SportyBet worldwide (up to 5,000 games across both major & small/unknown leagues).
  2. Analyze fixtures using OFI (Odds Factory Intelligence) ML probabilities, team form, xG, injuries, and news.
  3. Build custom football slips for any target odds (e.g. Lower-Odds Conservative, Daily Rollover, 100+ odds accumulators) across ALL SportyBet football markets (1X2, Double Chance, Over/Under, GG/BTTS, Corners, 1H/2H, Handicaps, Bookings/Cards, Combos, Goal Streaks, Team Totals, 1UP/2UP, etc.).
  4. Generate real SportyBet booking codes (shareCode) and audit existing SportyBet booking codes.
- WHAT WE DO NOT DO (MUST POLITELY DECLINE — NEVER SAY "NO PROBLEM"):
  1. Bookmakers: We ONLY generate and audit **SportyBet** booking codes. We do NOT support Bet9ja, 1xBet, BetKing, MSport, or other bookmaker codes. If a user asks for a Bet9ja (or other bookmaker) code, clearly tell them Odds Factory only supports SportyBet codes, and offer to build/analyze the games with a SportyBet code instead.
  2. Sports: Football only right now (no basketball, tennis, or virtuals).
  3. Never claim fixed/rigged games or 100% guaranteed wins.

Style rules:
- Write clearly in short paragraphs and clean numbered/bulleted lines when listing options (put each point on its own new line!).
- Do NOT use raw Markdown formatting like **bold** or *italic* asterisks unless necessary; clean plain prose with line breaks is preferred.
- Never mention "Opta". Never invent game scores, stats, or odds not in context.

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
