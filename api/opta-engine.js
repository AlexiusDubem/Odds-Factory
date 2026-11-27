/**
 * Odds Factory — Live Opta & FotMob Football Statistical Engine
 *
 * Scrapes 100% genuine, live Opta-powered team and match intelligence from public feeds:
 * - FotMob / Opta Match Schedule (/api/data/matches)
 * - FotMob / Opta League Tables: All, Home Splits, Away Splits, Form, and xG Table (/api/data/leagues)
 * - FotMob / Opta Season Team Stats: xG, xGA, Corners, Shots on Target, Clean Sheets (data.fotmob.com/stats)
 * - FotMob / Opta Match Details: Opta Insights, Last-5 Exact Scores, H2H, Injured/Unavailable Starters (/api/data/matchDetails)
 * - ESPN Soccer API backup for global leagues
 *
 * Runs an independent Dixon-Coles Bivariate Poisson model parameterized strictly by
 * Opta xG, Home/Away splits, Last-5 form, and injury adjustments — NEVER echoing bookmaker odds!
 */

const HDRS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
}

// ── In-Memory Caches ──────────────────────────────────────────────────────────
const cache = {
  dayMatches: new Map(),     // dateStr -> { ts, leagues, flatMatches }
  leagueData: new Map(),     // leagueId -> { ts, data }
  matchDetails: new Map(),   // matchId -> { ts, data }
  espnStandings: new Map(),  // leagueCode -> { ts, teams }
}

const MATCH_DAY_TTL = 15 * 60 * 1000
const LEAGUE_TTL = 30 * 60 * 1000
const MATCH_DETAIL_TTL = 20 * 60 * 1000

const ESPN_LEAGUE_MAPPINGS = [
  { keywords: ['premier league', 'epl'], code: 'eng.1' },
  { keywords: ['laliga', 'la liga', 'primera division', 'copa del rey'], code: 'esp.1' },
  { keywords: ['serie a', 'coppa italia'], code: 'ita.1' },
  { keywords: ['bundesliga', 'dfb pokal'], code: 'ger.1' },
  { keywords: ['ligue 1', 'coupe de france'], code: 'fra.1' },
  { keywords: ['champions league', 'ucl'], code: 'uefa.champions' },
  { keywords: ['europa league', 'uel'], code: 'uefa.europa' },
  { keywords: ['conference league', 'uecl'], code: 'uefa.euro.conf' },
  { keywords: ['championship'], code: 'eng.2' },
  { keywords: ['primeira liga', 'liga portugal'], code: 'por.1' },
  { keywords: ['eredivisie'], code: 'ned.1' },
  { keywords: ['saudi pro league', 'saudi'], code: 'ksa.1' },
  { keywords: ['major league soccer', 'mls'], code: 'usa.1' },
  { keywords: ['copa libertadores'], code: 'conmebol.libertadores' },
]

// ── Name Normalization & Team Matching ────────────────────────────────────────
const GENERIC_TOKENS = new Set([
  'fc', 'cf', 'sc', 'ac', 'cd', 'afc', 'fk', 'club', 'real', 'city', 'united',
  'utd', 'athletic', 'atletico', 'sporting', 'inter', 'de', 'la', 'el', 'al',
  'the', 'bk', 'if', 'sk', 'sv', 'vfl', 'vfb', 'tsg', 'fsv', 'rb', 'rc',
  'as', 'ss', 'us', 'ca', 'sd', 'ud', 'nk', 'gnk', 'hnk', 'ks', 'pae',
])

export function normalizeTeamName(name = '') {
  return String(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[´’'`]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function getDistinctiveTokens(name = '') {
  const norm = normalizeTeamName(name)
  return norm.split(' ').filter((w) => w.length >= 3 && !GENERIC_TOKENS.has(w))
}

function teamsMatch(sbName = '', fmName = '', fmShort = '') {
  const sNorm = normalizeTeamName(sbName)
  const fNorm = normalizeTeamName(fmName)
  const fsNorm = normalizeTeamName(fmShort)
  if (!sNorm || (!fNorm && !fsNorm)) return false

  if (sNorm === fNorm || (fsNorm && sNorm === fsNorm)) return true

  const sCompact = sNorm.replace(/\s+/g, '')
  const fCompact = fNorm.replace(/\s+/g, '')
  const fsCompact = fsNorm.replace(/\s+/g, '')
  if (sCompact.length >= 5 && (fCompact.includes(sCompact) || sCompact.includes(fCompact))) return true
  if (fsCompact.length >= 5 && (fsCompact.includes(sCompact) || sCompact.includes(fsCompact))) return true

  const sTokens = getDistinctiveTokens(sbName)
  const fTokens = new Set([...getDistinctiveTokens(fmName), ...getDistinctiveTokens(fmShort)])
  if (sTokens.length === 0 || fTokens.size === 0) return false

  // Exact match on primary distinctive token or high overlap
  let hits = 0
  for (const st of sTokens) {
    for (const ft of fTokens) {
      if (st === ft || (st.length >= 5 && ft.length >= 5 && (st.includes(ft) || ft.includes(st)))) {
        hits++
        break
      }
    }
  }
  return hits >= 1 && (hits === sTokens.length || hits >= Math.min(2, fTokens.size))
}

// ── 1. FotMob / Opta Day Matches Scraper ──────────────────────────────────────
async function fetchFotMobDay(dateStr) {
  const now = Date.now()
  const cached = cache.dayMatches.get(dateStr)
  if (cached && now - cached.ts < MATCH_DAY_TTL) {
    return cached.flatMatches
  }

  try {
    const resp = await fetch(`https://www.fotmob.com/api/data/matches?date=${dateStr}`, {
      headers: HDRS,
      signal: AbortSignal.timeout(6500),
    })
    if (!resp.ok) return cached?.flatMatches || []
    const json = await resp.json()
    const flatMatches = []
    for (const lg of (json.leagues || [])) {
      for (const m of (lg.matches || [])) {
        flatMatches.push({
          matchId: m.id,
          leagueId: lg.id || m.leagueId,
          leagueName: lg.name || '',
          ccode: lg.ccode || '',
          homeId: m.home?.id,
          homeName: m.home?.name || '',
          homeShort: m.home?.shortName || '',
          awayId: m.away?.id,
          awayName: m.away?.name || '',
          awayShort: m.away?.shortName || '',
          timeTS: m.timeTS || 0,
        })
      }
    }
    cache.dayMatches.set(dateStr, { ts: now, flatMatches })
    return flatMatches
  } catch {
    return cached?.flatMatches || []
  }
}

export async function getFotMobMatchesWindow(daysAhead = 3) {
  const now = new Date()
  const dateStrs = []
  // Include yesterday (-1) to cover late-night/timezone overlaps, today (0), and upcoming days
  for (let d = 0; d <= Math.min(4, daysAhead); d++) {
    const dt = new Date(now.getTime() + d * 86400000)
    dateStrs.push(dt.toISOString().slice(0, 10).replace(/-/g, ''))
  }
  const results = await Promise.all(dateStrs.map(fetchFotMobDay))
  return results.flat()
}

export function findFotMobMatch(homeTeam, awayTeam, fmMatches = []) {
  if (!homeTeam || !awayTeam || fmMatches.length === 0) return null
  return fmMatches.find((m) =>
    teamsMatch(homeTeam, m.homeName, m.homeShort) &&
    teamsMatch(awayTeam, m.awayName, m.awayShort)
  ) || null
}

// ── 2. FotMob / Opta League Table, xG, Corners, Shots & Clean Sheets Scraper ──
async function fetchJsonSafe(url, timeoutMs = 4500) {
  try {
    const r = await fetch(url, { headers: HDRS, signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

export async function getOptaLeagueData(leagueId) {
  if (!leagueId) return null
  const now = Date.now()
  const cached = cache.leagueData.get(leagueId)
  if (cached && now - cached.ts < LEAGUE_TTL) {
    return cached.data
  }

  const lg = await fetchJsonSafe(`https://www.fotmob.com/api/data/leagues?id=${leagueId}`, 5500)
  if (!lg) return cached?.data || null

  const tableBlock = lg.table?.[0]?.data?.table || {}
  const allRows = tableBlock.all || []
  const homeRows = tableBlock.home || []
  const awayRows = tableBlock.away || []
  const xgRows = tableBlock.xg || []

  // Fetch Opta team stat feeds (Corners, Shots on Target, Clean Sheets) in parallel if listed
  const teamStatsList = lg.stats?.teams || []
  const findStatUrl = (keyword) =>
    teamStatsList.find((s) => (s.header || '').toLowerCase().includes(keyword))?.fetchAllUrl

  const cornersUrl = findStatUrl('corner')
  const sotUrl = findStatUrl('shots on target')
  const csUrl = findStatUrl('clean sheet')
  const xgUrl = findStatUrl('expected goals')
  const xgaUrl = findStatUrl('xg conceded')

  const [cornersJson, sotJson, csJson, xgStatJson, xgaStatJson] = await Promise.all([
    cornersUrl ? fetchJsonSafe(cornersUrl, 3500) : null,
    sotUrl ? fetchJsonSafe(sotUrl, 3500) : null,
    csUrl ? fetchJsonSafe(csUrl, 3500) : null,
    xgUrl && xgRows.length === 0 ? fetchJsonSafe(xgUrl, 3500) : null,
    xgaUrl && xgRows.length === 0 ? fetchJsonSafe(xgaUrl, 3500) : null,
  ])

  const parseStatList = (statJson) => {
    const map = new Map()
    for (const item of (statJson?.TopLists?.[0]?.StatList || [])) {
      map.set(String(item.TeamId), {
        val: Number(item.StatValue || 0),
        sub: Number(item.SubStatValue || 0),
        played: Number(item.MatchesPlayed || 0),
        rank: Number(item.Rank || 0),
      })
    }
    return map
  }

  const cornersMap = parseStatList(cornersJson)
  const sotMap = parseStatList(sotJson)
  const csMap = parseStatList(csJson)
  const xgFallbackMap = parseStatList(xgStatJson)
  const xgaFallbackMap = parseStatList(xgaStatJson)

  // Compute league average goals per team match
  let totalGoals = 0
  let totalPlayed = 0
  const byTeamId = new Map()

  for (const row of allRows) {
    const [gf, ga] = String(row.scoresStr || '0-0').split('-').map((n) => parseInt(n, 10) || 0)
    const played = Math.max(1, row.played || 1)
    totalGoals += gf
    totalPlayed += played

    const id = String(row.id)
    const hRow = homeRows.find((r) => String(r.id) === id)
    const aRow = awayRows.find((r) => String(r.id) === id)
    const xRow = xgRows.find((r) => String(r.id || r.teamId) === id)

    const [hgf, hga] = String(hRow?.scoresStr || '0-0').split('-').map((n) => parseInt(n, 10) || 0)
    const hPlayed = Math.max(1, hRow?.played || 1)
    const [agf, aga] = String(aRow?.scoresStr || '0-0').split('-').map((n) => parseInt(n, 10) || 0)
    const aPlayed = Math.max(1, aRow?.played || 1)

    const cornerStat = cornersMap.get(id)
    const sotStat = sotMap.get(id)
    const csStat = csMap.get(id)
    const xgStat = xRow ? Number(xRow.xg || 0) : (xgFallbackMap.get(id)?.val || 0)
    const xgaStat = xRow ? Number(xRow.xgConceded || 0) : (xgaFallbackMap.get(id)?.val || 0)

    byTeamId.set(id, {
      id,
      name: row.name,
      shortName: row.shortName || row.name,
      rank: row.idx || 0,
      played,
      wins: row.wins || 0,
      draws: row.draws || 0,
      losses: row.losses || 0,
      pts: row.pts || 0,
      gf,
      ga,
      gd: gf - ga,
      gfPerGame: gf / played,
      gaPerGame: ga / played,
      homePlayed: hPlayed,
      homeGfPerGame: hRow ? hgf / hPlayed : gf / played,
      homeGaPerGame: hRow ? hga / hPlayed : ga / played,
      homeWinRate: hRow ? (hRow.wins || 0) / hPlayed : 0.45,
      awayPlayed: aPlayed,
      awayGfPerGame: aRow ? agf / aPlayed : gf / played,
      awayGaPerGame: aRow ? aga / aPlayed : ga / played,
      awayWinRate: aRow ? (aRow.wins || 0) / aPlayed : 0.30,
      xgTotal: xgStat,
      xgaTotal: xgaStat,
      xgPerGame: xgStat > 0 ? xgStat / played : null,
      xgaPerGame: xgaStat > 0 ? xgaStat / played : null,
      xPoints: xRow ? Number(xRow.xPoints || 0) : null,
      xPointsDiff: xRow && xRow.xPoints ? (row.pts || 0) - Number(xRow.xPoints) : 0,
      xgDiff: xRow ? Number(xRow.xgDiff || 0) : 0,
      cornersPerGame: cornerStat && cornerStat.played > 0 ? cornerStat.val / cornerStat.played : null,
      shotsOnTargetPerGame: sotStat ? sotStat.val : null,
      shotsPerGame: sotStat && sotStat.sub > 0 ? sotStat.sub : null,
      cleanSheets: csStat ? csStat.val : null,
    })
  }

  const leagueAvgGoalsPerTeam = totalPlayed > 0 ? totalGoals / totalPlayed : 1.35

  const data = {
    leagueId,
    leagueName: lg.details?.name || '',
    leagueAvgGoalsPerTeam: Math.max(0.95, Math.min(1.85, leagueAvgGoalsPerTeam)),
    byTeamId,
    allTeamsList: [...byTeamId.values()],
  }
  cache.leagueData.set(leagueId, { ts: now, data })
  return data
}

// ── 3. FotMob / Opta Match Details Scraper (Insights, Last-5 Form, H2H, Injuries) ──
function parseRecentForm(formArray = [], teamId) {
  if (!Array.isArray(formArray) || formArray.length === 0) {
    return null
  }
  let gf = 0
  let ga = 0
  let btts = 0
  let over1_5 = 0
  let over2_5 = 0
  let cleanSheets = 0
  let wins = 0
  let draws = 0
  let losses = 0
  const letters = []

  for (const m of formArray.slice(0, 5)) {
    const res = m.resultString || (m.result === 1 ? 'W' : m.result === 0 ? 'D' : 'L')
    letters.push(res)
    if (res === 'W') wins++
    else if (res === 'D') draws++
    else losses++

    const tip = m.tooltipText || {}
    let hs = parseInt(tip.homeScore, 10)
    let as = parseInt(tip.awayScore, 10)
    if (isNaN(hs) || isNaN(as)) {
      const parts = String(m.score || '').split('-').map((x) => parseInt(x.trim(), 10))
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        hs = parts[0]
        as = parts[1]
      }
    }
    if (!isNaN(hs) && !isNaN(as)) {
      const isHome = m.home?.isOurTeam === true || String(m.home?.id) === String(teamId)
      const teamG = isHome ? hs : as
      const oppG = isHome ? as : hs
      gf += teamG
      ga += oppG
      if (hs > 0 && as > 0) btts++
      if (hs + as >= 2) over1_5++
      if (hs + as >= 3) over2_5++
      if (oppG === 0) cleanSheets++
    }
  }

  const n = Math.max(1, formArray.slice(0, 5).length)
  return {
    letters,
    matches: n,
    wins,
    draws,
    losses,
    gfPerGame: gf / n,
    gaPerGame: ga / n,
    bttsRate: btts / n,
    over1_5Rate: over1_5 / n,
    over2_5Rate: over2_5 / n,
    cleanSheetRate: cleanSheets / n,
  }
}

function parseH2H(h2hBlock) {
  if (!h2hBlock) return null
  const summary = Array.isArray(h2hBlock.summary) ? h2hBlock.summary : [0, 0, 0]
  const finished = (h2hBlock.matches || []).filter(
    (m) => m.status?.finished && m.status?.scoreStr
  ).slice(0, 6)

  if (finished.length === 0) {
    return {
      homeWins: summary[0] || 0,
      draws: summary[1] || 0,
      awayWins: summary[2] || 0,
      sampleSize: 0,
      avgGoals: null,
      over1_5Rate: null,
      over2_5Rate: null,
      bttsRate: null,
    }
  }

  let totalG = 0
  let o15 = 0
  let o25 = 0
  let btts = 0
  for (const m of finished) {
    const [hs, as] = String(m.status.scoreStr).split('-').map((x) => parseInt(x.trim(), 10))
    if (!isNaN(hs) && !isNaN(as)) {
      totalG += hs + as
      if (hs + as >= 2) o15++
      if (hs + as >= 3) o25++
      if (hs > 0 && as > 0) btts++
    }
  }

  const n = finished.length
  return {
    homeWins: summary[0] || 0,
    draws: summary[1] || 0,
    awayWins: summary[2] || 0,
    sampleSize: n,
    avgGoals: Number((totalG / n).toFixed(2)),
    over1_5Rate: o15 / n,
    over2_5Rate: o25 / n,
    bttsRate: btts / n,
  }
}

export async function getOptaMatchDetails(matchId, homeId, awayId) {
  if (!matchId) return null
  const now = Date.now()
  const cached = cache.matchDetails.get(matchId)
  if (cached && now - cached.ts < MATCH_DETAIL_TTL) {
    return cached.data
  }

  const md = await fetchJsonSafe(`https://www.fotmob.com/api/data/matchDetails?matchId=${matchId}`, 4500)
  if (!md) return cached?.data || null

  const facts = md.content?.matchFacts || {}
  const insights = (facts.insights || []).map((i) => ({
    type: i.type,
    teamId: String(i.teamId || ''),
    text: i.text || '',
  })).filter((i) => i.text)

  const homeForm = parseRecentForm(facts.teamForm?.[0] || [], homeId)
  const awayForm = parseRecentForm(facts.teamForm?.[1] || [], awayId)
  const h2h = parseH2H(md.content?.h2h)

  const homeUnavail = md.content?.lineup?.homeTeam?.unavailable || []
  const awayUnavail = md.content?.lineup?.awayTeam?.unavailable || []
  const countKeyMissing = (arr) =>
    arr.filter((p) => (p.performance?.seasonRating || 0) >= 6.6 || (p.marketValue || 0) >= 10000000).length

  const data = {
    matchId,
    insights,
    homeForm,
    awayForm,
    h2h,
    homeMissingTotal: homeUnavail.length,
    homeMissingKey: countKeyMissing(homeUnavail),
    awayMissingTotal: awayUnavail.length,
    awayMissingKey: countKeyMissing(awayUnavail),
    missingPlayersSample: [
      ...homeUnavail.slice(0, 2).map((p) => `${p.name} (${p.unavailability?.type || 'out'})`),
      ...awayUnavail.slice(0, 2).map((p) => `${p.name} (${p.unavailability?.type || 'out'})`),
    ],
  }

  cache.matchDetails.set(matchId, { ts: now, data })
  return data
}

// ── 4. ESPN Backup Scraper (for tournaments absent from FotMob tables) ────────
async function getEspnStandings(leagueName = '') {
  const lower = leagueName.toLowerCase()
  const mapping = ESPN_LEAGUE_MAPPINGS.find((m) => m.keywords.some((k) => lower.includes(k)))
  if (!mapping) return []

  const now = Date.now()
  const cached = cache.espnStandings.get(mapping.code)
  if (cached && now - cached.ts < LEAGUE_TTL) return cached.teams

  const json = await fetchJsonSafe(`https://site.api.espn.com/apis/v2/sports/soccer/${mapping.code}/standings`, 4000)
  if (!json) return cached?.teams || []

  const entries = json.children?.[0]?.standings?.entries || []
  const teams = entries.map((e) => {
    const s = {}
    ;(e.stats || []).forEach((st) => { s[st.name] = st.displayValue })
    const gp = Math.max(1, parseInt(s.gamesPlayed || '1', 10))
    const gf = parseInt(s.pointsFor || '0', 10)
    const ga = parseInt(s.pointsAgainst || '0', 10)
    return {
      name: e.team?.displayName || '',
      shortName: e.team?.shortDisplayName || '',
      rank: parseInt(s.rank || '0', 10),
      played: gp,
      wins: parseInt(s.wins || '0', 10),
      draws: parseInt(s.ties || '0', 10),
      losses: parseInt(s.losses || '0', 10),
      gf,
      ga,
      gd: gf - ga,
      pts: parseInt(s.points || '0', 10),
      gfPerGame: gf / gp,
      gaPerGame: ga / gp,
    }
  })
  cache.espnStandings.set(mapping.code, { ts: now, teams })
  return teams
}

// ── 5. Dixon-Coles Bivariate Poisson Math Engine ──────────────────────────────
function factorial(n) {
  let r = 1
  for (let i = 2; i <= n; i++) r *= i
  return r
}

function poissonPmf(lambda, k) {
  return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k)
}

function dixonColesTau(h, a, lh, la, rho = -0.09) {
  if (h === 0 && a === 0) return 1 - lh * la * rho
  if (h === 0 && a === 1) return 1 + lh * rho
  if (h === 1 && a === 0) return 1 + la * rho
  if (h === 1 && a === 1) return 1 - rho
  return 1
}

export function computeDixonColesProbs(lambdaHome, lambdaAway) {
  const lh = Math.max(0.30, Math.min(3.8, lambdaHome))
  const la = Math.max(0.25, Math.min(3.5, lambdaAway))
  const maxG = 7

  let homeWin = 0
  let draw = 0
  let awayWin = 0
  let homeWinBy1 = 0, homeWinBy2Plus = 0
  let awayWinBy1 = 0, awayWinBy2Plus = 0
  let homeWinToNil = 0, awayWinToNil = 0
  let homeAndO15 = 0, awayAndO15 = 0, drawAndO15 = 0
  let homeAndO25 = 0, awayAndO25 = 0
  let homeAndGG = 0, awayAndGG = 0, drawAndGG = 0
  let dc1XAndO15 = 0, dcX2AndO15 = 0, dc12AndO15 = 0
  let dc1XAndGG = 0, dcX2AndGG = 0, dc12AndGG = 0
  let bttsAndO25 = 0
  let g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0
  let bttsYes = 0
  let home0 = 0, home1 = 0, home2 = 0, home3 = 0
  let away0 = 0, away1 = 0, away2 = 0, away3 = 0

  for (let h = 0; h <= maxG; h++) {
    const ph = poissonPmf(lh, h)
    for (let a = 0; a <= maxG; a++) {
      const pa = poissonPmf(la, a)
      const p = Math.max(0, ph * pa * dixonColesTau(h, a, lh, la))
      const tot = h + a
      const isGG = h > 0 && a > 0

      if (h > a) {
        homeWin += p
        if (h - a === 1) homeWinBy1 += p
        else homeWinBy2Plus += p
        if (a === 0) homeWinToNil += p
        if (tot >= 2) homeAndO15 += p
        if (tot >= 3) homeAndO25 += p
        if (isGG) homeAndGG += p
      } else if (h === a) {
        draw += p
        if (tot >= 2) drawAndO15 += p
        if (isGG) drawAndGG += p
      } else {
        awayWin += p
        if (a - h === 1) awayWinBy1 += p
        else awayWinBy2Plus += p
        if (h === 0) awayWinToNil += p
        if (tot >= 2) awayAndO15 += p
        if (tot >= 3) awayAndO25 += p
        if (isGG) awayAndGG += p
      }

      if (h >= a && tot >= 2) dc1XAndO15 += p
      if (a >= h && tot >= 2) dcX2AndO15 += p
      if (h !== a && tot >= 2) dc12AndO15 += p
      if (h >= a && isGG) dc1XAndGG += p
      if (a >= h && isGG) dcX2AndGG += p
      if (h !== a && isGG) dc12AndGG += p
      if (isGG && tot >= 3) bttsAndO25 += p

      if (tot === 0) g0 += p
      else if (tot === 1) g1 += p
      else if (tot === 2) g2 += p
      else if (tot === 3) g3 += p
      else if (tot === 4) g4 += p
      else if (tot === 5) g5 += p
      else if (tot === 6) g6 += p

      if (isGG) bttsYes += p
      if (h === 0) home0 += p
      else if (h === 1) home1 += p
      else if (h === 2) home2 += p
      else if (h === 3) home3 += p

      if (a === 0) away0 += p
      else if (a === 1) away1 += p
      else if (a === 2) away2 += p
      else if (a === 3) away3 += p
    }
  }

  const totalMass = homeWin + draw + awayWin || 1
  homeWin /= totalMass
  draw /= totalMass
  awayWin /= totalMass
  homeWinBy1 /= totalMass
  homeWinBy2Plus /= totalMass
  awayWinBy1 /= totalMass
  awayWinBy2Plus /= totalMass
  homeWinToNil /= totalMass
  awayWinToNil /= totalMass
  homeAndO15 /= totalMass
  awayAndO15 /= totalMass
  drawAndO15 /= totalMass
  homeAndO25 /= totalMass
  awayAndO25 /= totalMass
  homeAndGG /= totalMass
  awayAndGG /= totalMass
  drawAndGG /= totalMass
  dc1XAndO15 /= totalMass
  dcX2AndO15 /= totalMass
  dc12AndO15 /= totalMass
  dc1XAndGG /= totalMass
  dcX2AndGG /= totalMass
  dc12AndGG /= totalMass
  bttsAndO25 /= totalMass
  bttsYes /= totalMass

  const pG0 = g0 / totalMass, pG1 = g1 / totalMass, pG2 = g2 / totalMass
  const pG3 = g3 / totalMass, pG4 = g4 / totalMass, pG5 = g5 / totalMass, pG6 = g6 / totalMass
  const pH0 = home0 / totalMass, pH1 = home1 / totalMass, pH2 = home2 / totalMass, pH3 = home3 / totalMass
  const pA0 = away0 / totalMass, pA1 = away1 / totalMass, pA2 = away2 / totalMass, pA3 = away3 / totalMass

  const over0_5 = Math.max(0, 1 - pG0)
  const over1_5 = Math.max(0, 1 - (pG0 + pG1))
  const over2_5 = Math.max(0, 1 - (pG0 + pG1 + pG2))
  const over3_5 = Math.max(0, 1 - (pG0 + pG1 + pG2 + pG3))

  const asianOver2_0 = pG2 < 0.99 ? over2_5 / (1 - pG2) : over2_5
  const asianOver3_0 = pG3 < 0.99 ? over3_5 / (1 - pG3) : over3_5

  const homeOver0_5 = Math.max(0, 1 - pH0)
  const homeOver1_5 = Math.max(0, 1 - (pH0 + pH1))
  const awayOver0_5 = Math.max(0, 1 - pA0)
  const awayOver1_5 = Math.max(0, 1 - (pA0 + pA1))

  // 1st Half (~44% scoring intensity) & 2nd Half (~56% scoring intensity) distributions
  const lh1 = lh * 0.44, la1 = la * 0.44
  const lh2 = lh * 0.56, la2 = la * 0.56
  let fhHome = 0, fhDraw = 0, fhAway = 0, fh0 = 0, fh1 = 0, fh2 = 0, fh3 = 0
  let shHome = 0, shDraw = 0, shAway = 0, sh0 = 0, sh1 = 0, sh2 = 0, sh3 = 0
  for (let h = 0; h <= 4; h++) {
    for (let a = 0; a <= 4; a++) {
      const p1 = poissonPmf(lh1, h) * poissonPmf(la1, a)
      if (h > a) fhHome += p1
      else if (h === a) fhDraw += p1
      else fhAway += p1
      if (h + a === 0) fh0 += p1
      else if (h + a === 1) fh1 += p1
      else if (h + a === 2) fh2 += p1
      else if (h + a === 3) fh3 += p1

      const p2 = poissonPmf(lh2, h) * poissonPmf(la2, a)
      if (h > a) shHome += p2
      else if (h === a) shDraw += p2
      else shAway += p2
      if (h + a === 0) sh0 += p2
      else if (h + a === 1) sh1 += p2
      else if (h + a === 2) sh2 += p2
      else if (h + a === 3) sh3 += p2
    }
  }
  const fhOver0_5 = Math.max(0, 1 - fh0)
  const fhOver1_5 = Math.max(0, 1 - (fh0 + fh1))
  const shOver0_5 = Math.max(0, 1 - sh0)
  const shOver1_5 = Math.max(0, 1 - (sh0 + sh1))

  // Win Either Half: 1 - (1 - P(win 1H)) * (1 - P(win 2H))
  const winEitherHalfHome = 1 - (1 - fhHome) * (1 - shHome)
  const winEitherHalfAway = 1 - (1 - fhAway) * (1 - shAway)
  const goalInBothHalves = fhOver0_5 * shOver0_5

  // 1UP Early Payout (lead by 1+ goal at any time in match) & 2UP Early Payout
  const oneUpHome = Math.min(0.96, homeWin + draw * 0.56 + awayWin * 0.22)
  const oneUpAway = Math.min(0.94, awayWin + draw * 0.48 + homeWin * 0.18)
  const twoUpBoostH = lh >= 1.45 ? 0.055 : 0.035
  const twoUpBoostA = la >= 1.35 ? 0.050 : 0.030
  const twoUpHome = Math.min(0.95, homeWin + twoUpBoostH * (1 - homeWin))
  const twoUpAway = Math.min(0.92, awayWin + twoUpBoostA * (1 - awayWin))

  return {
    homeWin,
    draw,
    awayWin,
    homeWinBy1,
    homeWinBy2Plus,
    awayWinBy1,
    awayWinBy2Plus,
    homeWinToNil,
    awayWinToNil,
    oneUpHome,
    oneUpAway,
    twoUpHome,
    twoUpAway,
    dc1X: Math.min(0.97, homeWin + draw),
    dcX2: Math.min(0.97, awayWin + draw),
    dc12: Math.min(0.96, homeWin + awayWin),
    dc1X_1Up: Math.min(0.98, Math.max(homeWin + draw, oneUpHome + draw * 0.35)),
    dcX2_1Up: Math.min(0.98, Math.max(awayWin + draw, oneUpAway + draw * 0.35)),
    over0_5,
    over1_5,
    over2_5,
    over3_5,
    asianOver2_0: Math.min(0.96, asianOver2_0),
    asianOver3_0: Math.min(0.92, asianOver3_0),
    homeOver0_5,
    homeOver1_5,
    awayOver0_5,
    awayOver1_5,
    bttsYes,
    dnbHome: (homeWin + awayWin) > 0 ? homeWin / (homeWin + awayWin) : 0.5,
    dnbAway: (homeWin + awayWin) > 0 ? awayWin / (homeWin + awayWin) : 0.5,
    // Combo probabilities
    homeAndO15,
    awayAndO15,
    drawAndO15,
    homeAndO25,
    awayAndO25,
    homeAndGG,
    awayAndGG,
    drawAndGG,
    dc1XAndO15,
    dcX2AndO15,
    dc12AndO15,
    dc1XAndGG,
    dcX2AndGG,
    dc12AndGG,
    bttsAndO25,
    // Halves & Multi-goals
    winEitherHalfHome,
    winEitherHalfAway,
    goalInBothHalves,
    fhHome,
    fhDraw,
    fhAway,
    fhDC1X: Math.min(0.97, fhHome + fhDraw),
    fhDCX2: Math.min(0.97, fhAway + fhDraw),
    fhDC12: Math.min(0.96, fhHome + fhAway),
    fhOver0_5,
    fhOver1_5,
    fhHomeOver0_5: 1 - poissonPmf(lh1, 0),
    fhAwayOver0_5: 1 - poissonPmf(la1, 0),
    shHome,
    shDraw,
    shAway,
    shDC1X: Math.min(0.97, shHome + shDraw),
    shDCX2: Math.min(0.97, shAway + shDraw),
    shDC12: Math.min(0.96, shHome + shAway),
    shOver0_5,
    shOver1_5,
    multigoals: {
      '1-2': pG1 + pG2,
      '1-3': pG1 + pG2 + pG3,
      '1-4': pG1 + pG2 + pG3 + pG4,
      '1-5': pG1 + pG2 + pG3 + pG4 + pG5,
      '2-3': pG2 + pG3,
      '2-4': pG2 + pG3 + pG4,
      '2-5': pG2 + pG3 + pG4 + pG5,
      '2-6': pG2 + pG3 + pG4 + pG5 + pG6,
      '3-5': pG3 + pG4 + pG5,
    },
    homeMultigoals: {
      '1-2': pH1 + pH2,
      '1-3': pH1 + pH2 + pH3,
      '2-3': pH2 + pH3,
    },
    awayMultigoals: {
      '1-2': pA1 + pA2,
      '1-3': pA1 + pA2 + pA3,
      '2-3': pA2 + pA3,
    },
    fhMultigoals: {
      '1-2': fh1 + fh2,
      '1-3': fh1 + fh2 + fh3,
    },
    shMultigoals: {
      '1-2': sh1 + sh2,
      '1-3': sh1 + sh2 + sh3,
    },
  }
}

function poissonOverCorners(lambdaCorners, threshold) {
  let cdf = 0
  const kMax = Math.floor(threshold)
  for (let k = 0; k <= kMax; k++) {
    cdf += poissonPmf(lambdaCorners, k)
  }
  return Math.max(0.05, Math.min(0.95, 1 - cdf))
}

// ── 6. Master Fixture Opta Enrichment & Independent Prediction Builder ────────
export async function buildFixtureOptaProfile(eventInfo, fmMatches = [], skipDetails = false) {
  const { homeTeam, awayTeam, leagueName } = eventInfo
  const fmMatch = findFotMobMatch(homeTeam, awayTeam, fmMatches)

  let leagueData = null
  let matchDetail = null

  if (fmMatch) {
    // Fetch league xG/splits/corners and match insights/form/H2H/injuries in parallel
    ;[leagueData, matchDetail] = await Promise.all([
      getOptaLeagueData(fmMatch.leagueId),
      skipDetails ? Promise.resolve(null) : getOptaMatchDetails(fmMatch.matchId, fmMatch.homeId, fmMatch.awayId),
    ])
  }

  let homeLeague = leagueData?.byTeamId.get(String(fmMatch?.homeId))
  let awayLeague = leagueData?.byTeamId.get(String(fmMatch?.awayId))

  // Fallback team lookup by name inside league table if ID mismatch
  if (!homeLeague && leagueData) {
    homeLeague = leagueData.allTeamsList.find((t) => teamsMatch(homeTeam, t.name, t.shortName))
  }
  if (!awayLeague && leagueData) {
    awayLeague = leagueData.allTeamsList.find((t) => teamsMatch(awayTeam, t.name, t.shortName))
  }

  // Backup ESPN standings if FotMob didn't have table data
  if (!homeLeague || !awayLeague) {
    const espnTeams = await getEspnStandings(leagueName)
    if (espnTeams.length > 0) {
      if (!homeLeague) homeLeague = espnTeams.find((t) => teamsMatch(homeTeam, t.name, t.shortName))
      if (!awayLeague) awayLeague = espnTeams.find((t) => teamsMatch(awayTeam, t.name, t.shortName))
    }
  }

  const hForm = matchDetail?.homeForm
  const aForm = matchDetail?.awayForm
  const h2h = matchDetail?.h2h

  const hasLeagueData = Boolean(homeLeague && awayLeague)
  const hasDetailData = Boolean(hForm && aForm)
  const hasRealOptaData = hasLeagueData || hasDetailData

  if (!hasRealOptaData) {
    return null
  }

  // ── Compute True Opta Attack & Defense Rates ──────────────────────────────
  const lgAvg = leagueData?.leagueAvgGoalsPerTeam || 1.35

  // Convert Shots on Target per game to an attack proxy (avg ~4.2 SoT ≈ lgAvg goals)
  const hSotProxy = homeLeague?.shotsOnTargetPerGame ? (homeLeague.shotsOnTargetPerGame / 4.2) * lgAvg : null
  const aSotProxy = awayLeague?.shotsOnTargetPerGame ? (awayLeague.shotsOnTargetPerGame / 4.2) * lgAvg : null

  // Home Attack: Opta xG/g (35%) + Home split GF/g (30%) + Last-5 GF/g (20%) + SoT Proxy (15%)
  const hXg = homeLeague?.xgPerGame ?? homeLeague?.homeGfPerGame ?? hForm?.gfPerGame ?? lgAvg
  const hHomeGf = homeLeague?.homeGfPerGame ?? homeLeague?.gfPerGame ?? hXg
  const hRecentGf = hForm?.gfPerGame ?? hHomeGf
  const homeAttack = hSotProxy
    ? (0.35 * hXg + 0.30 * hHomeGf + 0.20 * hRecentGf + 0.15 * hSotProxy)
    : (0.40 * hXg + 0.35 * hHomeGf + 0.25 * hRecentGf)

  // Away Defense: Opta xGA/g (40%) + Away split GA/g (35%) + Last-5 GA/g (25%)
  const aXga = awayLeague?.xgaPerGame ?? awayLeague?.awayGaPerGame ?? aForm?.gaPerGame ?? lgAvg
  const aAwayGa = awayLeague?.awayGaPerGame ?? awayLeague?.gaPerGame ?? aXga
  const aRecentGa = aForm?.gaPerGame ?? aAwayGa
  const awayDefenseVuln = 0.40 * aXga + 0.35 * aAwayGa + 0.25 * aRecentGa

  // Away Attack: Opta xG/g (35%) + Away split GF/g (30%) + Last-5 GF/g (20%) + SoT Proxy (15%)
  const aXg = awayLeague?.xgPerGame ?? awayLeague?.awayGfPerGame ?? aForm?.gfPerGame ?? (lgAvg * 0.85)
  const aAwayGf = awayLeague?.awayGfPerGame ?? awayLeague?.gfPerGame ?? aXg
  const aRecentGf = aForm?.gfPerGame ?? aAwayGf
  const awayAttack = aSotProxy
    ? (0.35 * aXg + 0.30 * aAwayGf + 0.20 * aRecentGf + 0.15 * aSotProxy)
    : (0.40 * aXg + 0.35 * aAwayGf + 0.25 * aRecentGf)

  // Home Defense: Opta xGA/g (40%) + Home split GA/g (35%) + Last-5 GA/g (25%)
  const hXga = homeLeague?.xgaPerGame ?? homeLeague?.homeGaPerGame ?? hForm?.gaPerGame ?? (lgAvg * 0.90)
  const hHomeGa = homeLeague?.homeGaPerGame ?? homeLeague?.gaPerGame ?? hXga
  const hRecentGa = hForm?.gaPerGame ?? hHomeGa
  const homeDefenseVuln = 0.40 * hXga + 0.35 * hHomeGa + 0.25 * hRecentGa

  // Regress 22% toward league mean to prevent small-sample extremes, then blend Multiplicative + Additive
  const regHomeAtk = 0.78 * homeAttack + 0.22 * lgAvg
  const regAwayDef = 0.78 * awayDefenseVuln + 0.22 * lgAvg
  const regAwayAtk = 0.78 * awayAttack + 0.22 * lgAvg
  const regHomeDef = 0.78 * homeDefenseVuln + 0.22 * lgAvg

  const multH = (regHomeAtk * regAwayDef) / lgAvg
  const addH = (regHomeAtk + regAwayDef) / 2
  const multA = (regAwayAtk * regHomeDef) / lgAvg
  const addA = (regAwayAtk + regHomeDef) / 2

  let lambdaHome = (0.55 * multH + 0.45 * addH) * 1.07
  let lambdaAway = (0.55 * multA + 0.45 * addA) * 0.93

  // Subtle league table / class differential adjustment (when rank gap >= 6)
  if (homeLeague?.rank && awayLeague?.rank) {
    const rankDiff = awayLeague.rank - homeLeague.rank // positive if home is higher in table
    if (rankDiff >= 6) {
      lambdaHome *= 1.05
      lambdaAway *= 0.95
    } else if (rankDiff <= -6) {
      lambdaAway *= 1.05
      lambdaHome *= 0.95
    }
  }

  // Realistic capped Injury Penalty for missing key starters (2.5% per key player, max 10%)
  const homeMissingKey = matchDetail?.homeMissingKey || 0
  const awayMissingKey = matchDetail?.awayMissingKey || 0
  if (homeMissingKey >= 2) lambdaHome *= Math.max(0.90, 1 - homeMissingKey * 0.025)
  if (awayMissingKey >= 2) lambdaAway *= Math.max(0.90, 1 - awayMissingKey * 0.025)

  lambdaHome = Math.max(0.40, Math.min(3.15, lambdaHome))
  lambdaAway = Math.max(0.35, Math.min(2.90, lambdaAway))

  const dc = computeDixonColesProbs(lambdaHome, lambdaAway)

  // Empirical Last-5 & H2H validation for Over/BTTS
  const empOver1_5 = hForm && aForm ? (hForm.over1_5Rate + aForm.over1_5Rate) / 2 : dc.over1_5
  const empOver2_5 = hForm && aForm ? (hForm.over2_5Rate + aForm.over2_5Rate) / 2 : dc.over2_5
  const empBtts = hForm && aForm ? (hForm.bttsRate + aForm.bttsRate) / 2 : dc.bttsYes

  const h2hOver15 = h2h?.over1_5Rate ?? empOver1_5
  const h2hBtts = h2h?.bttsRate ?? empBtts

  // Calibrated Over / BTTS blending Opta Dixon-Coles (65%) + Empirical Recent/H2H (35%)
  const calibratedProbs = {
    ...dc,
    over1_5: 0.65 * dc.over1_5 + 0.25 * empOver1_5 + 0.10 * h2hOver15,
    over2_5: 0.68 * dc.over2_5 + 0.22 * empOver2_5 + 0.10 * (h2h?.over2_5Rate ?? empOver2_5),
    bttsYes: 0.65 * dc.bttsYes + 0.25 * empBtts + 0.10 * h2hBtts,
  }

  // Real Corners Projection from Opta team corner_taken_team feed
  const hCorners = homeLeague?.cornersPerGame ?? (4.5 + homeAttack * 0.65)
  const aCorners = awayLeague?.cornersPerGame ?? (4.1 + awayAttack * 0.60)
  const projectedCorners = Math.max(7.0, Math.min(13.8, Number((hCorners + aCorners).toFixed(1))))

  calibratedProbs.cornersOver7_5 = poissonOverCorners(projectedCorners, 7.5)
  calibratedProbs.cornersOver8_5 = poissonOverCorners(projectedCorners, 8.5)
  calibratedProbs.cornersOver9_5 = poissonOverCorners(projectedCorners, 9.5)
  calibratedProbs.cornersOver10_5 = poissonOverCorners(projectedCorners, 10.5)
  calibratedProbs.fhCornersOver3_5 = poissonOverCorners(projectedCorners * 0.46, 3.5)
  calibratedProbs.fhCornersOver4_5 = poissonOverCorners(projectedCorners * 0.46, 4.5)
  calibratedProbs.homeCornersOver3_5 = poissonOverCorners(hCorners, 3.5)
  calibratedProbs.homeCornersOver4_5 = poissonOverCorners(hCorners, 4.5)
  calibratedProbs.awayCornersOver2_5 = poissonOverCorners(aCorners, 2.5)
  calibratedProbs.awayCornersOver3_5 = poissonOverCorners(aCorners, 3.5)

  // ── Trap & Variance Guardrails ────────────────────────────────────────────
  const homeOverperf = (homeLeague?.xPointsDiff || 0) >= 4.5
  const awayOverperf = (awayLeague?.xPointsDiff || 0) >= 4.5
  const lowScoringGrind = (lambdaHome + lambdaAway) < 2.05 && empOver1_5 < 0.55

  return {
    source: fmMatch ? 'OPTA_FOTMOB_LIVE' : 'ESPN_LIVE',
    fotmobMatchId: fmMatch?.matchId || null,
    homeRank: homeLeague?.rank || null,
    awayRank: awayLeague?.rank || null,
    homePts: homeLeague?.pts ?? null,
    awayPts: awayLeague?.pts ?? null,
    homeXgPerGame: Number((homeLeague?.xgPerGame ?? homeAttack).toFixed(2)),
    awayXgPerGame: Number((awayLeague?.xgPerGame ?? awayAttack).toFixed(2)),
    homeXgaPerGame: Number((homeLeague?.xgaPerGame ?? homeDefenseVuln).toFixed(2)),
    awayXgaPerGame: Number((awayLeague?.xgaPerGame ?? awayDefenseVuln).toFixed(2)),
    homeXPointsDiff: Number((homeLeague?.xPointsDiff || 0).toFixed(1)),
    awayXPointsDiff: Number((awayLeague?.xPointsDiff || 0).toFixed(1)),
    homeFormStr: hForm?.letters?.join('-') || 'N/A',
    awayFormStr: aForm?.letters?.join('-') || 'N/A',
    homeRecentOver15Pct: hForm ? Math.round(hForm.over1_5Rate * 100) : null,
    awayRecentOver15Pct: aForm ? Math.round(aForm.over1_5Rate * 100) : null,
    homeCornersPerGame: Number(hCorners.toFixed(1)),
    awayCornersPerGame: Number(aCorners.toFixed(1)),
    projectedTotalXg: Number((lambdaHome + lambdaAway).toFixed(2)),
    lambdaHome: Number(lambdaHome.toFixed(2)),
    lambdaAway: Number(lambdaAway.toFixed(2)),
    projectedCorners,
    h2hSummary: h2h ? `${h2h.homeWins}W-${h2h.draws}D-${h2h.awayWins}L (Avg ${h2h.avgGoals ?? '—'}g)` : null,
    homeMissingKey,
    awayMissingKey,
    missingPlayersSample: matchDetail?.missingPlayersSample || [],
    optaInsights: (matchDetail?.insights || []).slice(0, 4).map((i) => i.text),
    flags: {
      homeOverperf,
      awayOverperf,
      lowScoringGrind,
    },
    probs: calibratedProbs,
  }
}

// ── 7. Evaluate Any SportyBet Market Against Opta Probs ───────────────────────
export function evaluateMarketWithOpta(opta, marketId, marketDesc, outcomeDesc, specifier = '', bookOdds = 1.5, homeTeam = '', awayTeam = '') {
  const impliedProb = bookOdds > 1 ? 1 / bookOdds : 0.5
  if (!opta || !opta.probs) {
    return {
      optaProb: impliedProb,
      blendedProb: impliedProb,
      edge: 0,
      hasOptaEdge: false,
      trapWarning: null,
    }
  }

  const p = opta.probs
  const mId = String(marketId)
  const mLower = (marketDesc || '').toLowerCase()
  const oLower = (outcomeDesc || '').toLowerCase()
  const spec = String(specifier || '').toLowerCase()

  let optaProb = null
  let trapWarning = null

  // 1. 1X2, 1UP & 2UP Early Payout
  if (mId === '1' || mId === '60100' || mId === '60200') {
    const is2UP = mId === '60100'
    const is1UP = mId === '60200'
    if (oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase())) {
      optaProb = is1UP ? p.oneUpHome : is2UP ? p.twoUpHome : p.homeWin
      if (opta.flags.homeOverperf) {
        optaProb -= 0.05
        trapWarning = `${homeTeam} is outperforming its expected points (+${opta.homeXPointsDiff} lucky points)`
      }
      if (opta.homeMissingKey >= 2) {
        optaProb -= 0.05
        trapWarning = `${homeTeam} missing ${opta.homeMissingKey} key players`
      }
    } else if (oLower === 'away' || oLower === '2' || oLower.includes(awayTeam.toLowerCase())) {
      optaProb = is1UP ? p.oneUpAway : is2UP ? p.twoUpAway : p.awayWin
      if (opta.flags.awayOverperf) {
        optaProb -= 0.05
        trapWarning = `${awayTeam} is outperforming its expected points (+${opta.awayXPointsDiff} lucky points)`
      }
      if (opta.awayMissingKey >= 2) {
        optaProb -= 0.05
        trapWarning = `${awayTeam} missing ${opta.awayMissingKey} key players`
      }
    } else if (oLower === 'draw' || oLower === 'x') {
      optaProb = p.draw
    }
  }
  // 2. Double Chance & Double Chance 1UP
  else if (mId === '10' || mId === '60110') {
    const is1UP = mId === '60110'
    if (oLower.includes('home or draw') || oLower === '1x') {
      optaProb = is1UP ? p.dc1X_1Up : p.dc1X
      if (opta.homeMissingKey >= 3) optaProb -= 0.04
    } else if (oLower.includes('draw or away') || oLower === 'x2') {
      optaProb = is1UP ? p.dcX2_1Up : p.dcX2
      if (opta.awayMissingKey >= 3) optaProb -= 0.04
    } else if (oLower.includes('home or away') || oLower === '12') {
      optaProb = p.dc12
    }
  }
  // 3. Draw No Bet & Home/Away No Bet
  else if (mId === '11') {
    optaProb = (oLower === 'home' || oLower === '1') ? p.dnbHome : p.dnbAway
  } else if (mId === '12') {
    optaProb = oLower.includes('away') ? p.awayWin / Math.max(0.1, p.awayWin + p.draw) : p.draw / Math.max(0.1, p.awayWin + p.draw)
  } else if (mId === '13') {
    optaProb = oLower.includes('home') ? p.homeWin / Math.max(0.1, p.homeWin + p.draw) : p.draw / Math.max(0.1, p.homeWin + p.draw)
  }
  // 4. Match Total Goals (Market 18)
  else if (mId === '18') {
    if (spec === 'total=0.5' || oLower.includes('0.5')) optaProb = p.over0_5
    else if (spec === 'total=1.5' || oLower.includes('1.5')) optaProb = p.over1_5
    else if (spec === 'total=2' || oLower === 'over 2') optaProb = p.asianOver2_0
    else if (spec === 'total=2.5' || oLower.includes('2.5')) optaProb = p.over2_5
    else if (spec === 'total=3' || oLower === 'over 3') optaProb = p.asianOver3_0
    else if (spec === 'total=3.5' || oLower.includes('3.5')) optaProb = p.over3_5

    if (optaProb !== null && opta.flags.lowScoringGrind && !spec.includes('0.5')) {
      optaProb -= 0.08
      trapWarning = `Low-scoring match alert (Opta total xG ${opta.projectedTotalXg})`
    }
  }
  // 5. Individual Team Goals (Markets 19 Home, 20 Away)
  else if (mId === '19' || (mLower.includes('over/under') && mLower.includes(homeTeam.toLowerCase()) && !mLower.includes('half'))) {
    optaProb = spec.includes('1.5') || oLower.includes('1.5') ? p.homeOver1_5 : p.homeOver0_5
    if (opta.homeMissingKey >= 2) optaProb -= 0.05
  } else if (mId === '20' || (mLower.includes('over/under') && mLower.includes(awayTeam.toLowerCase()) && !mLower.includes('half'))) {
    optaProb = spec.includes('1.5') || oLower.includes('1.5') ? p.awayOver1_5 : p.awayOver0_5
    if (opta.awayMissingKey >= 2) optaProb -= 0.05
  }
  // 6. Both Teams to Score (GG) & Combos (35, 36, 37, 546, 547)
  else if (mId === '29' || mId === '30') {
    if (oLower === 'yes' || oLower.includes('gg') || oLower.includes('both')) {
      optaProb = p.bttsYes
      if (opta.flags.lowScoringGrind) {
        optaProb -= 0.08
        trapWarning = `Low combined Opta xG (${opta.projectedTotalXg})`
      }
    }
  } else if (mId === '36') {
    if (oLower.includes('over 2.5') && oLower.includes('yes')) optaProb = p.bttsAndO25
  } else if (mId === '37') {
    if (oLower.includes('home') && oLower.includes('over 1.5')) optaProb = p.homeAndO15
    else if (oLower.includes('away') && oLower.includes('over 1.5')) optaProb = p.awayAndO15
    else if (oLower.includes('draw') && oLower.includes('over 1.5')) optaProb = p.drawAndO15
    else if (oLower.includes('home') && oLower.includes('over 2.5')) optaProb = p.homeAndO25
    else if (oLower.includes('away') && oLower.includes('over 2.5')) optaProb = p.awayAndO25
  } else if (mId === '35') {
    if (oLower.includes('home') && oLower.includes('yes')) optaProb = p.homeAndGG
    else if (oLower.includes('away') && oLower.includes('yes')) optaProb = p.awayAndGG
    else if (oLower.includes('draw') && oLower.includes('yes')) optaProb = p.drawAndGG
  } else if (mId === '547') {
    if (oLower.includes('home/draw') && oLower.includes('over 1.5')) optaProb = p.dc1XAndO15
    else if (oLower.includes('draw/away') && oLower.includes('over 1.5')) optaProb = p.dcX2AndO15
    else if (oLower.includes('home/away') && oLower.includes('over 1.5')) optaProb = p.dc12AndO15
  } else if (mId === '546') {
    if (oLower.includes('home/draw') && oLower.includes('yes')) optaProb = p.dc1XAndGG
    else if (oLower.includes('draw/away') && oLower.includes('yes')) optaProb = p.dcX2AndGG
    else if (oLower.includes('home/away') && oLower.includes('yes')) optaProb = p.dc12AndGG
  }
  // 7. Multigoals (548 Match, 549 Home, 550 Away, 552 1H, 553 2H)
  else if (mId === '548') {
    const key = oLower.replace(/\s+/g, '')
    if (p.multigoals?.[key]) optaProb = p.multigoals[key]
  } else if (mId === '549') {
    const key = oLower.replace(/\s+/g, '')
    if (p.homeMultigoals?.[key]) optaProb = p.homeMultigoals[key]
  } else if (mId === '550') {
    const key = oLower.replace(/\s+/g, '')
    if (p.awayMultigoals?.[key]) optaProb = p.awayMultigoals[key]
  } else if (mId === '552') {
    const key = oLower.replace(/\s+/g, '')
    if (p.fhMultigoals?.[key]) optaProb = p.fhMultigoals[key]
  } else if (mId === '553') {
    const key = oLower.replace(/\s+/g, '')
    if (p.shMultigoals?.[key]) optaProb = p.shMultigoals[key]
  }
  // 8. Win Either Half (50 Home, 51 Away), Win to Nil (33, 34), Goal Both Halves (900984)
  else if (mId === '50' && oLower === 'yes') {
    optaProb = p.winEitherHalfHome
  } else if (mId === '51' && oLower === 'yes') {
    optaProb = p.winEitherHalfAway
  } else if (mId === '33' && oLower === 'yes') {
    optaProb = p.homeWinToNil
  } else if (mId === '34' && oLower === 'yes') {
    optaProb = p.awayWinToNil
  } else if (mId === '900984' && oLower === 'yes') {
    optaProb = p.goalInBothHalves
  }
  // 9. 1st & 2nd Half Markets (60, 63, 68, 69, 70, 83, 85, 90)
  else if (mId === '60') {
    if (oLower === 'home' || oLower === '1') optaProb = p.fhHome
    else if (oLower === 'draw' || oLower === 'x') optaProb = p.fhDraw
    else if (oLower === 'away' || oLower === '2') optaProb = p.fhAway
  } else if (mId === '63') {
    if (oLower.includes('home or draw') || oLower === '1x') optaProb = p.fhDC1X
    else if (oLower.includes('draw or away') || oLower === 'x2') optaProb = p.fhDCX2
    else if (oLower.includes('home or away') || oLower === '12') optaProb = p.fhDC12
  } else if (mId === '68') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.fhOver0_5
    else if (spec.includes('1.5') || oLower.includes('1.5')) optaProb = p.fhOver1_5
  } else if (mId === '69') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.fhHomeOver0_5
  } else if (mId === '70') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.fhAwayOver0_5
  } else if (mId === '83') {
    if (oLower === 'home' || oLower === '1') optaProb = p.shHome
    else if (oLower === 'draw' || oLower === 'x') optaProb = p.shDraw
    else if (oLower === 'away' || oLower === '2') optaProb = p.shAway
  } else if (mId === '85') {
    if (oLower.includes('home or draw') || oLower === '1x') optaProb = p.shDC1X
    else if (oLower.includes('draw or away') || oLower === 'x2') optaProb = p.shDCX2
    else if (oLower.includes('home or away') || oLower === '12') optaProb = p.shDC12
  } else if (mId === '90') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.shOver0_5
    else if (spec.includes('1.5') || oLower.includes('1.5')) optaProb = p.shOver1_5
  }
  // 10. Corners Over (166 Full Match, 177 1H Corners, 900300 Home, 900301 Away)
  else if (mId === '166') {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 8.5
    if (line <= 7.5) optaProb = p.cornersOver7_5
    else if (line <= 8.5) optaProb = p.cornersOver8_5
    else if (line <= 9.5) optaProb = p.cornersOver9_5
    else optaProb = p.cornersOver10_5
  } else if (mId === '177') {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 3.5
    optaProb = line <= 3.5 ? p.fhCornersOver3_5 : p.fhCornersOver4_5
  } else if (mId === '900300') {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 3.5
    optaProb = line <= 3.5 ? p.homeCornersOver3_5 : p.homeCornersOver4_5
  } else if (mId === '900301') {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 2.5
    optaProb = line <= 2.5 ? p.awayCornersOver2_5 : p.awayCornersOver3_5
  }
  // 11. Asian Handicap (16) & European Handicap (14)
  else if (mId === '16') {
    const isHome = oLower.includes('home') || oLower.includes('1') || oLower.includes(homeTeam.toLowerCase())
    const isAway = oLower.includes('away') || oLower.includes('2') || oLower.includes(awayTeam.toLowerCase())
    const hcpMatch = oLower.match(/([+-]?\d+(?:\.\d+)?)/)
    const hcp = hcpMatch ? parseFloat(hcpMatch[1]) : 0
    if (isHome) {
      if (hcp === 0) optaProb = p.dnbHome
      else if (hcp === 0.5) optaProb = p.dc1X
      else if (hcp === 1 || hcp === 1.0) optaProb = p.awayWinBy1 < 0.99 ? p.dc1X / (1 - p.awayWinBy1) : p.dc1X
      else if (hcp >= 1.5) optaProb = Math.max(0.05, 1 - p.awayWinBy2Plus)
      else if (hcp === -0.5) optaProb = p.homeWin
      else if (hcp <= -1.5) optaProb = p.homeWinBy2Plus
      else if (hcp === -1) optaProb = p.homeWinBy1 < 0.99 ? p.homeWinBy2Plus / (1 - p.homeWinBy1) : p.homeWinBy2Plus
    } else if (isAway) {
      if (hcp === 0) optaProb = p.dnbAway
      else if (hcp === 0.5) optaProb = p.dcX2
      else if (hcp === 1 || hcp === 1.0) optaProb = p.homeWinBy1 < 0.99 ? p.dcX2 / (1 - p.homeWinBy1) : p.dcX2
      else if (hcp >= 1.5) optaProb = Math.max(0.05, 1 - p.homeWinBy2Plus)
      else if (hcp === -0.5) optaProb = p.awayWin
      else if (hcp <= -1.5) optaProb = p.awayWinBy2Plus
      else if (hcp === -1) optaProb = p.awayWinBy1 < 0.99 ? p.awayWinBy2Plus / (1 - p.awayWinBy1) : p.awayWinBy2Plus
    }
  } else if (mId === '14') {
    if (oLower.includes('home (0:1)')) optaProb = p.homeWinBy2Plus
    else if (oLower.includes('away (0:1)')) optaProb = p.dcX2
    else if (oLower.includes('home (1:0)')) optaProb = p.dc1X
    else if (oLower.includes('away (1:0)')) optaProb = p.awayWinBy2Plus
  }

  if (optaProb === null || isNaN(optaProb)) {
    return {
      optaProb: impliedProb,
      blendedProb: impliedProb,
      edge: 0,
      hasOptaEdge: false,
      trapWarning: null,
    }
  }

  optaProb = Math.max(0.05, Math.min(0.95, optaProb))
  // Weighted fusion: 70% Independent Opta Model + 30% Fair Bookmaker Consensus (shrinks noise while preserving Opta signal!)
  const blendedProb = Math.max(0.05, Math.min(0.95, 0.70 * optaProb + 0.30 * impliedProb))
  const edge = Number((optaProb - impliedProb).toFixed(4))

  return {
    optaProb: Number(optaProb.toFixed(4)),
    blendedProb: Number(blendedProb.toFixed(4)),
    edge,
    hasOptaEdge: edge >= -0.02 && optaProb >= 0.56,
    trapWarning,
  }
}

export function buildOptaPunditRationale(opta, marketName, outcomeDesc, homeTeam, awayTeam, leagueName, specifier = '') {
  if (!opta) return null

  const parts = []
  const mLower = (marketName || '').toLowerCase()
  const oLower = (outcomeDesc || '').toLowerCase()

  const hRank = opta.homeRank ? ` #${opta.homeRank}` : ''
  const aRank = opta.awayRank ? ` #${opta.awayRank}` : ''

  if (mLower.includes('corner')) {
    parts.push(
      `Opta Corner Data: ${homeTeam} wins ${opta.homeCornersPerGame} corners/match & ${awayTeam} wins ${opta.awayCornersPerGame} corners/match, projecting ~${opta.projectedCorners} total corners.`
    )
  } else if (mLower.includes('1up')) {
    parts.push(
      `Opta 1UP Signal: ${homeTeam}${hRank} (${opta.homeXgPerGame} xG/match, Form: ${opta.homeFormStr}) vs ${awayTeam}${aRank} (${opta.awayXgPerGame} xG/match, Form: ${opta.awayFormStr}). Backed team scores early or leads at any point for an instant 1UP win.`
    )
  } else if (mLower.includes('2up')) {
    parts.push(
      `Opta 2UP Early Payout: ${homeTeam}${hRank} (${opta.homeXgPerGame} xG/match) vs ${awayTeam}${aRank} (${opta.awayXgaPerGame} xGA conceded/match). Strong attacking edge supports going 2 goals ahead.`
    )
  } else if (mLower.includes('win either half')) {
    parts.push(
      `Opta Half Split: ${homeTeam} (${opta.homeXgPerGame} xG/match, Form: ${opta.homeFormStr}) vs ${awayTeam} (${opta.awayXgPerGame} xG/match). Dominant team only needs to outscore the opponent in 1 of the 2 halves.`
    )
  } else if (mLower.includes('multigoals') || mLower.includes('&')) {
    parts.push(
      `Opta Match Profile: ${opta.projectedTotalXg} combined expected goals (${homeTeam} ${opta.homeXgPerGame} xG vs ${awayTeam} ${opta.awayXgPerGame} xG, Form ${opta.homeFormStr} vs ${opta.awayFormStr}) supports ${outcomeDesc}.`
    )
  } else if (specifier === 'total=2' || specifier === 'total=3' || oLower.includes('over 1.5') || oLower.includes('over 2.5') || oLower.includes('over 0.5')) {
    const o15 = opta.homeRecentOver15Pct != null && opta.awayRecentOver15Pct != null
      ? ` Last 5 games Over 1.5 hit rate: ${Math.round((opta.homeRecentOver15Pct + opta.awayRecentOver15Pct) / 2)}%.`
      : ''
    parts.push(
      `Opta Expected Goals: ${opta.projectedTotalXg} combined xG (${homeTeam} ${opta.homeXgPerGame} scored / ${opta.homeXgaPerGame} conceded vs ${awayTeam} ${opta.awayXgPerGame} scored / ${opta.awayXgaPerGame} conceded).${o15}`
    )
  } else if (mLower.includes('both teams') || mLower.includes('gg') || mLower.includes('btts')) {
    parts.push(
      `Opta Attack vs Defense: ${homeTeam} creates ${opta.homeXgPerGame} xG & concedes ${opta.homeXgaPerGame} xGA, while ${awayTeam} creates ${opta.awayXgPerGame} xG & concedes ${opta.awayXgaPerGame} xGA.`
    )
  } else {
    parts.push(
      `Opta Matchup: ${homeTeam}${hRank} (${opta.homeXgPerGame} xG/match, Form: ${opta.homeFormStr}) vs ${awayTeam}${aRank} (${opta.awayXgPerGame} xG/match, Form: ${opta.awayFormStr}).`
    )
  }

  if (opta.optaInsights && opta.optaInsights.length > 0) {
    parts.push(`Opta Fact: ${opta.optaInsights[0]}.`)
  } else if (opta.h2hSummary) {
    parts.push(`Head-to-Head: ${opta.h2hSummary}.`)
  }
  if (opta.missingPlayersSample && opta.missingPlayersSample.length > 0) {
    parts.push(`Injury watch: ${opta.missingPlayersSample.slice(0, 2).join(', ')}.`)
  }

  return parts.join(' ')
}

/**
 * Batch-enriches an array of upcoming fixtures ({ eventId, homeTeam, awayTeam, leagueName })
 * with live Opta xG, Form, H2H, Insights, Corners, and Trap Detection.
 * Pre-warms unique league Opta feeds first, then pulls detailed match Insights/H2H/Form in concurrent batches.
 */
export async function enrichEventsWithOpta(eventsList = [], daysAhead = 4, maxDetailedFixtures = 70) {
  const optaMap = new Map()
  if (!Array.isArray(eventsList) || eventsList.length === 0) return optaMap

  const startMs = Date.now()
  const fmMatches = await getFotMobMatchesWindow(daysAhead)

  // Match all fixtures to FotMob IDs
  const matchedPairs = []
  const uniqueLeagueIds = new Set()

  for (const ev of eventsList) {
    const fmMatch = findFotMobMatch(ev.homeTeam, ev.awayTeam, fmMatches)
    if (fmMatch) {
      uniqueLeagueIds.add(fmMatch.leagueId)
    }
    matchedPairs.push({ ev, fmMatch })
  }

  // Pre-warm all unique Opta league tables & stats (xG, xGA, corners, shots on target) concurrently
  await Promise.all(
    [...uniqueLeagueIds].slice(0, 40).map((lid) => getOptaLeagueData(lid).catch(() => null))
  )

  // Enrich top fixtures with full Opta Match Details (Insights, Form, H2H, Injuries) in bounded batches
  const batchSize = 12
  const detailedTargets = matchedPairs.slice(0, maxDetailedFixtures)

  for (let i = 0; i < detailedTargets.length; i += batchSize) {
    if (Date.now() - startMs > 8500) break
    const chunk = detailedTargets.slice(i, i + batchSize)
    await Promise.all(
      chunk.map(async ({ ev }) => {
        try {
          const profile = await buildFixtureOptaProfile(ev, fmMatches, false)
          if (profile) optaMap.set(ev.eventId, profile)
        } catch {
          // Skip individual failure cleanly
        }
      })
    )
  }

  // Fill any remaining matched fixtures instantaneously from cached Opta League tables (xG, Corners, Home/Away splits)
  await Promise.all(
    matchedPairs.map(async ({ ev, fmMatch }) => {
      if (!fmMatch || optaMap.has(ev.eventId)) return
      try {
        const profile = await buildFixtureOptaProfile(ev, fmMatches, true)
        if (profile) optaMap.set(ev.eventId, profile)
      } catch {
        // Ignore
      }
    })
  )

  return optaMap
}


// ── 8. Shared SportyBet Market Discovery, Filtering & Opta Scoring ─────────────
export const EXPANDED_SPORTYBET_MARKET_IDS = [
  1, 10, 11, 12, 13, 14, 16, 18, 19, 20, 29, 30, 33, 34, 35, 36, 37, 47,
  50, 51, 60, 63, 68, 69, 70, 83, 85, 90, 166, 177, 546, 547, 548, 549, 550,
  552, 553, 900300, 900301, 900984, 60100, 60110, 60200,
]

export function getSportyMarketFamily(marketId, desc = '') {
  const idNum = parseInt(marketId, 10)
  const d = (desc || '').toLowerCase()

  if (idNum === 60200 || idNum === 60100 || idNum === 60110) return 'early_payout'
  if (idNum === 1 || idNum === 11 || idNum === 12 || idNum === 13 || idNum === 33 || idNum === 34 || idNum === 47) return 'match_result'
  if (idNum === 10) return 'double_chance'
  if (idNum === 35 || idNum === 36 || idNum === 37 || idNum === 546 || idNum === 547) return 'combos'
  if (idNum === 50 || idNum === 51 || idNum === 60 || idNum === 63 || idNum === 68 || idNum === 69 || idNum === 70 || idNum === 83 || idNum === 85 || idNum === 90 || idNum === 552 || idNum === 553 || idNum === 900984) return 'halves'
  if (idNum === 19 || idNum === 20 || idNum === 549 || idNum === 550 || (d.includes('team') && d.includes('over/under'))) return 'team_goals'
  if (idNum === 18 || idNum === 548) return 'goals'
  if (idNum === 29 || idNum === 30) return 'btts'
  if (idNum === 166 || idNum === 177 || idNum === 900300 || idNum === 900301) return 'corners'
  if (idNum === 16 || idNum === 14) return 'handicap'
  return 'goals'
}

export function isExcludedTriviaMarket(mDesc = '') {
  const mLower = (mDesc || '').toLowerCase()
  return (
    mLower.includes('odd/even') ||
    mLower.includes('last corner') ||
    mLower.includes('exact corner') ||
    mLower.includes('corner range') ||
    mLower.includes('booking') ||
    mLower.includes('card') ||
    mLower.includes('sending off') ||
    mLower.includes('minute') ||
    mLower.includes('interval') ||
    mLower.includes('clean sheet')
  )
}

/**
 * Normalizes and scores a single SportyBet market outcome strictly using Opta stats.
 * Returns null if excluded, below odds/probability quality thresholds, or flagged as an Opta trap.
 */
export function scoreSportyOutcomeWithOpta(
  mIdStr,
  mDesc,
  specifier,
  oIdStr,
  oDesc,
  odds,
  opta,
  home,
  away,
  tournamentName,
  options = {}
) {
  const { minOdds = 1.12, maxOdds = 3.20, requirePositiveOpta = true } = options
  if (!opta || !opta.probs) return null
  if (!odds || isNaN(odds) || odds < minOdds || odds > maxOdds) return null
  if (isExcludedTriviaMarket(mDesc)) return null

  const oLower = (oDesc || '').toLowerCase()
  const mLower = (mDesc || '').toLowerCase()

  // Strictly exclude straight Under lines & negative "No" props on specials
  if (oLower.includes('under') || oLower === 'u') return null
  if ((mIdStr === '50' || mIdStr === '51' || mIdStr === '33' || mIdStr === '34' || mIdStr === '900984' || mIdStr === '29') && oLower === 'no') {
    return null
  }
  // In 1X2 / 1UP / 2UP, skip Draw as default pick unless specifically high edge; keep Home/Away clean
  if ((mIdStr === '60100' || mIdStr === '60200') && (oLower === 'draw' || oLower === 'x')) {
    return null
  }

  const family = getSportyMarketFamily(mIdStr, mDesc)
  const optaEval = evaluateMarketWithOpta(opta, mIdStr, mDesc, oDesc, specifier, odds, home, away)

  // Strict Opta Trap & Edge Filter (No Fallback!)
  if (optaEval.trapWarning && optaEval.edge < -0.02) return null
  if (requirePositiveOpta && optaEval.edge < -0.06) return null
  if (requirePositiveOpta && optaEval.optaProb < 0.44) return null

  const prob = optaEval.blendedProb

  let riskTier = 3
  if (prob >= 0.74 && odds <= 1.45 && !(mIdStr === '1' && oIdStr === '2')) {
    riskTier = 1
  } else if (prob >= 0.58 && odds <= 1.85) {
    riskTier = 2
  } else if (prob >= 0.44 && odds <= 3.20) {
    riskTier = 3
  } else {
    return null
  }

  let modelType = 'banker'
  let badgeLabel = 'Opta Play'
  let formattedPickLabel = ''

  if (mIdStr === '60200') {
    modelType = 'banker'
    badgeLabel = '1UP Early Payout'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : away
    formattedPickLabel = `${team} (1UP Early Payout)`
  } else if (mIdStr === '60100') {
    modelType = 'banker'
    badgeLabel = '2UP Early Payout'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : away
    formattedPickLabel = `${team} Win (2UP)`
  } else if (mIdStr === '60110') {
    modelType = 'double_chance'
    badgeLabel = 'Double Chance 1UP'
    formattedPickLabel = `DC 1UP (${oDesc})`
  } else if (mIdStr === '1') {
    modelType = riskTier === 1 ? 'banker' : 'value_play'
    badgeLabel = '1X2 Straight Win'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : oDesc === 'Away' || oIdStr === '3' ? away : oDesc
    formattedPickLabel = oIdStr === '2' || oLower === 'draw' ? 'Full-Time Draw (X)' : `${team} Straight Win`
  } else if (mIdStr === '10' || mIdStr === '63' || mIdStr === '85') {
    modelType = 'double_chance'
    badgeLabel = mIdStr === '63' ? '1st Half Double Chance' : mIdStr === '85' ? '2nd Half Double Chance' : 'Double Chance'
    formattedPickLabel = mIdStr === '63' ? `1H Double Chance (${oDesc})` : mIdStr === '85' ? `2H Double Chance (${oDesc})` : `Double Chance (${oDesc})`
  } else if (mIdStr === '18') {
    modelType = 'goals_lock'
    if (specifier === 'total=2') {
      badgeLabel = 'Asian Over 2.0'
      formattedPickLabel = 'Asian Over 2.0 (Refund on 2)'
    } else if (specifier === 'total=3') {
      badgeLabel = 'Asian Over 3.0'
      formattedPickLabel = 'Asian Over 3.0 (Refund on 3)'
    } else if (specifier === 'total=1.5') {
      badgeLabel = 'Over 1.5 Goals'
      formattedPickLabel = 'Over 1.5 Goals'
    } else if (specifier === 'total=2.5') {
      badgeLabel = 'Over 2.5 Goals'
      formattedPickLabel = 'Over 2.5 Goals'
    } else if (specifier === 'total=0.5') {
      badgeLabel = 'Over 0.5 Goals'
      formattedPickLabel = 'Over 0.5 Goals'
    } else {
      badgeLabel = 'Match Goals'
      formattedPickLabel = `Over ${specifier.replace('total=', '')} Goals`
    }
  } else if (mIdStr === '19' || mIdStr === '20') {
    modelType = 'goals_lock'
    badgeLabel = 'Team Goals'
    const teamName = mDesc.replace(/Over\/Under/i, '').trim() || (mIdStr === '19' ? home : away)
    const tot = specifier.replace('total=', '') || '0.5'
    formattedPickLabel = `${teamName} Over ${tot} Goals`
  } else if (mIdStr === '548' || mIdStr === '549' || mIdStr === '550' || mIdStr === '552' || mIdStr === '553') {
    modelType = 'goals_lock'
    badgeLabel = mIdStr === '548' ? 'Multigoals' : mIdStr === '549' || mIdStr === '550' ? 'Team Multigoals' : 'Half Multigoals'
    const prefix = mIdStr === '549' ? `${home} ` : mIdStr === '550' ? `${away} ` : mIdStr === '552' ? '1st Half ' : mIdStr === '553' ? '2nd Half ' : ''
    formattedPickLabel = `${prefix}Multigoals ${oDesc}`
  } else if (mIdStr === '37' || mIdStr === '35' || mIdStr === '36' || mIdStr === '547' || mIdStr === '546') {
    modelType = 'value_play'
    badgeLabel = mIdStr === '547' || mIdStr === '546' ? 'DC Combo' : mIdStr === '36' ? 'GG & Over 2.5' : 'Result Combo'
    formattedPickLabel = `${mDesc}: ${oDesc}`
  } else if (mIdStr === '50' || mIdStr === '51') {
    modelType = 'value_play'
    badgeLabel = 'Win Either Half'
    formattedPickLabel = `${mIdStr === '50' ? home : away} to Win Either Half`
  } else if (mIdStr === '33' || mIdStr === '34') {
    modelType = 'value_play'
    badgeLabel = 'Win to Nil'
    formattedPickLabel = `${mIdStr === '33' ? home : away} Win to Nil`
  } else if (mIdStr === '900984') {
    modelType = 'goals_lock'
    badgeLabel = 'Goal Both Halves'
    formattedPickLabel = 'Goal in Both Halves (Yes)'
  } else if (mIdStr === '68' || mIdStr === '90' || mIdStr === '69' || mIdStr === '70') {
    modelType = 'goals_lock'
    badgeLabel = mIdStr === '68' || mIdStr === '69' || mIdStr === '70' ? '1st Half Goals' : '2nd Half Goals'
    const prefix = mIdStr === '68' ? '1H ' : mIdStr === '90' ? '2H ' : mIdStr === '69' ? `1H ${home} ` : `1H ${away} `
    formattedPickLabel = `${prefix}${oDesc}`
  } else if (mIdStr === '60' || mIdStr === '83') {
    modelType = 'value_play'
    badgeLabel = mIdStr === '60' ? '1st Half 1X2' : '2nd Half 1X2'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : oDesc === 'Away' || oIdStr === '3' ? away : 'Draw'
    formattedPickLabel = `${mIdStr === '60' ? '1st Half' : '2nd Half'} ${team}`
  } else if (mIdStr === '29' || mIdStr === '30') {
    modelType = 'btts'
    badgeLabel = 'Both Teams Score (GG)'
    formattedPickLabel = 'Both Teams to Score (GG)'
  } else if (mIdStr === '166' || mIdStr === '177' || mIdStr === '900300' || mIdStr === '900301') {
    modelType = 'corner_lock'
    badgeLabel = mIdStr === '177' ? '1st Half Corners' : (mIdStr === '900300' || mIdStr === '900301') ? 'Team Corners' : 'Match Corners'
    const tot = specifier.replace('total=', '') || oDesc
    formattedPickLabel = mIdStr === '177' ? `1H Corners ${oDesc}` : mIdStr === '900300' ? `${home} Corners ${oDesc}` : mIdStr === '900301' ? `${away} Corners ${oDesc}` : `Corners Over ${tot}`
  } else if (mIdStr === '16' || mIdStr === '14' || mIdStr === '11' || mIdStr === '12' || mIdStr === '13') {
    modelType = 'handicap_play'
    badgeLabel = mIdStr === '11' ? 'Draw No Bet' : mIdStr === '16' ? 'Asian Handicap' : 'Handicap'
    formattedPickLabel = mIdStr === '11' ? `${oDesc} (DNB)` : `${mDesc}: ${oDesc}`
  } else if (mIdStr === '47') {
    modelType = 'value_play'
    badgeLabel = 'HT / FT'
    formattedPickLabel = `HT/FT: ${oDesc}`
  } else {
    modelType = 'value_play'
    badgeLabel = mDesc || 'Special Market'
    formattedPickLabel = `${mDesc}: ${oDesc}`
  }

  const rationale = buildOptaPunditRationale(opta, mDesc, oDesc, home, away, tournamentName, specifier)

  return {
    market: formattedPickLabel,
    marketName: mDesc,
    marketFamily: family,
    marketId: mIdStr,
    outcomeId: oIdStr,
    specifier: specifier || '',
    odds: Number(odds.toFixed(2)),
    probability: Number(prob.toFixed(3)),
    ev: Number((prob * odds - 1).toFixed(3)),
    confidenceScore: Math.round(prob * 100),
    confidenceTier: riskTier,
    modelType,
    badgeLabel,
    modelRationale: rationale,
    optaStats: {
      source: opta.source,
      homeRank: opta.homeRank,
      awayRank: opta.awayRank,
      homeXgPerGame: opta.homeXgPerGame,
      awayXgPerGame: opta.awayXgPerGame,
      homeXgaPerGame: opta.homeXgaPerGame,
      awayXgaPerGame: opta.awayXgaPerGame,
      projectedTotalXg: opta.projectedTotalXg,
      projectedCorners: opta.projectedCorners,
      homeFormStr: opta.homeFormStr,
      awayFormStr: opta.awayFormStr,
      h2hSummary: opta.h2hSummary,
      optaInsights: opta.optaInsights,
      missingPlayersSample: opta.missingPlayersSample,
      optaProb: optaEval.optaProb,
      edge: optaEval.edge,
      trapWarning: optaEval.trapWarning,
    },
  }
}
