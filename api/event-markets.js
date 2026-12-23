/**
 * Vercel Serverless Function: GET /api/event-markets
 *
 * Fetches ALL live SportyBet markets for a single Football fixture (factsCenter/event)
 * and computes OFI calibrated probabilities + clear factual reasons.
 */
import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import {
  getFotMobMatchesWindow,
  getEspnMatchesWindow,
  buildFixtureOptaProfile,
  buildMarketDerivedFootballProfile,
  scoreSportyOutcomeWithOpta,
  getSportyMarketFamily,
  isExcludedTriviaMarket,
} from './_lib/opta-engine.js'
import { isAllowedSportyMarketId } from './_lib/allowed-markets.js'

function extract1x2FromMarkets(markets = []) {
  const m1 = markets.find((m) => String(m.id) === '1' || String(m.id) === '219')
  if (!m1 || !Array.isArray(m1.outcomes)) return {}
  let homeOdds = null
  let drawOdds = null
  let awayOdds = null
  for (const o of m1.outcomes) {
    const d = (o.desc || '').toLowerCase()
    const id = String(o.id)
    const val = parseFloat(o.odds)
    if (!val || isNaN(val)) continue
    if (id === '1' || d === 'home' || d === '1') homeOdds = val
    else if (id === '2' && String(m1.id) === '1') drawOdds = val
    else if (d === 'draw' || d === 'x') drawOdds = val
    else if (id === '2' || id === '3' || d === 'away') awayOdds = val
  }
  return { homeOdds, drawOdds, awayOdds }
}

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

    const fetchEventJson = async (regionCode = 'ng') => {
      try {
        const evResp = await fetch(
          `https://www.sportybet.com/api/${regionCode}/factsCenter/event?eventId=${encodeURIComponent(String(eventId))}&productId=3`,
          {
            headers: {
              ...hdrs,
              Origin: 'https://www.sportybet.com',
              Referer: `https://www.sportybet.com/${regionCode}/`,
            },
            signal: AbortSignal.timeout(8000),
          }
        )
        const text = await evResp.text()
        if (!text || !text.trim().startsWith('{')) return null
        return JSON.parse(text)
      } catch {
        return null
      }
    }

    let evJson = await fetchEventJson('ng')
    if (!evJson) {
      await new Promise((r) => setTimeout(r, 250))
      evJson = await fetchEventJson('gh')
    }
    const evData = evJson?.data
    if (!evData) {
      return res.status(200).json({
        success: false,
        hasOptaData: false,
        message: 'Fixture markets could not be loaded from SportyBet (the match may have already started or ended).',
        picks: [],
        markets: [],
      })
    }

    const sportId = String(evData.sport?.id || 'sr:sport:1')
    const sportName = String(evData.sport?.name || 'Football')
    const isFootball = sportId === 'sr:sport:1' || sportName.toLowerCase().includes('football')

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
      const mId = String(m.id)
      const mDesc = m.desc || ''
      const specifier = m.specifier || ''
      // STRICT MARKET POLICY: Only 1X2 (1), Double Chance (10), Over/Unders (18), 1H 1X2 (60), Corners (166), 1X2 2UP (60100), 1X2 1UP (60200)
      if (!isAllowedSportyMarketId(mId)) continue
      if (isExcludedTriviaMarket(mDesc)) continue

      for (const o of (m.outcomes || [])) {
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
              market: `${mDesc}: ${oDesc}`,
              marketName: mDesc,
              marketFamily: getSportyMarketFamily(mId, mDesc),
              marketId: mId,
              outcomeId: String(o.id),
              specifier,
              odds: Number(odds.toFixed(2)),
              probability: implied,
              ev: Number((implied * odds - 1).toFixed(3)),
              confidenceScore: Math.round(implied * 100),
              confidenceTier: implied >= 0.72 ? 1 : implied >= 0.56 ? 2 : 3,
              modelType: 'value_play',
              badgeLabel: 'Live Market Odds',
              modelRationale: `Live SportyBet market price @${odds.toFixed(2)} (~${Math.round(implied * 100)}% implied hit rate).`,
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
            sport: sportName.toLowerCase(),
            kickoff: 'Upcoming',
            market: `${mDesc}: ${oDesc}`,
            marketName: mDesc,
            marketFamily: 'match_result',
            marketId: mId,
            outcomeId: String(o.id),
            specifier,
            odds: Number(odds.toFixed(2)),
            probability: implied,
            ev: Number((implied * odds - 1).toFixed(3)),
            confidenceScore: Math.round(implied * 100),
            confidenceTier: implied >= 0.72 ? 1 : implied >= 0.56 ? 2 : 3,
            modelType: implied >= 0.72 ? 'banker' : 'value_play',
            badgeLabel: sportName,
            modelRationale: `${sportName} live market price @${odds.toFixed(2)} (~${Math.round(implied * 100)}% implied probability).`,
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
