/**
 * Consolidated Intelligence Handlers for Odds Factory:
 * - batch-rationales (POST /api/batch-rationales -> /api/intel?__action=batch-rationales)
 * - fixture-analysis (POST /api/fixture-analysis -> /api/intel?__action=fixture-analysis)
 * - match-intelligence (POST /api/match-intelligence -> /api/intel?__action=match-intelligence)
 * - event-markets (GET /api/event-markets -> /api/intel?__action=event-markets)
 *
 * Consolidating these 4 endpoints under a single Vercel Serverless Function (api/intel.js)
 * reduces serverless function count from 12/12 down to 9/12 on Vercel Hobby while keeping
 * every public API path 100% backwards-compatible via vercel.json rewrites.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import { getLiveMatchStats } from './real-sports-stats.js'
import { predictFixtureWithOFI } from './ofi-runtime.js'
import { analyzeWithOFIAndScraper, batchAnalyzeWithOFIAndScraper } from './ofi-unified-intel.js'
import { researchFixtureContext } from './firecrawl-researcher.js'
import { scrapePreMatchStatsFromWeb } from './web-stats-scraper.js'
import { callGemini } from './gemini-client.js'
import { sanitizePickExplanation } from './explanation-guard.js'
import { isAllowedSportyMarketId } from './allowed-markets.js'
import {
  getFotMobMatchesWindow,
  getEspnMatchesWindow,
  buildFixtureOptaProfile,
  buildMarketDerivedFootballProfile,
  scoreSportyOutcomeWithOpta,
  getSportyMarketFamily,
  isExcludedTriviaMarket,
} from './opta-engine.js'

// ── 1. Batch Rationales ────────────────────────────────────────────────────────

function isPickRisky(pick, oStats) {
  const odds = Number(pick.odds) || 1.5
  const prob = typeof oStats?.optaProb === 'number'
    ? oStats.optaProb
    : typeof pick.probability === 'number'
      ? pick.probability
      : null
  if (prob === null) return Boolean(oStats?.trapWarning)
  const implied = odds > 1 ? 1 / odds : 0.5
  const edge = typeof oStats?.edge === 'number' ? oStats.edge : (prob - implied * 0.945)
  const hasTrap = Boolean(oStats?.trapWarning)
  return hasTrap || edge < -0.04 || prob < 0.50 || (odds >= 2.25 && prob < 0.56)
}

function buildContextLine(pick, stats, newsCtx) {
  const o = pick.optaStats || stats?.optaDetails || null
  const d = o?.matchDossier || null
  const sportLabel = pick.sport === 'basketball' ? 'Basketball' : pick.sport === 'ice_hockey' ? 'Ice Hockey' : 'Football'
  const ofi = sportLabel === 'Football' ? predictFixtureWithOFI(pick.homeTeam, pick.awayTeam, pick.league || '') : null
  const odds = Number(pick.odds) || 1.5
  const probVal = typeof o?.optaProb === 'number' ? o.optaProb : typeof pick.probability === 'number' ? pick.probability : null
  const probText = probVal !== null ? `${Math.round(probVal * 100)}%` : 'not rated'
  const impliedPct = Math.round((1 / odds) * 100)
  const risky = isPickRisky(pick, o)

  const parts = []
  if (ofi?.homeElo != null && ofi?.awayElo != null) parts.push(`Elo ${pick.homeTeam} ${ofi.homeElo} vs ${pick.awayTeam} ${ofi.awayElo}`)
  if (o?.homeRank || stats?.home?.rank) parts.push(`${pick.homeTeam} #${o?.homeRank || stats?.home?.rank}`)
  if (o?.awayRank || stats?.away?.rank) parts.push(`${pick.awayTeam} #${o?.awayRank || stats?.away?.rank}`)
  if (o?.homeXgPerGame != null && o?.awayXgPerGame != null) {
    parts.push(`${pick.homeTeam} ${o.homeXgPerGame} GF/${o.homeXgaPerGame ?? '—'} GA vs ${pick.awayTeam} ${o.awayXgPerGame} GF/${o.awayXgaPerGame ?? '—'} GA`)
  }
  if (d?.homeVenueFormStr) parts.push(`Home venue form ${d.homeVenueFormStr} (${d.homeHomeGfPerGame ?? '—'} GF/${d.homeHomeGaPerGame ?? '—'} GA)`)
  if (d?.awayVenueFormStr) parts.push(`Away road form ${d.awayVenueFormStr} (${d.awayAwayGfPerGame ?? '—'} GF/${d.awayAwayGaPerGame ?? '—'} GA)`)
  if (d?.moreLeakySide && d.moreLeakySide !== 'even') parts.push(`Concedes more: ${d.moreLeakySide === 'home' ? pick.homeTeam : pick.awayTeam}`)
  if (o?.homeFormStr && o.homeFormStr !== 'N/A') parts.push(`Home L5: ${o.homeFormStr}`)
  if (o?.awayFormStr && o.awayFormStr !== 'N/A') parts.push(`Away L5: ${o.awayFormStr}`)
  if (o?.projectedTotalXg != null) parts.push(`Projected Goals: ${o.projectedTotalXg}`)
  if (o?.projectedCorners != null) parts.push(`Projected Corners: ${o.projectedCorners}`)
  if (d?.h2h?.summary || o?.h2hSummary) parts.push(`H2H: ${d?.h2h?.summary || o.h2hSummary}`)
  if (newsCtx?.homeFormStr) parts.push(`Recent Home Form: ${newsCtx.homeFormStr}`)
  if (newsCtx?.awayFormStr) parts.push(`Recent Away Form: ${newsCtx.awayFormStr}`)
  if (newsCtx?.injuries?.length) parts.push(`Injury: ${newsCtx.injuries[0]}`)
  if (newsCtx?.bullets?.length) parts.push(`News: ${newsCtx.bullets[0]}`)
  if (o?.trapWarning) parts.push(`Risk Alert: ${o.trapWarning}`)

  return `ID:${pick.id} | ${sportLabel} (${pick.league || 'League'}) | ${pick.homeTeam} vs ${pick.awayTeam} | Pick: ${pick.market} @${odds.toFixed(2)} | Rating: ${probText} (Implied ${impliedPct}%) | RiskFlag: ${risky ? 'RISKY' : 'SOLID'} | Evidence: ${parts.join(' ; ') || 'none'} | Note: ${pick.modelRationale || ''}`
}

function collectAllowedNums(pick, stats) {
  const o = pick.optaStats || stats?.optaDetails || null
  const d = o?.matchDossier || null
  const h = d?.h2h || o?.h2h || null
  return [
    Number(pick.odds),
    pick.probability,
    pick.rawModelProbability,
    o?.optaProb,
    o?.homeRank,
    o?.awayRank,
    o?.homeXgPerGame,
    o?.awayXgPerGame,
    o?.homeXgaPerGame,
    o?.awayXgaPerGame,
    o?.projectedTotalXg,
    o?.projectedCorners,
    d?.homeHomeGfPerGame,
    d?.homeHomeGaPerGame,
    d?.awayAwayGfPerGame,
    d?.awayAwayGaPerGame,
    h?.sampleSize,
    h?.last5HomeWins,
    h?.last5Draws,
    h?.last5AwayWins,
    h?.homeUnbeatenLast5,
    h?.awayUnbeatenLast5,
    h?.avgGoals,
    stats?.home?.avgGoalsScored,
    stats?.away?.avgGoalsScored,
    stats?.away?.avgGoalsConceded,
    stats?.expectedGoals,
  ].filter((v) => typeof v === 'number' && Number.isFinite(v))
}

export async function handleBatchRationales(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { picks = [] } = req.body || {}
  if (!Array.isArray(picks) || picks.length === 0) {
    return res.status(200).json({ success: true, rationales: {} })
  }

  const [enrichedList, newsMap] = await Promise.all([
    Promise.all(
      picks.map(async (p) => {
        if (p.optaStats || (p.sport && p.sport !== 'football')) return { pick: p, stats: null }
        try {
          const stats = await getLiveMatchStats(p.homeTeam, p.awayTeam, p.league)
          return { pick: p, stats }
        } catch {
          return { pick: p, stats: null }
        }
      })
    ),
    batchAnalyzeWithOFIAndScraper(picks.filter((p) => !p.sport || p.sport === 'football'), { maxFixtures: 8, timeoutMs: 2600 }).catch(() => new Map()),
  ])

  const statsContexts = enrichedList
    .map(({ pick, stats }) => {
      const newsCtx = newsMap.get(pick.eventId) || newsMap.get(`${pick.homeTeam} vs ${pick.awayTeam}`) || null
      return buildContextLine(pick, stats, newsCtx)
    })
    .join('\n')

  const systemInstruction = `You write concise human pundit reasons for already-selected sports picks.
RULES:
1. Write EXACTLY one complete sentence strictly under 20 words, specific to that selection.
2. Use ONLY verified facts in Evidence. If Evidence is "none", return "".
3. Never use robotic headers ("Matchup Profile", "Goal Expectancy", "Unbeaten Cushion", etc.).
4. Never mention "Opta", "FotMob", "N/A", or promise wins.
5. Never say a draw covers/wins unless the selection wins on a draw (DNB only refunds stake).
6. Never alter picks or invent numbers.
7. Return ONLY a JSON object mapping each leg ID to its explanation string.`

  const geminiJson = await callGemini({
    prompt: `Write one sharp pundit sentence (<20 words) per pick from verified facts:\n${statsContexts}\n\nReturn JSON:`,
    systemInstruction,
    json: true,
    temperature: 0.25,
    maxOutputTokens: 2000,
    timeoutMs: 8500,
  })

  if (geminiJson && typeof geminiJson === 'object') {
    const cleanOut = {}
    for (const { pick, stats } of enrichedList) {
      const allowedNums = collectAllowedNums(pick, stats)
      const cleaned = sanitizePickExplanation(geminiJson[pick.id], pick, allowedNums)
      if (cleaned) {
        cleanOut[pick.id] = cleaned
      } else {
        cleanOut[pick.id] = sanitizePickExplanation(pick.modelRationale || '', pick)
      }
    }
    if (Object.values(cleanOut).some(Boolean)) {
      return res.status(200).json({ success: true, rationales: cleanOut, source: 'ofi_plus_translator' })
    }
  }

  const rationales = {}
  for (const { pick, stats } of enrichedList) {
    const existing = sanitizePickExplanation(pick.modelRationale || '', pick)
    if (existing) {
      rationales[pick.id] = existing
      continue
    }
    if (stats?.hasRealData && stats.expectedGoals != null) {
      const candidate = `${stats.home.team} (${stats.home.avgGoalsScored} GF) and ${stats.away.team} (${stats.away.avgGoalsScored} GF) project ${stats.expectedGoals} goals.`
      rationales[pick.id] = sanitizePickExplanation(candidate, pick)
    } else {
      rationales[pick.id] = ''
    }
  }

  return res.status(200).json({ success: true, rationales, source: 'ofi_deterministic' })
}

// ── 2. Fixture Analysis ────────────────────────────────────────────────────────

function marketFamilyMatch(marketName = '', selection = '', allowed = ['ALL'], marketId = null) {
  if (marketId !== null && marketId !== undefined && !isAllowedSportyMarketId(marketId)) return false
  const text = `${marketName} ${selection}`.toLowerCase()
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.includes('ALL')) return true
  return allowed.some((f) => {
    const k = String(f || '').toLowerCase()
    if (k === 'match_result') return /1x2/.test(text) && !/1h|1st half|first half|1up|2up/.test(text)
    if (k === 'double_chance') return /double chance|1x|x2|12/.test(text)
    if (k === 'goals') return /over|under/.test(text) && !/corner|1h|1st half/.test(text)
    if (k === 'corners') return /corner/.test(text)
    if (k === 'halves') return /1st half|first half|2nd half|second half|1h|2h/.test(text)
    if (k === 'early_payout') return /1up|2up/.test(text)
    if (k === 'btts') return /btts|gg|ng|both teams/.test(text)
    if (k === 'dnb') return /draw no bet|\bdnb\b/.test(text)
    if (k === 'handicap') return /handicap|\bhcp\b/.test(text)
    if (k === 'combos') return /\bor\b|&|clean sheet/.test(text)
    return false
  })
}

export async function handleFixtureAnalysis(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const { fixture = {}, allowedMarketFamilies = ['ALL'], availableMarkets = [], stats = {} } = req.body || {}
    const homeTeam = fixture.homeTeam || fixture.home || ''
    const awayTeam = fixture.awayTeam || fixture.away || ''
    const league = fixture.league || fixture.leagueName || 'Football'

    const explicitSport = String(fixture.sport || '').toLowerCase().trim()
    const mktMetaText = `${league} ${availableMarkets.map((m) => `${m.marketName || ''} ${m.market || ''} ${m.selection || ''}`).join(' ')}`.toLowerCase()
    const hasNonFootballMktId = availableMarkets.some((m) => ['219', '223', '225', '227', '228', '406'].includes(String(m.marketId || '')))
    const isBasketball = explicitSport === 'basketball' || hasNonFootballMktId && availableMarkets.some((m) => ['219', '223', '225', '227', '228'].includes(String(m.marketId || ''))) || /\b(nba|ncaab|euroleague|wnba|basketball|points\s*\(incl\.?\s*ot\))\b/.test(mktMetaText)
    const isIceHockey = explicitSport === 'ice_hockey' || availableMarkets.some((m) => String(m.marketId || '') === '406') || /\b(nhl|khl|ahl|ohl|whl|iihf|ice\s+hockey|incl\.?\s*ot\s*&\s*so)\b/.test(mktMetaText)

    if (isBasketball || isIceHockey) {
      const sportLabel = isBasketball ? 'Basketball' : 'Ice Hockey'
      const msCandidates = []
      for (const m of availableMarkets) {
        const odds = Number(m.odds || m.decimalOdds) || 0
        if (odds < 1.08 || odds > 3.80) continue
        const mName = m.marketName || m.market || ''
        const sel = m.selection || m.outcome || mName
        const rawProb = Number(m.probability)
        const marketProb = Number.isFinite(rawProb) && rawProb > 0 && rawProb < 1
          ? rawProb
          : Math.min(0.95, Math.max(0.05, (1 / odds) * 0.96))
        if (marketProb < 0.35) continue
        const sweetBonus = odds >= 1.22 && odds <= 2.20 ? 0.12 : odds >= 1.12 && odds < 1.22 ? 0.05 : 0.02
        const logEff = marketProb > 0.01 && marketProb < 0.99 && odds > 1.02 ? Math.log(marketProb) / Math.log(odds) : -1.2
        const score = marketProb * 0.8 + sweetBonus + Math.max(-0.2, (logEff + 1.15) * 0.15)
        msCandidates.push({
          marketName: mName,
          selection: sel,
          odds,
          prob: Number(marketProb.toFixed(4)),
          score,
        })
      }
      msCandidates.sort((a, b) => b.score - a.score)
      const bestMs = msCandidates[0]
      if (!bestMs) {
        return res.status(200).json({
          success: true,
          source: 'market_based_multisport',
          analysis: {
            fixtureId: String(fixture.id || fixture.eventId || ''),
            fixture: `${homeTeam} vs ${awayTeam}`,
            status: 'NO_QUALIFYING_SELECTION',
            allowedMarketFamilies,
            chosenMarket: null,
            alternativesConsidered: [],
            evidence: [`No open ${sportLabel} lines fell in the supported odds range (1.08–3.80).`],
            riskFlags: [`No ${sportLabel} lines met minimum market implied floor (35%).`],
            dataAgeMinutes: 1,
            reason: `No usable ${sportLabel} markets supplied.`,
          },
        })
      }
      return res.status(200).json({
        success: true,
        source: 'market_based_multisport',
        analysis: {
          fixtureId: String(fixture.id || fixture.eventId || ''),
          fixture: `${homeTeam} vs ${awayTeam}`,
          status: 'QUALIFIED',
          allowedMarketFamilies,
          chosenMarket: {
            canonicalMarket: bestMs.selection,
            sportyBetMarketName: bestMs.marketName,
            selection: bestMs.selection,
            decimalOdds: bestMs.odds,
            marketFamily: allowedMarketFamilies[0] || 'ALL',
            modelProbability: bestMs.prob,
            marketProbability: bestMs.prob,
            probabilitySource: 'market-based',
            ratingLabel: 'market-based',
            confidence: bestMs.prob >= 0.68 ? 'HIGH' : bestMs.prob >= 0.50 ? 'MODERATE' : 'LOW',
          },
          alternativesConsidered: msCandidates.slice(1, 3).map((c) => ({
            market: c.marketName,
            selection: c.selection,
            reasonNotChosen: `Lower implied efficiency (${Math.round(c.prob * 100)}% @${c.odds.toFixed(2)}).`,
          })),
          evidence: [
            `${sportLabel} market-based line priced around ${Math.round(bestMs.prob * 100)}% fair implied probability @${bestMs.odds.toFixed(2)} (no football ML model applied).`,
          ],
          riskFlags: bestMs.odds >= 2.35 ? ['Higher variance line — keep stakes disciplined.'] : [],
          dataAgeMinutes: 1,
          reason: `${sportLabel} market-based pick: ${bestMs.selection} @${bestMs.odds.toFixed(2)} (~${Math.round(bestMs.prob * 100)}% implied).`,
        },
      })
    }

    const unifiedIntel = await analyzeWithOFIAndScraper(homeTeam, awayTeam, league, { timeoutMs: 3000, stats })
    const ofi = unifiedIntel.ofi
    const newsCtx = unifiedIntel

    const candidates = []
    for (const m of availableMarkets) {
      const odds = Number(m.odds || m.decimalOdds) || 0
      if (odds <= 1.05 || odds > 3.5) continue
      const mName = m.marketName || m.market || ''
      const sel = m.selection || m.outcome || ''
      if (!marketFamilyMatch(mName, sel, allowedMarketFamilies, m.marketId)) continue

      const text = `${mName} ${sel}`.toLowerCase()
      const implied = 1 / odds
      let ofiProb = Number(m.probability) || implied * 0.945

      if (ofi?.probs) {
        if (/1x2|straight win/.test(text)) {
          if (text.includes(homeTeam.toLowerCase()) || /\bhome\b|\b1\b/.test(sel.toLowerCase())) ofiProb = ofi.probs.homeWin
          else if (text.includes(awayTeam.toLowerCase()) || /\baway\b|\b2\b/.test(sel.toLowerCase())) ofiProb = ofi.probs.awayWin
          else if (/draw|x/.test(sel.toLowerCase())) ofiProb = ofi.probs.draw
        } else if (/1x|home or draw/.test(text)) {
          ofiProb = ofi.probs.dc1X
        } else if (/x2|draw or away/.test(text)) {
          ofiProb = ofi.probs.dcX2
        } else if (/over 1\.5/.test(text) && !/corner|card/.test(text)) {
          ofiProb = ofi.probs.over15 ?? ofiProb
        } else if (/over 2\.5/.test(text) && !/corner|card/.test(text)) {
          ofiProb = ofi.probs.over25 ?? ofiProb
        } else if (/over 0\.5/.test(text) && !/corner|card/.test(text)) {
          ofiProb = ofi.probs.over05 ?? ofiProb
        } else if (/btts|both teams|gg/.test(text) && !/no/.test(text)) {
          ofiProb = ofi.probs.bttsYes ?? ofiProb
        }
      }

      const blended = Math.max(0.10, Math.min(0.95, 0.55 * implied * 0.945 + 0.45 * ofiProb))
      const edge = blended - implied * 0.945
      candidates.push({
        marketName: mName,
        selection: sel,
        odds,
        prob: Number(blended.toFixed(4)),
        edge: Number(edge.toFixed(4)),
        score: blended + Math.max(-0.04, edge * 1.4),
      })
    }

    candidates.sort((a, b) => b.score - a.score)
    const best = candidates[0]

    if (!best || best.prob < 0.54 || best.edge < -0.045) {
      return res.status(200).json({
        success: true,
        source: 'ofi_engine',
        analysis: {
          fixtureId: String(fixture.id || fixture.eventId || ''),
          fixture: `${homeTeam} vs ${awayTeam}`,
          status: 'NO_QUALIFYING_SELECTION',
          allowedMarketFamilies,
          chosenMarket: null,
          alternativesConsidered: candidates.slice(0, 2).map((c) => ({
            market: c.marketName,
            selection: c.selection,
            reasonNotChosen: `OFI probability (${Math.round(c.prob * 100)}%) below strict qualification floor.`,
          })),
          evidence: [
            ofi ? `OFI Expected Goals: ${ofi.expectedHomeGoals}–${ofi.expectedAwayGoals}` : 'OFI Baseline Evaluation',
            ...(newsCtx?.bullets || []),
          ],
          riskFlags: ['No market clears minimum OFI probability floor'],
          dataAgeMinutes: 1,
          reason: 'No available market clears OFI probability floors cleanly.',
        },
      })
    }

    const structuredOFI = {
      fixtureId: String(fixture.id || fixture.eventId || ''),
      fixture: `${homeTeam} vs ${awayTeam}`,
      status: 'QUALIFIED',
      allowedMarketFamilies,
      chosenMarket: {
        canonicalMarket: best.selection,
        sportyBetMarketName: best.marketName,
        selection: best.selection,
        decimalOdds: best.odds,
        marketFamily: allowedMarketFamilies[0] || 'ALL',
        modelProbability: best.prob,
        confidence: best.prob >= 0.72 ? 'HIGH' : best.prob >= 0.58 ? 'MODERATE' : 'LOW',
      },
      alternativesConsidered: candidates.slice(1, 3).map((c) => ({
        market: c.marketName,
        selection: c.selection,
        reasonNotChosen: `Lower OFI probability/value (${Math.round(c.prob * 100)}% vs ${Math.round(best.prob * 100)}%).`,
      })),
      evidence: [
        ofi ? `OFI Elo: ${homeTeam} ${ofi.homeElo} vs ${awayTeam} ${ofi.awayElo} · xG ${ofi.expectedHomeGoals}–${ofi.expectedAwayGoals}` : `Probability ${Math.round(best.prob * 100)}% @${best.odds.toFixed(2)}`,
        ...(newsCtx?.bullets || []),
      ],
      riskFlags: newsCtx?.injuries?.length ? [`News watch: ${newsCtx.injuries[0]}`] : [],
      dataAgeMinutes: 1,
      reason: `OFI estimates ${Math.round(best.prob * 100)}% for ${best.selection} @${best.odds.toFixed(2)} (model−book diff ${best.edge >= 0 ? '+' : ''}${(best.edge * 100).toFixed(1)}%).${newsCtx?.bullets?.[0] ? ` Context: ${newsCtx.bullets[0]}` : ''}`,
    }

    const translated = await callGemini({
      prompt: `Translate this OFI ML JSON into a crisp 2-sentence punter explanation referencing ONLY numbers and facts inside it (never mention Opta or FotMob):\n${JSON.stringify({ fixture: structuredOFI.fixture, chosenMarket: structuredOFI.chosenMarket, evidence: structuredOFI.evidence, riskFlags: structuredOFI.riskFlags })}\nReturn JSON: {"reason": "..."}`,
      json: true,
      temperature: 0.2,
      maxOutputTokens: 320,
      timeoutMs: 4500,
    })

    if (translated?.reason && typeof translated.reason === 'string' && !/opta|fotmob/i.test(translated.reason)) {
      structuredOFI.reason = translated.reason.trim()
    }

    return res.status(200).json({ success: true, analysis: structuredOFI, source: 'ofi_ml' })
  } catch (err) {
    console.error('Error in fixture analysis:', err)
    return res.status(500).json({ error: err.message || 'OFI fixture analysis error' })
  }
}

// ── 3. Match Intelligence ──────────────────────────────────────────────────────

export async function handleMatchIntelligence(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const {
    homeTeam = '',
    awayTeam = '',
    league = '',
    market = '',
    odds = 1.5,
  } = req.body || {}

  const [realStats, ofiPred, newsCtx, webScrape] = await Promise.all([
    getLiveMatchStats(homeTeam, awayTeam, league),
    Promise.resolve(predictFixtureWithOFI(homeTeam, awayTeam, league)),
    researchFixtureContext(homeTeam, awayTeam, league, { timeoutMs: 3800 }),
    scrapePreMatchStatsFromWeb(homeTeam, awayTeam, league, { timeoutMs: 3200, allowFirecrawl: false }),
  ])

  const numOdds = parseFloat(odds) || 1.5

  const hasAnyStats = Boolean((realStats && realStats.hasRealData) || ofiPred || webScrape?.hasScrapedData)
  if (!hasAnyStats) {
    return res.status(200).json({
      success: true,
      hasRealData: false,
      message: realStats?.message || `Live team stats are currently unavailable for ${homeTeam} vs ${awayTeam}.`,
      intelligence: null,
    })
  }

  const homeTeamName = realStats?.home?.team || homeTeam
  const awayTeamName = realStats?.away?.team || awayTeam
  const hRankText = realStats?.home?.rank ? `Rank #${realStats.home.rank}, ` : ''
  const aRankText = realStats?.away?.rank ? `Rank #${realStats.away.rank}, ` : ''
  const expGoals = realStats?.expectedGoals ?? ofiPred?.expectedTotalGoals ?? 2.45
  const hFormArr = realStats?.home?.form || []
  const aFormArr = realStats?.away?.form || []

  const hEloStr = ofiPred ? ` · OFI Elo ${Math.round(ofiPred.homeElo)}` : ''
  const aEloStr = ofiPred ? ` · OFI Elo ${Math.round(ofiPred.awayElo)}` : ''
  const mergedNews = [
    ...(newsCtx?.bullets || []),
    ...(webScrape?.injuries || []),
    ...(webScrape?.bullets || []),
  ].filter((v, i, arr) => v && arr.indexOf(v) === i).slice(0, 5)
  const newsLine = mergedNews.length ? ` Live Web & Injuries: ${mergedNews.slice(0, 2).join(' | ')}` : ''

  const isStraightWin = /1x2|win|straight/i.test(market)
  const bestAlt = isStraightWin && numOdds > 1.70
    ? (ofiPred?.probs?.dc1X >= ofiPred?.probs?.dcX2 ? 'Double Chance (1X)' : 'Double Chance (X2)')
    : 'Over 1.5 Goals'

  const baseIntelligence = {
    homeForm: hFormArr,
    awayForm: aFormArr,
    homeFormSummary: realStats?.hasRealData
      ? `${homeTeamName} (${hRankText}${realStats.home.points ? `${realStats.home.points} pts` : ''}${hEloStr}) averages ${realStats.home.avgGoalsScored} GF and ${realStats.home.avgGoalsConceded} GA per match.`
      : `${homeTeamName}${hEloStr} projects ${ofiPred?.expectedHomeGoals ?? 1.3} expected goals in this matchup.`,
    awayFormSummary: realStats?.hasRealData
      ? `${awayTeamName} (${aRankText}${realStats.away.points ? `${realStats.away.points} pts` : ''}${aEloStr}) averages ${realStats.away.avgGoalsScored} GF and ${realStats.away.avgGoalsConceded} GA per match.`
      : `${awayTeamName}${aEloStr} projects ${ofiPred?.expectedAwayGoals ?? 1.1} expected goals in this matchup.`,
    h2hSummary: realStats?.hasRealData
      ? `${homeTeamName} holds a ${realStats.home.goalDiff >= realStats.away.goalDiff ? '+' : ''}${realStats.home.goalDiff - realStats.away.goalDiff} goal-difference edge vs ${awayTeamName}.${newsLine}`
      : `OFI Elo gap: ${Math.round((ofiPred?.homeElo ?? 1500) - (ofiPred?.awayElo ?? 1500))} pts.${newsLine}`,
    expectedGoals: expGoals,
    cornersPerGame: realStats?.cornersPerGame ?? ofiPred?.projectedCorners ?? 9.5,
    bttsRate: realStats?.bttsRate ?? `${Math.round((ofiPred?.probs?.bttsYes ?? 0.5) * 100)}%`,
    cleanSheetRate: realStats?.cleanSheetRate ?? '32%',
    cardsPerGame: realStats?.cardsPerGame ?? ofiPred?.projectedCards ?? 4.0,
    tacticalDynamic: newsCtx?.tacticalUpdates?.[0] || `${expGoals >= 2.65 ? 'Open attacking tempo' : 'Controlled tactical contest'} in ${league || 'this fixture'}.`,
    aiEvidenceRationale: `${homeTeamName}${hEloStr} vs ${awayTeamName}${aEloStr}: OFI projects ${expGoals} match goals.${newsLine}`,
    bestAlternativeMarket: bestAlt,
    alternativeRationale: `${bestAlt} aligns cleanly with OFI probability calibration and lower match variance.`,
    liveNews: mergedNews,
    ofiVersion: ofiPred?.version || 'ofi-v1',
  }

  const translated = await callGemini({
    prompt: `Polish these OFI football intelligence strings cleanly into crisp natural English referencing ONLY the supplied stats and live news (never mention Opta or FotMob):\n${JSON.stringify({
      homeFormSummary: baseIntelligence.homeFormSummary,
      awayFormSummary: baseIntelligence.awayFormSummary,
      h2hSummary: baseIntelligence.h2hSummary,
      tacticalDynamic: baseIntelligence.tacticalDynamic,
      aiEvidenceRationale: baseIntelligence.aiEvidenceRationale,
      alternativeRationale: baseIntelligence.alternativeRationale,
    })}\nReturn ONLY valid JSON with those exact 6 keys.`,
    json: true,
    temperature: 0.2,
    maxOutputTokens: 1100,
    timeoutMs: 6500,
  })

  if (translated && typeof translated === 'object') {
    for (const key of [
      'homeFormSummary',
      'awayFormSummary',
      'h2hSummary',
      'tacticalDynamic',
      'aiEvidenceRationale',
      'alternativeRationale',
    ]) {
      const val = translated[key]
      if (typeof val === 'string' && val.trim().length > 10 && !/opta|fotmob/i.test(val)) {
        baseIntelligence[key] = val.trim()
      }
    }
  }

  return res.status(200).json({
    success: true,
    hasRealData: true,
    intelligence: baseIntelligence,
    source: realStats?.hasRealData ? realStats.source : webScrape?.hasScrapedData ? webScrape.source : 'ofi_ml',
  })
}

// ── 4. Event Markets (Football, Basketball, Ice Hockey) ───────────────────────

const MULTI_SPORT_ALLOWED_MARKET_IDS = new Set([
  '1', '10', '11', '18', '19', '20',
  '69', '70', '219', '223', '225', '227', '228', '406',
])

function extract1x2FromMarkets(markets = []) {
  const m1 = markets.find((m) => String(m.id) === '1' || String(m.id) === '219' || String(m.id) === '406')
  if (!m1 || !Array.isArray(m1.outcomes)) return {}
  let homeOdds = null
  let drawOdds = null
  let awayOdds = null
  for (const o of m1.outcomes) {
    const d = (o.desc || '').toLowerCase()
    const id = String(o.id)
    const val = parseFloat(o.odds)
    if (!val || isNaN(val)) continue
    if (id === '1' || id === '4' || d === 'home' || d === '1') homeOdds = val
    else if (id === '2' && String(m1.id) === '1') drawOdds = val
    else if (d === 'draw' || d === 'x') drawOdds = val
    else if (id === '2' || id === '3' || id === '5' || d === 'away') awayOdds = val
  }
  return { homeOdds, drawOdds, awayOdds }
}

export async function handleEventMarkets(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { eventId = '', homeTeam = '', awayTeam = '', league = '', bookmaker = 'sportybet' } = req.query || {}
  if (!eventId) {
    return res.status(400).json({ success: false, error: 'Missing eventId' })
  }

  try {
    const hdrs = {
      'Accept': 'application/json, text/plain, */*',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    }
    const hostOrigins = /^football/i.test(String(bookmaker || ''))
      ? ['https://www.football.com', 'https://www.sportybet.com']
      : ['https://www.sportybet.com', 'https://www.football.com']

    const fetchEventJson = async (origin, regionCode = 'ng') => {
      try {
        const evResp = await fetch(
          `${origin}/api/${regionCode}/factsCenter/event?eventId=${encodeURIComponent(String(eventId))}&productId=3`,
          {
            headers: {
              ...hdrs,
              Origin: origin,
              Referer: `${origin}/${regionCode}/`,
            },
            signal: AbortSignal.timeout(8000),
          }
        )
        const text = await evResp.text()
        if (!text || !text.trim().startsWith('{')) return null
        const parsed = JSON.parse(text)
        return parsed?.data ? parsed : null
      } catch {
        return null
      }
    }

    let evJson = null
    for (const origin of hostOrigins) {
      for (const region of ['ng', 'ke', 'gh', 'tz']) {
        evJson = await fetchEventJson(origin, region)
        if (evJson?.data) break
        await new Promise((r) => setTimeout(r, 140))
      }
      if (evJson?.data) break
    }

    const evData = evJson?.data
    if (!evData) {
      return res.status(200).json({
        success: false,
        hasOptaData: false,
        message: 'Fixture markets could not be loaded from SportyBet or Football.com (the match may have already started or ended).',
        picks: [],
        markets: [],
      })
    }

    const sportId = String(evData.sport?.id || 'sr:sport:1')
    const sportName = String(evData.sport?.name || 'Football')
    const isFootball = sportId === 'sr:sport:1' || sportName.toLowerCase().includes('football')
    const normalizedSport = sportId === 'sr:sport:2'
      ? 'basketball'
      : sportId === 'sr:sport:4'
        ? 'ice_hockey'
        : isFootball
          ? 'football'
          : sportName.toLowerCase()

    const hTeam = String(homeTeam || evData.homeTeamName || 'Home')
    const aTeam = String(awayTeam || evData.awayTeamName || 'Away')
    const lgName = String(league || evData.sport?.category?.tournament?.name || sportName)
    const matchContext = extract1x2FromMarkets(evData.markets || [])

    let opta = null
    if (isFootball) {
      const lookupWithBudget = async () => {
        const [fmMatches, espnMatches] = await Promise.all([
          getFotMobMatchesWindow(4).catch(() => []),
          getEspnMatchesWindow(4).catch(() => []),
        ])
        return buildFixtureOptaProfile(
          { homeTeam: hTeam, awayTeam: aTeam, leagueName: lgName },
          fmMatches,
          false,
          espnMatches
        ).catch(() => null)
      }
      opta = await Promise.race([
        lookupWithBudget(),
        new Promise((resolve) => setTimeout(() => resolve(null), 4500)),
      ])
      if (!opta) {
        opta = buildMarketDerivedFootballProfile({ homeTeam: hTeam, awayTeam: aTeam, leagueName: lgName, eventObj: evData })
      }
    }

    const parsedMarkets = []

    for (const m of (evData.markets || [])) {
      if (m.status != null && m.status !== 0) continue
      const mId = String(m.id)
      const mDesc = m.desc || ''
      const specifier = m.specifier || ''
      if (isFootball) {
        if (!isAllowedSportyMarketId(mId)) continue
        if (isExcludedTriviaMarket(mDesc)) continue
      } else {
        if (!MULTI_SPORT_ALLOWED_MARKET_IDS.has(mId)) continue
      }

      const activeOutcomes = (m.outcomes || []).filter((o) => (o.isActive == null || o.isActive === 1) && parseFloat(o.odds) > 1)
      const invSum = activeOutcomes.reduce((acc, o) => acc + 1 / parseFloat(o.odds), 0)
      const isDC = mId === '10'

      for (const o of activeOutcomes) {
        const odds = parseFloat(o.odds)
        if (!odds || isNaN(odds) || odds < 1.08 || odds > 4.50) continue
        const oDesc = (o.desc || '').trim()

        if (isFootball) {
          if (opta) {
            const scored = scoreSportyOutcomeWithOpta(
              mId,
              mDesc,
              specifier,
              String(o.id),
              oDesc,
              odds,
              opta,
              hTeam,
              aTeam,
              lgName,
              { minOdds: 1.08, maxOdds: 4.50, requirePositiveOpta: false, matchContext }
            )
            if (scored) {
              parsedMarkets.push({
                id: `ev-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
                eventId: String(eventId),
                matchLabel: `${hTeam} vs ${aTeam}`,
                homeTeam: hTeam,
                awayTeam: aTeam,
                league: lgName,
                country: '',
                sport: 'football',
                kickoff: 'Upcoming',
                estimateStartTime: evData.estimateStartTime || null,
                ...scored,
              })
            }
          } else {
            const implied = Number(((1 / odds) * 0.945).toFixed(3))
            parsedMarkets.push({
              id: `ev-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
              eventId: String(eventId),
              matchLabel: `${hTeam} vs ${aTeam}`,
              homeTeam: hTeam,
              awayTeam: aTeam,
              league: lgName,
              country: '',
              sport: 'football',
              kickoff: 'Upcoming',
              estimateStartTime: evData.estimateStartTime || null,
              market: `${mDesc}: ${oDesc}`,
              marketName: mDesc,
              marketFamily: getSportyMarketFamily(mId, mDesc),
              marketId: mId,
              outcomeId: String(o.id),
              specifier,
              odds: Number(odds.toFixed(2)),
              probability: implied,
              rawModelProbability: null,
              marketProbability: implied,
              probabilitySource: 'market-based',
              ratingLabel: 'market-based',
              ev: null,
              confidenceScore: Math.round(implied * 100),
              confidenceTier: implied >= 0.72 ? 1 : implied >= 0.56 ? 2 : 3,
              modelType: 'value_play',
              badgeLabel: 'Market-based',
              modelRationale: '',
            })
          }
        } else {
          const rawFair = invSum > 0 ? (1 / odds) / invSum : (1 / odds) * 0.945
          const fairProb = Number(Math.min(0.95, isDC ? rawFair * 2 : rawFair).toFixed(4))
          const fam =
            mId === '219' || mId === '406' || mId === '1'
              ? 'match_result'
              : mId === '10'
                ? 'double_chance'
                : mId === '223'
                  ? 'handicap'
                  : mId === '19' || mId === '20' || mId === '69' || mId === '70' || mId === '227' || mId === '228'
                    ? 'team_goals'
                    : 'goals'
          parsedMarkets.push({
            id: `ev-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
            eventId: String(eventId),
            matchLabel: `${hTeam} vs ${aTeam}`,
            homeTeam: hTeam,
            awayTeam: aTeam,
            league: lgName,
            country: '',
            sport: normalizedSport,
            kickoff: 'Upcoming',
            estimateStartTime: evData.estimateStartTime || null,
            market: `${mDesc}: ${oDesc}`,
            marketName: mDesc,
            marketFamily: fam,
            marketId: mId,
            outcomeId: String(o.id),
            specifier,
            odds: Number(odds.toFixed(2)),
            probability: fairProb,
            rawModelProbability: null,
            marketProbability: fairProb,
            probabilitySource: 'market-based',
            ratingLabel: 'market-based',
            isValue: false,
            ev: null,
            confidenceScore: Math.round(fairProb * 100),
            confidenceTier: fairProb >= 0.72 ? 1 : fairProb >= 0.56 ? 2 : 3,
            modelType: fairProb >= 0.72 ? 'banker' : 'value_play',
            badgeLabel: `${sportName} · Market-based`,
            modelRationale: '',
          })
        }
      }
    }

    parsedMarkets.sort((a, b) => {
      const eA = (a.optaStats?.optaProb || a.probability || 0) * 0.75 + (a.optaStats?.edge || a.ev || 0) * 0.25
      const eB = (b.optaStats?.optaProb || b.probability || 0) * 0.75 + (b.optaStats?.edge || b.ev || 0) * 0.25
      return eB - eA
    })

    const hasVerifiedStats = isFootball ? Boolean(opta) : true

    return res.status(200).json({
      success: true,
      hasOptaData: hasVerifiedStats,
      message: hasVerifiedStats
        ? null
        : `Team statistical history wasn't found for ${hTeam} vs ${aTeam}. Live SportyBet markets are listed below by bookmaker price.`,
      optaStats: opta || null,
      count: parsedMarkets.length,
      picks: parsedMarkets,
      markets: parsedMarkets,
      rawOptions: hasVerifiedStats ? [] : parsedMarkets.slice(0, 60),
    })
  } catch (err) {
    console.error('Error in /api/event-markets:', err)
    return res.status(500).json({ success: false, hasOptaData: false, error: err.message, picks: [], markets: [] })
  }
}

// ── 5. Bet Slip Screenshot Identification (Web Slip Editor & API) ─────────────

export async function handleParseScreenshot(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' })
  }

  let body = req.body || {}
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }

  const imageBase64 = body.imageBase64 || body.image || ''
  const imageMimeType = body.imageMimeType || body.mimeType || 'image/jpeg'
  const caption = String(body.caption || body.message || '').trim()

  if (!imageBase64) {
    return res.status(400).json({ success: false, error: 'Missing imageBase64 payload.' })
  }

  try {
    const { default: chatHandler } = await import('../chat.js')
    let chatData = null
    let statusCode = 200
    await chatHandler(
      {
        method: 'POST',
        headers: req.headers || {},
        body: {
          message: caption || 'Audit this bet slip screenshot',
          imageBase64,
          imageMimeType,
        },
      },
      {
        status(c) { statusCode = c; return this },
        setHeader() {},
        json(d) { chatData = d; return this },
      }
    )
    return res.status(statusCode).json(chatData || { success: false, error: 'Screenshot parsing failed.' })
  } catch (err) {
    console.error('Error in /api/intel?action=parse-screenshot:', err)
    return res.status(500).json({ success: false, error: err?.message || 'Screenshot parsing error' })
  }
}

