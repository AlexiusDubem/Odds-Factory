/**
 * Vercel Serverless Function: POST /api/match-intelligence
 * Odds Factory Real-Time Match Intelligence Engine.
 * Implements verified live sports data integration & evidence-driven analysis.
 */

import { getLiveMatchStats } from './_lib/real-sports-stats.js'
import { callGemini } from './_lib/gemini-client.js'

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const {
    homeTeam = '',
    awayTeam = '',
    league = '',
    market = '',
    odds = 1.5,
    userObjective = 'conservative',
  } = req.body || {}

  const currentDateStr = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })

  // 1. Fetch verified real-time Opta/ESPN team statistics, form, and standings
  const realStats = await getLiveMatchStats(homeTeam, awayTeam, league)

  // STRICT NO-FALLBACK RULE: If no genuine Opta/league data exists, tell the UI honestly
  if (!realStats || !realStats.hasRealData) {
    return res.status(200).json({
      success: true,
      hasRealData: false,
      message: realStats?.message || `Live team stats are currently unavailable for ${homeTeam} vs ${awayTeam}.`,
      intelligence: null,
    })
  }

  const statsContext = `[VERIFIED REAL-TIME CURRENT 2026/2027 STATS]:
- Match: ${realStats.home.team} vs ${realStats.away.team} (${league})
- ${realStats.home.team}: League Rank #${realStats.home.rank}, Points: ${realStats.home.points}, Record: ${realStats.home.record}, Goals For: ${realStats.home.goalsFor}, Goals Against: ${realStats.home.goalsAgainst}, Avg GF: ${realStats.home.avgGoalsScored}/match, Avg GA: ${realStats.home.avgGoalsConceded}/match, Form: ${realStats.home.form.join('-')}
- ${realStats.away.team}: League Rank #${realStats.away.rank}, Points: ${realStats.away.points}, Record: ${realStats.away.record}, Goals For: ${realStats.away.goalsFor}, Goals Against: ${realStats.away.goalsAgainst}, Avg GF: ${realStats.away.avgGoalsScored}/match, Avg GA: ${realStats.away.avgGoalsConceded}/match, Form: ${realStats.away.form.join('-')}
- Derived Expected Goals (xG): ${realStats.expectedGoals}
- Computed Win Expectancies: Home: ${Math.round(realStats.homeWinProb * 100)}% | Draw: ${Math.round(realStats.drawProb * 100)}% | Away: ${Math.round(realStats.awayWinProb * 100)}%
- BTTS Expectancy: ${realStats.bttsRate} | Clean Sheet Probability: ${realStats.cleanSheetRate}`

  const masterSystemPrompt = `You are the senior football analysis and betting-market evaluation engine powering Odds Factory.

CALENDAR ANCHOR & SEASON CONTEXT:
- Today is ${currentDateStr}. We are in the active 2026/2027 European and global football season.
- Use the verified stats below. Cite exact team ranks, goal statistics, and form in your rationale.

${statsContext}

OBJECTIVE:
- Evaluate the fixture using the verified stats above.
- Straight Wins (1X2) are completely valid if the team rank, goal volume, and form support it.
- Never output vague text. Name exact statistics and team strengths.`

  const prompt = `${masterSystemPrompt}

Analyze selection: ${market} @${odds} for ${homeTeam} vs ${awayTeam} (${league}). Objective: ${userObjective}.

Return ONLY a raw JSON object with this exact structure:
{
  "homeForm": ${JSON.stringify(realStats.home.form)},
  "awayForm": ${JSON.stringify(realStats.away.form)},
  "homeFormSummary": "concise description citing ${realStats.home.team}'s Rank #${realStats.home.rank}, ${realStats.home.points} pts, and ${realStats.home.avgGoalsScored} goals/game",
  "awayFormSummary": "concise description citing ${realStats.away.team}'s Rank #${realStats.away.rank}, ${realStats.away.points} pts, and ${realStats.away.avgGoalsConceded} concessions/game",
  "h2hSummary": "concise comparison of their goal differential and tactical match dynamic",
  "expectedGoals": ${realStats.expectedGoals},
  "cornersPerGame": ${realStats.cornersPerGame},
  "bttsRate": "${realStats.bttsRate}",
  "cleanSheetRate": "${realStats.cleanSheetRate}",
  "cardsPerGame": "${realStats.cardsPerGame}",
  "tacticalDynamic": "concise dynamic based on verified scoring rates",
  "aiEvidenceRationale": "concise 1-2 sentence evidence-backed rationale naming exact teams and citing their genuine 2026 standings/stats for ${market}",
  "bestAlternativeMarket": "name of the strongest alternative market",
  "alternativeRationale": "concise explanation of why this alternative provides superior statistical safety or value"
}`

  // ── Strategy 1: Google Gemini Pro Plan (Primary) ──────────────────────────
  const geminiIntel = await callGemini({
    prompt,
    systemInstruction: 'You are Odds Factory Sports Intelligence Engine. Never mention "Opta". Always return valid JSON.',
    json: true,
    temperature: 0.2,
    maxOutputTokens: 2048,
    timeoutMs: 9000,
  })
  if (geminiIntel && typeof geminiIntel === 'object') {
    geminiIntel.homeForm = realStats.home.form
    geminiIntel.awayForm = realStats.away.form
    return res.status(200).json({ success: true, intelligence: geminiIntel })
  }

  // ── Strategy 2: OpenAI (Optional Secondary Fallback) ──────────────────────
  const openaiKey = process.env.OPENAI_API_KEY
  if (openaiKey) {
    try {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            {
              role: 'system',
              content: 'You are Odds Factory Neural Intelligence Engine. Never mention "Opta". Always respond in valid JSON.',
            },
            { role: 'user', content: prompt },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(8000),
      })

      if (resp.ok) {
        const data = await resp.json()
        const text = data.choices?.[0]?.message?.content || ''
        if (text) {
          const intelligence = JSON.parse(text)
          intelligence.homeForm = realStats.home.form
          intelligence.awayForm = realStats.away.form
          return res.status(200).json({ success: true, intelligence })
        }
      }
    } catch {
      // Fall through
    }
  }

  // ── Strategy 3: Grounded Verified Sports Stats (Zero-Degradation Engine) ────
  const numOdds = parseFloat(odds) || 1.5
  const homeFav = realStats.home.rank < realStats.away.rank || numOdds < 1.90
  const isStraightWin = market.toLowerCase().includes('1x2') || market.toLowerCase().includes('winner') || market.toLowerCase().includes('win')

  const hRankText = realStats.home.rank ? `Rank #${realStats.home.rank}, ` : ''
  const aRankText = realStats.away.rank ? `Rank #${realStats.away.rank}, ` : ''
  const intelligence = {
    homeForm: realStats.home.form,
    awayForm: realStats.away.form,
    homeFormSummary: `${realStats.home.team} (${hRankText}${realStats.home.points ? `${realStats.home.points} pts, ` : ''}${realStats.home.record}) averages ${realStats.home.avgGoalsScored} goals scored and ${realStats.home.avgGoalsConceded} conceded per match.`,
    awayFormSummary: `${realStats.away.team} (${aRankText}${realStats.away.points ? `${realStats.away.points} pts, ` : ''}${realStats.away.record}) averages ${realStats.away.avgGoalsScored} goals scored and ${realStats.away.avgGoalsConceded} conceded per match.`,
    h2hSummary: `${realStats.home.team} holds a ${realStats.home.goalDiff >= realStats.away.goalDiff ? '+' : ''}${realStats.home.goalDiff - realStats.away.goalDiff} goal differential edge vs ${realStats.away.team} in ${league}.`,
    expectedGoals: realStats.expectedGoals,
    cornersPerGame: realStats.cornersPerGame,
    bttsRate: realStats.bttsRate,
    cleanSheetRate: realStats.cleanSheetRate,
    cardsPerGame: realStats.cardsPerGame,
    tacticalDynamic: `${homeFav ? `${realStats.home.team} attacking transition advantage` : 'Balanced competitive matchup'} in ${league}.`,
    aiEvidenceRationale: `${realStats.home.team} (${hRankText}${realStats.home.avgGoalsScored} GF/match) vs ${realStats.away.team} (${aRankText}${realStats.away.avgGoalsScored} GF/match, ${realStats.away.avgGoalsConceded} GA/match) support ${market} @${numOdds.toFixed(2)}.`,
    bestAlternativeMarket: isStraightWin && numOdds > 1.70 ? 'Double Chance (1X)' : 'Over 1.5 Goals',
    alternativeRationale: `${realStats.home.team}'s scoring profile and ${realStats.expectedGoals} projected match goals offer a steadier cushion.`,
  }

  return res.status(200).json({ success: true, intelligence })
}
