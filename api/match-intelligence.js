/**
 * Vercel Serverless Function: POST /api/match-intelligence
 * Odds Factory Intelligence (OFI) Real-Time Match Intelligence Engine:
 * Combines OFI trained Club Elo & ML probabilities + Live Football Stats + Firecrawl News.
 * Gemini's only role is optional JSON-to-human explanation translation. Pure Football only.
 */

import { getLiveMatchStats } from './_lib/real-sports-stats.js'
import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { researchFixtureContext } from './_lib/firecrawl-researcher.js'
import { scrapePreMatchStatsFromWeb } from './_lib/web-stats-scraper.js'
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

  // Optional Gemini Translator to polish prose strictly from OFI + Firecrawl facts (never changes numbers)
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
