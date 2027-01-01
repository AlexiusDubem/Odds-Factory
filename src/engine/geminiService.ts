/**
 * Odds Factory — Live Opta & Intelligence Client Service
 */
import type { DailySurePick, OptaStats } from '../data/sportybetCompetitions'

export interface LiveMatchIntelligence {
  hasRealData?: boolean
  message?: string
  homeForm: string[]
  awayForm: string[]
  homeFormSummary: string
  awayFormSummary: string
  h2hSummary: string
  expectedGoals: number | null
  cornersPerGame: number | null
  bttsRate: string | null
  cleanSheetRate: string | null
  cardsPerGame: string | null
  tacticalDynamic: string
  aiEvidenceRationale: string
  bestAlternativeMarket?: string
  alternativeRationale?: string
}

export interface EventMarketsResponse {
  success: boolean
  eventId: string
  homeTeam: string
  awayTeam: string
  league: string
  hasOptaData: boolean
  message?: string | null
  optaStats?: OptaStats | null
  picks: DailySurePick[]
  rawOptions?: DailySurePick[]
}

/**
 * Fetch deep Opta match intelligence and real stats for a fixture.
 * Strict No-Fallback: explicitly returns `hasRealData: false` when no Opta data is available.
 */
export async function fetchLiveMatchIntelligence(
  pick: DailySurePick
): Promise<LiveMatchIntelligence | null> {
  const endpoints = import.meta.env.PROD
    ? ['/api/match-intelligence']
    : ['/api/local/match-intelligence', '/api/match-intelligence', 'http://localhost:3001/match-intelligence']

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          homeTeam: pick.homeTeam,
          awayTeam: pick.awayTeam,
          league: pick.league,
          market: pick.market,
          odds: pick.odds,
        }),
      })

      if (res.ok) {
        const data = await res.json()
        if (data.success) {
          if (data.hasRealData === false) {
            return {
              hasRealData: false,
              message: data.message || `Live team table stats are currently unavailable for ${pick.homeTeam} vs ${pick.awayTeam}.`,
              homeForm: [],
              awayForm: [],
              homeFormSummary: '',
              awayFormSummary: '',
              h2hSummary: '',
              expectedGoals: null,
              cornersPerGame: null,
              bttsRate: null,
              cleanSheetRate: null,
              cardsPerGame: null,
              tacticalDynamic: '',
              aiEvidenceRationale: '',
            }
          }
          if (data.intelligence) {
            return { ...data.intelligence, hasRealData: true }
          }
        }
      }
    } catch {
      // Try next endpoint
    }
  }

  return null
}

/**
 * Fetch ALL available SportyBet markets + Opta probabilities for a single match.
 * Used by Inspect, Alternative Boom, and Audit "Change Market".
 */
export async function fetchEventMarketsWithOpta(
  eventId: string,
  homeTeam = '',
  awayTeam = '',
  league = '',
  bookmaker?: 'sportybet' | 'football'
): Promise<EventMarketsResponse | null> {
  if (!eventId) return null
  let activeBm = bookmaker
  if (!activeBm) {
    try {
      activeBm = /^football/i.test(localStorage.getItem('odds_factory_bookmaker_pref') || '') ? 'football' : 'sportybet'
    } catch {
      activeBm = 'sportybet'
    }
  }
  const qs = new URLSearchParams({ eventId, homeTeam, awayTeam, league, bookmaker: activeBm }).toString()
  const endpoints = import.meta.env.PROD
    ? [`/api/event-markets?${qs}`]
    : [
        `/api/local/event-markets?${qs}`,
        `/api/event-markets?${qs}`,
        `http://localhost:3001/event-markets?${qs}`,
      ]

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint)
      if (res.ok) {
        const data = await res.json()
        if (data && data.success) return data
      }
    } catch {
      // Try next endpoint
    }
  }
  return null
}

/**
 * Generate evidence-driven Opta rationales for a batch of ticket legs
 */
export async function batchGenerateEvidenceRationales(
  picks: DailySurePick[]
): Promise<Record<string, string>> {
  if (picks.length === 0) return {}

  const endpoints = import.meta.env.PROD
    ? ['/api/batch-rationales']
    : ['/api/local/batch-rationales', '/api/batch-rationales']

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          picks: picks.map((p) => ({
            id: p.id,
            homeTeam: p.homeTeam,
            awayTeam: p.awayTeam,
            league: p.league,
            sport: p.sport || 'football',
            market: p.market,
            marketName: p.marketName,
            odds: p.odds,
            probability: p.probability,
            modelRationale: p.modelRationale,
            optaStats: p.optaStats || null,
          })),
        }),
      })

      if (res.ok) {
        const data = await res.json()
        if (data.success && data.rationales && Object.keys(data.rationales).length > 0) {
          return data.rationales
        }
      }
    } catch {
      // Try next endpoint
    }
  }

  return {}
}
