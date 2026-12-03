/**
 * Vercel Serverless Function: POST /api/batch-rationales
 * Combines live scraped football/basketball stats with Google Gemini Pro to produce
 * plain, human-understandable, factual reasoning and clear risk alerts per pick.
 */

import { getLiveMatchStats } from './_lib/real-sports-stats.js'
import { callGemini } from './_lib/gemini-client.js'

function isPickRisky(pick, oStats) {
  const odds = Number(pick.odds) || 1.5
  const prob = Number(oStats?.optaProb ?? pick.probability) || 0.6
  const implied = odds > 1 ? 1 / odds : 0.5
  const edge = typeof oStats?.edge === 'number' ? oStats.edge : (prob - implied * 0.945)
  const hasTrap = Boolean(oStats?.trapWarning)
  return hasTrap || edge < -0.04 || prob < 0.50 || (odds >= 2.25 && prob < 0.56)
}

function buildContextLine(pick, stats) {
  const o = pick.optaStats || stats?.optaDetails || null
  const sport = String(pick.sport || 'football').toLowerCase()
  const odds = Number(pick.odds) || 1.5
  const probPct = Math.round((o?.optaProb ?? pick.probability ?? 0.65) * 100)
  const impliedPct = Math.round((1 / odds) * 100)
  const risky = isPickRisky(pick, o)

  if (sport === 'basketball') {
    const hRank = o?.homeRank ? `#${o.homeRank}` : ''
    const aRank = o?.awayRank ? `#${o.awayRank}` : ''
    const totalPts = o?.projectedTotalXg != null ? ` | Projected Total: ${o.projectedTotalXg} pts` : ''
    return `ID:${pick.id} | Basketball (${pick.league || 'League'}) | ${pick.homeTeam} ${hRank} vs ${pick.awayTeam} ${aRank} | Selection: ${pick.market} @${odds.toFixed(2)} | Win Chance: ${probPct}% (Market implied ${impliedPct}%) | RiskFlag: ${risky ? 'RISKY' : 'SOLID'}${totalPts} | BaseNote: ${pick.modelRationale || ''}`
  }

  const parts = []
  if (o?.homeRank || stats?.home?.rank) parts.push(`${pick.homeTeam} Rank #${o?.homeRank || stats?.home?.rank}`)
  if (o?.awayRank || stats?.away?.rank) parts.push(`${pick.awayTeam} Rank #${o?.awayRank || stats?.away?.rank}`)
  if (o?.homeXgPerGame != null && o?.awayXgPerGame != null) {
    parts.push(`${pick.homeTeam} ${o.homeXgPerGame} GF/g & ${o.homeXgaPerGame ?? '—'} GA/g vs ${pick.awayTeam} ${o.awayXgPerGame} GF/g & ${o.awayXgaPerGame ?? '—'} GA/g`)
  }
  if (o?.homeFormStr && o.homeFormStr !== 'N/A') parts.push(`Home Last 5: ${o.homeFormStr}${o.homeFormDetail ? ` (${o.homeFormDetail})` : ''}`)
  if (o?.awayFormStr && o.awayFormStr !== 'N/A') parts.push(`Away Last 5: ${o.awayFormStr}${o.awayFormDetail ? ` (${o.awayFormDetail})` : ''}`)
  if (o?.projectedTotalXg != null) parts.push(`Projected Match Goals: ${o.projectedTotalXg}`)
  if (o?.hasRealCornerStats && o?.projectedCorners != null) parts.push(`Real Corners Avg: ${o.homeCornersPerGame} vs ${o.awayCornersPerGame} (~${o.projectedCorners})`)
  if (o?.hasRealSotStats && o?.homeSotPerGame != null) parts.push(`Real SoT/g: ${o.homeSotPerGame} vs ${o.awaySotPerGame}`)
  if (o?.h2hSummary) parts.push(`H2H: ${o.h2hSummary}`)
  if (o?.optaInsights?.length) parts.push(`Fact: ${o.optaInsights[0]}`)
  if (o?.trapWarning) parts.push(`Trap: ${o.trapWarning}`)

  return `ID:${pick.id} | Football (${pick.league || 'League'}) | ${pick.homeTeam} vs ${pick.awayTeam} | Selection: ${pick.market} @${odds.toFixed(2)} | Win Chance: ${probPct}% (Bookie implied ${impliedPct}%) | RiskFlag: ${risky ? 'RISKY' : 'SOLID'} | ScrapedStats: ${parts.join(' ; ') || 'SportyBet multi-market consensus'} | BaseNote: ${pick.modelRationale || ''}`
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { picks = [] } = req.body || {}
  if (!Array.isArray(picks) || picks.length === 0) {
    return res.status(200).json({ success: true, rationales: {} })
  }

  // Only hit getLiveMatchStats when a pick lacks pre-attached scraped stats
  const enrichedList = await Promise.all(
    picks.map(async (p) => {
      if (p.optaStats || String(p.sport || '').toLowerCase() === 'basketball') {
        return { pick: p, stats: null }
      }
      try {
        const stats = await getLiveMatchStats(p.homeTeam, p.awayTeam, p.league)
        return { pick: p, stats }
      } catch {
        return { pick: p, stats: null }
      }
    })
  )

  const currentDateStr = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })

  const statsContexts = enrichedList.map(({ pick, stats }) => buildContextLine(pick, stats)).join('\n')

  const systemInstruction = `You are Odds Factory's senior sports analyst. Your job is to turn raw match data into crystal-clear, everyday punter explanations.
STRICT RULES:
1. NEVER mention "Opta", "FotMob", or internal data pipelines by name.
2. NEVER invent numbers, streaks, corners, or injuries not present in ScrapedStats or BaseNote.
3. Explain specifically WHY the chosen market (e.g. Over 1.5, Corners Over 8.5, Double Chance 1X, 1UP, Team Goals, Basketball Moneyline/Total) makes sense using plain English and only the provided stats.
4. NEVER output "N/A" or "Rank #—".
5. If RiskFlag is RISKY, begin that rationale with "⚠️ Risky (Consider Removing): " and explain the danger honestly.
6. Return ONLY a JSON object mapping each leg ID string to a 1–2 sentence explanation string.`

  const prompt = `Date: ${currentDateStr}

Explain each selection below cleanly and factually for a bettor:
${statsContexts}

Return ONLY valid JSON:
{
  "${picks[0]?.id}": "..."
}`

  // Strategy 1: Google Gemini Pro Plan (Primary)
  const geminiJson = await callGemini({
    prompt,
    systemInstruction,
    json: true,
    temperature: 0.25,
    maxOutputTokens: 2800,
    timeoutMs: 9500,
  })

  if (geminiJson && typeof geminiJson === 'object') {
    const cleanOut = {}
    for (const { pick } of enrichedList) {
      const candidate = geminiJson[pick.id]
      if (typeof candidate === 'string' && candidate.trim().length > 15 && !/opta/i.test(candidate) && !/N\/A/.test(candidate)) {
        cleanOut[pick.id] = candidate.trim()
      } else if (pick.modelRationale && !/opta/i.test(pick.modelRationale)) {
        cleanOut[pick.id] = pick.modelRationale
      }
    }
    if (Object.keys(cleanOut).length > 0) {
      return res.status(200).json({ success: true, rationales: cleanOut, source: 'gemini_pro' })
    }
  }

  // Deterministic Clean Fallback (if Gemini unavailable/timeout)
  const rationales = {}
  for (const { pick, stats } of enrichedList) {
    const risky = isPickRisky(pick, pick.optaStats)
    const base = pick.modelRationale && !/opta/i.test(pick.modelRationale) && !/N\/A/.test(pick.modelRationale)
      ? pick.modelRationale
      : stats?.hasRealData
      ? `${stats.home.team} (${stats.home.avgGoalsScored} GF/g) vs ${stats.away.team} (${stats.away.avgGoalsScored} GF/g, ${stats.away.avgGoalsConceded} GA/g): ${stats.expectedGoals} projected goals back ${pick.market} @${pick.odds}.`
      : `${pick.homeTeam} vs ${pick.awayTeam}: ${pick.market} @${pick.odds} aligns with current SportyBet pricing.`
    rationales[pick.id] = risky && !base.startsWith('⚠️') ? `⚠️ Risky (Consider Removing): ${base}` : base
  }

  return res.status(200).json({ success: true, rationales, source: 'stats_engine' })
}
