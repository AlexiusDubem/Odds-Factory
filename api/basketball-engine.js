/**
 * Odds Factory — Live Basketball Statistical & SportyBet Market Engine
 *
 * Fetches live Basketball fixtures from SportyBet (sr:sport:2) and team scoring/defensive
 * metrics from ESPN Basketball APIs (NBA, WNBA, Men's College Basketball, Euro/Intl).
 * Anchors statistical projections against vig-free bookmaker pricing so favorites,
 * point spreads, total points, and team totals are realistic and never push blind underdogs.
 */

const cache = {
  standings: new Map(), // leagueKey -> { ts, teams }
}
const STANDINGS_TTL = 20 * 60 * 1000

const ESPN_BASKETBALL_LEAGUES = [
  { key: 'nba', url: 'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings', match: ['nba'] },
  { key: 'wnba', url: 'https://site.api.espn.com/apis/v2/sports/basketball/wnba/standings', match: ['wnba'] },
  { key: 'ncaab', url: 'https://site.api.espn.com/apis/v2/sports/basketball/mens-college-basketball/standings', match: ['ncaa', 'college'] },
]

function normName(name = '') {
  return String(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function teamsMatchBasket(a = '', b = '') {
  const na = normName(a)
  const nb = normName(b)
  if (!na || !nb) return false
  if (na === nb) return true
  if (na.includes(nb) || nb.includes(na)) return true
  const ta = na.split(' ').filter((w) => w.length >= 3)
  const tb = nb.split(' ').filter((w) => w.length >= 3)
  if (ta.length === 0 || tb.length === 0) return false
  const hits = ta.filter((w) => tb.includes(w)).length
  return hits >= 1 && (ta[ta.length - 1] === tb[tb.length - 1] || hits >= 2)
}

async function getEspnBasketStandings(leagueName = '') {
  const lower = leagueName.toLowerCase()
  const target = ESPN_BASKETBALL_LEAGUES.find((l) => l.match.some((k) => lower.includes(k)))
  if (!target) return []

  const cached = cache.standings.get(target.key)
  if (cached && Date.now() - cached.ts < STANDINGS_TTL) return cached.teams

  try {
    const res = await fetch(target.url, { signal: AbortSignal.timeout(4000) })
    if (!res.ok) return cached?.teams || []
    const json = await res.json()
    const teams = []

    const extractEntries = (node) => {
      for (const entry of (node?.standings?.entries || [])) {
        const stats = entry.stats || []
        const getStat = (n) => {
          const s = stats.find((x) => x.name === n)
          return s ? Number(s.value) : null
        }
        const wins = getStat('wins') ?? 0
        const losses = getStat('losses') ?? 0
        const winPct = getStat('winPercent') ?? (wins + losses > 0 ? wins / (wins + losses) : 0.5)
        const ppg = getStat('avgPointsFor')
        const oppg = getStat('avgPointsAgainst')
        const diff = getStat('differential') ?? (ppg != null && oppg != null ? ppg - oppg : 0)
        const rank = getStat('playoffSeed') ?? null

        if (entry.team?.displayName && ppg != null && oppg != null) {
          teams.push({
            name: entry.team.displayName,
            shortName: entry.team.shortDisplayName || entry.team.abbreviation || '',
            wins,
            losses,
            winPct,
            ppg: Number(ppg.toFixed(1)),
            oppg: Number(oppg.toFixed(1)),
            diff: Number(diff.toFixed(1)),
            rank,
          })
        }
      }
      for (const child of (node?.children || [])) extractEntries(child)
    }
    extractEntries(json)

    cache.standings.set(target.key, { ts: Date.now(), teams })
    return teams
  } catch {
    return cached?.teams || []
  }
}

// Standard Normal CDF for basketball point-spread & total-points probability estimation
function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const d = 0.3989423 * Math.exp((-z * z) / 2)
  const prob = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return z > 0 ? 1 - prob : prob
}

export function getBasketballMarketFamily(marketId, desc = '') {
  const idStr = String(marketId)
  const d = (desc || '').toLowerCase()
  if (idStr === '219' || idStr === '1') return 'basketball_winner'
  if (idStr === '223' || idStr === '66' || idStr === '16') return 'basketball_spread'
  if (idStr === '225' || idStr === '18' || idStr === '68' || idStr === '90' || idStr === '236') return 'basketball_totals'
  if (idStr === '227' || idStr === '228') return 'basketball_team_totals'
  if (idStr === '292' || d.includes('&')) return 'combos'
  return 'basketball_winner'
}

export function evaluateBasketballOutcome(
  mIdStr,
  mDesc,
  specifier,
  oIdStr,
  oDesc,
  bookOdds,
  homeStats,
  awayStats,
  homeTeam,
  awayTeam,
  leagueName,
  moneylineOdds = {}
) {
  const impliedProb = bookOdds > 1 ? 1 / bookOdds : 0.5
  const fairImplied = Math.max(0.05, Math.min(0.95, impliedProb * 0.945))
  const oLower = (oDesc || '').toLowerCase()
  const mLower = (mDesc || '').toLowerCase()
  const spec = String(specifier || '').toLowerCase()

  const hOdds = moneylineOdds.homeOdds || null
  const aOdds = moneylineOdds.awayOdds || null
  const hasRealTeamStats = Boolean(homeStats && awayStats)

  // Detect favorite vs underdog on Moneyline
  const isHomeSide = oLower === 'home' || oIdStr === '1' || oLower.includes(homeTeam.toLowerCase()) || mLower.includes(homeTeam.toLowerCase())
  const isAwaySide = oLower === 'away' || oIdStr === '2' || oIdStr === '3' || oLower.includes(awayTeam.toLowerCase()) || mLower.includes(awayTeam.toLowerCase())

  let statProb = fairImplied
  let marginExpected = 0
  let projectedTotal = null

  if (hasRealTeamStats) {
    // Home court edge ~ +2.4 pts in pro basketball
    const homeNet = homeStats.ppg - homeStats.oppg
    const awayNet = awayStats.ppg - awayStats.oppg
    marginExpected = (homeNet - awayNet) * 0.55 + 2.4
    const expHomePts = (homeStats.ppg + awayStats.oppg) / 2 + 1.2
    const expAwayPts = (awayStats.ppg + homeStats.oppg) / 2 - 1.2
    projectedTotal = expHomePts + expAwayPts

    if (mIdStr === '219' || mIdStr === '1') {
      const z = (isHomeSide ? marginExpected : -marginExpected) / 11.5
      statProb = normalCdf(z)
    } else if (mIdStr === '223' || mIdStr === '66' || mIdStr === '16') {
      const hcpMatch = (oLower + ' ' + spec).match(/([+-]?\d+(?:\.\d+)?)/)
      const hcp = hcpMatch ? parseFloat(hcpMatch[1]) : 0
      const effectiveMargin = isHomeSide ? marginExpected + hcp : -marginExpected + hcp
      const std = mIdStr === '66' ? 8.2 : 11.5
      statProb = normalCdf(effectiveMargin / std)
    } else if (mIdStr === '225' || mIdStr === '18' || mIdStr === '68' || mIdStr === '90') {
      const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
      const line = lineMatch ? parseFloat(lineMatch[1]) : null
      if (line !== null && projectedTotal) {
        const factor = mIdStr === '68' ? 0.50 : mIdStr === '90' ? 0.50 : 1.0
        const expLine = projectedTotal * factor
        const std = mIdStr === '68' || mIdStr === '90' ? 9.5 : 13.5
        const isOver = oLower.includes('over')
        statProb = isOver ? normalCdf((expLine - line) / std) : normalCdf((line - expLine) / std)
      }
    } else if (mIdStr === '227' || mIdStr === '228') {
      const lineMatch = (spec + ' ' + oLower).match(/(\d+(?:\.\d+)?)/)
      const line = lineMatch ? parseFloat(lineMatch[1]) : null
      if (line !== null) {
        const expTeam = mIdStr === '227' ? expHomePts : expAwayPts
        const isOver = oLower.includes('over')
        statProb = isOver ? normalCdf((expTeam - line) / 8.8) : normalCdf((line - expTeam) / 8.8)
      }
    }
  }

  // Clamp statistical divergence strictly so calibrated prob respects market reality
  const clampedStat = Math.max(fairImplied - 0.08, Math.min(fairImplied + 0.08, statProb))
  const calibratedProb = hasRealTeamStats
    ? Number(Math.max(0.08, Math.min(0.95, 0.58 * fairImplied + 0.42 * clampedStat)).toFixed(4))
    : Number(fairImplied.toFixed(4))
  const edge = Number((calibratedProb - fairImplied).toFixed(4))

  // Build crisp, factual Basketball rationale
  let rationale = ''
  if (hasRealTeamStats) {
    const hRec = `${homeStats.wins}-${homeStats.losses}`
    const aRec = `${awayStats.wins}-${awayStats.losses}`
    if (mIdStr === '225' || mIdStr === '18' || mIdStr === '68' || mIdStr === '90') {
      rationale = `${homeTeam} (${hRec}, ${homeStats.ppg} PPG / ${homeStats.oppg} allowed) vs ${awayTeam} (${aRec}, ${awayStats.ppg} PPG / ${awayStats.oppg} allowed) projects ~${projectedTotal?.toFixed(1)} total points, backing ${oDesc}.`
    } else if (mIdStr === '227' || mIdStr === '228') {
      const target = mIdStr === '227' ? homeStats : awayStats
      const opp = mIdStr === '227' ? awayStats : homeStats
      const tName = mIdStr === '227' ? homeTeam : awayTeam
      const oName = mIdStr === '227' ? awayTeam : homeTeam
      rationale = `${tName} scores ${target.ppg} PPG against ${oName}'s defense allowing ${opp.oppg} PPG — strong scoring matchup for ${tName} ${oDesc}.`
    } else if (mIdStr === '223' || mIdStr === '66' || mIdStr === '16') {
      rationale = `${homeTeam} (${hRec}, ${homeStats.diff >= 0 ? '+' : ''}${homeStats.diff} net diff) vs ${awayTeam} (${aRec}, ${awayStats.diff >= 0 ? '+' : ''}${awayStats.diff} net diff): handicap line ${oDesc} offers protective point cushion.`
    } else {
      const sideStats = isHomeSide ? homeStats : awayStats
      const oppStats = isHomeSide ? awayStats : homeStats
      const sideName = isHomeSide ? homeTeam : awayTeam
      const oppName = isHomeSide ? awayTeam : homeTeam
      const marginEdge = sideStats.diff - oppStats.diff
      const advantagePhrase = marginEdge >= 0.5
        ? `holds clear +${marginEdge.toFixed(1)} net efficiency edge over`
        : isHomeSide
        ? `holds strong home-court advantage (${bookOdds.toFixed(2)} favorite) against`
        : `carries market favorite backing (${bookOdds.toFixed(2)}) against`
      rationale = `${sideName} (${sideStats.wins}-${sideStats.losses}, ${sideStats.diff >= 0 ? '+' : ''}${sideStats.diff} avg margin) ${advantagePhrase} ${oppName} (${oppStats.wins}-${oppStats.losses}, ${oppStats.diff >= 0 ? '+' : ''}${oppStats.diff} avg margin).`
    }
  } else {
    // Bookmaker market-derived rationale for international basketball (EuroLeague, ACB, etc.)
    const favTag = hOdds && aOdds && Math.abs(hOdds - aOdds) >= 0.35
      ? (hOdds < aOdds ? `${homeTeam} enters as market favorite (@${hOdds.toFixed(2)})` : `${awayTeam} enters as market favorite (@${aOdds.toFixed(2)})`)
      : `${homeTeam} vs ${awayTeam} is priced as a competitive ${leagueName} matchup`
    if (mIdStr === '225' || mIdStr === '18' || mIdStr === '68' || mIdStr === '90' || mIdStr === '227' || mIdStr === '228') {
      rationale = `${favTag}. SportyBet total line (${mDesc}: ${oDesc} @${bookOdds.toFixed(2)}) gives ${Math.round(calibratedProb * 100)}% adjusted hit probability with cushioned scoring margin.`
    } else if (mIdStr === '223' || mIdStr === '66' || mIdStr === '16') {
      rationale = `${favTag}. Point spread ${oDesc} @${bookOdds.toFixed(2)} absorbs tight late-game swings while preserving ${Math.round(calibratedProb * 100)}% cover probability.`
    } else {
      rationale = `${favTag}; Winner (incl. overtime) removes draw risk at @${bookOdds.toFixed(2)} (${Math.round(calibratedProb * 100)}% implied win chance).`
    }
  }

  return {
    calibratedProb,
    fairImplied,
    edge,
    hasRealTeamStats,
    projectedTotal: projectedTotal ? Number(projectedTotal.toFixed(1)) : null,
    marginExpected: Number(marginExpected.toFixed(1)),
    rationale,
  }
}

const EXCLUDED_BASKET_DESC = ['odd/even', 'point range', 'exact', 'will there be overtime', 'winning margin']

/**
 * Fetches live Basketball upcoming picks from SportyBet (sr:sport:2) enriched with ESPN standings when available.
 */
export async function fetchBasketballSurePicks(timeline = '48', maxHours = 48) {
  const hdrs = {
    'Accept': 'application/json, text/plain, */*',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Referer': 'https://www.sportybet.com/ng/',
  }

  const marketIds = '219%2C225%2C223%2C227%2C228%2C68%2C90%2C18%2C16'
  let tournaments = []
  const fetchBasketOnce = async () => {
    try {
      const resp = await fetch(
        `https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A2&marketId=${marketIds}&pageSize=75&pageNum=1&timeline=${timeline}&_t=${Date.now()}`,
        { headers: hdrs, signal: AbortSignal.timeout(10000) }
      )
      const txt = await resp.text()
      if (!txt || !txt.trim().startsWith('{')) return []
      const json = JSON.parse(txt)
      return json?.data?.tournaments || []
    } catch {
      return []
    }
  }
  tournaments = await fetchBasketOnce()
  if (tournaments.length === 0) {
    await new Promise((r) => setTimeout(r, 700))
    tournaments = await fetchBasketOnce()
  }
  if (tournaments.length === 0) {
    return { picks: [], competitions: [], eventsCount: 0 }
  }

  // Pre-warm NBA/WNBA/NCAAB standings in parallel
  const [nbaTeams, wnbaTeams, ncaabTeams] = await Promise.all([
    getEspnBasketStandings('nba'),
    getEspnBasketStandings('wnba'),
    getEspnBasketStandings('ncaa'),
  ])

  const allBasketTeams = { nba: nbaTeams, wnba: wnbaTeams, ncaab: ncaabTeams }
  const findTeam = (teamName, leagueName = '') => {
    const l = leagueName.toLowerCase()
    const pool = l.includes('wnba') ? allBasketTeams.wnba : l.includes('ncaa') ? allBasketTeams.ncaab : l.includes('nba') ? allBasketTeams.nba : []
    return pool.find((t) => teamsMatchBasket(teamName, t.name) || teamsMatchBasket(teamName, t.shortName)) || null
  }

  const now = Date.now()
  const picks = []
  const compCounts = new Map()
  let eventsCount = 0

  for (const t of tournaments) {
    const tName = t.name || 'Basketball'
    const cName = t.categoryName || 'International'
    const lowerT = `${tName} ${cName}`.toLowerCase()
    if (lowerT.includes('virtual') || lowerT.includes('esport') || lowerT.includes('ebasket') || lowerT.includes('simulated') || lowerT.includes('srl') || lowerT.includes('3x3')) {
      continue
    }

    const tournId = t.tournamentId || `bask-${tName}`

    for (const e of (t.events || [])) {
      if (e.status === 'Live' || e.status === 'Ended') continue
      if (e.estimateStartTime) {
        const diffHours = (e.estimateStartTime - now) / 3600000
        if (diffHours < 0.08 || diffHours > maxHours) continue
      }

      const home = e.homeTeamName || ''
      const away = e.awayTeamName || ''
      if (!home || !away) continue

      const homeStats = findTeam(home, tName)
      const awayStats = findTeam(away, tName)

      // Extract moneyline favorite side so we NEVER suggest big underdogs blindly on Winner
      const mlMarket = (e.markets || []).find((m) => String(m.id) === '219' || String(m.id) === '1')
      const hOut = mlMarket?.outcomes?.find((o) => String(o.id) === '1' || (o.desc || '').toLowerCase() === 'home' || (o.desc || '').toLowerCase().includes(home.toLowerCase()))
      const aOut = mlMarket?.outcomes?.find((o) => String(o.id) === '2' || String(o.id) === '3' || (o.desc || '').toLowerCase() === 'away' || (o.desc || '').toLowerCase().includes(away.toLowerCase()))
      const homeOdds = hOut ? parseFloat(hOut.odds) : null
      const awayOdds = aOut ? parseFloat(aOut.odds) : null

      let matchHasPick = false
      const kickoffDate = e.estimateStartTime ? new Date(e.estimateStartTime + 3600000) : null
      const koText = kickoffDate
        ? `${kickoffDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} • ${String(kickoffDate.getUTCHours()).padStart(2, '0')}:${String(kickoffDate.getUTCMinutes()).padStart(2, '0')}`
        : 'Upcoming'
      const diffHours = e.estimateStartTime ? Math.round(((e.estimateStartTime - now) / 3600000) * 10) / 10 : 6

      for (const m of (e.markets || [])) {
        const mId = String(m.id)
        const mDesc = m.desc || ''
        const mLower = mDesc.toLowerCase()
        if (EXCLUDED_BASKET_DESC.some((k) => mLower.includes(k))) continue

        for (const o of (m.outcomes || [])) {
          const odds = parseFloat(o.odds)
          if (!odds || isNaN(odds) || odds < 1.15 || odds > 2.45) continue
          const oDesc = (o.desc || '').trim()
          const oLower = oDesc.toLowerCase()

          // Strict Underdog protection on Basketball Moneyline: only back favorite OR genuine stat-backed close underdog
          if (mId === '219' || mId === '1') {
            if (oLower === 'draw' || oLower === 'x') continue
            const isHome = oLower === 'home' || String(o.id) === '1'
            const oppOdds = isHome ? awayOdds : homeOdds
            if (oppOdds && odds > oppOdds + 0.25) {
              // Underdog! Skip unless real ESPN net diff favors them
              if (!(homeStats && awayStats)) continue
              const sideDiff = isHome ? (homeStats.diff - awayStats.diff) : (awayStats.diff - homeStats.diff)
              if (sideDiff < 2.0) continue
            }
          }

          // For totals/team totals, avoid risky Under unless moderate odds; prioritize Over & cushioned +Handicaps
          if (mId === '223' || mId === '66' || mId === '16') {
            // Prefer positive point cushions (+3.5..+9.5) or sensible favorite spreads (-1.5..-6.5)
            const hcpMatch = oLower.match(/([+-]?\d+(?:\.\d+)?)/)
            const hcpVal = hcpMatch ? parseFloat(hcpMatch[1]) : 0
            if (hcpVal < -8.5) continue
          }

          const evalRes = evaluateBasketballOutcome(
            mId,
            mDesc,
            m.specifier || '',
            String(o.id),
            oDesc,
            odds,
            homeStats,
            awayStats,
            home,
            away,
            tName,
            { homeOdds, awayOdds }
          )

          if (evalRes.calibratedProb < 0.50) continue

          matchHasPick = true
          const family = getBasketballMarketFamily(mId, mDesc)
          const badgeLabel =
            family === 'basketball_winner'
              ? 'Basketball Winner'
              : family === 'basketball_spread'
              ? 'Point Spread'
              : family === 'basketball_team_totals'
              ? 'Team Points'
              : 'Match Total Points'

          const tier = evalRes.calibratedProb >= 0.72 && odds <= 1.48 ? 1 : evalRes.calibratedProb >= 0.58 ? 2 : 3

          picks.push({
            id: `live-bask-${e.eventId}-${mId}-${o.id}-${m.specifier || '0'}`,
            eventId: e.eventId,
            tournamentId: tournId,
            matchLabel: `${home} vs ${away}`,
            homeTeam: home,
            awayTeam: away,
            league: tName,
            country: cName,
            sport: 'basketball',
            leagueScope: lowerT.includes('nba') || lowerT.includes('euroleague') ? 'major' : 'small',
            kickoff: koText,
            kickoffTag: 'Upcoming',
            estimateStartTime: e.estimateStartTime || null,
            hoursFromNow: diffHours,
            market: mId === '219' ? `${oDesc === 'Home' ? home : away} Win (incl. OT)` : `${mDesc}: ${oDesc}`,
            marketName: mDesc,
            marketFamily: family,
            marketId: mId,
            outcomeId: String(o.id),
            specifier: m.specifier || '',
            odds: Number(odds.toFixed(2)),
            probability: Number(evalRes.calibratedProb.toFixed(3)),
            ev: Number((evalRes.calibratedProb * odds - 1).toFixed(3)),
            confidenceScore: Math.round(evalRes.calibratedProb * 100),
            confidenceTier: tier,
            modelType: tier === 1 ? 'banker' : 'value_play',
            badgeLabel,
            modelRationale: evalRes.rationale,
            optaStats: {
              source: evalRes.hasRealTeamStats ? 'ESPN_BASKETBALL_LIVE' : 'SPORTYBET_MARKET_MODEL',
              homeRank: homeStats?.rank ?? null,
              awayRank: awayStats?.rank ?? null,
              homeXgPerGame: homeStats?.ppg,
              awayXgPerGame: awayStats?.ppg,
              homeXgaPerGame: homeStats?.oppg,
              awayXgaPerGame: awayStats?.oppg,
              projectedTotalXg: evalRes.projectedTotal ?? undefined,
              homeFormStr: homeStats ? `${homeStats.wins}W-${homeStats.losses}L` : 'Live Odds',
              awayFormStr: awayStats ? `${awayStats.wins}W-${awayStats.losses}L` : 'Live Odds',
              optaProb: evalRes.calibratedProb,
              edge: evalRes.edge,
            },
          })
        }
      }

      if (matchHasPick) {
        eventsCount++
        if (!compCounts.has(tournId)) {
          compCounts.set(tournId, {
            id: tournId,
            name: `${tName} (Basketball)`,
            categoryName: cName,
            eventCount: 0,
            tier: lowerT.includes('nba') || lowerT.includes('euroleague') ? 'major' : 'secondary',
            sport: 'basketball',
          })
        }
        compCounts.get(tournId).eventCount++
      }
    }
  }

  return {
    picks,
    competitions: [...compCounts.values()],
    eventsCount,
  }
}
