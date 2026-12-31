export type SurePickType =
  | 'banker'
  | 'goals_lock'
  | 'double_chance'
  | 'btts'
  | 'value_play'
  | 'corner_lock'
  | 'booking_lock'
  | 'handicap_play'
  | 'interval_lock'

export type MarketFamily =
  | 'all'
  | 'early_payout'
  | 'match_result'
  | 'double_chance'
  | 'goals'
  | 'team_goals'
  | 'combos'
  | 'specials'
  | 'halves'
  | 'btts'
  | 'dnb'
  | 'handicap'
  | 'corners'
  | 'cards'
  | 'cards_bookings'
  | 'shots'
  | 'intervals_halves'
  | 'cleansheet'
  | 'asian_goals'
  | 'other'

export interface DiscoveredCompetition {
  id: string
  name: string
  rawName?: string
  categoryName: string
  eventCount: number
  isTop10League?: boolean
  priority?: number
  sport?: 'football' | 'basketball' | 'ice_hockey' | string
  tier: 'major' | 'secondary' | 'other'
}

export interface DiscoveredMarket {
  id: string
  label: string
  desc: string
  pickCount: number
  fixtureCount: number
  examples?: string[]
}

export interface OptaStats {
  source?: string
  homeRank?: number | null
  awayRank?: number | null
  homeXgPerGame?: number
  awayXgPerGame?: number
  homeXgaPerGame?: number
  awayXgaPerGame?: number
  projectedTotalXg?: number
  projectedCorners?: number
  homeCornersPerGame?: number
  awayCornersPerGame?: number
  homeFormStr?: string
  awayFormStr?: string
  h2hSummary?: string | null
  optaInsights?: string[]
  missingPlayersSample?: string[]
  optaProb?: number
  edge?: number
  trapWarning?: string | null
}

export interface DailySurePick {
  id: string
  eventId: string
  tournamentId?: string
  matchLabel: string
  homeTeam: string
  awayTeam: string
  league: string
  rawLeague?: string
  country: string
  isTop10League?: boolean
  leaguePriority?: number
  sport?: 'football' | 'basketball' | 'ice_hockey' | string
  category?: string
  kickoff: string
  kickoffTag?: string
  estimateStartTime?: number | null
  hoursFromNow?: number
  ofiVersion?: string | null
  homeElo?: number | null
  awayElo?: number | null
  leagueScope?: 'top10' | 'major' | 'small' | 'other' | 'global'
  market: string
  marketName: string
  marketFamily?: MarketFamily
  marketId: string
  outcomeId: string
  specifier?: string
  odds: number
  probability: number
  ev: number
  impliedProbability?: number
  modelProbability?: number
  rawModelProbability?: number | null
  marketProbability?: number | null
  probabilitySource?: string
  ratingLabel?: string
  isValue?: boolean
  drawRefundProb?: number | null
  settlementRule?: string | null
  edge?: number
  uncertaintyLevel?: 'LOW' | 'MODERATE' | 'HIGH'
  lineupStatus?: 'confirmed' | 'projected' | 'unconfirmed'
  dataAgeMinutes?: number
  varianceCategory?: 'lower_variance' | 'positive_edge'
  disclaimer?: string
  confidenceScore: number
  confidenceTier: 1 | 2 | 3
  modelType: SurePickType
  badgeLabel: string
  modelRationale: string
  trapWarning?: string | null
  optaStats?: OptaStats
}
