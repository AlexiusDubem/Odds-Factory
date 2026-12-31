/**
 * Vercel Serverless Function: POST /api/batch-rationales
 * Combines OFI Football Model + Live Stats + Firecrawl News Context, with Gemini strictly
 * acting as a human-readable explanation translator. Pure Football only.
 */

import { getLiveMatchStats } from './_lib/real-sports-stats.js'
import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { batchAnalyzeWithOFIAndScraper } from './_lib/ofi-unified-intel.js'
import { callGemini } from './_lib/gemini-client.js'
import { sanitizePickExplanation } from './_lib/explanation-guard.js'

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
  const ofi = predictFixtureWithOFI(pick.homeTeam, pick.awayTeam, pick.league || '')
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

  return `ID:${pick.id} | Football (${pick.league || 'League'}) | ${pick.homeTeam} vs ${pick.awayTeam} | Pick: ${pick.market} @${odds.toFixed(2)} | Rating: ${probText} (Implied ${impliedPct}%) | RiskFlag: ${risky ? 'RISKY' : 'SOLID'} | Evidence: ${parts.join(' ; ') || 'none'} | Note: ${pick.modelRationale || ''}`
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

export default async function handler(req, res) {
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
        if (p.optaStats) return { pick: p, stats: null }
        try {
          const stats = await getLiveMatchStats(p.homeTeam, p.awayTeam, p.league)
          return { pick: p, stats }
        } catch {
          return { pick: p, stats: null }
        }
      })
    ),
    batchAnalyzeWithOFIAndScraper(picks, { maxFixtures: 8, timeoutMs: 2600 }).catch(() => new Map()),
  ])

  const statsContexts = enrichedList
    .map(({ pick, stats }) => {
      const newsCtx = newsMap.get(pick.eventId) || newsMap.get(`${pick.homeTeam} vs ${pick.awayTeam}`) || null
      return buildContextLine(pick, stats, newsCtx)
    })
    .join('\n')

  const systemInstruction = `You write concise human football-pundit reasons for already-selected picks.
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

  // Deterministic Grounded Fallback (empty string when no verified stats exist — never filler!)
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
