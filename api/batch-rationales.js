/**
 * Vercel Serverless Function: POST /api/batch-rationales
 * Combines OFI Football Model + Live Stats + Firecrawl News Context, with Gemini strictly
 * acting as a human-readable explanation translator. Pure Football only.
 */

import { getLiveMatchStats } from './_lib/real-sports-stats.js'
import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { batchAnalyzeWithOFIAndScraper } from './_lib/ofi-unified-intel.js'
import { callGemini } from './_lib/gemini-client.js'

function isPickRisky(pick, oStats) {
  const odds = Number(pick.odds) || 1.5
  const prob = Number(oStats?.optaProb ?? pick.probability) || 0.6
  const implied = odds > 1 ? 1 / odds : 0.5
  const edge = typeof oStats?.edge === 'number' ? oStats.edge : (prob - implied * 0.945)
  const hasTrap = Boolean(oStats?.trapWarning)
  return hasTrap || edge < -0.04 || prob < 0.50 || (odds >= 2.25 && prob < 0.56)
}

function buildContextLine(pick, stats, newsCtx) {
  const o = pick.optaStats || stats?.optaDetails || null
  const ofi = predictFixtureWithOFI(pick.homeTeam, pick.awayTeam, pick.league || '')
  const odds = Number(pick.odds) || 1.5
  const probPct = Math.round((o?.optaProb ?? pick.probability ?? 0.65) * 100)
  const impliedPct = Math.round((1 / odds) * 100)
  const risky = isPickRisky(pick, o)

  const parts = []
  if (ofi) parts.push(`OFI Elo ${pick.homeTeam} ${ofi.homeElo} vs ${pick.awayTeam} ${ofi.awayElo}`)
  if (o?.homeRank || stats?.home?.rank) parts.push(`${pick.homeTeam} Rank #${o?.homeRank || stats?.home?.rank}`)
  if (o?.awayRank || stats?.away?.rank) parts.push(`${pick.awayTeam} Rank #${o?.awayRank || stats?.away?.rank}`)
  if (o?.homeXgPerGame != null && o?.awayXgPerGame != null) {
    parts.push(`${pick.homeTeam} ${o.homeXgPerGame} GF/g & ${o.homeXgaPerGame ?? '—'} GA/g vs ${pick.awayTeam} ${o.awayXgPerGame} GF/g & ${o.awayXgaPerGame ?? '—'} GA/g`)
  }
  if (o?.homeFormStr && o.homeFormStr !== 'N/A') parts.push(`Home L5: ${o.homeFormStr}`)
  if (o?.awayFormStr && o.awayFormStr !== 'N/A') parts.push(`Away L5: ${o.awayFormStr}`)
  if (o?.projectedTotalXg != null) parts.push(`Projected Goals: ${o.projectedTotalXg}`)
  if (o?.projectedCorners != null) parts.push(`Projected Corners: ${o.projectedCorners}`)
  if (o?.h2hSummary) parts.push(`H2H: ${o.h2hSummary}`)
  if (newsCtx?.homeFormStr) parts.push(`Scraped Home Form: ${newsCtx.homeFormStr}`)
  if (newsCtx?.awayFormStr) parts.push(`Scraped Away Form: ${newsCtx.awayFormStr}`)
  if (newsCtx?.injuries?.length) parts.push(`Injury Alert: ${newsCtx.injuries[0]}`)
  if (newsCtx?.bullets?.length) parts.push(`Live News: ${newsCtx.bullets[0]}`)
  if (o?.trapWarning) parts.push(`Risk Alert: ${o.trapWarning}`)

  return `ID:${pick.id} | Football (${pick.league || 'League'}) | ${pick.homeTeam} vs ${pick.awayTeam} | OFI Pick: ${pick.market} @${odds.toFixed(2)} | OFI Prob: ${probPct}% (Book implied ${impliedPct}%) | RiskFlag: ${risky ? 'RISKY' : 'SOLID'} | Evidence: ${parts.join(' ; ') || 'OFI calibrated profile'} | BaseNote: ${pick.modelRationale || ''}`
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

  const systemInstruction = `You are the human-explanation translator for Odds Factory Intelligence (OFI), a trained football ML model.
STRICT RULES:
1. OFI has ALREADY selected every pick and calculated every probability. NEVER alter picks or invent numbers not in Evidence or BaseNote.
2. NEVER mention "Opta" or "FotMob".
3. Explain specifically WHY OFI backed this selection in 1–2 crisp sentences referencing team form, xG/goals, Elo, or live injury/tactical news when present.
4. NEVER output "N/A".
5. If RiskFlag is RISKY, begin with "⚠️ Risky (Consider Swapping): " and state the exact risk.
6. Return ONLY a JSON object mapping each leg ID to its explanation string.`

  const geminiJson = await callGemini({
    prompt: `Translate these OFI model outputs into clear punter explanations:\n${statsContexts}\n\nReturn valid JSON:`,
    systemInstruction,
    json: true,
    temperature: 0.2,
    maxOutputTokens: 2600,
    timeoutMs: 8500,
  })

  if (geminiJson && typeof geminiJson === 'object') {
    const cleanOut = {}
    for (const { pick } of enrichedList) {
      const candidate = geminiJson[pick.id]
      if (typeof candidate === 'string' && candidate.trim().length > 15 && !/opta|fotmob/i.test(candidate) && !/N\/A/.test(candidate)) {
        cleanOut[pick.id] = candidate.trim()
      } else if (pick.modelRationale && !/opta|fotmob/i.test(pick.modelRationale)) {
        cleanOut[pick.id] = pick.modelRationale
      }
    }
    if (Object.keys(cleanOut).length > 0) {
      return res.status(200).json({ success: true, rationales: cleanOut, source: 'ofi_plus_translator' })
    }
  }

  // Deterministic OFI + News Fallback
  const rationales = {}
  for (const { pick, stats } of enrichedList) {
    const risky = isPickRisky(pick, pick.optaStats)
    const newsCtx = newsMap.get(pick.eventId) || newsMap.get(`${pick.homeTeam} vs ${pick.awayTeam}`) || null
    const base = pick.modelRationale && !/opta|fotmob/i.test(pick.modelRationale) && !/N\/A/.test(pick.modelRationale)
      ? pick.modelRationale
      : stats?.hasRealData
      ? `${stats.home.team} (${stats.home.avgGoalsScored} GF/g) vs ${stats.away.team} (${stats.away.avgGoalsScored} GF/g, ${stats.away.avgGoalsConceded} GA/g): ${stats.expectedGoals} projected goals back ${pick.market} @${pick.odds}.`
      : `${pick.homeTeam} vs ${pick.awayTeam}: OFI model rates ${pick.market} @${pick.odds} at ${Math.round((pick.probability || 0.65) * 100)}% probability.`
    const withNews = newsCtx?.bullets?.[0] ? `${base} News: ${newsCtx.bullets[0]}` : base
    rationales[pick.id] = risky && !withNews.startsWith('⚠️') ? `⚠️ Risky (Consider Swapping): ${withNews}` : withNews
  }

  return res.status(200).json({ success: true, rationales, source: 'ofi_deterministic' })
}
