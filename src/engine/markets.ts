import type {
  MarketRecommendation,
  Match,
  ProfileResult,
  MarketOdds
} from '../types'
import { profileMatch } from './profiling'
import {
  calculateEV,
  estimateProbability,
  getConfidenceTier,
  meetsMinimumProbability,
} from './probability'
import { isAllowedMarket } from './allowedMarkets'

interface MarketConfig {
  primary: string[]
  secondary: string[]
  avoid: string[]
}

/**
 * STRICT MARKET POLICY:
 * Only allowed across the entire Odds Factory:
 *   1X2, Over/Unders, Corners, 1X2 1UP & 2UP, Double Chance, 1H 1X2
 */
const FOOTBALL_MARKETS: Record<string, MarketConfig> = {
  high_goal: {
    primary: ['Over 1.5', 'Over 2.5', 'Home or Draw', 'Away or Draw'],
    secondary: ['1X2', '1X2 1UP', '1X2 2UP', 'Corners Over 8.5', 'Over 0.5', '1H 1X2'],
    avoid: ['Under 1.5'],
  },
  low_goal: {
    primary: ['Under 2.5', 'Under 3.5', 'Home or Draw', 'Away or Draw'],
    secondary: ['Under 4.5', '1X2', '1X2 1UP', 'Corners Under 9.5', '1H 1X2'],
    avoid: ['Over 2.5', 'Over 3.5'],
  },
  controlled: {
    primary: ['Home or Draw', 'Away or Draw', '1X2 1UP', '1X2 2UP'],
    secondary: ['1X2', 'Over 1.5', 'Under 3.5', 'Corners Over 8.5', '1H 1X2'],
    avoid: [],
  },
  chaos: {
    primary: ['Over 1.5', 'Home or Draw', 'Away or Draw', 'Corners Over 8.5'],
    secondary: ['Over 2.5', '1X2 1UP', '1X2 2UP', 'Over 0.5', '1H 1X2'],
    avoid: ['Under 1.5'],
  },
  balanced: {
    primary: ['Over 1.5', 'Home or Draw', 'Away or Draw', '1X2 1UP'],
    secondary: ['1X2', '1X2 2UP', 'Under 3.5', 'Corners Over 8.5', 'Over 0.5', '1H 1X2'],
    avoid: ['Over 3.5'],
  },
}

const GENERIC_MARKETS: Record<string, MarketConfig> = {
  generic_favorite: { primary: [], secondary: [], avoid: [] },
  generic_underdog: { primary: [], secondary: [], avoid: [] },
  generic_balanced: { primary: [], secondary: [], avoid: [] },
  generic_volatile: { primary: [], secondary: [], avoid: [] },
}

export const SPORTYBET_MARKET_SCHEMA = {
  '1X2': { id: '1', outcomes: { home: '1', draw: '2', away: '3' } },
  '1X2 1UP': { id: '60200', outcomes: { home: '1', draw: '2', away: '3' } },
  '1X2 2UP': { id: '60100', outcomes: { home: '1', draw: '2', away: '3' } },
  'Over 0.5': { id: '18', specifier: 'total=0.5', outcome: 'Over' },
  'Over 1.5': { id: '18', specifier: 'total=1.5', outcome: 'Over' },
  'Over 2.5': { id: '18', specifier: 'total=2.5', outcome: 'Over' },
  'Over 3.5': { id: '18', specifier: 'total=3.5', outcome: 'Over' },
  'Under 1.5': { id: '18', specifier: 'total=1.5', outcome: 'Under' },
  'Under 2.5': { id: '18', specifier: 'total=2.5', outcome: 'Under' },
  'Under 3.5': { id: '18', specifier: 'total=3.5', outcome: 'Under' },
  'Under 4.5': { id: '18', specifier: 'total=4.5', outcome: 'Under' },
  'Double Chance': { id: '10', outcomes: { home_draw: '1X', home_away: '12', draw_away: 'X2' } },
  'Home or Draw': { id: '10', outcome: '1X' },
  'Away or Draw': { id: '10', outcome: 'X2' },
  '1H 1X2': { id: '60', outcomes: { home: '1', draw: '2', away: '3' } },
  'Half-Time 1X2': { id: '60', outcomes: { home: '1', draw: '2', away: '3' } },
  'Corners Over 8.5': { id: '166', specifier: 'total=8.5', outcome: 'Over' },
  'Corners Under 8.5': { id: '166', specifier: 'total=8.5', outcome: 'Under' },
  'Corners Over 9.5': { id: '166', specifier: 'total=9.5', outcome: 'Over' },
  'Corners Under 9.5': { id: '166', specifier: 'total=9.5', outcome: 'Under' },
} as const

export function findOdds(match: Match, marketName: string, availableMarketsMap?: Map<string, Array<{ id?: string | number; marketId?: string | number; desc?: string; name?: string; specifier?: string; outcomes?: Array<{ id?: string | number; desc?: string; name?: string; odds?: string | number; odd?: string | number; oddsDecimal?: string | number }> }>>): MarketOdds | null {
  if (!isAllowedMarket(marketName)) return null
  if (availableMarketsMap && availableMarketsMap.has(match.id)) {
    const rawMarkets = availableMarketsMap.get(match.id)!
    const searchName = marketName.toLowerCase().trim()
    const schemaEntry = (SPORTYBET_MARKET_SCHEMA as Record<string, { id?: string; specifier?: string; outcome?: string }>)[marketName]

    // 1. Try exact Market ID & Specifier matching if schema definition exists
    if (schemaEntry) {
      const targetMarketId = String(schemaEntry.id)
      for (const m of rawMarkets) {
        if (String(m.id ?? m.marketId) === targetMarketId) {
          if (schemaEntry.specifier && m.specifier && m.specifier !== schemaEntry.specifier) {
            continue
          }
          if (m.outcomes && Array.isArray(m.outcomes)) {
            for (const o of m.outcomes) {
              const oDesc = (o.desc || o.name || '').toLowerCase().trim()
              if (schemaEntry.outcome && (oDesc === schemaEntry.outcome.toLowerCase() || String(o.id) === schemaEntry.outcome)) {
                return {
                  market: m.specifier ? `${m.desc || m.name} (${m.specifier}) — ${o.desc || o.name}` : `${m.desc || m.name} — ${o.desc || o.name}`,
                  odds: Number(o.odds || o.odd || o.oddsDecimal || '1.5'),
                  marketId: String(m.id ?? m.marketId),
                  outcomeId: String(o.id),
                  specifier: m.specifier || ''
                }
              }
            }
          }
        }
      }
    }

    // 2. Strict regex search across raw markets & outcomes
    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const regexPattern = new RegExp(`\\b${escapeRegex(searchName)}\\b`, 'i')

    for (const m of rawMarkets) {
      if (!m.outcomes || !Array.isArray(m.outcomes)) continue
      for (const o of m.outcomes) {
        const fullDesc = `${m.desc || m.name || ''} ${o.desc || o.name || ''}`.toLowerCase()
        if (regexPattern.test(fullDesc) || fullDesc.includes(searchName)) {
          return {
            market: m.specifier ? `${m.desc || m.name} (${m.specifier}) — ${o.desc || o.name}` : `${m.desc || m.name} — ${o.desc || o.name}`,
            odds: Number(o.odds || o.odd || o.oddsDecimal || '1.5'),
            marketId: String(m.id ?? m.marketId),
            outcomeId: String(o.id),
            specifier: m.specifier || ''
          }
        }
      }
    }
  }

  // Fallback to match's pre-parsed availableMarkets (strict name check)
  const found = match.availableMarkets.find(
    (m) => m.market.toLowerCase().trim() === marketName.toLowerCase().trim() ||
           m.market.toLowerCase().includes(marketName.toLowerCase())
  )
  return found ?? null
}

function upgradeMarket(market: string, sport: string): string {
  if ((sport === 'football' || sport === 'soccer') && market === 'Over 2.5') return 'Over 1.5'
  return market
}

function buildRationale(
  profileLabel: string,
  isPrimary: boolean,
  probability: number
): string {
  const role = isPrimary ? 'Primary' : 'Secondary'
  return `${role} pick for ${profileLabel}. Est. ${probability.toFixed(1)}% hit rate. Market aligns with profile behavior.`
}

export function analyzeMatch(match: Match, availableMarketsMap?: Map<string, Array<{ id?: string | number; marketId?: string | number; desc?: string; name?: string; specifier?: string; outcomes?: Array<{ id?: string | number; desc?: string; name?: string; odds?: string | number; odd?: string | number; oddsDecimal?: string | number }> }>>): ProfileResult {
  const { profile, profileLabel, features } = profileMatch(match)
  let config: MarketConfig

  const sportLower = match.sport.toLowerCase()
  if (sportLower === 'football' || sportLower === 'soccer') {
    config = FOOTBALL_MARKETS[profile]
  } else {
    config = GENERIC_MARKETS[profile] ?? GENERIC_MARKETS.generic_balanced
  }

  const candidates = [
    ...config.primary.map((m) => ({ market: upgradeMarket(m, match.sport), isPrimary: true })),
    ...config.secondary.map((m) => ({ market: upgradeMarket(m, match.sport), isPrimary: false })),
  ]

  const recommendations: MarketRecommendation[] = []

  for (const { market, isPrimary } of candidates) {
    const foundMarket = findOdds(match, market, availableMarketsMap)
    if (!foundMarket) continue

    const { odds, marketId, outcomeId, specifier } = foundMarket;
    const probability = estimateProbability(match.sport, profile, market, match, features, odds)
    if (!meetsMinimumProbability(probability)) continue

    const ev = calculateEV(probability, odds)
    recommendations.push({
      market: foundMarket.market,
      odds,
      probability,
      ev,
      tier: getConfidenceTier(probability),
      isPrimary,
      rationale: buildRationale(profileLabel, isPrimary, probability),
      marketId,
      outcomeId,
      specifier
    })
  }

  // Sort purely by the dynamically calculated AI Probability, then EV. No hardcoded biases.
  recommendations.sort((a, b) => {
    if (Math.abs(b.probability - a.probability) > 0.5) {
      return b.probability - a.probability
    }
    return b.ev - a.ev
  })

  return {
    profile,
    profileLabel,
    features,
    recommendations,
    avoidMarkets: config.avoid,
  }
}

export function getSafestEquivalent(
  match: Match,
  _currentMarket: string,
  availableMarketsMap?: Map<string, Array<{ id?: string | number; marketId?: string | number; desc?: string; name?: string; specifier?: string; outcomes?: Array<{ id?: string | number; desc?: string; name?: string; odds?: string | number; odd?: string | number; oddsDecimal?: string | number }> }>>
): MarketRecommendation | null {
  const result = analyzeMatch(match, availableMarketsMap)
  if (result.recommendations.length === 0) return null

  // Removed hardcoded 'riskyUpgrades'. The AI has already sorted the best, 
  // most mathematically sound picks to the top based on Form, H2H, and logic.
  // We simply return the absolute best pick the engine found for this match.
  return result.recommendations[0]
}