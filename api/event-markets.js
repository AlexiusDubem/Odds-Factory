/**
 * Vercel Serverless Function: GET /api/event-markets
 *
 * Fetches ALL live SportyBet markets for a single fixture (factsCenter/event)
 * and computes genuine Opta probabilities, edge, and plain-English reasoning for every outcome.
 * STRICT NO-FALLBACK RULE: If Opta data is unavailable for this fixture, explicitly reports `hasOptaData: false`.
 */
import {
  getFotMobMatchesWindow,
  buildFixtureOptaProfile,
  scoreSportyOutcomeWithOpta,
  getSportyMarketFamily,
  isExcludedTriviaMarket,
} from './opta-engine.js'

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { eventId = '', homeTeam = '', awayTeam = '', league = '' } = req.query || {}
  if (!eventId) {
    return res.status(400).json({ success: false, error: 'Missing eventId' })
  }

  try {
    const hdrs = {
      'Accept': 'application/json, text/plain, */*',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Referer': 'https://www.sportybet.com/ng/',
    }

    const [evResp, fmMatches] = await Promise.all([
      fetch(`https://www.sportybet.com/api/ng/factsCenter/event?eventId=${encodeURIComponent(String(eventId))}&productId=3`, {
        headers: hdrs,
        signal: AbortSignal.timeout(8000),
      }),
      getFotMobMatchesWindow(4),
    ])

    const evJson = await evResp.json()
    const evData = evJson?.data
    if (!evData) {
      return res.status(200).json({
        success: false,
        hasOptaData: false,
        message: 'Fixture markets could not be loaded from SportyBet (the match may have already started or ended).',
        markets: [],
      })
    }

    const hTeam = String(homeTeam || evData.homeTeamName || 'Home')
    const aTeam = String(awayTeam || evData.awayTeamName || 'Away')
    const lgName = String(league || evData.sport?.category?.tournament?.name || 'Football')

    const opta = await buildFixtureOptaProfile({ homeTeam: hTeam, awayTeam: aTeam, leagueName: lgName }, fmMatches, false)

    // Strict No-Fallback: If Opta has no data for this fixture, still return raw SportyBet markets for manual Change Market,
    // but clearly flag `hasOptaData: false` and DO NOT fabricate Opta probabilities!
    const parsedMarkets = []

    for (const m of (evData.markets || [])) {
      const mId = String(m.id)
      const mDesc = m.desc || ''
      const specifier = m.specifier || ''
      if (isExcludedTriviaMarket(mDesc)) continue
      // Skip individual player prop micro-markets (800xxx player props) while keeping 900xxx Team/Combo/Corner/Shots markets
      if (m.group === 'Players' || (Number(mId) >= 800000 && Number(mId) < 900000)) continue

      for (const o of (m.outcomes || [])) {
        const odds = parseFloat(o.odds)
        if (!odds || isNaN(odds) || odds < 1.08 || odds > 4.50) continue
        const oDesc = (o.desc || '').trim()
        const oLower = oDesc.toLowerCase()
        if (oLower.includes('under') || oLower === 'u') continue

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
            { minOdds: 1.08, maxOdds: 4.50, requirePositiveOpta: false }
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
              ...scored,
            })
          }
        } else {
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
            market: `${mDesc}: ${oDesc}`,
            marketName: mDesc,
            marketFamily: getSportyMarketFamily(mId, mDesc),
            marketId: mId,
            outcomeId: String(o.id),
            specifier,
            odds: Number(odds.toFixed(2)),
            probability: 0,
            ev: 0,
            confidenceScore: 0,
            confidenceTier: 3,
            modelType: 'value_play',
            badgeLabel: 'Unverified (No Opta)',
            modelRationale: 'No live Opta data available for this fixture.',
          })
        }
      }
    }

    // Sort Opta-verified markets by Opta Probability & Edge
    parsedMarkets.sort((a, b) => {
      const eA = (a.optaStats?.optaProb || 0) * 0.7 + (a.optaStats?.edge || 0) * 0.3
      const eB = (b.optaStats?.optaProb || 0) * 0.7 + (b.optaStats?.edge || 0) * 0.3
      return eB - eA
    })

    return res.status(200).json({
      success: true,
      hasOptaData: Boolean(opta),
      message: opta
        ? null
        : `No live Opta data found for ${hTeam} vs ${aTeam}. Live SportyBet markets are listed without statistical verification.`,
      optaStats: opta || null,
      count: parsedMarkets.length,
      picks: opta ? parsedMarkets : [],
      markets: parsedMarkets,
      rawOptions: opta ? [] : parsedMarkets.slice(0, 60),
    })
  } catch (err) {
    console.error('Error in /api/event-markets:', err)
    return res.status(500).json({ success: false, hasOptaData: false, error: err.message, markets: [] })
  }
}
