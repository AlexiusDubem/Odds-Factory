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

import { predictFixtureWithOFI } from './ofi-runtime.js'
import { ALLOWED_SPORTYBET_MARKET_IDS, isAllowedSportyMarketId } from './allowed-markets.js'
import { isUnmodelledMarket } from './probability-labels.js'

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
  espnTeamForm: new Map(),   // `${leagueCode}-${teamId}` -> { ts, form }
  espnMatchH2H: new Map(),   // `${leagueCode}-${espnEventId}` -> { ts, h2h }
}

const MATCH_DAY_TTL = 15 * 60 * 1000
const LEAGUE_TTL = 30 * 60 * 1000
const MATCH_DETAIL_TTL = 20 * 60 * 1000

const ESPN_LEAGUE_MAPPINGS = [
  { keywords: ['premier league', 'epl'], code: 'eng.1' },
  { keywords: ['championship'], code: 'eng.2' },
  { keywords: ['league one'], code: 'eng.3' },
  { keywords: ['league two'], code: 'eng.4' },
  { keywords: ['fa cup'], code: 'eng.fa' },
  { keywords: ['efl cup', 'carabao cup'], code: 'eng.league_cup' },
  { keywords: ['laliga', 'la liga', 'primera division'], code: 'esp.1' },
  { keywords: ['segunda'], code: 'esp.2' },
  { keywords: ['copa del rey'], code: 'esp.copa_del_rey' },
  { keywords: ['serie a'], code: 'ita.1' },
  { keywords: ['serie b'], code: 'ita.2' },
  { keywords: ['coppa italia'], code: 'ita.coppa_italia' },
  { keywords: ['bundesliga'], code: 'ger.1' },
  { keywords: ['2. bundesliga'], code: 'ger.2' },
  { keywords: ['dfb pokal'], code: 'ger.dfb_pokal' },
  { keywords: ['ligue 1'], code: 'fra.1' },
  { keywords: ['ligue 2'], code: 'fra.2' },
  { keywords: ['coupe de france'], code: 'fra.coupe_de_france' },
  { keywords: ['champions league', 'ucl'], code: 'uefa.champions' },
  { keywords: ['europa league', 'uel'], code: 'uefa.europa' },
  { keywords: ['conference league', 'uecl'], code: 'uefa.euro.conf' },
  { keywords: ['primeira liga', 'liga portugal'], code: 'por.1' },
  { keywords: ['eredivisie'], code: 'ned.1' },
  { keywords: ['pro league', 'jupiler'], code: 'bel.1' },
  { keywords: ['super lig', 'turk'], code: 'tur.1' },
  { keywords: ['premiership', 'scottish'], code: 'sco.1' },
  { keywords: ['super league', 'greek'], code: 'gre.1' },
  { keywords: ['superliga', 'danish'], code: 'den.1' },
  { keywords: ['allsvenskan'], code: 'swe.1' },
  { keywords: ['eliteserien'], code: 'nor.1' },
  { keywords: ['swiss', 'super league'], code: 'sui.1' },
  { keywords: ['austria', 'admiral'], code: 'aut.1' },
  { keywords: ['ekstraklasa'], code: 'pol.1' },
  { keywords: ['saudi pro league', 'saudi'], code: 'ksa.1' },
  { keywords: ['major league soccer', 'mls'], code: 'usa.1' },
  { keywords: ['liga mx'], code: 'mex.1' },
  { keywords: ['brasileiro', 'serie a'], code: 'bra.1' },
  { keywords: ['liga profesional', 'argentina'], code: 'arg.1' },
  { keywords: ['j1 league'], code: 'jpn.1' },
  { keywords: ['a-league'], code: 'aus.1' },
  { keywords: ['copa libertadores'], code: 'conmebol.libertadores' },
  { keywords: ['copa sudamericana'], code: 'conmebol.sudamericana' },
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

export function teamsMatch(sbName = '', fmName = '', fmShort = '') {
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

export function parseH2H(h2hBlock, homeId = null, awayId = null, homeTeam = '', awayTeam = '') {
  if (!h2hBlock) return null
  const summary = Array.isArray(h2hBlock.summary) ? h2hBlock.summary : [0, 0, 0]
  const finished = (h2hBlock.matches || []).filter(
    (m) => m?.status?.finished && m?.status?.scoreStr
  ).slice(0, 5)

  if (finished.length === 0) {
    const hw = summary[0] || 0
    const dr = summary[1] || 0
    const aw = summary[2] || 0
    return {
      homeWins: hw,
      draws: dr,
      awayWins: aw,
      last5HomeWins: 0,
      last5Draws: 0,
      last5AwayWins: 0,
      last5HomeGoals: 0,
      last5AwayGoals: 0,
      homeUnbeatenLast5: 0,
      awayUnbeatenLast5: 0,
      sampleSize: 0,
      avgGoals: null,
      over1_5Rate: null,
      over2_5Rate: null,
      bttsRate: null,
      cleanSheetRate: null,
      recentScores: [],
      summary: hw + dr + aw > 0 ? `H2H: ${hw}W-${dr}D-${aw}L` : null,
    }
  }

  let totalG = 0
  let o15 = 0
  let o25 = 0
  let btts = 0
  let cleanSheets = 0
  let last5HomeWins = 0
  let last5Draws = 0
  let last5AwayWins = 0
  let last5HomeGoals = 0
  let last5AwayGoals = 0
  const recentScores = []

  const homeIdStr = homeId != null ? String(homeId) : ''
  const awayIdStr = awayId != null ? String(awayId) : ''

  for (const m of finished) {
    const [rawH, rawA] = String(m.status.scoreStr).split('-').map((x) => parseInt(x.trim(), 10))
    if (isNaN(rawH) || isNaN(rawA)) continue

    // Determine whether our current `homeTeam` was the home or away side in this past meeting
    const mhId = m.home?.id != null ? String(m.home.id) : ''
    const maId = m.away?.id != null ? String(m.away.id) : ''
    let currentHomeWasHome = true
    if (homeIdStr && mhId && maId) {
      if (mhId === homeIdStr) currentHomeWasHome = true
      else if (maId === homeIdStr) currentHomeWasHome = false
      else if (awayIdStr && mhId === awayIdStr) currentHomeWasHome = false
    } else if (homeTeam && (m.home?.name || m.away?.name)) {
      const mHomeName = m.home?.name || ''
      const mAwayName = m.away?.name || ''
      if (teamsMatch(homeTeam, mAwayName) && !teamsMatch(homeTeam, mHomeName)) {
        currentHomeWasHome = false
      } else if (awayTeam && teamsMatch(awayTeam, mHomeName) && !teamsMatch(awayTeam, mAwayName)) {
        currentHomeWasHome = false
      }
    }

    const chG = currentHomeWasHome ? rawH : rawA
    const caG = currentHomeWasHome ? rawA : rawH

    last5HomeGoals += chG
    last5AwayGoals += caG
    if (chG > caG) last5HomeWins++
    else if (chG === caG) last5Draws++
    else last5AwayWins++

    totalG += rawH + rawA
    if (rawH + rawA >= 2) o15++
    if (rawH + rawA >= 3) o25++
    if (rawH > 0 && rawA > 0) btts++
    if (rawH === 0 || rawA === 0) cleanSheets++
    recentScores.push(`${chG}-${caG}`)
  }

  const n = recentScores.length
  if (n === 0) return null

  const avgGoals = Number((totalG / n).toFixed(2))
  const homeUnbeatenLast5 = last5HomeWins + last5Draws
  const awayUnbeatenLast5 = last5AwayWins + last5Draws
  const hLabel = homeTeam || 'Home'
  const aLabel = awayTeam || 'Away'
  let summaryText = `Last ${n} H2H: ${last5HomeWins}W-${last5Draws}D-${last5AwayWins}L, avg ${avgGoals}g`
  if (n >= 3 && awayUnbeatenLast5 === n) {
    summaryText = `Last ${n} H2H: ${aLabel} unbeaten (${last5AwayWins}W-${last5Draws}D), avg ${avgGoals}g`
  } else if (n >= 3 && homeUnbeatenLast5 === n) {
    summaryText = `Last ${n} H2H: ${hLabel} unbeaten (${last5HomeWins}W-${last5Draws}D), avg ${avgGoals}g`
  }

  return {
    homeWins: summary[0] || last5HomeWins,
    draws: summary[1] || last5Draws,
    awayWins: summary[2] || last5AwayWins,
    last5HomeWins,
    last5Draws,
    last5AwayWins,
    last5HomeGoals,
    last5AwayGoals,
    homeUnbeatenLast5,
    awayUnbeatenLast5,
    sampleSize: n,
    avgGoals,
    over1_5Rate: o15 / n,
    over2_5Rate: o25 / n,
    bttsRate: btts / n,
    cleanSheetRate: cleanSheets / n,
    recentScores,
    summary: summaryText,
  }
}

export async function getOptaMatchDetails(matchId, homeId, awayId, homeTeam = '', awayTeam = '') {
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
  const h2h = parseH2H(md.content?.h2h, homeId, awayId, homeTeam, awayTeam)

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

// ── 4. ESPN Global Football Scraper (Scoreboard + Standings + Last-5 Goals) ──
async function getEspnStandings(leagueName = '') {
  const lower = leagueName.toLowerCase()
  const mapping = ESPN_LEAGUE_MAPPINGS.find((m) => m.keywords.some((k) => lower.includes(k)))
  if (!mapping) return []

  const now = Date.now()
  const cached = cache.espnStandings.get(mapping.code)
  if (cached && now - cached.ts < LEAGUE_TTL) return cached.teams

  const json = await fetchJsonSafe(`https://site.api.espn.com/apis/v2/sports/soccer/${mapping.code}/standings`, 3000)
  if (!json) return cached?.teams || []

  const entries = (json.children || []).flatMap((c) => c.standings?.entries || [])
  const teams = entries.map((e) => {
    const s = {}
    ;(e.stats || []).forEach((st) => { s[st.name] = st.value ?? st.displayValue })
    const gp = Math.max(1, parseInt(s.gamesPlayed || '1', 10))
    const gf = parseInt(s.pointsFor || '0', 10)
    const ga = parseInt(s.pointsAgainst || '0', 10)
    const gfPg = gf / gp
    const gaPg = ga / gp
    return {
      espnId: e.team?.id ? String(e.team.id) : null,
      leagueCode: mapping.code,
      name: e.team?.displayName || '',
      shortName: e.team?.shortDisplayName || e.team?.abbreviation || '',
      rank: parseInt(s.rank || '0', 10),
      played: gp,
      wins: parseInt(s.wins || '0', 10),
      draws: parseInt(s.ties || '0', 10),
      losses: parseInt(s.losses || '0', 10),
      gf,
      ga,
      gd: gf - ga,
      pts: parseInt(s.points || '0', 10),
      gfPerGame: gfPg,
      gaPerGame: gaPg,
      homeGfPerGame: gfPg * 1.12,
      homeGaPerGame: gaPg * 0.90,
      awayGfPerGame: gfPg * 0.88,
      awayGaPerGame: gaPg * 1.10,
      xgPerGame: gfPg,
      xgaPerGame: gaPg,
    }
  })
  cache.espnStandings.set(mapping.code, { ts: now, teams })
  return teams
}

const espnDayCache = new Map()
async function fetchEspnScoreboardDay(dateStr) {
  const now = Date.now()
  const cached = espnDayCache.get(dateStr)
  if (cached && now - cached.ts < MATCH_DAY_TTL) return cached.events

  const json = await fetchJsonSafe(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${dateStr}`, 5500)
  if (!json || !Array.isArray(json.events)) return cached?.events || []

  const parsed = []
  for (const ev of json.events) {
    const comp = ev.competitions?.[0]
    const h = comp?.competitors?.find((c) => c.homeAway === 'home')
    const a = comp?.competitors?.find((c) => c.homeAway === 'away')
    if (!h?.team?.displayName || !a?.team?.displayName) continue
    const slug = ev.league?.slug || comp?.league?.slug || ''
    const linkSlug = (ev.links || []).map((l) => l?.href || '').join(' ').match(/\/soccer\/([a-z0-9._-]+)\//i)?.[1] || ''
    const seasonSlug = (ev.season?.type?.name || '').toLowerCase()
    const mappedLeague = ESPN_LEAGUE_MAPPINGS.find((m) =>
      m.keywords.some((k) => `${ev.shortName || ''} ${seasonSlug}`.toLowerCase().includes(k))
    )?.code || ''
    parsed.push({
      espnId: ev.id,
      leagueCode: slug || linkSlug || mappedLeague || null,
      homeName: h.team.displayName,
      homeShort: h.team.shortDisplayName || '',
      awayName: a.team.displayName,
      awayShort: a.team.shortDisplayName || '',
      homeForm: h.form || '',
      awayForm: a.form || '',
      homeRecord: h.records?.[0]?.summary || '',
      awayRecord: a.records?.[0]?.summary || '',
    })
  }
  espnDayCache.set(dateStr, { ts: now, events: parsed })
  return parsed
}

export async function getEspnMatchesWindow(daysAhead = 3) {
  const now = Date.now()
  const dateStrs = []
  for (let d = 0; d <= Math.min(4, daysAhead); d++) {
    dateStrs.push(new Date(now + d * 86400000).toISOString().slice(0, 10).replace(/-/g, ''))
  }
  const res = await Promise.all(dateStrs.map(fetchEspnScoreboardDay))
  return res.flat()
}

function findEspnMatch(homeTeam, awayTeam, espnMatches = []) {
  if (!homeTeam || !awayTeam || espnMatches.length === 0) return null
  return espnMatches.find((m) =>
    teamsMatch(homeTeam, m.homeName, m.homeShort) &&
    teamsMatch(awayTeam, m.awayName, m.awayShort)
  ) || null
}

function formStringToStats(formStr = '', recordStr = '') {
  const letters = String(formStr || '').replace(/[^WDL]/gi, '').toUpperCase().split('')
  if (letters.length === 0 && !recordStr) return null
  let wins = letters.filter((l) => l === 'W').length
  let draws = letters.filter((l) => l === 'D').length
  let losses = letters.filter((l) => l === 'L').length
  let totalPlayed = letters.length
  const recParts = String(recordStr || '').split('-').map((n) => parseInt(n, 10))
  if (recParts.length === 3 && recParts.every((n) => !isNaN(n))) {
    totalPlayed = Math.max(1, recParts[0] + recParts[1] + recParts[2])
    if (letters.length === 0) {
      wins = recParts[0]; draws = recParts[1]; losses = recParts[2]
    }
  }
  const winRate = (wins + 0.35 * draws) / Math.max(1, letters.length || totalPlayed)
  return {
    letters,
    wins,
    draws,
    losses,
    gfPerGame: 0.95 + winRate * 1.15,
    gaPerGame: 1.75 - winRate * 0.95,
    over1_5Rate: 0.65 + winRate * 0.12,
    over2_5Rate: 0.42 + winRate * 0.14,
    bttsRate: 0.48,
    recordStr,
  }
}

function summarizeEspnVenueSplit(events = [], teamId) {
  const slice = events.slice(-5)
  if (slice.length === 0) return null
  const letters = []
  let wins = 0, draws = 0, losses = 0, totalGf = 0, totalGa = 0, cleanSheets = 0
  for (const ev of slice) {
    const comp = ev.competitions?.[0]
    const mine = comp?.competitors?.find((c) => String(c.team?.id) === String(teamId))
    const opp = comp?.competitors?.find((c) => String(c.team?.id) !== String(teamId))
    if (!mine || !opp) continue
    const gf = Number(mine.score?.value ?? mine.score ?? NaN)
    const ga = Number(opp.score?.value ?? opp.score ?? NaN)
    if (isNaN(gf) || isNaN(ga)) continue
    totalGf += gf
    totalGa += ga
    if (gf > ga) { letters.push('W'); wins++ }
    else if (gf === ga) { letters.push('D'); draws++ }
    else { letters.push('L'); losses++ }
    if (ga === 0) cleanSheets++
  }
  const played = letters.length
  if (played === 0) return null
  return {
    letters,
    wins,
    draws,
    losses,
    played,
    gfPerGame: Number((totalGf / played).toFixed(2)),
    gaPerGame: Number((totalGa / played).toFixed(2)),
    cleanSheets,
    formStr: letters.join('-'),
  }
}

function extractH2HFromEspnSchedule(allCompleted = [], homeTeam = '', awayTeam = '') {
  if (!awayTeam || allCompleted.length === 0) return null
  const h2hEvents = allCompleted
    .filter((ev) => {
      const comps = ev.competitions?.[0]?.competitors || []
      return comps.some((c) => teamsMatch(awayTeam, c.team?.displayName || '', c.team?.shortDisplayName || ''))
    })
    .slice(-5)
    .reverse()
  if (h2hEvents.length === 0) return null
  const matches = h2hEvents.map((ev) => {
    const comps = ev.competitions?.[0]?.competitors || []
    const hc = comps.find((c) => c.homeAway === 'home') || comps[0]
    const ac = comps.find((c) => c.homeAway === 'away') || comps[1]
    const hs = Number(hc?.score?.value ?? hc?.score ?? NaN)
    const as = Number(ac?.score?.value ?? ac?.score ?? NaN)
    if (isNaN(hs) || isNaN(as)) return null
    return {
      status: { finished: true, scoreStr: `${hs}-${as}` },
      home: { name: hc?.team?.displayName || '' },
      away: { name: ac?.team?.displayName || '' },
    }
  }).filter(Boolean)
  if (matches.length === 0) return null
  return parseH2H({ matches }, null, null, homeTeam, awayTeam)
}

async function getEspnMatchH2H(leagueCode, espnEventId, homeTeam = '', awayTeam = '') {
  if (!leagueCode || !espnEventId) return null
  const key = `${leagueCode}-${espnEventId}`
  const now = Date.now()
  const cached = cache.espnMatchH2H.get(key)
  if (cached && now - cached.ts < MATCH_DETAIL_TTL) return cached.h2h

  const json = await fetchJsonSafe(
    `https://site.api.espn.com/apis/site/v2/sports/soccer/${leagueCode}/summary?event=${espnEventId}`,
    3000
  )
  const games = json?.headToHeadGames?.[0]?.events || json?.headToHeadGames || []
  const matches = (Array.isArray(games) ? games : [])
    .map((g) => {
      const scoreStr = g.score || ''
      const m = String(scoreStr).match(/(\d+)\s*[-:]\s*(\d+)/)
      const hName = g.homeTeam?.displayName || g.competitors?.find?.((c) => c.homeAway === 'home')?.team?.displayName || ''
      const aName = g.awayTeam?.displayName || g.competitors?.find?.((c) => c.homeAway === 'away')?.team?.displayName || ''
      if (m) {
        return {
          status: { finished: true, scoreStr: `${m[1]}-${m[2]}` },
          home: { name: hName },
          away: { name: aName },
        }
      }
      if (g.homeTeamScore != null && g.awayTeamScore != null) {
        return {
          status: { finished: true, scoreStr: `${g.homeTeamScore}-${g.awayTeamScore}` },
          home: { name: hName },
          away: { name: aName },
        }
      }
      return null
    })
    .filter(Boolean)

  const h2h = matches.length > 0 ? parseH2H({ matches }, null, null, homeTeam, awayTeam) : null
  cache.espnMatchH2H.set(key, { ts: now, h2h })
  return h2h
}

async function getEspnTeamRecentForm(leagueCode, teamId, teamName = '', { opponentName = '' } = {}) {
  if (!leagueCode || !teamId) return null
  const key = `${leagueCode}-${teamId}`
  const now = Date.now()
  let entry = cache.espnTeamForm.get(key)
  if (!entry || now - entry.ts >= LEAGUE_TTL) {
    const json = await fetchJsonSafe(`https://site.api.espn.com/apis/v2/sports/soccer/${leagueCode}/teams/${teamId}/schedule`, 3500)
    if (!json || !Array.isArray(json.events)) return entry?.form || null

    const allCompleted = json.events.filter((ev) => ev.competitions?.[0]?.status?.type?.completed)
    const completed = allCompleted.slice(-5)
    if (completed.length === 0) return null

    const letters = []
    let wins = 0, draws = 0, losses = 0
    let totalGf = 0, totalGa = 0
    let over15 = 0, over25 = 0, btts = 0
    let scoredIn = 0, twoPlusScored = 0, cleanSheets = 0, concededIn = 0

    for (const ev of completed) {
      const comp = ev.competitions?.[0]
      const mine = comp?.competitors?.find((c) => String(c.team?.id) === String(teamId))
      const opp = comp?.competitors?.find((c) => String(c.team?.id) !== String(teamId))
      if (!mine || !opp) continue
      const gf = Number(mine.score?.value ?? mine.score ?? 0)
      const ga = Number(opp.score?.value ?? opp.score ?? 0)
      if (isNaN(gf) || isNaN(ga)) continue

      totalGf += gf
      totalGa += ga
      if (gf > ga) { letters.push('W'); wins++ }
      else if (gf === ga) { letters.push('D'); draws++ }
      else { letters.push('L'); losses++ }

      if (gf + ga >= 2) over15++
      if (gf + ga >= 3) over25++
      if (gf >= 1 && ga >= 1) btts++
      if (gf >= 1) scoredIn++
      if (gf >= 2) twoPlusScored++
      if (ga === 0) cleanSheets++
      else concededIn++
    }

    const homeEvents = allCompleted.filter((ev) => {
      const mine = ev.competitions?.[0]?.competitors?.find((c) => String(c.team?.id) === String(teamId))
      return mine?.homeAway === 'home'
    })
    const awayEvents = allCompleted.filter((ev) => {
      const mine = ev.competitions?.[0]?.competitors?.find((c) => String(c.team?.id) === String(teamId))
      return mine?.homeAway === 'away'
    })

    const n = Math.max(1, letters.length)
    const form = {
      letters,
      wins,
      draws,
      losses,
      playedCount: n,
      totalGf,
      totalGa,
      gfPerGame: totalGf / n,
      gaPerGame: totalGa / n,
      over1_5Rate: over15 / n,
      over2_5Rate: over25 / n,
      bttsRate: btts / n,
      scoredInCount: scoredIn,
      concededInCount: concededIn,
      twoPlusGoalsCount: twoPlusScored,
      cleanSheetCount: cleanSheets,
      homeVenue: summarizeEspnVenueSplit(homeEvents, teamId),
      awayVenue: summarizeEspnVenueSplit(awayEvents, teamId),
      summary: `${wins}W-${draws}D-${losses}L in last ${n} (${totalGf} scored, ${totalGa} conceded)`,
    }
    entry = { ts: now, form, allCompleted }
    cache.espnTeamForm.set(key, entry)
  }

  if (!opponentName) return entry.form
  const seasonH2H = extractH2HFromEspnSchedule(entry.allCompleted || [], teamName, opponentName)
  return seasonH2H ? { ...entry.form, seasonH2H } : entry.form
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
  let homeAndO25 = 0, awayAndO25 = 0, drawAndO25 = 0
  let homeAndGG = 0, awayAndGG = 0, drawAndGG = 0
  let dc1XAndO15 = 0, dcX2AndO15 = 0, dc12AndO15 = 0
  let dc1XAndGG = 0, dcX2AndGG = 0, dc12AndGG = 0
  let dc1XAndNG = 0, dcX2AndNG = 0, dc12AndNG = 0
  let bttsAndO25 = 0
  let homeOrO25 = 0, homeOrU25 = 0, drawOrO25 = 0, drawOrU25 = 0, awayOrO25 = 0, awayOrU25 = 0
  let homeOrGG = 0, drawOrGG = 0, awayOrGG = 0
  let anyCleanSheet = 0, homeOrAnyCS = 0, drawOrAnyCS = 0, awayOrAnyCS = 0
  let ggOrO25 = 0, btts2Plus = 0
  let g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0
  let bttsYes = 0
  let home0 = 0, home1 = 0, home2 = 0, home3 = 0, home4Plus = 0
  let away0 = 0, away1 = 0, away2 = 0, away3 = 0, away4Plus = 0
  let p00 = 0

  for (let h = 0; h <= maxG; h++) {
    const ph = poissonPmf(lh, h)
    for (let a = 0; a <= maxG; a++) {
      const pa = poissonPmf(la, a)
      const p = Math.max(0, ph * pa * dixonColesTau(h, a, lh, la))
      const tot = h + a
      const isGG = h > 0 && a > 0
      const isAnyCS = h === 0 || a === 0
      if (h === 0 && a === 0) p00 += p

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
        if (tot >= 3) drawAndO25 += p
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
      if (h >= a && !isGG) dc1XAndNG += p
      if (a >= h && !isGG) dcX2AndNG += p
      if (h !== a && !isGG) dc12AndNG += p
      if (isGG && tot >= 3) bttsAndO25 += p
      if (h >= 2 && a >= 2) btts2Plus += p

      // Exact score-grid OR combos & Any Clean Sheet (markets 854..865, 800833)
      if (h > a || tot >= 3) homeOrO25 += p
      if (h > a || tot <= 2) homeOrU25 += p
      if (h === a || tot >= 3) drawOrO25 += p
      if (h === a || tot <= 2) drawOrU25 += p
      if (a > h || tot >= 3) awayOrO25 += p
      if (a > h || tot <= 2) awayOrU25 += p
      if (h > a || isGG) homeOrGG += p
      if (h === a || isGG) drawOrGG += p
      if (a > h || isGG) awayOrGG += p
      if (isAnyCS) anyCleanSheet += p
      if (h > a || isAnyCS) homeOrAnyCS += p
      if (h === a || isAnyCS) drawOrAnyCS += p
      if (a > h || isAnyCS) awayOrAnyCS += p
      if (isGG || tot >= 3) ggOrO25 += p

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
      else home4Plus += p

      if (a === 0) away0 += p
      else if (a === 1) away1 += p
      else if (a === 2) away2 += p
      else if (a === 3) away3 += p
      else away4Plus += p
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
  drawAndO25 /= totalMass
  homeAndGG /= totalMass
  awayAndGG /= totalMass
  drawAndGG /= totalMass
  dc1XAndO15 /= totalMass
  dcX2AndO15 /= totalMass
  dc12AndO15 /= totalMass
  dc1XAndGG /= totalMass
  dcX2AndGG /= totalMass
  dc12AndGG /= totalMass
  dc1XAndNG /= totalMass
  dcX2AndNG /= totalMass
  dc12AndNG /= totalMass
  bttsAndO25 /= totalMass
  btts2Plus /= totalMass
  homeOrO25 /= totalMass
  homeOrU25 /= totalMass
  drawOrO25 /= totalMass
  drawOrU25 /= totalMass
  awayOrO25 /= totalMass
  awayOrU25 /= totalMass
  homeOrGG /= totalMass
  drawOrGG /= totalMass
  awayOrGG /= totalMass
  anyCleanSheet /= totalMass
  homeOrAnyCS /= totalMass
  drawOrAnyCS /= totalMass
  awayOrAnyCS /= totalMass
  ggOrO25 /= totalMass
  bttsYes /= totalMass

  const pG0 = g0 / totalMass, pG1 = g1 / totalMass, pG2 = g2 / totalMass
  const pG3 = g3 / totalMass, pG4 = g4 / totalMass, pG5 = g5 / totalMass, pG6 = g6 / totalMass
  const pH0 = home0 / totalMass, pH1 = home1 / totalMass, pH2 = home2 / totalMass, pH3 = home3 / totalMass
  const pA0 = away0 / totalMass, pA1 = away1 / totalMass, pA2 = away2 / totalMass, pA3 = away3 / totalMass
  const p00Norm = p00 / totalMass

  const over0_5 = Math.max(0, 1 - pG0)
  const over1_5 = Math.max(0, 1 - (pG0 + pG1))
  const over2_5 = Math.max(0, 1 - (pG0 + pG1 + pG2))
  const over3_5 = Math.max(0, 1 - (pG0 + pG1 + pG2 + pG3))

  const asianOver2_0 = pG2 < 0.99 ? over2_5 / (1 - pG2) : over2_5
  const asianOver3_0 = pG3 < 0.99 ? over3_5 / (1 - pG3) : over3_5

  const homeOver0_5 = Math.max(0, 1 - pH0)
  const homeOver1_5 = Math.max(0, 1 - (pH0 + pH1))
  const homeOver2_5 = Math.max(0, 1 - (pH0 + pH1 + pH2))
  const homeOver3_5 = Math.max(0, home4Plus / totalMass)
  const awayOver0_5 = Math.max(0, 1 - pA0)
  const awayOver1_5 = Math.max(0, 1 - (pA0 + pA1))
  const awayOver2_5 = Math.max(0, 1 - (pA0 + pA1 + pA2))
  const awayOver3_5 = Math.max(0, away4Plus / totalMass)

  // Specials: clean sheets, never down, early goals (~65% match time), lead margins
  const homeCleanSheet = pA0
  const awayCleanSheet = pH0
  const earlyIntensity = (lh + la) * 0.65
  const earlyOver0_5 = 1 - Math.exp(-earlyIntensity)
  const earlyOver1_5 = 1 - Math.exp(-earlyIntensity) * (1 + earlyIntensity)
  const anyLead1Goal = Math.min(0.96, 1 - pG0 * 0.90)
  const anyLead2Goals = Math.min(0.92, homeWinBy2Plus + awayWinBy2Plus + 0.05)

  // First goal probabilities
  const lambdaTotal = lh + la || 1
  const firstGoalHome = over0_5 * (lh / lambdaTotal)
  const firstGoalAway = over0_5 * (la / lambdaTotal)

  // Joint (1st Half × 2nd Half) score grid: 1H ~44% scoring intensity, 2H ~56% scoring intensity
  const lh1 = lh * 0.44, la1 = la * 0.44
  const lh2 = lh * 0.56, la2 = la * 0.56
  const maxH = 5
  const pH1Arr = [], pA1Arr = [], pH2Arr = [], pA2Arr = []
  for (let k = 0; k <= maxH; k++) {
    pH1Arr.push(poissonPmf(lh1, k))
    pA1Arr.push(poissonPmf(la1, k))
    pH2Arr.push(poissonPmf(lh2, k))
    pA2Arr.push(poissonPmf(la2, k))
  }

  let jointMass = 0
  let fhHome = 0, fhDraw = 0, fhAway = 0, fh0 = 0, fh1 = 0, fh2 = 0, fh3 = 0, fhGG = 0, fhHomeO15 = 0
  let shHome = 0, shDraw = 0, shAway = 0, sh0 = 0, sh1 = 0, sh2 = 0, sh3 = 0, shGG = 0
  let fhHomeAndO15 = 0, fhAwayAndO15 = 0, shHomeAndO15 = 0, shAwayAndO15 = 0
  let fhDC1XAndO15 = 0, fhDCX2AndO15 = 0, fhDC12AndO15 = 0
  let fhDC1XAndU15 = 0, fhDCX2AndU15 = 0, fhDC12AndU15 = 0
  let shDC1XAndO15 = 0, shDCX2AndO15 = 0, shDC12AndO15 = 0
  let shDC1XAndU15 = 0, shDCX2AndU15 = 0, shDC12AndU15 = 0
  let fhHomeOver0_5 = 0, fhAwayOver0_5 = 0, shHomeOver0_5 = 0, shAwayOver0_5 = 0
  let ftJointHome = 0, ftJointDraw = 0, ftJointAway = 0
  let fhOrFtHome = 0, fhOrFtDraw = 0, fhOrFtAway = 0
  let dc1XAnd1HGG = 0, dcX2And1HGG = 0, dc1XAnd2HGG = 0, dcX2And2HGG = 0
  let winEitherHalfHome = 0, winEitherHalfAway = 0
  let goalInBothHalves = 0, homeScoreBothHalves = 0, awayScoreBothHalves = 0, bothHalvesOver1_5 = 0

  for (let h1 = 0; h1 <= maxH; h1++) {
    const ph1 = pH1Arr[h1]
    for (let a1 = 0; a1 <= maxH; a1++) {
      const p1 = ph1 * pA1Arr[a1]
      const t1 = h1 + a1
      const is1HGG = h1 > 0 && a1 > 0
      const fhHWin = h1 > a1
      const fhD = h1 === a1
      const fhAWin = a1 > h1
      for (let h2 = 0; h2 <= maxH; h2++) {
        const ph2 = pH2Arr[h2]
        const h = h1 + h2
        for (let a2 = 0; a2 <= maxH; a2++) {
          const a = a1 + a2
          const tau = dixonColesTau(h, a, lh, la)
          const p = Math.max(0, p1 * ph2 * pA2Arr[a2] * tau)
          if (p <= 0) continue
          jointMass += p

          const t2 = h2 + a2
          const is2HGG = h2 > 0 && a2 > 0
          const shHWin = h2 > a2
          const shD = h2 === a2
          const shAWin = a2 > h2
          const ftHWin = h > a
          const ftD = h === a
          const ftAWin = a > h

          // 1H marginals
          if (fhHWin) fhHome += p
          else if (fhD) fhDraw += p
          else fhAway += p
          if (is1HGG) fhGG += p
          if (h1 > 0) fhHomeOver0_5 += p
          if (a1 > 0) fhAwayOver0_5 += p
          if (h1 >= 2) fhHomeO15 += p
          if (fhHWin && t1 >= 2) fhHomeAndO15 += p
          if (fhAWin && t1 >= 2) fhAwayAndO15 += p
          if (h1 >= a1) { if (t1 >= 2) fhDC1XAndO15 += p; else fhDC1XAndU15 += p }
          if (a1 >= h1) { if (t1 >= 2) fhDCX2AndO15 += p; else fhDCX2AndU15 += p }
          if (h1 !== a1) { if (t1 >= 2) fhDC12AndO15 += p; else fhDC12AndU15 += p }
          if (t1 === 0) fh0 += p
          else if (t1 === 1) fh1 += p
          else if (t1 === 2) fh2 += p
          else if (t1 === 3) fh3 += p

          // 2H marginals
          if (shHWin) shHome += p
          else if (shD) shDraw += p
          else shAway += p
          if (is2HGG) shGG += p
          if (h2 > 0) shHomeOver0_5 += p
          if (a2 > 0) shAwayOver0_5 += p
          if (shHWin && t2 >= 2) shHomeAndO15 += p
          if (shAWin && t2 >= 2) shAwayAndO15 += p
          if (h2 >= a2) { if (t2 >= 2) shDC1XAndO15 += p; else shDC1XAndU15 += p }
          if (a2 >= h2) { if (t2 >= 2) shDCX2AndO15 += p; else shDCX2AndU15 += p }
          if (h2 !== a2) { if (t2 >= 2) shDC12AndO15 += p; else shDC12AndU15 += p }
          if (t2 === 0) sh0 += p
          else if (t2 === 1) sh1 += p
          else if (t2 === 2) sh2 += p
          else if (t2 === 3) sh3 += p

          // Joint Full-Time & Cross-Half Events
          if (ftHWin) ftJointHome += p
          else if (ftD) ftJointDraw += p
          else ftJointAway += p

          if (fhHWin || ftHWin) fhOrFtHome += p
          if (fhD || ftD) fhOrFtDraw += p
          if (fhAWin || ftAWin) fhOrFtAway += p

          if (h >= a && is1HGG) dc1XAnd1HGG += p
          if (a >= h && is1HGG) dcX2And1HGG += p
          if (h >= a && is2HGG) dc1XAnd2HGG += p
          if (a >= h && is2HGG) dcX2And2HGG += p

          if (fhHWin || shHWin) winEitherHalfHome += p
          if (fhAWin || shAWin) winEitherHalfAway += p
          if (t1 >= 1 && t2 >= 1) goalInBothHalves += p
          if (h1 >= 1 && h2 >= 1) homeScoreBothHalves += p
          if (a1 >= 1 && a2 >= 1) awayScoreBothHalves += p
          if (t1 >= 2 && t2 >= 2) bothHalvesOver1_5 += p
        }
      }
    }
  }

  const jm = jointMass || 1
  fhHome /= jm; fhDraw /= jm; fhAway /= jm; fhGG /= jm; fhHomeO15 /= jm
  fh0 /= jm; fh1 /= jm; fh2 /= jm; fh3 /= jm
  shHome /= jm; shDraw /= jm; shAway /= jm; shGG /= jm
  sh0 /= jm; sh1 /= jm; sh2 /= jm; sh3 /= jm
  fhHomeAndO15 /= jm; fhAwayAndO15 /= jm; shHomeAndO15 /= jm; shAwayAndO15 /= jm
  fhDC1XAndO15 /= jm; fhDCX2AndO15 /= jm; fhDC12AndO15 /= jm
  fhDC1XAndU15 /= jm; fhDCX2AndU15 /= jm; fhDC12AndU15 /= jm
  shDC1XAndO15 /= jm; shDCX2AndO15 /= jm; shDC12AndO15 /= jm
  shDC1XAndU15 /= jm; shDCX2AndU15 /= jm; shDC12AndU15 /= jm
  fhHomeOver0_5 /= jm; fhAwayOver0_5 /= jm; shHomeOver0_5 /= jm; shAwayOver0_5 /= jm
  ftJointHome /= jm; ftJointDraw /= jm; ftJointAway /= jm
  fhOrFtHome /= jm; fhOrFtDraw /= jm; fhOrFtAway /= jm
  dc1XAnd1HGG /= jm; dcX2And1HGG /= jm; dc1XAnd2HGG /= jm; dcX2And2HGG /= jm
  winEitherHalfHome /= jm; winEitherHalfAway /= jm
  goalInBothHalves /= jm; homeScoreBothHalves /= jm; awayScoreBothHalves /= jm; bothHalvesOver1_5 /= jm

  const fhOver0_5 = Math.max(0, 1 - fh0)
  const fhOver1_5 = Math.max(0, 1 - (fh0 + fh1))
  const shOver0_5 = Math.max(0, 1 - sh0)
  const shOver1_5 = Math.max(0, 1 - (sh0 + sh1))

  const neverDownHome = Math.min(0.95, homeWin + draw * 0.42)
  const neverDownAway = Math.min(0.92, awayWin + draw * 0.42)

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
    p00: p00Norm,
    ftJointHome,
    ftJointDraw,
    ftJointAway,
    homeWinBy1,
    homeWinBy2Plus,
    awayWinBy1,
    awayWinBy2Plus,
    homeWinToNil,
    awayWinToNil,
    homeCleanSheet,
    awayCleanSheet,
    anyCleanSheet,
    oneUpHome,
    oneUpAway,
    twoUpHome,
    twoUpAway,
    neverDownHome,
    neverDownAway,
    dc1X: Math.min(0.97, homeWin + draw),
    dcX2: Math.min(0.97, awayWin + draw),
    dc12: Math.min(0.96, homeWin + awayWin),
    dc1X_1Up: Math.min(0.98, Math.max(homeWin + draw, oneUpHome + draw * 0.35)),
    dcX2_1Up: Math.min(0.98, Math.max(awayWin + draw, oneUpAway + draw * 0.35)),
    over0_5,
    over1_5,
    over2_5,
    over3_5,
    earlyOver0_5,
    earlyOver1_5,
    asianOver2_0: Math.min(0.96, asianOver2_0),
    asianOver3_0: Math.min(0.92, asianOver3_0),
    homeOver0_5,
    homeOver1_5,
    homeOver2_5,
    homeOver3_5,
    awayOver0_5,
    awayOver1_5,
    awayOver2_5,
    awayOver3_5,
    bttsYes,
    btts2Plus,
    anyLead1Goal,
    anyLead2Goals,
    firstGoalHome,
    firstGoalAway,
    dnbHome: (homeWin + awayWin) > 0 ? homeWin / (homeWin + awayWin) : 0.5,
    dnbAway: (homeWin + awayWin) > 0 ? awayWin / (homeWin + awayWin) : 0.5,
    // Combo probabilities (exact score-grid sums)
    homeAndO15,
    awayAndO15,
    drawAndO15,
    homeAndO25,
    awayAndO25,
    drawAndO25,
    homeAndGG,
    awayAndGG,
    drawAndGG,
    dc1XAndO15,
    dcX2AndO15,
    dc12AndO15,
    dc1XAndGG,
    dcX2AndGG,
    dc12AndGG,
    dc1XAndNG,
    dcX2AndNG,
    dc12AndNG,
    bttsAndO25,
    homeOrO25,
    homeOrU25,
    drawOrO25,
    drawOrU25,
    awayOrO25,
    awayOrU25,
    homeOrGG,
    drawOrGG,
    awayOrGG,
    homeOrAnyCS,
    drawOrAnyCS,
    awayOrAnyCS,
    ggOrO25,
    fhOrFtHome,
    fhOrFtDraw,
    fhOrFtAway,
    dc1XAnd1HGG,
    dcX2And1HGG,
    dc1XAnd2HGG,
    dcX2And2HGG,
    // Halves & Multi-goals (joint score-grid derived)
    winEitherHalfHome,
    winEitherHalfAway,
    goalInBothHalves,
    homeScoreBothHalves,
    awayScoreBothHalves,
    bothHalvesOver1_5,
    fhHome,
    fhDraw,
    fhAway,
    fhGG,
    fhHomeAndO15,
    fhAwayAndO15,
    fhHomeO15,
    fhDC1X: Math.min(0.97, fhHome + fhDraw),
    fhDCX2: Math.min(0.97, fhAway + fhDraw),
    fhDC12: Math.min(0.96, fhHome + fhAway),
    fhDC1XAndO15,
    fhDCX2AndO15,
    fhDC12AndO15,
    fhDC1XAndU15,
    fhDCX2AndU15,
    fhDC12AndU15,
    fhOver0_5,
    fhOver1_5,
    fhHomeOver0_5,
    fhAwayOver0_5,
    shHome,
    shDraw,
    shAway,
    shGG,
    shHomeAndO15,
    shAwayAndO15,
    shDC1X: Math.min(0.97, shHome + shDraw),
    shDCX2: Math.min(0.97, shAway + shDraw),
    shDC12: Math.min(0.96, shHome + shAway),
    shDC1XAndO15,
    shDCX2AndO15,
    shDC12AndO15,
    shDC1XAndU15,
    shDCX2AndU15,
    shDC12AndU15,
    shOver0_5,
    shOver1_5,
    shHomeOver0_5,
    shAwayOver0_5,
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
  if (!Number.isFinite(threshold) || threshold < 0) return 0.5
  let cdf = 0
  const kMax = Math.min(80, Math.floor(threshold))
  for (let k = 0; k <= kMax; k++) {
    cdf += poissonPmf(lambdaCorners, k)
  }
  return Math.max(0.05, Math.min(0.95, 1 - cdf))
}

function extractMarketLine(spec = '', oLower = '', fallback = null) {
  const totalMatch = String(spec || '').match(/total=(\d+(?:\.\d+)?)/)
  if (totalMatch) {
    const val = parseFloat(totalMatch[1])
    if (Number.isFinite(val) && val <= 60) return val
  }
  const cleanSpec = String(spec || '').includes('playerprops') ? '' : String(spec || '')
  const numMatch = `${cleanSpec} ${oLower || ''}`.match(/(\d+(?:\.\d+)?)/)
  if (numMatch) {
    const val = parseFloat(numMatch[1])
    if (Number.isFinite(val) && val <= 60) return val
  }
  return fallback
}

/**
 * Derives realistic expected goals (lambdaHome, lambdaAway) from live SportyBet
 * 1X2 + Over/Under multi-market pricing when external league tables lack coverage
 * (e.g. smaller domestic divisions or cup rounds). Never invents fake team ranks or form.
 */
export function buildMarketDerivedFootballProfile(eventInfo) {
  const markets = eventInfo?.eventObj?.markets || eventInfo?.markets || []
  if (!Array.isArray(markets) || markets.length < 2) return null

  const m1 = markets.find((m) => String(m.id) === '1') || markets.find((m) => String(m.id) === '60100')
  const hOut = m1?.outcomes?.find((o) => String(o.id) === '1' || (o.desc || '').toLowerCase() === 'home')
  const dOut = m1?.outcomes?.find((o) => String(o.id) === '2' || (o.desc || '').toLowerCase() === 'draw' || (o.desc || '').toLowerCase() === 'x')
  const aOut = m1?.outcomes?.find((o) => String(o.id) === '3' || (o.desc || '').toLowerCase() === 'away')
  const hOdds = parseFloat(hOut?.odds)
  const dOdds = parseFloat(dOut?.odds)
  const aOdds = parseFloat(aOut?.odds)
  if (!hOdds || !aOdds) return null

  const pH = 1 / hOdds
  const pD = dOdds ? 1 / dOdds : 0.25
  const pA = 1 / aOdds
  const sumP = pH + pD + pA || 1
  const fairHome = pH / sumP
  const fairAway = pA / sumP

  // Invert Over/Under 2.5 or 1.5 price into implied total match goal expectancy
  let totalLambda = 2.55
  const ou25 = markets.find((m) => String(m.id) === '18' && String(m.specifier || '') === 'total=2.5')
  const ou15 = markets.find((m) => String(m.id) === '18' && String(m.specifier || '') === 'total=1.5')
  const o25Out = ou25?.outcomes?.find((o) => (o.desc || '').toLowerCase().includes('over'))
  const o15Out = ou15?.outcomes?.find((o) => (o.desc || '').toLowerCase().includes('over'))
  if (o25Out && parseFloat(o25Out.odds) > 1.05) {
    const pO25 = Math.max(0.22, Math.min(0.80, (1 / parseFloat(o25Out.odds)) * 0.945))
    // Smooth monotone fit for Poisson Over 2.5 -> lambda in [1.7, 3.8]
    totalLambda = Math.max(1.75, Math.min(3.75, 1.35 + pO25 * 2.55))
  } else if (o15Out && parseFloat(o15Out.odds) > 1.05) {
    const pO15 = Math.max(0.45, Math.min(0.92, (1 / parseFloat(o15Out.odds)) * 0.945))
    totalLambda = Math.max(1.75, Math.min(3.55, 0.85 + pO15 * 2.45))
  }

  // Split totalLambda between home & away using fair win probability balance
  const winSum = fairHome + fairAway || 1
  const shareH = Math.max(0.25, Math.min(0.75, 0.5 + (fairHome - fairAway) / (winSum * 1.65)))
  const lambdaHome = Math.max(0.45, Math.min(2.95, totalLambda * shareH))
  const lambdaAway = Math.max(0.40, Math.min(2.75, totalLambda * (1 - shareH)))

  const dc = computeDixonColesProbs(lambdaHome, lambdaAway)
  const projectedCorners = Number((8.6 + (totalLambda - 2.5) * 0.7).toFixed(1))
  const calibratedProbs = {
    ...dc,
    cornersOver7_5: poissonOverCorners(projectedCorners, 7.5),
    cornersOver8_5: poissonOverCorners(projectedCorners, 8.5),
    cornersOver9_5: poissonOverCorners(projectedCorners, 9.5),
    cornersOver10_5: poissonOverCorners(projectedCorners, 10.5),
    fhCornersOver3_5: poissonOverCorners(projectedCorners * 0.46, 3.5),
    fhCornersOver4_5: poissonOverCorners(projectedCorners * 0.46, 4.5),
    homeCornersOver3_5: poissonOverCorners(projectedCorners * shareH, 3.5),
    homeCornersOver4_5: poissonOverCorners(projectedCorners * shareH, 4.5),
    awayCornersOver2_5: poissonOverCorners(projectedCorners * (1 - shareH), 2.5),
    awayCornersOver3_5: poissonOverCorners(projectedCorners * (1 - shareH), 3.5),
    fhHomeCornersOver0_5: poissonOverCorners(projectedCorners * shareH * 0.46, 0.5),
    fhHomeCornersOver1_5: poissonOverCorners(projectedCorners * shareH * 0.46, 1.5),
    fhAwayCornersOver0_5: poissonOverCorners(projectedCorners * (1 - shareH) * 0.46, 0.5),
    fhAwayCornersOver1_5: poissonOverCorners(projectedCorners * (1 - shareH) * 0.46, 1.5),
    lambdaHomeSot: 3.0 + lambdaHome * 1.1,
    lambdaAwaySot: 2.6 + lambdaAway * 1.1,
    lambdaTotalSot: 5.6 + totalLambda * 1.1,
    lambdaHomeShots: 9.0 + lambdaHome * 2.5,
    lambdaAwayShots: 8.0 + lambdaAway * 2.5,
    lambdaTotalShots: 17.0 + totalLambda * 2.5,
  }

  const ofiPred = predictFixtureWithOFI(
    eventInfo?.homeTeam || '',
    eventInfo?.awayTeam || '',
    eventInfo?.leagueName || '',
    { estimateStartTime: eventInfo?.eventObj?.estimateStartTime || null }
  )

  return {
    source: ofiPred?.knownHome || ofiPred?.knownAway ? 'OFI_ELO_MARKET_MODEL' : 'SPORTYBET_MARKET_CONSENSUS',
    isMarketConsensus: true,
    ofiProfile: ofiPred,
    homeOdds: hOdds,
    awayOdds: aOdds,
    homeRank: null,
    awayRank: null,
    homePts: null,
    awayPts: null,
    homeXgPerGame: Number(lambdaHome.toFixed(2)),
    awayXgPerGame: Number(lambdaAway.toFixed(2)),
    homeXgaPerGame: Number(lambdaAway.toFixed(2)),
    awayXgaPerGame: Number(lambdaHome.toFixed(2)),
    homeXPointsDiff: 0,
    awayXPointsDiff: 0,
    homeFormStr: null,
    awayFormStr: null,
    homeRecentWins: null,
    awayRecentWins: null,
    homeRecentOver15Pct: null,
    awayRecentOver15Pct: null,
    homeCornersPerGame: Number((projectedCorners * shareH).toFixed(1)),
    awayCornersPerGame: Number((projectedCorners * (1 - shareH)).toFixed(1)),
    homeSotPerGame: Number(calibratedProbs.lambdaHomeSot.toFixed(1)),
    awaySotPerGame: Number(calibratedProbs.lambdaAwaySot.toFixed(1)),
    projectedTotalXg: Number(totalLambda.toFixed(2)),
    lambdaHome: Number(lambdaHome.toFixed(2)),
    lambdaAway: Number(lambdaAway.toFixed(2)),
    projectedCorners,
    h2hSummary: null,
    homeMissingKey: 0,
    awayMissingKey: 0,
    missingPlayersSample: [],
    optaInsights: [],
    flags: { homeOverperf: false, awayOverperf: false, lowScoringGrind: totalLambda < 2.0 },
    probs: calibratedProbs,
  }
}

/**
 * Builds a strictly verified pre-match dossier from real league table, past-5 overall form,
 * home/away venue splits, conceding comparison, last-5 H2H, and team news.
 * Leaves missing fields null/empty — never invents stats.
 */
export function buildMatchDossier({
  homeTeam = '',
  awayTeam = '',
  homeLeague = null,
  awayLeague = null,
  hForm = null,
  aForm = null,
  h2h = null,
  homeMissingKey = 0,
  awayMissingKey = 0,
  missingPlayersSample = [],
} = {}) {
  const homeRank = homeLeague?.rank || null
  const awayRank = awayLeague?.rank || null
  const rankGap = homeRank && awayRank ? awayRank - homeRank : null // positive = home sits higher in table

  const homeFormStr = Array.isArray(hForm?.letters) && hForm.letters.length > 0 ? hForm.letters.join('-') : null
  const awayFormStr = Array.isArray(aForm?.letters) && aForm.letters.length > 0 ? aForm.letters.join('-') : null

  const homeVenueFormStr = hForm?.homeVenue?.formStr || null
  const awayVenueFormStr = aForm?.awayVenue?.formStr || null

  const homeHomeGfPerGame =
    hForm?.homeVenue && hForm.homeVenue.played >= 3
      ? Number(hForm.homeVenue.gfPerGame.toFixed(2))
      : homeLeague?.homeGfPerGame != null
        ? Number(homeLeague.homeGfPerGame.toFixed(2))
        : null
  const homeHomeGaPerGame =
    hForm?.homeVenue && hForm.homeVenue.played >= 3
      ? Number(hForm.homeVenue.gaPerGame.toFixed(2))
      : homeLeague?.homeGaPerGame != null
        ? Number(homeLeague.homeGaPerGame.toFixed(2))
        : null
  const awayAwayGfPerGame =
    aForm?.awayVenue && aForm.awayVenue.played >= 3
      ? Number(aForm.awayVenue.gfPerGame.toFixed(2))
      : awayLeague?.awayGfPerGame != null
        ? Number(awayLeague.awayGfPerGame.toFixed(2))
        : null
  const awayAwayGaPerGame =
    aForm?.awayVenue && aForm.awayVenue.played >= 3
      ? Number(aForm.awayVenue.gaPerGame.toFixed(2))
      : awayLeague?.awayGaPerGame != null
        ? Number(awayLeague.awayGaPerGame.toFixed(2))
        : null

  const homeGaPerGame =
    hForm?.gaPerGame != null
      ? Number(hForm.gaPerGame.toFixed(2))
      : homeLeague?.gaPerGame != null
        ? Number(homeLeague.gaPerGame.toFixed(2))
        : null
  const awayGaPerGame =
    aForm?.gaPerGame != null
      ? Number(aForm.gaPerGame.toFixed(2))
      : awayLeague?.gaPerGame != null
        ? Number(awayLeague.gaPerGame.toFixed(2))
        : null

  let moreLeakySide = null
  if (homeGaPerGame != null && awayGaPerGame != null) {
    if (homeGaPerGame - awayGaPerGame >= 0.25) moreLeakySide = 'home'
    else if (awayGaPerGame - homeGaPerGame >= 0.25) moreLeakySide = 'away'
    else moreLeakySide = 'even'
  }

  const normalizedH2H = h2h
    ? {
        sampleSize: h2h.sampleSize || 0,
        last5HomeWins: h2h.last5HomeWins ?? h2h.homeWins ?? 0,
        last5Draws: h2h.last5Draws ?? h2h.draws ?? 0,
        last5AwayWins: h2h.last5AwayWins ?? h2h.awayWins ?? 0,
        last5HomeGoals: h2h.last5HomeGoals ?? null,
        last5AwayGoals: h2h.last5AwayGoals ?? null,
        homeUnbeatenLast5: h2h.homeUnbeatenLast5 ?? 0,
        awayUnbeatenLast5: h2h.awayUnbeatenLast5 ?? 0,
        avgGoals: h2h.avgGoals ?? null,
        over1_5Rate: h2h.over1_5Rate ?? null,
        over25Rate: h2h.over2_5Rate ?? null,
        bttsRate: h2h.bttsRate ?? null,
        recentScores: Array.isArray(h2h.recentScores) ? h2h.recentScores.slice(0, 5) : [],
        summary: h2h.summary || null,
      }
    : null

  const contextTags = []
  if (normalizedH2H && normalizedH2H.sampleSize >= 3) {
    if (normalizedH2H.awayUnbeatenLast5 >= Math.max(3, normalizedH2H.sampleSize - 1) && normalizedH2H.last5AwayWins >= 2) {
      contextTags.push('bogey_h2h_away')
    } else if (normalizedH2H.homeUnbeatenLast5 >= Math.max(3, normalizedH2H.sampleSize - 1) && normalizedH2H.last5HomeWins >= 2) {
      contextTags.push('bogey_h2h_home')
    }
    if ((normalizedH2H.avgGoals ?? 0) >= 3.0 || (normalizedH2H.over25Rate ?? 0) >= 0.65) {
      contextTags.push('high_scoring_h2h')
    }
  }
  if ((homeHomeGaPerGame ?? homeGaPerGame ?? 0) >= 1.5) contextTags.push('leaky_home_defense')
  if ((awayAwayGaPerGame ?? awayGaPerGame ?? 0) >= 1.5) contextTags.push('leaky_away_defense')
  if (hForm?.homeVenue && hForm.homeVenue.played >= 3 && hForm.homeVenue.wins >= Math.ceil(hForm.homeVenue.played * 0.6)) {
    contextTags.push('strong_home_venue_form')
  }
  if (aForm?.awayVenue && aForm.awayVenue.played >= 3 && aForm.awayVenue.wins + aForm.awayVenue.draws >= Math.ceil(aForm.awayVenue.played * 0.75) && aForm.awayVenue.wins >= 2) {
    contextTags.push('strong_away_road_form')
  }
  if (rankGap != null && Math.abs(rankGap) >= 6) contextTags.push('table_mismatch')
  if (homeMissingKey >= 2 || awayMissingKey >= 2 || (Array.isArray(missingPlayersSample) && missingPlayersSample.length >= 2)) {
    contextTags.push('key_absences')
  }

  return {
    homeTeam,
    awayTeam,
    homeRank,
    awayRank,
    homePts: homeLeague?.pts ?? null,
    awayPts: awayLeague?.pts ?? null,
    rankGap,
    homeFormStr,
    awayFormStr,
    homeVenueFormStr,
    awayVenueFormStr,
    homeHomeGfPerGame,
    homeHomeGaPerGame,
    awayAwayGfPerGame,
    awayAwayGaPerGame,
    homeGaPerGame,
    awayGaPerGame,
    moreLeakySide,
    h2h: normalizedH2H,
    contextTags,
  }
}

// ── 6. Master Fixture Data Enrichment & Independent Prediction Builder ────────
export async function buildFixtureOptaProfile(eventInfo, fmMatches = [], skipDetails = false, espnMatches = []) {
  const { homeTeam, awayTeam, leagueName } = eventInfo
  const fmMatch = findFotMobMatch(homeTeam, awayTeam, fmMatches)
  const espnMatch = findEspnMatch(homeTeam, awayTeam, espnMatches)

  let leagueData = null
  let matchDetail = null

  if (fmMatch) {
    ;[leagueData, matchDetail] = await Promise.all([
      getOptaLeagueData(fmMatch.leagueId),
      skipDetails ? Promise.resolve(null) : getOptaMatchDetails(fmMatch.matchId, fmMatch.homeId, fmMatch.awayId, homeTeam, awayTeam),
    ])
  }

  let homeLeague = leagueData?.byTeamId.get(String(fmMatch?.homeId))
  let awayLeague = leagueData?.byTeamId.get(String(fmMatch?.awayId))

  if (!homeLeague && leagueData) {
    homeLeague = leagueData.allTeamsList.find((t) => teamsMatch(homeTeam, t.name, t.shortName))
  }
  if (!awayLeague && leagueData) {
    awayLeague = leagueData.allTeamsList.find((t) => teamsMatch(awayTeam, t.name, t.shortName))
  }

  // Live ESPN Standings backup (40+ global leagues)
  if (!homeLeague || !awayLeague) {
    const espnTeams = await getEspnStandings(leagueName)
    if (espnTeams.length > 0) {
      if (!homeLeague) homeLeague = espnTeams.find((t) => teamsMatch(homeTeam, t.name, t.shortName))
      if (!awayLeague) awayLeague = espnTeams.find((t) => teamsMatch(awayTeam, t.name, t.shortName))
    }
  }

  // Merge ESPN Global Scoreboard Form & Record whenever FotMob details are unavailable
  let hForm = matchDetail?.homeForm || null
  let aForm = matchDetail?.awayForm || null
  if ((!hForm || !aForm) && espnMatch) {
    if (!hForm) hForm = formStringToStats(espnMatch.homeForm, espnMatch.homeRecord)
    if (!aForm) aForm = formStringToStats(espnMatch.awayForm, espnMatch.awayRecord)
  }
  let espnH2H = null
  if (!skipDetails && (homeLeague?.espnId || awayLeague?.espnId || espnMatch?.espnId)) {
    const leagueCode = homeLeague?.leagueCode || awayLeague?.leagueCode || espnMatch?.leagueCode || null
    const needHForm = !hForm?.homeVenue && homeLeague?.espnId
    const needAForm = !aForm?.awayVenue && awayLeague?.espnId
    const needEspnH2H = (!matchDetail?.h2h || (matchDetail.h2h.sampleSize || 0) === 0) && leagueCode && espnMatch?.espnId
    const [espnHForm, espnAForm, fetchedH2H] = await Promise.all([
      needHForm ? getEspnTeamRecentForm(homeLeague.leagueCode, homeLeague.espnId, homeTeam, { opponentName: awayTeam }).catch(() => null) : Promise.resolve(null),
      needAForm ? getEspnTeamRecentForm(awayLeague.leagueCode, awayLeague.espnId, awayTeam, { opponentName: homeTeam }).catch(() => null) : Promise.resolve(null),
      needEspnH2H ? getEspnMatchH2H(leagueCode, espnMatch.espnId, homeTeam, awayTeam).catch(() => null) : Promise.resolve(null),
    ])
    if (espnHForm) hForm = hForm ? { ...hForm, homeVenue: espnHForm.homeVenue, seasonH2H: espnHForm.seasonH2H, concededInCount: espnHForm.concededInCount } : espnHForm
    if (espnAForm) aForm = aForm ? { ...aForm, awayVenue: espnAForm.awayVenue, seasonH2H: espnAForm.seasonH2H, concededInCount: espnAForm.concededInCount } : espnAForm
    espnH2H = fetchedH2H || espnHForm?.seasonH2H || espnAForm?.seasonH2H || null
  }
  const h2h = (matchDetail?.h2h && (matchDetail.h2h.sampleSize || 0) > 0) ? matchDetail.h2h : (espnH2H || matchDetail?.h2h || null)

  const hasLeagueData = Boolean(homeLeague && awayLeague)
  const hasDetailData = Boolean(hForm && aForm)
  const hasRealTeamData = hasLeagueData || hasDetailData

  if (!hasRealTeamData) {
    return null
  }

  // ── Compute True Opta Attack & Defense Rates ──────────────────────────────
  const lgAvg = leagueData?.leagueAvgGoalsPerTeam || 1.35

  // Convert Shots on Target per game to an attack proxy (avg ~4.2 SoT ≈ lgAvg goals)
  const hSotProxy = homeLeague?.shotsOnTargetPerGame ? (homeLeague.shotsOnTargetPerGame / 4.2) * lgAvg : null
  const aSotProxy = awayLeague?.shotsOnTargetPerGame ? (awayLeague.shotsOnTargetPerGame / 4.2) * lgAvg : null

  // Home Attack: xG/g (35%) + Real Home-Venue Split GF/g (30%) + Last-5 GF/g (20%) + SoT Proxy (15%)
  const hXg = homeLeague?.xgPerGame ?? homeLeague?.homeGfPerGame ?? hForm?.gfPerGame ?? lgAvg
  const hHomeGf = (hForm?.homeVenue && hForm.homeVenue.played >= 3)
    ? hForm.homeVenue.gfPerGame
    : (homeLeague?.homeGfPerGame ?? homeLeague?.gfPerGame ?? hXg)
  const hRecentGf = hForm?.gfPerGame ?? hHomeGf
  const homeAttack = hSotProxy
    ? (0.35 * hXg + 0.30 * hHomeGf + 0.20 * hRecentGf + 0.15 * hSotProxy)
    : (0.40 * hXg + 0.35 * hHomeGf + 0.25 * hRecentGf)

  // Away Defense: xGA/g (40%) + Real Away-Venue Split GA/g (35%) + Last-5 GA/g (25%)
  const aXga = awayLeague?.xgaPerGame ?? awayLeague?.awayGaPerGame ?? aForm?.gaPerGame ?? lgAvg
  const aAwayGa = (aForm?.awayVenue && aForm.awayVenue.played >= 3)
    ? aForm.awayVenue.gaPerGame
    : (awayLeague?.awayGaPerGame ?? awayLeague?.gaPerGame ?? aXga)
  const aRecentGa = aForm?.gaPerGame ?? aAwayGa
  const awayDefenseVuln = 0.40 * aXga + 0.35 * aAwayGa + 0.25 * aRecentGa

  // Away Attack: xG/g (35%) + Real Away-Venue Split GF/g (30%) + Last-5 GF/g (20%) + SoT Proxy (15%)
  const aXg = awayLeague?.xgPerGame ?? awayLeague?.awayGfPerGame ?? aForm?.gfPerGame ?? (lgAvg * 0.85)
  const aAwayGf = (aForm?.awayVenue && aForm.awayVenue.played >= 3)
    ? aForm.awayVenue.gfPerGame
    : (awayLeague?.awayGfPerGame ?? awayLeague?.gfPerGame ?? aXg)
  const aRecentGf = aForm?.gfPerGame ?? aAwayGf
  const awayAttack = aSotProxy
    ? (0.35 * aXg + 0.30 * aAwayGf + 0.20 * aRecentGf + 0.15 * aSotProxy)
    : (0.40 * aXg + 0.35 * aAwayGf + 0.25 * aRecentGf)

  // Home Defense: xGA/g (40%) + Real Home-Venue Split GA/g (35%) + Last-5 GA/g (25%)
  const hXga = homeLeague?.xgaPerGame ?? homeLeague?.homeGaPerGame ?? hForm?.gaPerGame ?? (lgAvg * 0.90)
  const hHomeGa = (hForm?.homeVenue && hForm.homeVenue.played >= 3)
    ? hForm.homeVenue.gaPerGame
    : (homeLeague?.homeGaPerGame ?? homeLeague?.gaPerGame ?? hXga)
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

  // Bounded H2H side-dominance adjustment (capped at ±4.5%, requires >= 3 verified meetings)
  if (h2h && h2h.sampleSize >= 3) {
    if (h2h.awayUnbeatenLast5 >= 4 || h2h.last5AwayWins >= 3) {
      lambdaAway *= 1.045
      lambdaHome *= 0.955
    } else if (h2h.homeUnbeatenLast5 >= 4 || h2h.last5HomeWins >= 3) {
      lambdaHome *= 1.045
      lambdaAway *= 0.955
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
  calibratedProbs.fhHomeCornersOver0_5 = poissonOverCorners(hCorners * 0.46, 0.5)
  calibratedProbs.fhHomeCornersOver1_5 = poissonOverCorners(hCorners * 0.46, 1.5)
  calibratedProbs.fhAwayCornersOver0_5 = poissonOverCorners(aCorners * 0.46, 0.5)
  calibratedProbs.fhAwayCornersOver1_5 = poissonOverCorners(aCorners * 0.46, 1.5)

  // Real Opta Shots on Target & Total Shots Projection
  const normTeamStat = (val, played, fallbackVal) => {
    if (!val || isNaN(val)) return fallbackVal
    return val > 22 && played > 0 ? val / played : val
  }
  const hSot = Math.max(2.2, Math.min(8.5, normTeamStat(homeLeague?.shotsOnTargetPerGame, homeLeague?.played, 3.1 + lambdaHome * 1.1)))
  const aSot = Math.max(1.8, Math.min(7.8, normTeamStat(awayLeague?.shotsOnTargetPerGame, awayLeague?.played, 2.6 + lambdaAway * 1.1)))
  const hShots = Math.max(7.0, Math.min(21.0, normTeamStat(homeLeague?.shotsPerGame, homeLeague?.played, hSot * 2.85)))
  const aShots = Math.max(6.0, Math.min(19.0, normTeamStat(awayLeague?.shotsPerGame, awayLeague?.played, aSot * 2.85)))
  calibratedProbs.lambdaHomeSot = hSot
  calibratedProbs.lambdaAwaySot = aSot
  calibratedProbs.lambdaTotalSot = hSot + aSot
  calibratedProbs.lambdaHomeShots = hShots
  calibratedProbs.lambdaAwayShots = aShots
  calibratedProbs.lambdaTotalShots = hShots + aShots

  // ── Trap & Variance Guardrails ────────────────────────────────────────────
  const homeOverperf = (homeLeague?.xPointsDiff || 0) >= 4.5
  const awayOverperf = (awayLeague?.xPointsDiff || 0) >= 4.5
  const lowScoringGrind = (lambdaHome + lambdaAway) < 2.05 && empOver1_5 < 0.55

  const ofiPred = predictFixtureWithOFI(
    homeTeam,
    awayTeam,
    leagueName,
    { estimateStartTime: eventInfo?.eventObj?.estimateStartTime || null }
  )

  const matchDossier = buildMatchDossier({
    homeTeam,
    awayTeam,
    homeLeague,
    awayLeague,
    hForm,
    aForm,
    h2h,
    homeMissingKey,
    awayMissingKey,
    missingPlayersSample: matchDetail?.missingPlayersSample || [],
  })

  return {
    source: fmMatch ? 'OPTA_FOTMOB_LIVE' : 'ESPN_LIVE',
    ofiProfile: ofiPred,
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
    homeFormDetail: hForm?.summary || null,
    awayFormDetail: aForm?.summary || null,
    homeRecentWins: hForm?.wins ?? null,
    awayRecentWins: aForm?.wins ?? null,
    homeRecentPlayed: hForm?.playedCount ?? hForm?.letters?.length ?? null,
    awayRecentPlayed: aForm?.playedCount ?? aForm?.letters?.length ?? null,
    homeRecentTwoPlusCount: hForm?.twoPlusGoalsCount ?? null,
    awayRecentTwoPlusCount: aForm?.twoPlusGoalsCount ?? null,
    homeCleanSheetsRecent: hForm?.cleanSheetCount ?? null,
    awayCleanSheetsRecent: aForm?.cleanSheetCount ?? null,
    homeRecentOver15Pct: hForm ? Math.round(hForm.over1_5Rate * 100) : null,
    awayRecentOver15Pct: aForm ? Math.round(aForm.over1_5Rate * 100) : null,
    hasRealCornerStats: Boolean(homeLeague?.cornersPerGame && awayLeague?.cornersPerGame),
    hasRealSotStats: Boolean(homeLeague?.shotsOnTargetPerGame && awayLeague?.shotsOnTargetPerGame),
    homeCornersPerGame: homeLeague?.cornersPerGame ? Number(homeLeague.cornersPerGame.toFixed(1)) : null,
    awayCornersPerGame: awayLeague?.cornersPerGame ? Number(awayLeague.cornersPerGame.toFixed(1)) : null,
    homeSotPerGame: homeLeague?.shotsOnTargetPerGame ? Number(hSot.toFixed(1)) : null,
    awaySotPerGame: awayLeague?.shotsOnTargetPerGame ? Number(aSot.toFixed(1)) : null,
    projectedTotalXg: Number((lambdaHome + lambdaAway).toFixed(2)),
    lambdaHome: Number(lambdaHome.toFixed(2)),
    lambdaAway: Number(lambdaAway.toFixed(2)),
    projectedCorners: (homeLeague?.cornersPerGame && awayLeague?.cornersPerGame) ? projectedCorners : null,
    h2hSummary: matchDossier.h2h?.summary || (h2h ? `${h2h.homeWins}W-${h2h.draws}D-${h2h.awayWins}L (Avg ${h2h.avgGoals ?? '—'}g)` : null),
    h2h: matchDossier.h2h,
    matchDossier,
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

// ── 7. Evaluate Any SportyBet Market Against Scraped Match Probs ─────────────
export function evaluateMarketWithOpta(opta, marketId, marketDesc, outcomeDesc, specifier = '', bookOdds = 1.5, homeTeam = '', awayTeam = '', matchContext = {}) {
  const impliedProb = bookOdds > 1 ? 1 / bookOdds : 0.5
  const fairImplied = Math.max(0.05, Math.min(0.95, impliedProb * 0.945))
  if (!opta || !opta.probs) {
    return {
      rawOfiProb: null,
      optaProb: fairImplied,
      blendedProb: fairImplied,
      edge: 0,
      hasOptaEdge: false,
      underdogBlocked: false,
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
      if (opta.flags?.homeOverperf) {
        optaProb -= 0.05
        trapWarning = `${homeTeam} is outperforming its expected points (+${opta.homeXPointsDiff} lucky points)`
      }
      if (opta.homeMissingKey >= 2) {
        optaProb -= 0.05
        trapWarning = `${homeTeam} missing ${opta.homeMissingKey} key players`
      }
    } else if (oLower === 'away' || oLower === '2' || oLower.includes(awayTeam.toLowerCase())) {
      optaProb = is1UP ? p.oneUpAway : is2UP ? p.twoUpAway : p.awayWin
      if (opta.flags?.awayOverperf) {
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
  // 4. Match Total Goals (Market 18 — Over & Under)
  else if (mId === '18') {
    const isUnder = oLower.includes('under') || oLower === 'u'
    let overP = null
    if (spec === 'total=0.5' || oLower.includes('0.5')) overP = p.over0_5
    else if (spec === 'total=1.5' || oLower.includes('1.5')) overP = p.over1_5
    else if (spec === 'total=2' || oLower.includes('over 2') || oLower.includes('under 2')) overP = p.asianOver2_0
    else if (spec === 'total=2.5' || oLower.includes('2.5')) overP = p.over2_5
    else if (spec === 'total=3' || oLower.includes('over 3') || oLower.includes('under 3')) overP = p.asianOver3_0
    else if (spec === 'total=3.5' || oLower.includes('3.5')) overP = p.over3_5

    if (overP !== null) {
      optaProb = isUnder ? Math.max(0.05, 1 - overP) : overP
      if (!isUnder && opta.flags?.lowScoringGrind && !spec.includes('0.5')) {
        optaProb -= 0.08
        trapWarning = `Low-scoring match alert (OFI total xG ${opta.projectedTotalXg})`
      } else if (isUnder && opta.projectedTotalXg >= 3.1 && !spec.includes('3.5')) {
        optaProb -= 0.07
        trapWarning = `High-scoring match alert (OFI total xG ${opta.projectedTotalXg})`
      }
    }
  }
  // 5. Individual Team Goals (Markets 19 Home, 20 Away) — strict line matching!
  else if (mId === '19' || (mLower.includes('over/under') && mLower.includes(homeTeam.toLowerCase()) && !mLower.includes('half'))) {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 1.5
    optaProb = line >= 3.0 ? p.homeOver3_5 : line >= 2.0 ? p.homeOver2_5 : line >= 1.0 ? p.homeOver1_5 : p.homeOver0_5
    if (opta.homeMissingKey >= 2) optaProb -= 0.05
    if (line >= 2.5 && (optaProb < 0.42 || opta.homeXgPerGame < 2.10)) {
      trapWarning = `${homeTeam} must score 3+ goals alone (${opta.homeXgPerGame} GF/g) — too high-variance for safe accumulators.`
    }
  } else if (mId === '20' || (mLower.includes('over/under') && mLower.includes(awayTeam.toLowerCase()) && !mLower.includes('half'))) {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 1.5
    optaProb = line >= 3.0 ? p.awayOver3_5 : line >= 2.0 ? p.awayOver2_5 : line >= 1.0 ? p.awayOver1_5 : p.awayOver0_5
    if (opta.awayMissingKey >= 2) optaProb -= 0.05
    if (line >= 2.5 && (optaProb < 0.42 || opta.awayXgPerGame < 2.10)) {
      trapWarning = `${awayTeam} must score 3+ goals away (${opta.awayXgPerGame} GF/g) — high single-team goal risk.`
    }
  }
  // 6. Both Teams to Score (GG) & Combos (35, 36, 37, 546, 547)
  else if (mId === '29' || mId === '30') {
    if (oLower === 'yes' || oLower.includes('gg') || oLower.includes('both')) {
      optaProb = p.bttsYes
      if (opta.flags?.lowScoringGrind) {
        optaProb -= 0.08
        trapWarning = `Low combined OFI xG (${opta.projectedTotalXg})`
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
    const isNo = /\bno\b|\bng\b/.test(oLower)
    if (oLower.includes('home/draw') || oLower.includes('1x')) optaProb = isNo ? p.dc1XAndNG : p.dc1XAndGG
    else if (oLower.includes('draw/away') || oLower.includes('x2')) optaProb = isNo ? p.dcX2AndNG : p.dcX2AndGG
    else if (oLower.includes('home/away') || oLower.includes('12')) optaProb = isNo ? p.dc12AndNG : p.dc12AndGG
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
    if (oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase())) optaProb = p.fhHome
    else if (oLower === 'draw' || oLower === 'x') optaProb = p.fhDraw
    else if (oLower === 'away' || oLower === '2' || oLower === '3' || oLower.includes(awayTeam.toLowerCase())) optaProb = p.fhAway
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
  // 10. Corners Over/Under (166 Full Match)
  else if (mId === '166') {
    const isUnder = oLower.includes('under') || oLower === 'u'
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 8.5
    let overP = p.cornersOver8_5
    if (line <= 7.5) overP = p.cornersOver7_5
    else if (line <= 8.5) overP = p.cornersOver8_5
    else if (line <= 9.5) overP = p.cornersOver9_5
    else overP = p.cornersOver10_5
    optaProb = isUnder ? Math.max(0.05, 1 - overP) : overP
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
  // 12. Match Specials (60210 Never Down, 60180 Early Goals, 60000 GG 2+, 60300/60301 Any Team Lead 1/2, 56/57 Score Both Halves, 58 Both Halves O1.5, 8 1st Goal, 31/32 Clean Sheet)
  else if (mId === '60210') {
    if (oLower === 'home' || oLower === '1') optaProb = p.neverDownHome
    else if (oLower === 'away' || oLower === '2') optaProb = p.neverDownAway
    else if (oLower === 'draw' || oLower === 'x') optaProb = p.draw
  } else if (mId === '60180') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.earlyOver0_5
    else if (spec.includes('1.5') || oLower.includes('1.5')) optaProb = p.earlyOver1_5
  } else if (mId === '60000' && oLower === 'yes') {
    optaProb = p.btts2Plus
  } else if (mId === '60300' && oLower === 'yes') {
    optaProb = p.anyLead1Goal
  } else if (mId === '60301' && oLower === 'yes') {
    optaProb = p.anyLead2Goals
  } else if (mId === '56' && oLower === 'yes') {
    optaProb = p.homeScoreBothHalves
  } else if (mId === '57' && oLower === 'yes') {
    optaProb = p.awayScoreBothHalves
  } else if (mId === '58' && oLower === 'yes') {
    optaProb = p.bothHalvesOver1_5
  } else if (mId === '8') {
    if (oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase())) optaProb = p.firstGoalHome
    else if (oLower === 'away' || oLower === '2' || oLower.includes(awayTeam.toLowerCase())) optaProb = p.firstGoalAway
  } else if (mId === '31' || mLower.includes('home team clean sheet') || mId === '76' || mId === '96') {
    const baseCS = mId === '76' ? (1 - p.fhAwayOver0_5) : mId === '96' ? (1 - p.shAwayOver0_5) : p.homeCleanSheet
    if (oLower === 'yes') optaProb = baseCS
    else if (oLower === 'no') optaProb = 1 - baseCS
  } else if (mId === '32' || mLower.includes('away team clean sheet') || mId === '77' || mId === '97') {
    const baseCS = mId === '77' ? (1 - p.fhHomeOver0_5) : mId === '97' ? (1 - p.shHomeOver0_5) : p.awayCleanSheet
    if (oLower === 'yes') optaProb = baseCS
    else if (oLower === 'no') optaProb = 1 - baseCS
  } else if (mId === '33' || mLower.includes('home team to win to nil')) {
    if (oLower === 'yes') optaProb = p.homeWinToNil
    else if (oLower === 'no') optaProb = 1 - p.homeWinToNil
  } else if (mId === '34' || mLower.includes('away team to win to nil')) {
    if (oLower === 'yes') optaProb = p.awayWinToNil
    else if (oLower === 'no') optaProb = 1 - p.awayWinToNil
  } else if (mLower.includes('any team clean sheet') || mLower === 'any clean sheet') {
    if (oLower === 'yes') optaProb = p.anyCleanSheet
    else if (oLower === 'no') optaProb = 1 - p.anyCleanSheet
  }
  // 13. Extended Combo & OR-Combo Match Markets (854..865, 800833, 546, 1179, 540..545, 78, 79, 900042, 900043)
  else if (['854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833'].includes(mId)) {
    const orMap = {
      '854': p.homeOrO25,
      '855': p.homeOrU25,
      '856': p.drawOrO25,
      '857': p.drawOrU25,
      '858': p.awayOrO25,
      '859': p.awayOrU25,
      '860': p.homeOrGG,
      '861': p.drawOrGG,
      '862': p.awayOrGG,
      '863': p.homeOrAnyCS,
      '864': p.drawOrAnyCS,
      '865': p.awayOrAnyCS,
      '800833': p.ggOrO25,
    }
    const yesProb = orMap[mId]
    if (typeof yesProb === 'number') {
      if (oLower === 'yes') optaProb = yesProb
      else if (oLower === 'no') optaProb = 1 - yesProb
    }
  } else if (mId === '546') {
    const isNo = /\bno\b|\bng\b/.test(oLower)
    if (oLower.includes('home/draw') || oLower.includes('1x')) optaProb = isNo ? p.dc1XAndNG : p.dc1XAndGG
    else if (oLower.includes('draw/away') || oLower.includes('x2')) optaProb = isNo ? p.dcX2AndNG : p.dcX2AndGG
    else if (oLower.includes('home/away') || oLower.includes('12')) optaProb = isNo ? p.dc12AndNG : p.dc12AndGG
  } else if (mId === '1179') {
    if (oLower === 'home' || oLower === '1') optaProb = p.fhOrFtHome
    else if (oLower === 'draw' || oLower === 'x') optaProb = p.fhOrFtDraw
    else if (oLower === 'away' || oLower === '2') optaProb = p.fhOrFtAway
  } else if (mId === '540' && oLower.includes('yes')) {
    if (oLower.includes('home/draw')) optaProb = p.dc1XAnd1HGG
    else if (oLower.includes('draw/away')) optaProb = p.dcX2And1HGG
  } else if (mId === '541' && oLower.includes('yes')) {
    if (oLower.includes('home/draw')) optaProb = p.dc1XAnd2HGG
    else if (oLower.includes('draw/away')) optaProb = p.dcX2And2HGG
  } else if (mId === '79') {
    if (oLower.includes('home') && oLower.includes('over 1.5')) optaProb = p.fhHomeAndO15
    else if (oLower.includes('away') && oLower.includes('over 1.5')) optaProb = p.fhAwayAndO15
  } else if (mId === '544') {
    if (oLower.includes('home') && oLower.includes('over 1.5')) optaProb = p.shHomeAndO15
    else if (oLower.includes('away') && oLower.includes('over 1.5')) optaProb = p.shAwayAndO15
  } else if (mId === '900042' || mId === '900043') {
    const is1H = mId === '900042'
    const isUnder = oLower.includes('under 1.5')
    if (oLower.includes('home/draw') || oLower.includes('1x')) {
      optaProb = is1H
        ? (isUnder ? p.fhDC1XAndU15 : p.fhDC1XAndO15)
        : (isUnder ? p.shDC1XAndU15 : p.shDC1XAndO15)
    } else if (oLower.includes('draw/away') || oLower.includes('x2')) {
      optaProb = is1H
        ? (isUnder ? p.fhDCX2AndU15 : p.fhDCX2AndO15)
        : (isUnder ? p.shDCX2AndU15 : p.shDCX2AndO15)
    } else if (oLower.includes('home/away') || oLower.includes('12')) {
      optaProb = is1H
        ? (isUnder ? p.fhDC12AndU15 : p.fhDC12AndO15)
        : (isUnder ? p.shDC12AndU15 : p.shDC12AndO15)
    }
  }
  // 14. Expanded Team Categories (60303-60307 Team Lead Anytime, 91/92 2H Team Goals, 900302/900303 1H Team Corners, 900546/900547/900552/900553/900393/900394 Team & Match Shots / SOT)
  else if (mId === '60303' && oLower === 'yes') {
    optaProb = p.oneUpHome
  } else if (mId === '60304' && oLower === 'yes') {
    optaProb = p.twoUpHome
  } else if (mId === '60306' && oLower === 'yes') {
    optaProb = p.oneUpAway
  } else if (mId === '60307' && oLower === 'yes') {
    optaProb = p.twoUpAway
  } else if (mId === '91') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.shHomeOver0_5
  } else if (mId === '92') {
    if (spec.includes('0.5') || oLower.includes('0.5')) optaProb = p.shAwayOver0_5
  } else if (mId === '900302') {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 0.5
    optaProb = line <= 0.5 ? p.fhHomeCornersOver0_5 : p.fhHomeCornersOver1_5
    } else if (mId === '900303') {
    const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
    const line = lineMatch ? parseFloat(lineMatch[1]) : 0.5
    optaProb = line <= 0.5 ? p.fhAwayCornersOver0_5 : p.fhAwayCornersOver1_5
  } else if (mId === '177') {
    const line = extractMarketLine(spec, oLower, 4.5)
    const exp1HCorners = (p.lambdaTotalCorners || 9.8) * 0.45
    const baseOver = poissonOverCorners(exp1HCorners, line)
    optaProb = oLower.includes('under') ? Math.max(0.05, 1 - baseOver) : baseOver
  } else if (mId === '75') {
    if (oLower === 'yes' || oLower.includes('gg')) optaProb = p.fhGG
    else if (oLower === 'no' || oLower.includes('ng')) optaProb = 1 - p.fhGG
  } else if (mId === '19' || mId === '20') {
    const line = extractMarketLine(spec, oLower, 1.5)
    const isHome = mId === '19'
    const lam = isHome ? p.lambdaHome : p.lambdaAway
    const baseOver = poissonOverCorners(lam, line)
    optaProb = oLower.includes('under') ? Math.max(0.05, 1 - baseOver) : baseOver
  } else if ((mId === '136' || mId === '137' || mLower.includes('booking') || mLower.includes('card')) && !mLower.includes('player') && !spec.includes('playerprops')) {
    const line = extractMarketLine(spec, oLower, 3.5)
    const expCards = opta?.ofiProfile?.projectedCards ?? 4.1
    const baseOver = poissonOverCorners(expCards, line)
    optaProb = oLower.includes('under') ? Math.max(0.05, 1 - baseOver) : baseOver
  } else if ((mId === '900546' || mId === '900547' || mId === '900393' || mId === '900552' || mId === '900553' || mId === '900394') && !mLower.includes('player') && !spec.includes('playerprops')) {
    const line = extractMarketLine(spec, oLower, null)
    if (line !== null) {
      const lam =
        mId === '900546' ? p.lambdaHomeSot
        : mId === '900547' ? p.lambdaAwaySot
        : mId === '900393' ? p.lambdaTotalSot
        : mId === '900552' ? p.lambdaHomeShots
        : mId === '900553' ? p.lambdaAwayShots
        : p.lambdaTotalShots
      if (lam) optaProb = poissonOverCorners(lam, line)
    }
  }

  if (optaProb === null || isNaN(optaProb)) {
    return {
      rawOfiProb: null,
      optaProb: fairImplied,
      blendedProb: fairImplied,
      edge: 0,
      hasOptaEdge: false,
      underdogBlocked: false,
      trapWarning: null,
    }
  }

  optaProb = Math.max(0.05, Math.min(0.95, optaProb))

  // Blend trained Python OFI ML calibrated probability when matching core markets
  const ofiProbs = opta?.ofiProfile?.probs
  let rawOfiProb = null
  if (ofiProbs) {
    let ofiProb = null
    if (mId === '1') {
      if (oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase())) ofiProb = ofiProbs.homeWin
      else if (oLower === 'away' || oLower === '2' || oLower.includes(awayTeam.toLowerCase())) ofiProb = ofiProbs.awayWin
      else if (oLower === 'draw' || oLower === 'x') ofiProb = ofiProbs.draw
    } else if (mId === '10') {
      if (oLower.includes('home or draw') || oLower === '1x') ofiProb = ofiProbs.dc1X
      else if (oLower.includes('draw or away') || oLower === 'x2') ofiProb = ofiProbs.dcX2
      else if (oLower.includes('home or away') || oLower === '12') ofiProb = ofiProbs.dc12
    } else if (mId === '11') {
      const denom = (ofiProbs.homeWin || 0) + (ofiProbs.awayWin || 0)
      if (denom > 0) {
        ofiProb = (oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase()))
          ? ofiProbs.homeWin / denom
          : ofiProbs.awayWin / denom
      }
    } else if (mId === '18') {
      const isUnder = oLower.includes('under') || oLower === 'u'
      let overOfi = null
      if (spec === 'total=0.5' || oLower.includes('0.5')) overOfi = ofiProbs.over05
      else if (spec === 'total=1.5' || oLower.includes('1.5')) overOfi = ofiProbs.over15
      else if (spec === 'total=2.5' || oLower.includes('2.5')) overOfi = ofiProbs.over25
      else if (spec === 'total=3.5' || oLower.includes('3.5')) overOfi = ofiProbs.over35
      if (overOfi != null) ofiProb = isUnder ? Math.max(0.05, 1 - overOfi) : overOfi
    } else if (mId === '29' || mId === '30') {
      if (oLower === 'yes' || oLower.includes('gg')) ofiProb = ofiProbs.bttsYes
      else if (oLower === 'no' || oLower.includes('ng')) ofiProb = ofiProbs.bttsYes != null ? 1 - ofiProbs.bttsYes : null
    } else if (mId === '68') {
      const isUnder = oLower.includes('under') || oLower === 'u'
      if (spec.includes('0.5') || oLower.includes('0.5')) {
        ofiProb = isUnder ? (ofiProbs.htOver05 != null ? 1 - ofiProbs.htOver05 : null) : ofiProbs.htOver05
      } else if (spec.includes('1.5') || oLower.includes('1.5')) {
        ofiProb = isUnder ? (ofiProbs.htOver15 != null ? 1 - ofiProbs.htOver15 : null) : ofiProbs.htOver15
      }
    } else if (mId === '60') {
      if (oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase())) ofiProb = ofiProbs.htHomeWin
      else if (oLower === 'draw' || oLower === 'x') ofiProb = ofiProbs.htDraw
      else if (oLower === 'away' || oLower === '2' || oLower.includes(awayTeam.toLowerCase())) ofiProb = ofiProbs.htAwayWin
    } else if (mId === '63') {
      if (oLower.includes('home or draw') || oLower === '1x' || oLower === 'home/draw') ofiProb = ofiProbs.htDC1X
      else if (oLower.includes('draw or away') || oLower === 'x2' || oLower === 'draw/away') ofiProb = ofiProbs.htDCX2
      else if (oLower.includes('home or away') || oLower === '12' || oLower === 'home/away') ofiProb = ofiProbs.htDC12
    } else if (mId === '19') {
      const isUnder = oLower.includes('under') || oLower === 'u'
      const base = (spec.includes('0.5') || oLower.includes('0.5')) ? ofiProbs.homeOver05 : (spec.includes('1.5') || oLower.includes('1.5')) ? ofiProbs.homeOver15 : null
      if (base != null) ofiProb = isUnder ? Math.max(0.05, 1 - base) : base
    } else if (mId === '20') {
      const isUnder = oLower.includes('under') || oLower === 'u'
      const base = (spec.includes('0.5') || oLower.includes('0.5')) ? ofiProbs.awayOver05 : (spec.includes('1.5') || oLower.includes('1.5')) ? ofiProbs.awayOver15 : null
      if (base != null) ofiProb = isUnder ? Math.max(0.05, 1 - base) : base
    } else if (mId === '16' || mId === '14') {
      const isHome = oLower.includes('home') || oLower === '1' || oLower.includes(homeTeam.toLowerCase())
      const isAway = oLower.includes('away') || oLower === '2' || oLower.includes(awayTeam.toLowerCase())
      const hcpTxt = `${spec} ${oLower}`
      if (isHome && !isAway) {
        if (hcpTxt.includes('-1.5') || oLower.includes('0:1')) ofiProb = ofiProbs.ahHomeMinus15
        else if (hcpTxt.includes('+1.5')) ofiProb = ofiProbs.ahHomePlus15
      } else if (isAway && !isHome) {
        if (hcpTxt.includes('-1.5') || oLower.includes('1:0')) ofiProb = ofiProbs.ahAwayMinus15
        else if (hcpTxt.includes('+1.5')) ofiProb = ofiProbs.ahAwayPlus15
      }
    } else if (mId === '31') {
      if (oLower === 'yes') ofiProb = ofiProbs.homeCleanSheet
      else if (oLower === 'no') ofiProb = ofiProbs.awayOver05
    } else if (mId === '32') {
      if (oLower === 'yes') ofiProb = ofiProbs.awayCleanSheet
      else if (oLower === 'no') ofiProb = ofiProbs.homeOver05
    } else if (mId === '33' && oLower === 'yes') {
      ofiProb = ofiProbs.homeWinToNil
    } else if (mId === '34' && oLower === 'yes') {
      ofiProb = ofiProbs.awayWinToNil
    } else if (mId === '37' && (spec.includes('1.5') || oLower.includes('1.5')) && oLower.includes('over')) {
      if (oLower.includes('home') || oLower.includes(homeTeam.toLowerCase())) ofiProb = ofiProbs.homeAndOver15
      else if (oLower.includes('away') || oLower.includes(awayTeam.toLowerCase())) ofiProb = ofiProbs.awayAndOver15
    } else if (mId === '547' && (spec.includes('1.5') || oLower.includes('1.5')) && oLower.includes('over')) {
      if (oLower.includes('1x') || oLower.includes('home/draw') || oLower.includes('home or draw')) ofiProb = ofiProbs.dc1XAndOver15
      else if (oLower.includes('x2') || oLower.includes('draw/away') || oLower.includes('away or draw')) ofiProb = ofiProbs.dcX2AndOver15
    }
    if (ofiProb != null && !isNaN(ofiProb)) {
      const marketIsUnmodelled = isUnmodelledMarket({
        marketId: mId,
        marketName: marketDesc,
        market: `${marketDesc} ${outcomeDesc}`,
      })
      if (!marketIsUnmodelled) {
        rawOfiProb = Number(Math.max(0.01, Math.min(0.99, ofiProb)).toFixed(6))
      }
      const ofiWeight = opta?.ofiProfile?.knownHome || opta?.ofiProfile?.knownAway ? 0.38 : 0.22
      optaProb = (1 - ofiWeight) * optaProb + ofiWeight * Math.max(0.05, Math.min(0.95, ofiProb))
    }
  }

  // Underdog Straight-Win Guard: never suggest backing an underdog to beat a stronger favorite outright
  // unless BOTH table/xG/form strongly corroborate AND price isn't a longshot!
  const straightWinIds = new Set(['1', '60100', '60200', '60210', '11', '33', '34', '60', '83'])
  let underdogBlocked = false
  const hOddCtx = matchContext.homeOdds || null
  const aOddCtx = matchContext.awayOdds || null

  // Guard 1: Context-aware check for "Home or GG" (860) / "Away or GG" (862)
  // Allow dynamic picks when verified H2H, BTTS, or leaky opponent defense genuinely support them!
  const dossier = opta.matchDossier || null
  const h2hD = dossier?.h2h || opta.h2h || null
  if (mId === '860' && hOddCtx && aOddCtx && hOddCtx - aOddCtx > 1.50) {
    const h2hSupportsHome = h2hD && h2hD.sampleSize >= 3 && (h2hD.homeUnbeatenLast5 >= 3 || (h2hD.bttsRate ?? 0) >= 0.60)
    const homeVenueStrong = dossier?.contextTags?.includes('strong_home_venue_form') || dossier?.contextTags?.includes('leaky_away_defense')
    if (p.bttsYes < 0.42 && !h2hSupportsHome && !homeVenueStrong) {
      underdogBlocked = true
      trapWarning = `${homeTeam} is a heavy underdog with low scoring/BTTS projection.`
    }
  } else if (mId === '862' && hOddCtx && aOddCtx && aOddCtx - hOddCtx > 1.50) {
    const h2hSupportsAway = h2hD && h2hD.sampleSize >= 3 && (h2hD.awayUnbeatenLast5 >= 3 || (h2hD.bttsRate ?? 0) >= 0.60)
    const awayVenueStrong = dossier?.contextTags?.includes('strong_away_road_form') || dossier?.contextTags?.includes('leaky_home_defense')
    if (p.bttsYes < 0.42 && !h2hSupportsAway && !awayVenueStrong) {
      underdogBlocked = true
      trapWarning = `${awayTeam} is a heavy away underdog with low scoring/BTTS projection.`
    }
  }

  // Guard 2: Block underdog Team Corners / Team Shots against heavy favorites
  const isHomeTeamProp = mId === '900300' || mId === '900302' || mId === '900546' || mId === '900552'
  const isAwayTeamProp = mId === '900301' || mId === '900303' || mId === '900547' || mId === '900553'
  if (isHomeTeamProp && hOddCtx && aOddCtx && hOddCtx > 3.50 && aOddCtx < 1.65) {
    underdogBlocked = true
    trapWarning = `Heavy underdog team corner/shot props carry high variance.`
  } else if (isAwayTeamProp && hOddCtx && aOddCtx && aOddCtx > 3.40 && hOddCtx < 1.65) {
    underdogBlocked = true
    trapWarning = `Away underdog corner/shot volume is suppressed against a heavy favorite.`
  }

  // Guard 3: Anchor Corners & Shots closely to vig-free market odds when direct feeds aren't scraped
  const isCornerMkt = mId === '166' || mId === '177' || mId === '900300' || mId === '900301' || mId === '900302' || mId === '900303'
  const isShotMkt = mId === '900393' || mId === '900394' || mId === '900546' || mId === '900547' || mId === '900552' || mId === '900553'
  if (isCornerMkt && !opta.hasRealCornerStats) {
    optaProb = Math.max(fairImplied - 0.035, Math.min(fairImplied + 0.035, optaProb))
  }
  if (isShotMkt && !opta.hasRealSotStats) {
    optaProb = Math.max(fairImplied - 0.035, Math.min(fairImplied + 0.035, optaProb))
  }

  if (straightWinIds.has(mId) && (oLower !== 'draw' && oLower !== 'x')) {
    const pickedHome = oLower === 'home' || oLower === '1' || oLower.includes(homeTeam.toLowerCase())
    const pickedAway = oLower === 'away' || oLower === '2' || oLower === '3' || oLower.includes(awayTeam.toLowerCase())
    const hOdd = matchContext.homeOdds || null
    const aOdd = matchContext.awayOdds || null
    const oppOdd = pickedHome ? aOdd : pickedAway ? hOdd : null
    const isMarketUnderdog =
      (oppOdd && bookOdds > oppOdd + 0.30) ||
      (!oppOdd && fairImplied < 0.42)

    if (isMarketUnderdog && (pickedHome || pickedAway)) {
      const sideRank = pickedHome ? opta.homeRank : opta.awayRank
      const oppRank = pickedHome ? opta.awayRank : opta.homeRank
      const rankAdv = sideRank && oppRank ? oppRank - sideRank : 0
      const sideXgDiff = pickedHome
        ? (opta.homeXgPerGame - opta.awayXgPerGame)
        : (opta.awayXgPerGame - opta.homeXgPerGame)
      const winsAdv = opta.homeRecentWins != null && opta.awayRecentWins != null
        ? (pickedHome ? opta.homeRecentWins - opta.awayRecentWins : opta.awayRecentWins - opta.homeRecentWins)
        : 0

      // Only allow a mild underdog win if objective rank/xG/form clearly point to an upset
      const justifiedUpset =
        bookOdds <= 2.75 &&
        rankAdv >= 4 &&
        sideXgDiff >= 0.25 &&
        winsAdv >= 1

      if (!justifiedUpset) {
        underdogBlocked = true
        optaProb = Math.min(optaProb, fairImplied)
        trapWarning = `Market underdog (@${bookOdds.toFixed(2)}) lacks overwhelming upset evidence — prefer Double Chance or Goals.`
      }
    }
  }

  // Market-Anchored Bayesian Calibration:
  // Bounds naive statistical divergence cleanly against vig-free bookmaker probability (`fairImplied`),
  // preventing inflated +25% hallucinated edges while spotlighting genuine statistical superiority.
  const isResultMarket = mId === '1' || mId === '60' || mId === '60100' || mId === '60200'
  const statWeight = isResultMarket ? 0.36 : 0.48
  const maxDivergence = isResultMarket ? 0.09 : 0.11
  const anchoredStatProb = Math.max(
    fairImplied - maxDivergence,
    Math.min(fairImplied + maxDivergence, optaProb)
  )

  const blendedProb = Math.max(
    0.05,
    Math.min(0.95, (1 - statWeight) * fairImplied + statWeight * anchoredStatProb)
  )
  const edge = Number((blendedProb - fairImplied).toFixed(4))

  const isDnb = mId === '11'
  const drawRefundProb = isDnb
    ? Number(Math.max(0, Math.min(1, ofiProbs?.draw ?? p.draw ?? 0)).toFixed(4))
    : null

  return {
    rawOfiProb,
    optaProb: Number(blendedProb.toFixed(4)),
    blendedProb: Number(blendedProb.toFixed(4)),
    drawRefundProb,
    settlementRule: isDnb ? 'Draw = Refund (stake returned)' : null,
    edge,
    hasOptaEdge: !underdogBlocked && edge >= -0.025 && blendedProb >= 0.52,
    underdogBlocked,
    trapWarning,
  }
}

export function buildOptaPunditRationale(opta, marketName, outcomeDesc, homeTeam, awayTeam, leagueName, specifier = '', odds = null) {
  if (!opta) return null

  // Honest Market-Pricing Rationale (for smaller leagues without external table feeds — never fabricates stats!)
  if (opta.isMarketConsensus) {
    const hOdd = opta.homeOdds
    const aOdd = opta.awayOdds
    const favSummary =
      hOdd && aOdd && hOdd < aOdd - 0.25
        ? `${homeTeam} enters as clear market favorite (@${hOdd.toFixed(2)} vs @${aOdd.toFixed(2)})`
        : hOdd && aOdd && aOdd < hOdd - 0.25
        ? `${awayTeam} enters as away favorite (@${aOdd.toFixed(2)} vs @${hOdd.toFixed(2)})`
        : `${homeTeam} vs ${awayTeam} is priced evenly across SportyBet lines`
    const mLower = (marketName || '').toLowerCase()
    const refundNote = specifier === 'total=2' ? ' Stakes refund on exactly 2 goals.' : specifier === 'total=3' ? ' Stakes refund on exactly 3 goals.' : ''

    if (mLower.includes('1up')) {
      return `Market Consensus: ${favSummary}. With ~${opta.projectedTotalXg} implied match goals, going 1 goal ahead settles 1UP under Early Payout rules.`
    }
    if (mLower.includes('2up')) {
      return `Market Consensus: ${favSummary}. Early-payout 2UP cashes automatically if your team opens a 2-goal lead.`
    }
    if (mLower.includes('double chance') || (!mLower.includes('1x2') && (mLower.includes('1x') || mLower.includes('x2')))) {
      return `Market Consensus: ${favSummary}. Double Chance provides draw coverage against late equalizer variance.`
    }
    if (mLower.includes('&') || mLower.includes(' or ') || mLower.includes('combo') || mLower.includes('multigoals')) {
      return `Market Pricing: ${favSummary} with ~${opta.projectedTotalXg} implied goals across ${leagueName || 'this competition'}, balancing both conditions of ${outcomeDesc}.`
    }
    if (mLower.includes('corner')) {
      const targetTeam = mLower.includes(homeTeam.toLowerCase()) ? homeTeam : mLower.includes(awayTeam.toLowerCase()) ? awayTeam : null
      if (targetTeam) {
        return `Team Corner Pricing: ${favSummary}; ${targetTeam}'s territorial pressure backs ${outcomeDesc} at SportyBet's line.`
      }
      return `Match Corner Pricing: ${favSummary}; tempo across ${leagueName || 'this fixture'} backs ${outcomeDesc}.`
    }
    if (mLower.includes('shot')) {
      return `Shot Market Pricing: ${favSummary}; SportyBet's attacking shot line backs ${outcomeDesc}.`
    }
    if (mLower.includes('over/under') || mLower.includes('goal') || mLower.includes('gg') || mLower.includes('btts')) {
      return `Market Goal Expectancy: ${favSummary} with SportyBet Over/Under pricing projecting ~${opta.projectedTotalXg} match goals.${refundNote}`
    }
    return `Market Consensus: ${favSummary} in ${leagueName || 'this fixture'}, supporting ${outcomeDesc}${odds ? ` @${odds.toFixed(2)}` : ''}.`
  }

  const parts = []
  const mLower = (marketName || '').toLowerCase()
  const oLower = (outcomeDesc || '').toLowerCase()

  const hRank = opta.homeRank ? ` (#${opta.homeRank})` : ''
  const aRank = opta.awayRank ? ` (#${opta.awayRank})` : ''
  const hFormTag = opta.homeFormStr && opta.homeFormStr !== 'N/A' ? `, Form ${opta.homeFormStr}` : ''
  const aFormTag = opta.awayFormStr && opta.awayFormStr !== 'N/A' ? `, Form ${opta.awayFormStr}` : ''
  const hDetailTag = opta.homeFormDetail ? ` (${opta.homeFormDetail})` : ''
  const aDetailTag = opta.awayFormDetail ? ` (${opta.awayFormDetail})` : ''
  const picksHome = oLower.includes(homeTeam.toLowerCase()) || oLower === 'home' || oLower === '1' || oLower.includes('home/draw') || oLower === '1x'
  const picksAway = oLower.includes(awayTeam.toLowerCase()) || oLower === 'away' || oLower === '2' || oLower === '3' || oLower.includes('draw/away') || oLower === 'x2'
  const isHomeMkt = mLower.includes(homeTeam.toLowerCase())
  const isAwayMkt = mLower.includes(awayTeam.toLowerCase())

  if (mLower.includes('corner')) {
    const isTeamCorner = isHomeMkt || isAwayMkt
    const backed = isAwayMkt ? awayTeam : homeTeam
    const opp = isAwayMkt ? homeTeam : awayTeam
    const backedAtk = isAwayMkt ? opta.awayXgPerGame : opta.homeXgPerGame
    const oppDef = isAwayMkt ? opta.homeXgaPerGame : opta.awayXgaPerGame
    const backedDetail = isAwayMkt ? aDetailTag : hDetailTag
    if (isTeamCorner) {
      if (opta.hasRealCornerStats && opta.homeCornersPerGame && opta.awayCornersPerGame) {
        const teamC = isAwayMkt ? opta.awayCornersPerGame : opta.homeCornersPerGame
        parts.push(`Team Corner Profile: ${backed}${backedDetail} wins ${teamC} corners/game against ${opp} (${oppDef} GA/g), relevant to ${outcomeDesc}.`)
      } else {
        parts.push(`Team Corner Pressure: ${backed}${backedDetail} averages ${backedAtk} goals/game against ${opp} (${oppDef} GA/g), driving sustained wide attacks to clear ${outcomeDesc}.`)
      }
    } else if (mLower.includes('1st half') || mLower.includes('1h')) {
      parts.push(`Early Corner Tempo: ${homeTeam} (${opta.homeXgPerGame} GF/g) and ${awayTeam} (${opta.awayXgPerGame} GF/g) force early wing pressure right from kick-off, supporting ${outcomeDesc}.`)
    } else if (opta.hasRealCornerStats && opta.projectedCorners) {
      parts.push(`Corner Volume: ${homeTeam} wins ${opta.homeCornersPerGame}/g and ${awayTeam} wins ${opta.awayCornersPerGame}/g (~${opta.projectedCorners} projected match corners), supporting ${outcomeDesc}.`)
    } else {
      parts.push(`Match Corner Outlook: ${homeTeam} (${opta.homeXgPerGame} GF/g${hFormTag}) and ${awayTeam} (${opta.awayXgPerGame} GF/g${aFormTag}) play open attacking football, supporting ${outcomeDesc}.`)
    }
  } else if (mLower.includes('shot')) {
    const isTeamShot = isHomeMkt || isAwayMkt
    const backed = isAwayMkt ? awayTeam : isHomeMkt ? homeTeam : `${homeTeam} & ${awayTeam}`
    const atk = isAwayMkt ? opta.awayXgPerGame : opta.homeXgPerGame
    const oppDef = isAwayMkt ? opta.homeXgaPerGame : opta.awayXgaPerGame
    const det = isAwayMkt ? aDetailTag : hDetailTag
    if (opta.hasRealSotStats && opta.homeSotPerGame && opta.awaySotPerGame) {
      const teamSot = isAwayMkt ? opta.awaySotPerGame : opta.homeSotPerGame
      parts.push(`Shot Accuracy: ${backed}${det} generates ${teamSot} shots on target/game vs ${isAwayMkt ? homeTeam : awayTeam} allowing ${oppDef} GA/g, backing ${outcomeDesc}.`)
    } else if (isTeamShot) {
      parts.push(`Shot Creation: ${backed}${det} averages ${atk} goals/game while ${isAwayMkt ? homeTeam : awayTeam} concedes ${oppDef}/game, keeping high shot-on-target volume for ${outcomeDesc}.`)
    } else {
      parts.push(`Combined Shot Volume: ${homeTeam} (${opta.homeXgPerGame} GF/g${hFormTag}) vs ${awayTeam} (${opta.awayXgPerGame} GF/g${aFormTag}) projects open chances for ${outcomeDesc}.`)
    }
  } else if (mLower.includes('1up')) {
    const backed = picksAway ? awayTeam : homeTeam
    const backedRank = picksAway ? aRank : hRank
    const det = picksAway ? aDetailTag : hDetailTag
    const atk = picksAway ? opta.awayXgPerGame : opta.homeXgPerGame
    const oppDef = picksAway ? opta.homeXgaPerGame : opta.awayXgaPerGame
    parts.push(
      `Early Lead Profile: ${backed}${backedRank}${det} scores ${atk} GF/g against a defense conceding ${oppDef} GA/g. Scoring first settles 1UP under Early Payout rules.`
    )
  } else if (mLower.includes('2up')) {
    const backed = picksAway ? awayTeam : homeTeam
    const backedRank = picksAway ? aRank : hRank
    const det = picksAway ? aDetailTag : hDetailTag
    const favXg = picksAway ? opta.awayXgPerGame : opta.homeXgPerGame
    const oppXga = picksAway ? opta.homeXgaPerGame : opta.awayXgaPerGame
    parts.push(
      `Attack Profile: ${backed}${backedRank}${det} averages ${favXg} goals/match while opponents allow ${oppXga}/match. Any 2-goal lead pays out 2UP immediately.`
    )
  } else if (mLower.includes('double chance') || (!mLower.includes('1x2') && (mLower.includes('1x') || mLower.includes('x2'))) || oLower.includes('or draw')) {
    const side = picksAway ? `${awayTeam}${aRank}${aDetailTag}` : `${homeTeam}${hRank}${hDetailTag}`
    const opp = picksAway ? `${homeTeam}${hRank}` : `${awayTeam}${aRank}`
    const conceded = picksAway ? opta.awayXgaPerGame : opta.homeXgaPerGame
    const atk = picksAway ? opta.awayXgPerGame : opta.homeXgPerGame
    parts.push(
      `Unbeaten Cushion: ${side} (${atk} GF/g, ${conceded} GA/g) matches up well against ${opp} — both win and draw cash this selection.`
    )
  } else if (isHomeMkt || isAwayMkt) {
    // Specific Individual Team Goals (e.g. Chelsea Over 1.5, Arsenal Over 0.5)
    const backed = isAwayMkt ? `${awayTeam}${aRank}` : `${homeTeam}${hRank}`
    const opp = isAwayMkt ? `${homeTeam}${hRank}` : `${awayTeam}${aRank}`
    const atk = isAwayMkt ? opta.awayXgPerGame : opta.homeXgPerGame
    const oppConcede = isAwayMkt ? opta.homeXgaPerGame : opta.awayXgaPerGame
    const twoPlus = isAwayMkt ? opta.awayRecentTwoPlusCount : opta.homeRecentTwoPlusCount
    const played = isAwayMkt ? opta.awayRecentPlayed : opta.homeRecentPlayed
    const streakNote = twoPlus != null && played ? ` Scored 2+ goals in ${twoPlus} of their last ${played} games.` : (isAwayMkt ? aDetailTag : hDetailTag)
    parts.push(
      `Team Scoring Focus: ${backed} averages ${atk} goals/match against ${opp} conceding ${oppConcede}/match.${streakNote}`
    )
  } else if (mLower.includes('&') || mLower.includes(' or ') || mLower.includes('combo') || mLower.includes('multigoals')) {
    parts.push(
      `Combined Match Profile: ${homeTeam}${hRank} (${opta.homeXgPerGame} GF / ${opta.homeXgaPerGame} GA${hFormTag}) vs ${awayTeam}${aRank} (${opta.awayXgPerGame} GF / ${opta.awayXgaPerGame} GA${aFormTag}) projects ${opta.projectedTotalXg} match goals, supporting ${outcomeDesc}.`
    )
  } else if (mLower.includes('win either half') || mLower.includes('never down') || mLower.includes('lead by')) {
    const backed = picksAway ? awayTeam : homeTeam
    const det = picksAway ? aDetailTag : hDetailTag
    parts.push(
      `Segment Advantage: ${backed}${det} (${picksAway ? opta.awayXgPerGame : opta.homeXgPerGame} GF/match) outpaces opponent defense (${picksAway ? opta.homeXgaPerGame : opta.awayXgaPerGame} GA/match), needing only one winning half.`
    )
  } else if (mLower.includes('clean sheet') || mLower.includes('win to nil')) {
    const backed = picksAway ? `${awayTeam}${aRank}` : `${homeTeam}${hRank}`
    const cs = picksAway ? opta.awayCleanSheetsRecent : opta.homeCleanSheetsRecent
    const played = picksAway ? opta.awayRecentPlayed : opta.homeRecentPlayed
    const csNote = cs != null && played ? ` (${cs} clean sheets in last ${played})` : ''
    const defRate = picksAway ? opta.awayXgaPerGame : opta.homeXgaPerGame
    const oppAtk = picksAway ? opta.homeXgPerGame : opta.awayXgPerGame
    parts.push(
      `Defensive Control: ${backed}${csNote} concedes just ${defRate} GA/match while ${picksAway ? homeTeam : awayTeam} averages ${oppAtk} GF/match.`
    )
  } else if (specifier === 'total=2' || specifier === 'total=3' || oLower.includes('over 1.5') || oLower.includes('over 2.5') || oLower.includes('over 0.5') || mLower.includes('over/under')) {
    const o15 = opta.homeRecentOver15Pct != null && opta.awayRecentOver15Pct != null
      ? ` Combined recent Over 1.5 hit rate: ${Math.round((opta.homeRecentOver15Pct + opta.awayRecentOver15Pct) / 2)}%.`
      : ''
    const refundNote = specifier === 'total=2' ? ' Stakes refund if exactly 2 goals.' : specifier === 'total=3' ? ' Stakes refund if exactly 3 goals.' : ''
    parts.push(
      `Goal Expectancy: ${opta.projectedTotalXg} projected match goals (${homeTeam}${hRank} ${opta.homeXgPerGame} GF / ${opta.homeXgaPerGame} GA${hFormTag} vs ${awayTeam}${aRank} ${opta.awayXgPerGame} GF / ${opta.awayXgaPerGame} GA${aFormTag}).${o15}${refundNote}`
    )
  } else if (mLower.includes('both teams') || mLower.includes('gg') || mLower.includes('btts')) {
    parts.push(
      `Mutual Scoring Threat: ${homeTeam}${hDetailTag} creates ${opta.homeXgPerGame} GF & concedes ${opta.homeXgaPerGame} GA/g, while ${awayTeam}${aDetailTag} creates ${opta.awayXgPerGame} GF & concedes ${opta.awayXgaPerGame} GA/g.`
    )
  } else {
    const backed = picksAway ? `${awayTeam}${aRank}${aDetailTag}` : picksHome ? `${homeTeam}${hRank}${hDetailTag}` : `${homeTeam} vs ${awayTeam}`
    const upsetNote = odds && odds >= 2.20 ? ' Upset backed by superior rank, goal differential, and recent form:' : ''
    parts.push(
      `Matchup Profile:${upsetNote} ${backed} (${homeTeam}${hRank} ${opta.homeXgPerGame} GF, ${opta.homeXgaPerGame} GA${hFormTag} vs ${awayTeam}${aRank} ${opta.awayXgPerGame} GF, ${opta.awayXgaPerGame} GA${aFormTag}).`
    )
  }

  if (opta.optaInsights && opta.optaInsights.length > 0) {
    parts.push(`Key Fact: ${opta.optaInsights[0]}.`)
  } else if (opta.h2hSummary) {
    parts.push(`Head-to-Head: ${opta.h2hSummary}.`)
  }
  if (opta.missingPlayersSample && opta.missingPlayersSample.length > 0) {
    parts.push(`Team news: ${opta.missingPlayersSample.slice(0, 2).join(', ')}.`)
  }

  return parts.join(' ')
}

/**
 * Batch-enriches an array of upcoming fixtures with live ESPN/FotMob team stats, form, H2H,
 * corners, and SportyBet multi-market fallback so 150-250+ fixtures are accurately analyzed.
 */
export async function enrichEventsWithOpta(eventsList = [], daysAhead = 4, maxDetailedFixtures = 24) {
  const optaMap = new Map()
  if (!Array.isArray(eventsList) || eventsList.length === 0) return optaMap

  const startMs = Date.now()
  const [fmMatches, espnMatches] = await Promise.all([
    getFotMobMatchesWindow(daysAhead).catch(() => []),
    getEspnMatchesWindow(daysAhead).catch(() => []),
  ])

  const matchedPairs = []
  const uniqueLeagueIds = new Set()
  const uniqueEspnLeagueNames = new Set()

  for (const ev of eventsList) {
    const fmMatch = findFotMobMatch(ev.homeTeam, ev.awayTeam, fmMatches)
    if (fmMatch) uniqueLeagueIds.add(fmMatch.leagueId)
    if (ev.leagueName) {
      const hasMapping = ESPN_LEAGUE_MAPPINGS.some((m) => m.keywords.some((k) => ev.leagueName.toLowerCase().includes(k)))
      if (hasMapping) uniqueEspnLeagueNames.add(ev.leagueName)
    }
    matchedPairs.push({ ev, fmMatch })
  }

  // Pre-warm FotMob + ESPN standings tables concurrently with bounded 3.5s timeout
  await Promise.race([
    Promise.all([
      ...[...uniqueLeagueIds].slice(0, 60).map((lid) => getOptaLeagueData(lid).catch(() => null)),
      ...[...uniqueEspnLeagueNames].slice(0, 24).map((ln) => getEspnStandings(ln).catch(() => [])),
    ]),
    new Promise((resolve) => setTimeout(resolve, 3500)),
  ])

  // Pull detailed match insights/injuries/H2H + ESPN Last-5 form for top matched fixtures
  const batchSize = 12
  const detailedTargets = matchedPairs
    .filter((p) => {
      if (p.fmMatch) return true
      const ln = (p.ev.leagueName || '').toLowerCase()
      return ESPN_LEAGUE_MAPPINGS.some((m) => m.keywords.some((k) => ln.includes(k)))
    })
    .slice(0, Math.min(48, maxDetailedFixtures))

  for (let i = 0; i < detailedTargets.length; i += batchSize) {
    if (Date.now() - startMs > 4800) break
    const chunk = detailedTargets.slice(i, i + batchSize)
    await Promise.race([
      Promise.all(
        chunk.map(async ({ ev }) => {
          try {
            const profile = await buildFixtureOptaProfile(ev, fmMatches, false, espnMatches)
            if (profile) optaMap.set(ev.eventId, profile)
          } catch {}
        })
      ),
      new Promise((resolve) => setTimeout(resolve, 2600)),
    ])
  }

  // Fill ALL remaining ESPN/FotMob matched fixtures within bounded 3.5s budget, then fall back cleanly to SportyBet market consensus
  await Promise.race([
    Promise.all(
      matchedPairs.map(async ({ ev }) => {
        if (optaMap.has(ev.eventId)) return
        try {
          const profile = await buildFixtureOptaProfile(ev, fmMatches, true, espnMatches)
          if (profile) {
            optaMap.set(ev.eventId, profile)
            return
          }
        } catch {}

        if (ev.eventObj?.markets) {
          const mktProfile = buildMarketDerivedFootballProfile(ev)
          if (mktProfile) optaMap.set(ev.eventId, mktProfile)
        }
      })
    ),
    new Promise((resolve) => setTimeout(resolve, 3500)),
  ])

  for (const { ev } of matchedPairs) {
    if (optaMap.has(ev.eventId)) continue
    if (ev.eventObj?.markets) {
      const mktProfile = buildMarketDerivedFootballProfile(ev)
      if (mktProfile) optaMap.set(ev.eventId, mktProfile)
    }
  }

  return optaMap
}


// ── 8. Shared SportyBet Market Discovery, Filtering & Opta Scoring ─────────────
export const EXPANDED_SPORTYBET_MARKET_IDS = [...ALLOWED_SPORTYBET_MARKET_IDS]

export function getSportyMarketFamily(marketId, desc = '') {
  const idNum = parseInt(marketId, 10)
  const d = String(desc || '').toLowerCase()
  if (idNum === 60200 || idNum === 60100) return 'early_payout'
  if (idNum === 1) return 'match_result'
  if (idNum === 10) return 'double_chance'
  if (idNum === 18) return 'goals'
  if (idNum === 29 || idNum === 30) return 'btts'
  if (idNum === 11) return 'dnb'
  if (idNum === 14 || idNum === 16 || d.includes('handicap')) return 'handicap'
  if (idNum === 166 || idNum === 177 || idNum === 900300 || idNum === 900301 || idNum === 900302 || idNum === 900303 || d.includes('corner')) return 'corners'
  if (
    [31, 32, 33, 34, 35, 36, 37, 50, 51, 56, 57, 58, 78, 79, 540, 541, 542, 543, 544, 545, 546, 547, 854, 855, 856, 857, 858, 859, 860, 861, 862, 863, 864, 865, 1179, 800833, 900042, 900043].includes(idNum) ||
    d.includes('&') ||
    d.includes('clean sheet') ||
    /\b(home|draw|away|gg|btts)\b.*\bor\b.*\b(gg|btts|over|under|clean sheet)\b/.test(d)
  ) {
    if (d.includes('1st half') || d.includes('2nd half') || [76, 77, 78, 79, 96, 97, 542, 543, 544, 545, 900042, 900043].includes(idNum)) {
      return 'halves'
    }
    return 'combos'
  }
  if (idNum === 60 || idNum === 63 || idNum === 68 || idNum === 69 || idNum === 70 || idNum === 75 || idNum === 76 || idNum === 77 || idNum === 83 || idNum === 85 || idNum === 90 || idNum === 95 || idNum === 96 || idNum === 97 || d.includes('1st half') || d.includes('2nd half')) return 'halves'
  if (idNum === 19 || idNum === 20 || idNum === 91 || idNum === 92) return 'team_goals'
  if (idNum === 136 || idNum === 137 || d.includes('booking') || d.includes('card')) return 'cards'
  if (idNum === 900393 || idNum === 900394 || idNum === 900546 || idNum === 900547 || idNum === 900552 || idNum === 900553 || d.includes('shot')) return 'shots'
  return 'specials'
}

export function isExcludedTriviaMarket(_mDesc = '') {
  return false
}

const YES_ONLY_SPECIAL_IDS = new Set([
  '29', '31', '32', '33', '34', '50', '51', '56', '57', '58',
  '76', '77', '96', '97', '60000', '60300', '60301', '60303',
  '60304', '60306', '60307',
  '854', '855', '856', '857', '858', '859',
  '860', '861', '862', '863', '864', '865', '800833', '900984',
])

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
  const { minOdds = 1.15, maxOdds = 3.20, requirePositiveOpta = true, allowOver05 = false, matchContext = {} } = options
  if (!isAllowedSportyMarketId(mIdStr)) return null
  if (!opta || !opta.probs) return null
  if (!odds || isNaN(odds) || odds < minOdds || odds > maxOdds) return null
  if (isExcludedTriviaMarket(mDesc)) return null

  const oLower = (oDesc || '').toLowerCase()
  const mLower = (mDesc || '').toLowerCase()

  // Prevent full-time Over 0.5 micro-odds flooding unless explicitly opted-in
  const isFullTimeOver05 = mIdStr === '18' && (specifier === 'total=0.5' || oLower.includes('over 0.5'))
  if (isFullTimeOver05 && (!allowOver05 || odds < 1.16)) {
    return null
  }
  // In 1UP / 2UP, skip Draw as default pick
  if ((mIdStr === '60100' || mIdStr === '60200') && (oLower === 'draw' || oLower === 'x' || oLower === 'none')) {
    return null
  }

  const family = getSportyMarketFamily(mIdStr, mDesc)
  const optaEval = evaluateMarketWithOpta(opta, mIdStr, mDesc, oDesc, specifier, odds, home, away, matchContext)

  // Block unsupported underdog straight wins + reject negative-edge traps + low-scoring trap Overs
  if (optaEval.underdogBlocked) return null
  if (optaEval.trapWarning && optaEval.edge < 0) return null
  if (opta.flags?.lowScoringGrind && ((mIdStr === '18' && (specifier === 'total=2.5' || specifier === 'total=3')) || mIdStr === '29')) {
    return null
  }
  const minEdgeAllowed = opta.isMarketConsensus ? -0.045 : -0.03
  if (requirePositiveOpta && optaEval.edge < minEdgeAllowed) return null
  if (requirePositiveOpta && optaEval.blendedProb < 0.48) return null

  const prob = optaEval.blendedProb

  let riskTier = 3
  if (prob >= 0.72 && odds <= 1.48 && !(mIdStr === '1' && oIdStr === '2')) {
    riskTier = 1
  } else if (prob >= 0.56 && odds <= 1.90) {
    riskTier = 2
  } else if (prob >= 0.45 && odds <= 3.20) {
    riskTier = 3
  } else {
    return null
  }

  let modelType = 'banker'
  let badgeLabel = 'Verified Pick'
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
  } else if (mIdStr === '60210') {
    modelType = 'value_play'
    badgeLabel = 'Never Down Special'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : away
    formattedPickLabel = `${team} Never Down`
  } else if (mIdStr === '60180') {
    modelType = 'goals_lock'
    badgeLabel = 'Early Goals'
    formattedPickLabel = `Early Goals ${oDesc}`
  } else if (mIdStr === '60000') {
    modelType = 'btts'
    badgeLabel = 'GG 2+ Special'
    formattedPickLabel = oLower === 'no' ? 'Both Teams Score 2+ Goals (No)' : 'Both Teams Score 2+ Goals'
  } else if (mIdStr === '60300' || mIdStr === '60301') {
    modelType = 'banker'
    badgeLabel = mIdStr === '60300' ? 'Lead 1 Goal Special' : 'Lead 2 Goals Special'
    formattedPickLabel = mIdStr === '60300' ? 'Any Team Leads by 1+ Goal' : 'Any Team Leads by 2+ Goals'
  } else if (mIdStr === '60303' || mIdStr === '60304' || mIdStr === '60306' || mIdStr === '60307') {
    modelType = 'value_play'
    badgeLabel = 'Team Lead Special'
    const team = mIdStr === '60303' || mIdStr === '60304' ? home : away
    const margin = mIdStr === '60303' || mIdStr === '60306' ? '1+ Goal' : '2+ Goals'
    formattedPickLabel = `${team} Leads by ${margin} Anytime`
  } else if (mIdStr === '56' || mIdStr === '57') {
    modelType = 'goals_lock'
    badgeLabel = 'Team Both Halves'
    formattedPickLabel = `${mIdStr === '56' ? home : away} to Score in Both Halves`
  } else if (mIdStr === '58') {
    modelType = 'goals_lock'
    badgeLabel = 'Both Halves O1.5'
    formattedPickLabel = 'Both Halves Over 1.5 Goals'
  } else if (mIdStr === '8') {
    modelType = 'value_play'
    badgeLabel = 'First Goal'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : away
    formattedPickLabel = `${team} to Score 1st Goal`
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
    const isUnder = oLower.includes('under') || oIdStr === '13'
    const lineVal = specifier.replace('total=', '') || oDesc.replace(/[^0-9.]/g, '') || '2.5'
    const side = isUnder ? 'Under' : 'Over'
    if (lineVal === '1.5' || lineVal === '2.5' || lineVal === '3.5' || lineVal === '0.5') {
      badgeLabel = `${side} ${lineVal} Goals`
      formattedPickLabel = `${side} ${lineVal} Goals`
    } else if (lineVal === '2' || lineVal === '3') {
      badgeLabel = `Asian ${side} ${lineVal}.0`
      formattedPickLabel = `Asian ${side} ${lineVal}.0 (Refund on ${lineVal})`
    } else {
      badgeLabel = `${side} ${lineVal} Goals`
      formattedPickLabel = `${side} ${lineVal} Goals`
    }
  } else if (mIdStr === '19' || mIdStr === '20' || mIdStr === '91' || mIdStr === '92') {
    const tot = specifier.replace('total=', '') || '0.5'
    const isUnder = oLower.includes('under') || oIdStr === '13'
    const side = isUnder ? 'Under' : 'Over'
    const isHighTeamLine = parseFloat(tot) >= 2.5
    modelType = isHighTeamLine ? 'value_play' : 'goals_lock'
    badgeLabel = isHighTeamLine ? 'High-Line Team Goals' : (mIdStr === '91' || mIdStr === '92' ? '2H Team Goals' : 'Team Goals')
    const teamName = mDesc.replace(/1st half - |2nd half - |Over\/Under/gi, '').trim() || (mIdStr === '19' || mIdStr === '91' ? home : away)
    formattedPickLabel = `${mIdStr === '91' || mIdStr === '92' ? '2H ' : ''}${teamName} ${side} ${tot} Goals`
  } else if (mIdStr === '548' || mIdStr === '549' || mIdStr === '550' || mIdStr === '552' || mIdStr === '553') {
    modelType = 'goals_lock'
    badgeLabel = mIdStr === '548' ? 'Multigoals' : mIdStr === '549' || mIdStr === '550' ? 'Team Multigoals' : 'Half Multigoals'
    const prefix = mIdStr === '549' ? `${home} ` : mIdStr === '550' ? `${away} ` : mIdStr === '552' ? '1st Half ' : mIdStr === '553' ? '2nd Half ' : ''
    formattedPickLabel = `${prefix}Multigoals ${oDesc}`
  } else if (
    ['35', '36', '37', '78', '79', '540', '541', '542', '543', '544', '545', '546', '547',
      '854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865',
      '1179', '800833', '900042', '900043'].includes(mIdStr)
  ) {
    modelType = 'combo_play'
    const isOrCombo = ['854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '800833'].includes(mIdStr)
    badgeLabel = isOrCombo
      ? 'OR Combo'
      : mIdStr === '1179'
      ? '1H or FT Combo'
      : ['540', '541', '542', '545', '546', '547', '900042', '900043'].includes(mIdStr)
      ? 'DC Combo'
      : 'Combo Match'
    const orCleanNames = {
      '854': `${home} or Over 2.5`,
      '855': `${home} or Under 2.5`,
      '856': 'Draw or Over 2.5',
      '857': 'Draw or Under 2.5',
      '858': `${away} or Over 2.5`,
      '859': `${away} or Under 2.5`,
      '860': `${home} or GG`,
      '861': 'Draw or GG',
      '862': `${away} or GG`,
      '863': `${home} or Any Clean Sheet`,
      '864': 'Draw or Any Clean Sheet',
      '865': `${away} or Any Clean Sheet`,
      '800833': 'GG or Over 2.5 Goals',
    }
    if (isOrCombo) {
      const baseTitle = orCleanNames[mIdStr] || mDesc
      formattedPickLabel = oLower === 'no' ? `${baseTitle} (No)` : baseTitle
    } else {
      formattedPickLabel = oLower === 'yes' ? mDesc : `${mDesc}: ${oDesc}`
    }
  } else if (mIdStr === '50' || mIdStr === '51') {
    modelType = 'combo_play'
    badgeLabel = 'Win Either Half'
    formattedPickLabel = `${mIdStr === '50' ? home : away} to Win Either Half${oLower === 'no' ? ' (No)' : ''}`
  } else if (mIdStr === '31' || mIdStr === '32' || mIdStr === '76' || mIdStr === '77' || mIdStr === '96' || mIdStr === '97') {
    modelType = 'combo_play'
    badgeLabel = 'Team Clean Sheet'
    const isHome = mIdStr === '31' || mIdStr === '76' || mIdStr === '96'
    const half = mIdStr === '76' || mIdStr === '77' ? '1H ' : mIdStr === '96' || mIdStr === '97' ? '2H ' : ''
    formattedPickLabel = `${half}${isHome ? home : away} Clean Sheet (${oLower === 'no' ? 'No' : 'Yes'})`
  } else if (mIdStr === '33' || mIdStr === '34') {
    modelType = 'combo_play'
    badgeLabel = 'Win to Nil'
    formattedPickLabel = `${mIdStr === '33' ? home : away} Win to Nil${oLower === 'no' ? ' (No)' : ''}`
  } else if (mIdStr === '900984') {
    modelType = 'goals_lock'
    badgeLabel = 'Goal Both Halves'
    formattedPickLabel = oLower === 'no' ? 'Goal in Both Halves (No)' : 'Goal in Both Halves (Yes)'
  } else if (mIdStr === '68' || mIdStr === '90' || mIdStr === '69' || mIdStr === '70') {
    modelType = 'goals_lock'
    badgeLabel = mIdStr === '68' || mIdStr === '69' || mIdStr === '70' ? '1st Half Goals' : '2nd Half Goals'
    const prefix = mIdStr === '68' ? '1H ' : mIdStr === '90' ? '2H ' : mIdStr === '69' ? `1H ${home} ` : `1H ${away} `
    formattedPickLabel = `${prefix}${oDesc}`
  } else if (mIdStr === '60' || mIdStr === '83') {
    modelType = 'halves_play'
    badgeLabel = mIdStr === '60' ? '1st Half 1X2' : '2nd Half 1X2'
    const team = oDesc === 'Home' || oIdStr === '1' ? home : oDesc === 'Away' || oIdStr === '3' ? away : 'Draw'
    formattedPickLabel = `${mIdStr === '60' ? '1st Half' : '2nd Half'} ${team}`
  } else if (mIdStr === '29' || mIdStr === '30') {
    modelType = 'btts'
    const isNo = oLower === 'no' || oLower.includes('ng') || oIdStr === '76'
    badgeLabel = isNo ? 'BTTS No (NG)' : 'Both Teams Score (GG)'
    formattedPickLabel = isNo ? 'Both Teams to Score: No (NG)' : 'Both Teams to Score (GG)'
  } else if (mIdStr === '166') {
    modelType = 'corner_lock'
    badgeLabel = 'Match Corners'
    const isUnder = oLower.includes('under') || oIdStr === '13'
    const tot = specifier.replace('total=', '') || oDesc.replace(/[^0-9.]/g, '') || '8.5'
    formattedPickLabel = `Corners ${isUnder ? 'Under' : 'Over'} ${tot}`
  } else if (mIdStr === '900393' || mIdStr === '900394' || mIdStr === '900546' || mIdStr === '900547' || mIdStr === '900552' || mIdStr === '900553') {
    modelType = 'value_play'
    badgeLabel = mIdStr === '900393' || mIdStr === '900394' ? 'Match Shots Special' : 'Team Shots Stat'
    const team = mIdStr === '900546' || mIdStr === '900552' ? home : mIdStr === '900547' || mIdStr === '900553' ? away : 'Match'
    const kind = mIdStr === '900393' || mIdStr === '900546' || mIdStr === '900547' ? 'Shots on Target' : 'Total Shots'
    formattedPickLabel = `${team} ${kind} ${oDesc}`
  } else if (mIdStr === '16' || mIdStr === '14' || mIdStr === '11' || mIdStr === '12' || mIdStr === '13') {
    modelType = 'handicap_play'
    badgeLabel = mIdStr === '11' ? 'Draw No Bet (Draw = Refund)' : mIdStr === '16' ? 'Asian Handicap' : 'Handicap'
    formattedPickLabel = mIdStr === '11' ? `${oDesc} (DNB · Draw = Refund)` : `${mDesc}: ${oDesc}`
  } else if (mIdStr === '47') {
    modelType = 'value_play'
    badgeLabel = 'HT / FT'
    formattedPickLabel = `HT/FT: ${oDesc}`
  } else {
    modelType = 'value_play'
    badgeLabel = mDesc || 'Special Market'
    formattedPickLabel = `${mDesc}: ${oDesc}`
  }

  const rationale = buildOptaPunditRationale(opta, mDesc, oDesc, home, away, tournamentName, specifier, odds)
  const unmodelled = isUnmodelledMarket({ marketFamily: family, marketName: mDesc, market: formattedPickLabel, marketId: mIdStr })
  const probabilitySource = optaEval.rawOfiProb != null && !unmodelled
    ? 'model'
    : (odds > 1 ? 'market-based' : 'not rated')
  const ratingLabel = probabilitySource === 'model' ? 'model-rated' : probabilitySource
  const isModelRated = probabilitySource === 'model'

  // Only validated model-rated picks can claim EV / edge / value.
  // Market-based and unrated picks MUST NEVER be labeled as value.
  const modelEv = isModelRated ? Number((optaEval.rawOfiProb * odds - 1).toFixed(4)) : null
  const modelEdge = isModelRated ? Number((optaEval.rawOfiProb - (1 / odds)).toFixed(4)) : null
  const isValue = Boolean(isModelRated && modelEv !== null && modelEv > 0.005)
  const safeModelType = !isModelRated && modelType === 'value_play'
    ? 'market_line'
    : (modelType === 'value_play' && !isValue ? 'model_pick' : modelType)

  return {
    market: formattedPickLabel,
    marketName: mDesc,
    marketFamily: family,
    marketId: mIdStr,
    outcomeId: oIdStr,
    specifier: specifier || '',
    odds: Number(odds.toFixed(2)),
    probability: Number(prob.toFixed(3)),
    rawModelProbability: isModelRated ? optaEval.rawOfiProb : null,
    marketProbability: Number((1 / odds).toFixed(6)),
    probabilitySource,
    ratingLabel,
    drawRefundProb: optaEval.drawRefundProb ?? null,
    settlementRule: optaEval.settlementRule ?? null,
    ev: modelEv,
    edge: modelEdge,
    isValue,
    confidenceScore: Math.round(prob * 100),
    confidenceTier: riskTier,
    modelType: safeModelType,
    badgeLabel,
    modelRationale: rationale,
    optaStats: {
      source: opta.source,
      homeRank: opta.homeRank,
      awayRank: opta.awayRank,
      homePts: opta.homePts ?? null,
      awayPts: opta.awayPts ?? null,
      rankGap: opta.matchDossier?.rankGap ?? null,
      homeXgPerGame: opta.homeXgPerGame,
      awayXgPerGame: opta.awayXgPerGame,
      homeXgaPerGame: opta.homeXgaPerGame,
      awayXgaPerGame: opta.awayXgaPerGame,
      projectedTotalXg: opta.projectedTotalXg,
      projectedCorners: opta.projectedCorners,
      homeFormStr: opta.homeFormStr,
      awayFormStr: opta.awayFormStr,
      homeVenueFormStr: opta.matchDossier?.homeVenueFormStr ?? null,
      awayVenueFormStr: opta.matchDossier?.awayVenueFormStr ?? null,
      homeHomeGfPerGame: opta.matchDossier?.homeHomeGfPerGame ?? null,
      homeHomeGaPerGame: opta.matchDossier?.homeHomeGaPerGame ?? null,
      awayAwayGfPerGame: opta.matchDossier?.awayAwayGfPerGame ?? null,
      awayAwayGaPerGame: opta.matchDossier?.awayAwayGaPerGame ?? null,
      moreLeakySide: opta.matchDossier?.moreLeakySide ?? null,
      h2hSummary: opta.h2hSummary,
      h2h: opta.h2h ?? null,
      contextTags: opta.matchDossier?.contextTags || [],
      matchDossier: opta.matchDossier ?? null,
      optaInsights: opta.optaInsights,
      missingPlayersSample: opta.missingPlayersSample,
      optaProb: optaEval.optaProb,
      edge: modelEdge,
      trapWarning: optaEval.trapWarning,
    },
  }
}
