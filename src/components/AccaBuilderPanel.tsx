import { useState, useMemo, useEffect, useCallback } from 'react'
import {
  type DailySurePick,
  type DiscoveredCompetition,
  type DiscoveredMarket,
} from '../data/sportybetCompetitions'
import type { Slip, SlipLeg } from '../types'
import { MatchIntelligenceModal } from './MatchIntelligenceModal'
import {
  challengeSelection,
  generateEvidenceRationale,
  type ChallengeResult,
} from '../engine/aiSelectionChallenger'
import {
  analyzeFixtureIndependently,
  assembleTargetOddsTicket,
  isMarketFamilyAllowed,
  type FixtureAnalysisResult,
  type TargetOddsAssemblyResult
} from '../engine/fixtureAnalyzer'
import { batchGenerateEvidenceRationales } from '../engine/geminiService'
import { PunterKycModal, DEFAULT_PUNTER_DNA, type PunterDna } from './PunterKycModal'

interface Props {
  onSendToAudit?: (slip: Slip) => void
}

export type MatchDuration = 'today' | 'tomorrow' | 'today_tomorrow' | 'midnight' | '3days' | 'weekend' | '1week'
export type RiskLevel = 1 | 2 | 3

export interface RiskConfig {
  label: string
  tag: string
  icon: string
  color: string
  badgeBg: string
  badgeBorder: string
  trackColor: string
  tiers: number[]
  minOdds: number
  maxOdds: number
  minProb: number
  desc: string
}

export const RISK_CONFIG: Record<RiskLevel, RiskConfig> = {
  1: {
    label: 'Conservative',
    tag: 'CORE MODEL',
    icon: 'fa-solid fa-shield-halved',
    color: 'text-emerald-700',
    badgeBg: 'bg-emerald-50',
    badgeBorder: 'border-emerald-200',
    trackColor: '#10B981',
    tiers: [1],
    minOdds: 1.15,
    maxOdds: 1.55,
    minProb: 0.61,
    desc: 'Higher-probability analytical options: Double Chance 1X/X2, Over 1.5 Goals, 1UP/2UP Favorites, Basketball Winners.',
  },
  2: {
    label: 'Balanced Play',
    tag: 'STEADY ACCA',
    icon: 'fa-solid fa-scale-balanced',
    color: 'text-blue-700',
    badgeBg: 'bg-blue-50',
    badgeBorder: 'border-blue-200',
    trackColor: '#3B82F6',
    tiers: [1, 2],
    minOdds: 1.28,
    maxOdds: 1.95,
    minProb: 0.52,
    desc: 'The punter sweet spot: 1X2 Straight Wins, Over 2.5 Goals, Both Teams To Score (GG), Team Goals & NBA Spreads.',
  },
  3: {
    label: 'High Reward',
    tag: 'MAX MULTIPLIER',
    icon: 'fa-solid fa-fire',
    color: 'text-amber-700',
    badgeBg: 'bg-amber-50',
    badgeBorder: 'border-amber-200',
    trackColor: '#F59E0B',
    tiers: [2, 3],
    minOdds: 1.65,
    maxOdds: 2.95,
    minProb: 0.42,
    desc: 'High-multiplier plays: Straight Win + Over 2.5, Corners Over 9.5, Combos & Big-Odds Specials.',
  },
}

export function AccaBuilderPanel({ onSendToAudit }: Props) {
  const [showPunterKycModal, setShowPunterKycModal] = useState<boolean>(false)
  const [punterDna, setPunterDna] = useState<PunterDna>(() => {
    try {
      const saved = localStorage.getItem('odds_factory_punter_dna')
      return saved ? JSON.parse(saved) : DEFAULT_PUNTER_DNA
    } catch {
      return DEFAULT_PUNTER_DNA
    }
  })

  // ── Live Feed State (Strict Opta-Only, No Fallback) ───────────────────────
  const [allLivePicks, setAllLivePicks] = useState<DailySurePick[]>([])
  const [discoveredCompetitions, setDiscoveredCompetitions] = useState<DiscoveredCompetition[]>([])
  const [discoveredMarkets, setDiscoveredMarkets] = useState<DiscoveredMarket[]>([])
  const [optaStatsMeta, setOptaStatsMeta] = useState<{ verified: number; skipped: number }>({ verified: 0, skipped: 0 })
  const [feedError, setFeedError] = useState<string | null>(null)
  const [autoExpandNote, setAutoExpandNote] = useState<string | null>(null)
  const [isLoadingLive, setIsLoadingLive] = useState<boolean>(true)
  const [isLiveConnected, setIsLiveConnected] = useState<boolean>(false)
  const [lastFeedTime, setLastFeedTime] = useState<string | null>(null)

  const todayDateString = useMemo(() => {
    return new Date().toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    })
  }, [])

  // ── User Selection Criteria ───────────────────────────────────────────────
  const [duration, setDuration] = useState<MatchDuration>('today_tomorrow')
  const [sportFilter, setSportFilter] = useState<'all' | 'football' | 'basketball'>('all')
  const [selectedCompetitions, setSelectedCompetitions] = useState<string[]>(['ALL'])
  const [selectedMarketFamilies, setSelectedMarketFamilies] = useState<string[]>(['ALL'])
  const [riskLevel, setRiskLevel] = useState<RiskLevel>(1)
  const [useTargetOdds, setUseTargetOdds] = useState<boolean>(true)
  const [targetOdds, setTargetOdds] = useState<number>(10.0)
  const [customOddsInput, setCustomOddsInput] = useState<string>('10.0')
  const [numGames, setNumGames] = useState<number>(6)
  const [stake, setStake] = useState<number>(1000)

  // ── Generated Ticket & Analysis State ─────────────────────────────────────
  const [hasGenerated, setHasGenerated] = useState<boolean>(false)
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false)
  const [analysisProgress, setAnalysisProgress] = useState<{ current: number; total: number } | null>(null)
  const [chosenPicks, setChosenPicks] = useState<DailySurePick[]>([])
  const [analyzedFixtures, setAnalyzedFixtures] = useState<FixtureAnalysisResult[]>([])
  const [assemblyResult, setAssemblyResult] = useState<TargetOddsAssemblyResult | null>(null)
  const [expandedRationales, setExpandedRationales] = useState<Record<string, boolean>>({})
  const [challengeResults, setChallengeResults] = useState<Record<string, ChallengeResult>>({})
  const [inspectingPick, setInspectingPick] = useState<DailySurePick | null>(null)
  const [inspectInitialTab, setInspectInitialTab] = useState<'intelligence' | 'booming'>('intelligence')

  // ── Booking Code State ────────────────────────────────────────────────────
  const [isBooking, setIsBooking] = useState(false)
  const [bookingCode, setBookingCode] = useState<string | null>(null)
  const [bookingError, setBookingError] = useState<string | null>(null)
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [showCodeModal, setShowCodeModal] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [copiedSummary, setCopiedSummary] = useState(false)

  // ── Date Options with Professional Icons ──────────────────────────────────
  interface DateOptionItem {
    id: MatchDuration
    label: string
    sub: string
    icon: string
    iconColor: string
  }

  const dateOptions = useMemo<DateOptionItem[]>(() => {
    const now = new Date()
    const todayStr = now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    const tomorrow = new Date(now.getTime() + 86400000)
    const tmrwStr = tomorrow.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })

    return [
      { id: 'weekend', label: 'Big Weekend Slate', sub: 'Fri – Sun European action', icon: 'fa-solid fa-fire', iconColor: 'text-amber-500' },
      { id: 'today', label: `Today (${todayStr})`, sub: 'Today (Lagos WAT)', icon: 'fa-solid fa-bolt', iconColor: 'text-emerald-600' },
      { id: 'tomorrow', label: `Tomorrow (${tmrwStr})`, sub: 'Tomorrow (Lagos WAT)', icon: 'fa-solid fa-sun', iconColor: 'text-amber-500' },
      { id: 'today_tomorrow', label: 'Today & Tomorrow', sub: '48h merged slate', icon: 'fa-solid fa-calendar-days', iconColor: 'text-blue-500' },
      { id: 'midnight', label: 'Midnight Fixtures', sub: '10 PM – 6 AM • Late Night Football', icon: 'fa-solid fa-moon', iconColor: 'text-indigo-500' },
      { id: '3days', label: 'Next 3 Days', sub: 'Midweek & weekend slate', icon: 'fa-solid fa-crosshairs', iconColor: 'text-purple-500' },
      { id: '1week', label: '7-Day Longshot', sub: 'Full week accumulator', icon: 'fa-solid fa-calendar-week', iconColor: 'text-emerald-600' },
    ]
  }, [])

  const currentRisk = RISK_CONFIG[riskLevel]

  const estimatedOdds = useMemo(() => {
    const midOdd = (currentRisk.minOdds + currentRisk.maxOdds) / 2
    return Math.pow(midOdd, numGames)
  }, [numGames, currentRisk])

  // ── Dynamic Competition Matching ──────────────────────────────────────────
  const isMatchInSelectedCompetitions = useCallback(
    (leagueName: string, tournamentId?: string) => {
      if (selectedCompetitions.includes('ALL') || selectedCompetitions.length === 0) return true
      const l = (leagueName || '').toLowerCase()
      for (const sel of selectedCompetitions) {
        if (tournamentId && tournamentId === sel) return true
        if (l.includes(sel.toLowerCase())) return true
      }
      return false
    },
    [selectedCompetitions]
  )

  // ── Fetch Real Live Matches from SportyBet + Opta Engine (Strict No-Fallback) ──
  const fetchLiveSportyBetMatches = useCallback(
    async (selectedDuration: MatchDuration = duration) => {
      setIsLoadingLive(true)
      setFeedError(null)
      setAutoExpandNote(null)

      const fetchEndpoint = async (dur: string) => {
        const isProd = import.meta.env.PROD
        const urls = isProd
          ? [`/api/today-sure-picks?duration=${dur}`]
          : [
              `/api/local/today-sure-picks?duration=${dur}`,
              `/api/today-sure-picks?duration=${dur}`,
            ]
        for (const u of urls) {
          try {
            const r = await fetch(u)
            if (r.ok) {
              const j = await r.json()
              if (j.success && Array.isArray(j.picks)) return j
            }
          } catch {
            // try next
          }
        }
        return null
      }

      try {
        let data = await fetchEndpoint(selectedDuration)
        // Automatic single silent retry on cold serverless start before surfacing error
        if (!data) {
          await new Promise((r) => setTimeout(r, 900))
          data = await fetchEndpoint(selectedDuration)
        }

        // If a tight horizon returned < 20 games, automatically widen to 48h/72h so Builder stays rich like Chat
        const distinctFixturesCount = data?.picks ? new Set(data.picks.map((p: DailySurePick) => p.eventId)).size : 0
        if (data && distinctFixturesCount < 20 && selectedDuration !== '3days' && selectedDuration !== '1week' && selectedDuration !== 'weekend') {
          const fallbackHorizon = selectedDuration === 'today' ? 'today_tomorrow' : '3days'
          const wider = await fetchEndpoint(fallbackHorizon)
          if (wider && wider.picks.length > data.picks.length) {
            data = { ...wider, autoExpandedFrom: selectedDuration }
          }
        }

        if (data && Array.isArray(data.picks)) {
          setAllLivePicks(data.picks)
          setDiscoveredCompetitions(Array.isArray(data.competitions) ? data.competitions : [])
          setDiscoveredMarkets(Array.isArray(data.discoveredMarkets) ? data.discoveredMarkets : [])
          setOptaStatsMeta({
            verified: Number(data.optaVerifiedFixtures || 0),
            skipped: Number(data.skippedNoDataFixtures || 0),
          })
          if (data.fetchedAt) setLastFeedTime(data.fetchedAt)
          setIsLiveConnected(true)

          if (data.autoExpandedFrom && data.picks.length > 0) {
            setAutoExpandNote(`Today's remaining slate had few upcoming matches — automatically loaded the next 48h schedule (${data.optaVerifiedFixtures || 0} verified games).`)
          }
          if (data.picks.length === 0) {
            setFeedError('No qualifying upcoming Football or Basketball matches are currently available across the 72h schedule. Please check back soon.')
          }
          setIsLoadingLive(false)
          return
        }
      } catch {
        // Handled cleanly below without fabricated fallback data
      }

      setAllLivePicks([])
      setDiscoveredCompetitions([])
      setDiscoveredMarkets([])
      setOptaStatsMeta({ verified: 0, skipped: 0 })
      setFeedError('Unable to reach the live SportyBet & stats feed right now.')
      setIsLiveConnected(false)
      setIsLoadingLive(false)
    },
    [duration]
  )

  useEffect(() => {
    fetchLiveSportyBetMatches(duration)
  }, [duration, fetchLiveSportyBetMatches])

  const handleDurationChange = (val: MatchDuration) => {
    setDuration(val)
    fetchLiveSportyBetMatches(val)
  }

  const handleToggleCompetition = (compId: string) => {
    if (compId === 'ALL') {
      setSelectedCompetitions(['ALL'])
      return
    }
    let next = selectedCompetitions.filter(c => c !== 'ALL')
    if (next.includes(compId)) {
      next = next.filter(c => c !== compId)
      if (next.length === 0) next = ['ALL']
    } else {
      next.push(compId)
    }
    setSelectedCompetitions(next)
  }

  const handleToggleMarketFamily = (famId: string) => {
    if (famId === 'ALL') {
      setSelectedMarketFamilies(['ALL'])
      return
    }
    let next = selectedMarketFamilies.filter(m => m !== 'ALL')
    if (next.includes(famId)) {
      next = next.filter(m => m !== famId)
      if (next.length === 0) next = ['ALL']
    } else {
      next.push(famId)
    }
    setSelectedMarketFamilies(next)
  }

  // ── 1-Click "Surprise Me" Banker Generator (Ensures Diverse Mix) ───────────
  const handleSurpriseMe = () => {
    if (allLivePicks.length === 0) return
    setIsAnalyzing(true)
    setBookingCode(null)
    setBookingError(null)
    setShareUrl(null)

    const fixtureMap = new Map<string, DailySurePick[]>()
    for (const p of allLivePicks) {
      const pSport = (p.sport || 'football').toLowerCase()
      if (sportFilter !== 'all' && pSport !== sportFilter) continue
      if (!isMatchInSelectedCompetitions(p.league, p.tournamentId)) continue
      if (!isMarketFamilyAllowed(p.marketFamily || '', p.marketName, selectedMarketFamilies)) continue
      if (!fixtureMap.has(p.eventId)) fixtureMap.set(p.eventId, [])
      fixtureMap.get(p.eventId)!.push(p)
    }

    const getCompPriority = (p?: DailySurePick) => {
      if (!p) return 0
      const l = (p.league || '').toLowerCase()
      const dataBonus = p.optaStats ? 150 : 0
      if (l.includes('champions league') || l.includes('ucl')) return 1000 + dataBonus
      if (l.includes('nba')) return 950 + dataBonus
      if (l.includes('europa league')) return 900 + dataBonus
      if (l.includes('conference league')) return 850 + dataBonus
      if (l.includes('premier league') || l.includes('euroleague')) return 800 + dataBonus
      if (l.includes('la liga') || l.includes('serie a') || l.includes('bundesliga')) return 750 + dataBonus
      return 100 + dataBonus
    }

    const sortedGroups = [...fixtureMap.values()].sort((a, b) => {
      const pA = getCompPriority(a[0])
      const pB = getCompPriority(b[0])
      if (pA !== pB) return pB - pA
      return (a[0]?.hoursFromNow ?? 48) - (b[0]?.hoursFromNow ?? 48)
    })

    const surprisePicks: DailySurePick[] = []
    const legCount = punterDna.targetProfile === 'safe' ? 4 : punterDna.targetProfile === 'daring' ? 8 : 5
    const familyCounts: Record<string, number> = {}
    const explicitFamilies = selectedMarketFamilies.includes('ALL') ? [] : selectedMarketFamilies

    // Round-robin mix cleanly across user-selected market families (or diverse core families when ALL)
    let pass = 0
    while (surprisePicks.length < legCount && pass < legCount * 2) {
      let addedThisPass = false
      const targetFam = explicitFamilies.length > 0 ? explicitFamilies[pass % explicitFamilies.length] : null

      for (const group of sortedGroups) {
        if (surprisePicks.length >= legCount) break
        if (surprisePicks.some(sp => sp.eventId === group[0]?.eventId)) continue

        const rankedGroup = [...group]
          .filter(p => p.odds >= 1.15 && p.odds <= 2.35 && !p.optaStats?.trapWarning)
          .sort((a, b) => (b.probability || 0) - (a.probability || 0))
        if (rankedGroup.length === 0) continue

        let pickChoice: DailySurePick | undefined
        if (targetFam) {
          pickChoice = rankedGroup.find(p => isMarketFamilyAllowed(p.marketFamily || '', p.marketName, [targetFam]))
        } else {
          // ALL mode: prioritize under-represented smart core families for genuine variety
          pickChoice =
            rankedGroup.find(p => (familyCounts[p.marketFamily || 'other'] || 0) === 0) ||
            rankedGroup.find(p => (familyCounts[p.marketFamily || 'other'] || 0) < 2) ||
            rankedGroup[0]
        }

        if (pickChoice) {
          const fam = pickChoice.marketFamily || 'other'
          familyCounts[fam] = (familyCounts[fam] || 0) + 1
          surprisePicks.push(pickChoice)
          addedThisPass = true
          if (targetFam) break
        }
      }
      if (!addedThisPass && !targetFam) break
      pass++
    }

    if (surprisePicks.length > 0) {
      const results: Record<string, ChallengeResult> = {}
      for (const pick of surprisePicks) {
        results[pick.id] = challengeSelection(pick, allLivePicks)
      }
      setChallengeResults(results)
      setChosenPicks(surprisePicks)
      setHasGenerated(true)
    }
    setIsAnalyzing(false)
  }

  // ── Core Fixture Analysis & Slip Generation ──────────────────────────────
  const handleRunAnalysisAndGenerate = async () => {
    setIsAnalyzing(true)
    setHasGenerated(false)
    setBookingCode(null)
    setBookingError(null)
    setShareUrl(null)
    setAssemblyResult(null)
    setAnalysisProgress({ current: 0, total: 0 })

    try {
      // Step 1: Filter and group live SportyBet markets by fixture
      const fixtureMap = new Map<string, DailySurePick[]>()

      for (const pick of allLivePicks) {
        const pSport = (pick.sport || 'football').toLowerCase()
        if (sportFilter !== 'all' && pSport !== sportFilter) continue
        // Strict competition & user market family filter enforcement
        if (!isMatchInSelectedCompetitions(pick.league, pick.tournamentId)) continue
        if (!isMarketFamilyAllowed(pick.marketFamily || '', pick.marketName, selectedMarketFamilies)) continue

        if (!fixtureMap.has(pick.eventId)) {
          fixtureMap.set(pick.eventId, [])
        }
        fixtureMap.get(pick.eventId)!.push(pick)
      }

      // Sort fixture groups: Champions League, NBA & Elite Leagues First
      const getCompPriority = (picks: DailySurePick[]) => {
        if (!picks || picks.length === 0) return 0
        const l = (picks[0].league || '').toLowerCase()
        const dataBonus = picks[0].optaStats ? 150 : 0
        if (l.includes('champions league') || l.includes('ucl')) return 1000 + dataBonus
        if (l.includes('nba')) return 950 + dataBonus
        if (l.includes('europa league')) return 900 + dataBonus
        if (l.includes('conference league')) return 850 + dataBonus
        if (l.includes('premier league') || l.includes('euroleague')) return 800 + dataBonus
        if (l.includes('la liga') || l.includes('serie a') || l.includes('bundesliga')) return 750 + dataBonus
        return 100 + dataBonus
      }

      const fixturePool = Array.from(fixtureMap.values()).sort((a, b) => {
        const pA = getCompPriority(a)
        const pB = getCompPriority(b)
        if (pA !== pB) return pB - pA
        return (a[0]?.hoursFromNow ?? 48) - (b[0]?.hoursFromNow ?? 48)
      })

      if (fixturePool.length === 0) {
        setChosenPicks([])
        setHasGenerated(true)
        setIsAnalyzing(false)
        return
      }

      setAnalysisProgress({ current: 0, total: fixturePool.length })

      // Step 2: Independently analyze each fixture
      const evaluatedFixtures: FixtureAnalysisResult[] = []
      let processedFixtures = 0
      const risk = currentRisk

      for (const marketsForFixture of fixturePool) {
        const analysis = analyzeFixtureIndependently(
          marketsForFixture,
          selectedMarketFamilies,
          risk.minOdds,
          risk.maxOdds,
          risk.minProb
        )

        evaluatedFixtures.push(analysis)
        processedFixtures++
        setAnalysisProgress({ current: processedFixtures, total: fixturePool.length })

        if (processedFixtures % 2 === 0) {
          await new Promise<void>(resolve => setTimeout(resolve, 0))
        }
      }

      setAnalyzedFixtures(evaluatedFixtures)

      // Step 3: Assemble combination matching Target Multiplier or Top N Games
      const target = useTargetOdds ? targetOdds : undefined
      const gamesLimit = useTargetOdds ? undefined : numGames
      const assembly = assembleTargetOddsTicket(evaluatedFixtures, target, gamesLimit)
      setAssemblyResult(assembly)

      // Step 4: Map qualified fixture selections to DailySurePick format
      let finalPicks: DailySurePick[] = assembly.selectedFixtures
        .filter(f => f.chosenMarket?.rawPick)
        .map(f => {
          const raw = f.chosenMarket!.rawPick
          let badge = raw.badgeLabel || 'Verified Play'
          if (raw.marketId === '60100') badge = '2UP Early Payout'
          else if (raw.badgeLabel?.includes('Asian Over')) badge = raw.badgeLabel
          else if (raw.badgeLabel?.includes('Team Goals') || raw.marketId === '19' || raw.marketId === '20') badge = raw.badgeLabel || 'Individual Team Goals'
          else if (raw.marketId === '10') badge = 'Double Chance'
          else if (raw.marketFamily === 'corners') badge = 'Corners Play'
          else if (raw.marketFamily === 'btts') badge = 'BTTS Signal'
          else if (f.chosenMarket?.selection.includes('Over 1.5')) badge = 'Over 1.5 Goals'
          else if (f.chosenMarket?.selection.includes('Over 2.5')) badge = 'Over 2.5 Goals'
          else if (raw.marketId === '1') badge = '1X2 Straight Win'

          return {
            ...raw,
            market: f.chosenMarket!.selection,
            marketName: f.chosenMarket!.sportyBetMarketName,
            odds: f.chosenMarket!.decimalOdds,
            probability: f.chosenMarket!.modelProbability,
            confidenceScore: Math.round(f.chosenMarket!.modelProbability * 100),
            ev: f.chosenMarket!.ev,
            edge: f.chosenMarket!.edge,
            badgeLabel: badge,
            modelRationale: f.reason,
          }
        })

      // ── Step 5: Intelligent Market Mixing ──────────────────────────────────
      // Case A: User selected 2+ specific markets (e.g. 1X2 + Corners) -> Round-robin mix cleanly across ALL selected markets
      // Case B: User clicked ALL Markets -> Balanced mix across smart core families (no repetitive spam)
      const explicitFamilies = selectedMarketFamilies.includes('ALL') ? [] : selectedMarketFamilies
      if (finalPicks.length >= 2) {
        if (explicitFamilies.length >= 2) {
          // Ensure every chosen family is represented via Round-Robin
          const mixed: DailySurePick[] = [...finalPicks]
          const getTargetCounts = (arr: DailySurePick[]) => {
            const c: Record<string, number> = {}
            for (const x of arr) {
              const fam = x.marketFamily || 'other'
              c[fam] = (c[fam] || 0) + 1
            }
            return c
          }
          // Try swapping over-represented slots with missing selected families from each match's own candidate book
          const counts = getTargetCounts(mixed)
          const minDesired = Math.max(1, Math.floor(mixed.length / explicitFamilies.length))
          for (const wantedFam of explicitFamilies) {
            if ((counts[wantedFam] || 0) >= minDesired) continue
            for (let idx = mixed.length - 1; idx >= 0; idx--) {
              if ((counts[wantedFam] || 0) >= minDesired) break
              const cur = mixed[idx]
              const curFam = cur.marketFamily || 'other'
              if (curFam === wantedFam || (counts[curFam] || 0) <= minDesired) continue

              // Check if THIS match has a qualified candidate inside wantedFam
              const evBook = fixtureMap.get(cur.eventId) || []
              const cand = evBook
                .filter(p =>
                  isMarketFamilyAllowed(p.marketFamily || '', p.marketName, [wantedFam]) &&
                  p.odds >= risk.minOdds * 0.88 &&
                  p.odds <= risk.maxOdds * 1.18 &&
                  (p.probability || 0) >= risk.minProb * 0.88 &&
                  !p.optaStats?.trapWarning
                )
                .sort((a, b) => (b.probability || 0) - (a.probability || 0))[0]
              if (cand) {
                counts[curFam]--
                counts[wantedFam] = (counts[wantedFam] || 0) + 1
                mixed[idx] = cand
              }
            }
          }
          finalPicks = mixed
        } else if (explicitFamilies.length === 0) {
          const coreFamilies = new Set(['early_payout', 'goals', 'double_chance', 'match_result', 'basketball_winner', 'basketball_totals', 'basketball_spread'])
          const maxCore = Math.max(3, Math.ceil(finalPicks.length * 0.36))
          const maxNiche = 2
          const familyCounts: Record<string, number> = {}
          const diverse: DailySurePick[] = []
          const deferred: DailySurePick[] = []

          for (const p of finalPicks) {
            const fam = p.marketFamily || 'other'
            const cap = coreFamilies.has(fam) ? maxCore : maxNiche
            if ((familyCounts[fam] || 0) < cap) {
              familyCounts[fam] = (familyCounts[fam] || 0) + 1
              diverse.push(p)
            } else {
              // Before deferring, try picking an under-represented core market ON THIS SAME FIXTURE!
              const evBook = fixtureMap.get(p.eventId) || []
              const altOnSameMatch = evBook
                .filter(c =>
                  (c.marketFamily || 'other') !== fam &&
                  coreFamilies.has(c.marketFamily || 'other') &&
                  (familyCounts[c.marketFamily || 'other'] || 0) < maxCore &&
                  c.odds >= risk.minOdds * 0.90 &&
                  c.odds <= risk.maxOdds * 1.12 &&
                  (c.probability || 0) >= risk.minProb * 0.92 &&
                  !c.optaStats?.trapWarning
                )
                .sort((a, b) => (b.probability || 0) - (a.probability || 0))[0]
              if (altOnSameMatch) {
                const afam = altOnSameMatch.marketFamily || 'other'
                familyCounts[afam] = (familyCounts[afam] || 0) + 1
                diverse.push(altOnSameMatch)
              } else {
                deferred.push(p)
              }
            }
          }

          if (diverse.length < finalPicks.length) {
            for (const f of evaluatedFixtures) {
              if (diverse.length >= finalPicks.length) break
              if (diverse.some(dp => dp.eventId === f.fixtureId)) continue
              if (f.chosenMarket?.rawPick) {
                const fam = f.chosenMarket.marketFamily || 'other'
                const cap = coreFamilies.has(fam) ? maxCore : maxNiche
                if ((familyCounts[fam] || 0) < cap) {
                  familyCounts[fam] = (familyCounts[fam] || 0) + 1
                  diverse.push({
                    ...f.chosenMarket.rawPick,
                    market: f.chosenMarket.selection,
                    marketName: f.chosenMarket.sportyBetMarketName,
                    odds: f.chosenMarket.decimalOdds,
                    probability: f.chosenMarket.modelProbability,
                    confidenceScore: Math.round(f.chosenMarket.modelProbability * 100),
                    ev: f.chosenMarket.ev,
                    edge: f.chosenMarket.edge,
                    modelRationale: f.reason,
                  })
                }
              }
            }
          }

          while (diverse.length < finalPicks.length && deferred.length > 0) {
            diverse.push(deferred.shift()!)
          }

          finalPicks = diverse
        }
      }

      // Pre-compute AI evidence rationales before showing ticket
      if (finalPicks.length > 0) {
        try {
          const timeoutPromise = new Promise<Record<string, string>>((resolve) =>
            setTimeout(() => resolve({}), 8000)
          )
          const rationales = await Promise.race([
            batchGenerateEvidenceRationales(finalPicks),
            timeoutPromise,
          ])
          if (rationales && Object.keys(rationales).length > 0) {
            finalPicks = finalPicks.map(p => rationales[p.id] ? { ...p, modelRationale: rationales[p.id] } : p)
          }
        } catch {
          // Fallback to pundit reasons
        }

        const challengeVerdicts: Record<string, ChallengeResult> = {}
        for (const pick of finalPicks) {
          challengeVerdicts[pick.id] = challengeSelection(pick, allLivePicks)
        }
        setChallengeResults(challengeVerdicts)
      }

      setChosenPicks(finalPicks)
      setHasGenerated(true)
    } catch (error) {
      console.error('Fixture generation failed:', error)
      setChosenPicks([])
      setHasGenerated(true)
    } finally {
      setAnalysisProgress(null)
      setIsAnalyzing(false)
    }
  }

  // ── Slip Calculations ─────────────────────────────────────────────────────
  const combinedOdds = useMemo(() => {
    if (chosenPicks.length === 0) return 0
    return Number(chosenPicks.reduce((acc, p) => acc * p.odds, 1).toFixed(2))
  }, [chosenPicks])

  const potentialReturn = useMemo(() => {
    return Math.round(stake * combinedOdds)
  }, [stake, combinedOdds])

  const survivalProbability = useMemo(() => {
    if (chosenPicks.length === 0) return 0
    const rawProb = chosenPicks.reduce((acc, p) => acc * (p.probability || 0.78), 1)
    return Math.max(0.1, Number((rawProb * 100).toFixed(1)))
  }, [chosenPicks])

  const handleRemovePick = (pickId: string) => {
    setChosenPicks((prev) => prev.filter((p) => p.id !== pickId))
    setBookingCode(null)
    setBookingError(null)
    setShareUrl(null)
    setChallengeResults((prev) => {
      const next = { ...prev }
      delete next[pickId]
      return next
    })
  }

  const handleApplySwap = (originalPickId: string, newPick: DailySurePick) => {
    const enriched = {
      ...newPick,
      modelRationale: generateEvidenceRationale(newPick, allLivePicks),
    }
    setChosenPicks((prev) =>
      prev.map((p) => (p.id === originalPickId ? enriched : p))
    )
    setBookingCode(null)
    setBookingError(null)
    setShareUrl(null)
    setChallengeResults((prev) => {
      const next = { ...prev }
      delete next[originalPickId]
      return next
    })
  }

  const handleToggleRationale = (pickId: string) => {
    setExpandedRationales(prev => ({
      ...prev,
      [pickId]: !prev[pickId]
    }))
  }

  const handleSelectOutcomeFromModal = (newPick: DailySurePick) => {
    const enriched = {
      ...newPick,
      modelRationale: generateEvidenceRationale(newPick, allLivePicks),
    }
    setChosenPicks((prev) => {
      const idx = prev.findIndex((p) => p.eventId === newPick.eventId)
      if (idx !== -1) {
        const next = [...prev]
        next[idx] = enriched
        return next
      }
      return [...prev, enriched]
    })
    setBookingCode(null)
    setBookingError(null)
    setShareUrl(null)
  }

  // ── SportyBet Booking Code API ────────────────────────────────────────────
  const handleGenerateRealBookingCode = async () => {
    if (chosenPicks.length === 0) return
    setIsBooking(true)
    setBookingError(null)
    setBookingCode(null)
    setShareUrl(null)
    setShowCodeModal(true)

    const selections = chosenPicks.map((p) => {
      let specifier = p.specifier ? String(p.specifier).trim() : ''
      if (!specifier) {
        const mName = (p.marketName || '').toLowerCase()
        if (mName.includes('over') || mName.includes('under') || mName.includes('corner') || mName.includes('handicap') || mName.includes('margin')) {
          const full = (p.marketName + ' ' + p.market).toLowerCase()
          const m = full.match(/(\d+\.\d+)/)
          if (m) {
            specifier = `total=${m[1]}`
          }
        }
      }
      const item: any = {
        eventId: String(p.eventId),
        marketId: String(p.marketId),
        outcomeId: String(p.outcomeId),
      }
      if (specifier && specifier !== '') {
        item.specifier = specifier
      }
      return item
    })

    const payload = { selections, outcomes: selections, device: 'web', source: 'betslip' }

    try {
      let res = await fetch('/api/local/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => null)

      if (!res || !res.ok) {
        res = await fetch('/api/book', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => null)
      }

      if (!res || !res.ok) {
        res = await fetch('/api/sportybet/orders/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => null)
      }

      if (!res || !res.ok) {
        res = await fetch('http://localhost:3001/book', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => null)
      }

      if (res) {
        const data = await res.json().catch(() => null)
        const code = data?.shareCode || data?.data?.shareCode || data?.shareURL?.split('shareCode=')?.[1] || data?.data?.shareURL?.split('shareCode=')?.[1]
        
        if (code) {
          setBookingCode(code)
          setShareUrl(data.shareURL || data.data?.shareURL || data.shareUrl || `https://www.sportybet.com/ng/m/sport/football?shareCode=${code}`)
          return
        } else {
          setBookingError(data?.error || data?.message || data?.msg || 'SportyBet was unable to generate a booking code for these selections')
        }
      } else {
        setBookingError('SportyBet booking service temporarily unreachable. Try again.')
      }
    } catch (err: any) {
      setBookingError(err?.message || 'Error communicating with booking service')
    } finally {
      setIsBooking(false)
    }
  }

  const handleCopyCode = async () => {
    if (!bookingCode) return
    try {
      await navigator.clipboard.writeText(bookingCode)
      setCopiedCode(true)
      setTimeout(() => setCopiedCode(false), 2000)
    } catch {
      // ignore
    }
  }

  const handleCopySummary = async () => {
    const lines = [
      `ODDS FACTORY ${currentRisk.label.toUpperCase()} ACCA (${todayDateString.toUpperCase()})`,
      `Total Odds: ${combinedOdds.toFixed(2)}x • Win Chance: ${survivalProbability}%`,
      `Stake: ₦${stake.toLocaleString()} • Return: ₦${potentialReturn.toLocaleString()}`,
      bookingCode ? `SportyBet Booking Code: ${bookingCode}` : '',
      '',
      ...chosenPicks.map(
        (p, i) =>
          `${i + 1}. ${p.matchLabel} (${p.league})\n   Selection: ${p.market} @${p.odds.toFixed(2)} (${p.kickoff})\n   Why: ${p.modelRationale || 'Statistical matchup advantage and pricing support'}`
      ),
      '',
      'Generated with Odds Factory',
    ]
      .filter(Boolean)
      .join('\n')

    try {
      await navigator.clipboard.writeText(lines)
      setCopiedSummary(true)
      setTimeout(() => setCopiedSummary(false), 2000)
    } catch {
      // ignore
    }
  }

  const handleSendToAudit = () => {
    if (!onSendToAudit || chosenPicks.length === 0) return
    const legs: SlipLeg[] = chosenPicks.map((p) => ({
      id: p.id,
      matchId: p.eventId,
      matchLabel: p.matchLabel,
      sport: 'football',
      profile: 'balanced',
      market: p.market,
      odds: p.odds,
      probability: p.probability || 0.75,
      ev: p.ev || 0.05,
      tier: (p.confidenceTier === 1 ? 1 : p.confidenceTier === 2 ? 2 : 3) as 1 | 2 | 3,
      rationale: p.modelRationale || 'Form and tactical superiority',
      rawSelection: {
        eventId: p.eventId,
        marketId: p.marketId,
        outcomeId: p.outcomeId,
        specifier: p.specifier,
      },
    }))

    const slip: Slip = {
      id: `slip-${Date.now()}`,
      name: `Odds Factory Multi (${combinedOdds.toFixed(2)}x)`,
      mode: 'single_acca',
      legs,
      combinedOdds,
      survivalProbability,
      createdAt: new Date().toISOString(),
      stakePercent: 10,
      stakeAmount: stake,
      status: 'pending',
    }

    onSendToAudit(slip)
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto px-2 sm:px-4 font-sans pb-12">
      {/* ── Top Hero Banner (Matching Dashboard Style) ─────────────────────── */}
      <section className="relative overflow-hidden rounded-[18px] bg-[#183b2d] text-white p-6 sm:p-8 min-h-[160px] flex flex-col justify-between shadow-xs border border-[#2d5543]">
        <div 
          className="absolute -right-[195px] -top-[245px] w-[470px] h-[470px] rounded-full border-[90px] border-[#dfff46]/10 pointer-events-none"
          aria-hidden="true"
        />

        <div className="relative z-10 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/10 text-[#dfff46] border border-white/15 text-[10px] font-mono font-bold tracking-wider uppercase">
              <span className="w-1.5 h-1.5 rounded-full bg-[#dfff46] animate-pulse" />
              Live SportyBet Feed
            </span>
            <span className="text-[11px] text-[#b4d4bd] font-mono">
              {allLivePicks.length} active markets · {discoveredCompetitions.length || '30+'} dynamic leagues {isLiveConnected && lastFeedTime ? `· synced ${new Date(lastFeedTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
            </span>
          </div>

          <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white m-0">
            Odds Factory <span className="text-[#dfff46]">Punter Engine</span>
          </h2>
          <p className="text-xs sm:text-[13px] text-[#c7d8cc] max-w-xl leading-relaxed m-0">
            Live Football &amp; Basketball predictions backed by match stats, form, H2H, and market consensus—with direct SportyBet booking.
          </p>
        </div>

        <div className="relative z-10 flex items-center gap-2.5 pt-4 flex-wrap">
          <button
            type="button"
            onClick={() => setShowPunterKycModal(true)}
            className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white border border-white/20 font-bold text-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            title="Configure your betting style DNA"
          >
            <i className="fa-solid fa-dna text-[#dfff46]" />
            <span>DNA: {punterDna.targetProfile.toUpperCase()}</span>
          </button>

          <button
            type="button"
            onClick={handleSurpriseMe}
            disabled={isAnalyzing}
            className="px-4 py-2 rounded-xl bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs transition-transform active:scale-95 cursor-pointer shadow-xs flex items-center gap-1.5"
            title="1-Click Balanced Copy-Trade Slip"
          >
            <i className="fa-solid fa-dice" />
            <span>Surprise Me</span>
          </button>
        </div>
      </section>

      {/* ── Control Box: Condition Selectors (Clean Light Design) ─────────── */}
      <section className="bg-white border border-[#e3e9e5] rounded-[18px] p-5 sm:p-6 space-y-6 shadow-xs">
        <div className="flex items-center justify-between border-b border-[#e3e9e5] pb-3 flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="w-6 h-6 rounded-lg bg-[#183b2d] text-[#dfff46] flex items-center justify-center font-mono font-bold text-xs">
              <i className="fa-solid fa-sliders text-[11px]" />
            </span>
            <h3 className="text-sm font-extrabold text-[#16201c] tracking-tight">
              Configure Accumulator Parameters
            </h3>
          </div>
          <span className="text-[11px] font-mono text-zinc-500">
            {isLoadingLive
              ? 'Scanning Football & Basketball live lines…'
              : optaStatsMeta.verified > 0
              ? `${optaStatsMeta.verified} Data-Verified Games Ready`
              : 'Live Sports Feed Ready'}
          </span>
        </div>

        {/* 0. Sport Selector (Builder: Football + Basketball) */}
        <div className="space-y-2">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <i className="fa-solid fa-futbol text-[#183b2d]" />
              <span>Sport Focus</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-400 font-normal">Builder supports Football &amp; Basketball</span>
          </label>
          <div className="flex items-center gap-2 flex-wrap">
            {([
              { id: 'all', label: 'All (Football + Basketball)', icon: 'fa-solid fa-layer-group' },
              { id: 'football', label: 'Football Only', icon: 'fa-solid fa-futbol' },
              { id: 'basketball', label: 'Basketball Only', icon: 'fa-solid fa-basketball' },
            ] as const).map((sp) => {
              const count = sp.id === 'all'
                ? new Set(allLivePicks.map(p => p.eventId)).size
                : new Set(allLivePicks.filter(p => (p.sport || 'football').toLowerCase() === sp.id).map(p => p.eventId)).size
              const active = sportFilter === sp.id
              return (
                <button
                  key={sp.id}
                  type="button"
                  onClick={() => {
                    setSportFilter(sp.id)
                    setSelectedCompetitions(['ALL'])
                    setSelectedMarketFamilies(['ALL'])
                  }}
                  className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-2 border ${
                    active
                      ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs'
                      : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#33463c] border-[#e3e9e5]'
                  }`}
                >
                  <i className={sp.icon} />
                  <span>{sp.label}</span>
                  <span className={`text-[10px] font-mono px-1.5 rounded ${active ? 'bg-white/15 text-[#dfff46]' : 'bg-zinc-200 text-zinc-700'}`}>
                    {count}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        {autoExpandNote && !feedError && (
          <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-900 flex items-center gap-2">
            <i className="fa-solid fa-wand-magic-sparkles text-emerald-600 shrink-0" />
            <span>{autoExpandNote}</span>
          </div>
        )}

        {feedError && (
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center justify-between gap-3">
            <span>
              <i className="fa-solid fa-triangle-exclamation mr-1.5 text-amber-600" />
              {feedError}
            </span>
            <button
              type="button"
              onClick={() => fetchLiveSportyBetMatches(duration)}
              className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-bold text-[11px] shrink-0 cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {/* 1. Date & Timeframe Selector */}
        <div className="space-y-2">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <i className="fa-regular fa-calendar text-[#183b2d]" />
              <span>Match Timeframe & Kickoff Horizon</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-400 font-normal">Choose slate</span>
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
            {dateOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleDurationChange(opt.id)}
                className={`p-3 rounded-xl text-left border transition-all cursor-pointer flex flex-col justify-between ${
                  duration === opt.id
                    ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                    : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#22332a] border-[#e3e9e5]'
                }`}
              >
                <div className="flex items-center gap-1.5 font-extrabold text-xs">
                  <i className={`${opt.icon} ${duration === opt.id ? 'text-[#dfff46]' : opt.iconColor} text-xs`} />
                  <span className="truncate">{opt.label}</span>
                </div>
                <div className={`text-[10px] font-mono mt-1 truncate ${duration === opt.id ? 'text-[#b4d4bd]' : 'text-zinc-500'}`}>
                  {opt.sub}
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* 2. Dynamic SportyBet Markets Discovered (100% Live From Feed) */}
        {(() => {
          const visibleSportPicks = sportFilter === 'all'
            ? allLivePicks
            : allLivePicks.filter(p => (p.sport || 'football').toLowerCase() === sportFilter)
          const visibleMarkets = sportFilter === 'all'
            ? discoveredMarkets
            : discoveredMarkets.filter(m =>
                sportFilter === 'basketball'
                  ? String(m.id).startsWith('basketball')
                  : !String(m.id).startsWith('basketball')
              )
          const visibleComps = sportFilter === 'all'
            ? discoveredCompetitions
            : discoveredCompetitions.filter(c => {
                if (c.sport) return c.sport.toLowerCase() === sportFilter
                return visibleSportPicks.some(p => p.league === c.name || (p.tournamentId && p.tournamentId === c.id))
              })

          return (
            <>
              <div className="space-y-2.5 pt-2 border-t border-[#e3e9e5]">
                <div className="flex items-center justify-between text-xs font-bold text-[#35483f] flex-wrap gap-2">
                  <span className="flex items-center gap-1.5">
                    <i className="fa-solid fa-layer-group text-[#183b2d]" />
                    <span>Choose Markets (Live Discovery)</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className={`font-mono text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      selectedMarketFamilies.includes('ALL')
                        ? 'bg-[#eef5f0] text-[#183b2d]'
                        : 'bg-[#183b2d] text-[#dfff46]'
                    }`}>
                      {selectedMarketFamilies.includes('ALL')
                        ? `All ${visibleMarkets.length || ''} Markets (Auto-Mix)`
                        : `Strict: ${selectedMarketFamilies.length} Selected`}
                    </span>
                    {!selectedMarketFamilies.includes('ALL') && (
                      <button
                        type="button"
                        onClick={() => handleToggleMarketFamily('ALL')}
                        className="text-[10px] font-bold text-rose-600 hover:text-rose-800 underline cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => handleToggleMarketFamily('ALL')}
                    className={`px-3 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                      selectedMarketFamilies.includes('ALL')
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                        : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                    }`}
                  >
                    <i className={`fa-solid ${selectedMarketFamilies.includes('ALL') ? 'fa-circle-check text-[#dfff46]' : 'fa-layer-group text-zinc-400'} text-[11px]`} />
                    <span>ALL Markets (Auto-Mix)</span>
                    <span className={`text-[9px] font-mono px-1.5 rounded ${selectedMarketFamilies.includes('ALL') ? 'bg-white/15 text-[#dfff46]' : 'bg-zinc-100 text-zinc-500'}`}>
                      {visibleSportPicks.length}
                    </span>
                  </button>
                  {visibleMarkets.map((mkt) => {
                    const isSelected = selectedMarketFamilies.includes(mkt.id)
                    return (
                      <button
                        key={mkt.id}
                        type="button"
                        onClick={() => handleToggleMarketFamily(mkt.id)}
                        title={`${mkt.desc} (${(mkt.examples || []).join(', ')})`}
                        className={`px-3 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                          isSelected
                            ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                            : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                        }`}
                      >
                        <i className={`fa-solid ${isSelected ? 'fa-square-check text-[#dfff46]' : 'fa-square text-zinc-300'} text-[11px]`} />
                        <span>{mkt.label}</span>
                        <span className={`text-[9px] font-mono px-1.5 rounded ${isSelected ? 'bg-white/15 text-[#dfff46]' : 'bg-zinc-100 text-zinc-500'}`}>
                          {mkt.fixtureCount}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 3. Dynamic Competition Filter (100% Dynamic from live book) */}
              <div className="space-y-2.5 pt-2 border-t border-[#e3e9e5]">
                <div className="flex items-center justify-between text-xs font-bold text-[#35483f] flex-wrap gap-2">
                  <span className="flex items-center gap-1.5">
                    <i className="fa-solid fa-trophy text-amber-500" />
                    <span>Competitions in Selected Slate</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className={`font-mono text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      selectedCompetitions.includes('ALL')
                        ? 'bg-[#eef5f0] text-[#183b2d]'
                        : 'bg-[#183b2d] text-[#dfff46]'
                    }`}>
                      {selectedCompetitions.includes('ALL') ? 'All Active Leagues' : `${selectedCompetitions.length} League${selectedCompetitions.length > 1 ? 's' : ''} Active`}
                    </span>
                    {!selectedCompetitions.includes('ALL') && (
                      <button
                        type="button"
                        onClick={() => handleToggleCompetition('ALL')}
                        className="text-[10px] font-bold text-rose-600 hover:text-rose-800 underline cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap max-h-48 overflow-y-auto no-scrollbar">
                  <button
                    type="button"
                    onClick={() => handleToggleCompetition('ALL')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                      selectedCompetitions.includes('ALL')
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                        : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                    }`}
                  >
                    <i className={`fa-solid ${selectedCompetitions.includes('ALL') ? 'fa-circle-check text-[#dfff46]' : 'fa-earth-africa text-zinc-400'} text-xs`} />
                    <span>All Active Leagues</span>
                  </button>
                  {visibleComps.map((comp) => {
                    const isSelected = selectedCompetitions.includes(comp.id) || selectedCompetitions.includes(comp.name)
                    return (
                      <button
                        key={comp.id}
                        type="button"
                        onClick={() => handleToggleCompetition(comp.id)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                          isSelected
                            ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                            : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                        }`}
                      >
                        <i className={`fa-solid ${isSelected ? 'fa-square-check text-[#dfff46]' : 'fa-trophy text-amber-500/80'} text-xs`} />
                        <span>{comp.name}</span>
                        <span className={`text-[9px] font-mono px-1 rounded ${isSelected ? 'bg-white/20 text-[#dfff46]' : 'bg-zinc-100 text-zinc-500'}`}>
                          {comp.eventCount}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </>
          )
        })()}

        {/* 4. Ticket Strategy Mode: Target Multiplier vs Number of Games */}
        <div className="pt-2 border-t border-[#e3e9e5] space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="text-xs font-bold text-[#35483f] flex items-center gap-1.5">
              <i className="fa-solid fa-crosshairs text-blue-600" />
              <span>Ticket Multiplier & Strategy</span>
            </div>
            <div className="flex items-center gap-1 p-0.5 bg-zinc-100 rounded-xl border border-zinc-200">
              <button
                type="button"
                onClick={() => setUseTargetOdds(true)}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  useTargetOdds ? 'bg-white text-zinc-950 shadow-xs' : 'text-zinc-500 hover:text-zinc-800'
                }`}
              >
                Target Multiplier (~{targetOdds}x)
              </button>
              <button
                type="button"
                onClick={() => setUseTargetOdds(false)}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  !useTargetOdds ? 'bg-white text-zinc-950 shadow-xs' : 'text-zinc-500 hover:text-zinc-800'
                }`}
              >
                Number of Games ({numGames} Legs)
              </button>
            </div>
          </div>

          {useTargetOdds ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                {[
                  { val: 2, label: '2x Double' },
                  { val: 3, label: '3x Core' },
                  { val: 5, label: '5x Solid' },
                  { val: 10, label: '10x Standard' },
                  { val: 20, label: '20x Boom' },
                  { val: 50, label: '50x Mega' },
                  { val: 100, label: '100x Longshot' },
                ].map((m) => (
                  <button
                    key={m.val}
                    type="button"
                    onClick={() => {
                      setTargetOdds(m.val)
                      setCustomOddsInput(String(m.val))
                    }}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                      targetOdds === m.val
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs'
                        : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#33463c] border-[#e3e9e5]'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
                <div className="flex items-center gap-1 bg-[#f8faf8] border border-[#e3e9e5] rounded-xl px-2.5 py-1">
                  <span className="text-xs text-zinc-500 font-mono">Custom:</span>
                  <input
                    type="number"
                    min="1.5"
                    max="500"
                    step="0.5"
                    value={customOddsInput}
                    onChange={(e) => {
                      setCustomOddsInput(e.target.value)
                      const parsed = parseFloat(e.target.value)
                      if (!isNaN(parsed) && parsed >= 1.2) setTargetOdds(parsed)
                    }}
                    className="w-16 bg-transparent text-xs font-mono font-bold text-zinc-950 focus:outline-none"
                    placeholder="e.g. 25"
                  />
                  <span className="text-xs font-mono font-bold text-zinc-400">x</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                {[3, 4, 5, 6, 8, 10, 12, 15, 20].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setNumGames(n)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                      numGames === n
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs'
                        : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#33463c] border-[#e3e9e5]'
                    }`}
                  >
                    {n} games
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 5. Risk Strategy Profiles */}
        <div className="pt-2 border-t border-[#e3e9e5] space-y-2">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <i className="fa-solid fa-shield-halved text-[#183b2d]" />
              <span>Risk Profile & Selection Confidence</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-400 font-normal">
              ~{currentRisk.minOdds.toFixed(2)}–{currentRisk.maxOdds.toFixed(2)}x per leg
            </span>
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {([1, 2, 3] as RiskLevel[]).map((lvl) => {
              const r = RISK_CONFIG[lvl]
              const isSelected = riskLevel === lvl
              return (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setRiskLevel(lvl)}
                  className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer space-y-1.5 ${
                    isSelected
                      ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                      : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#22332a] border-[#e3e9e5]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className={`text-[10px] font-mono font-black uppercase tracking-wider px-2 py-0.5 rounded-md ${
                      isSelected ? 'bg-white/15 text-[#dfff46]' : 'bg-zinc-200 text-zinc-700'
                    }`}>
                      {r.tag}
                    </span>
                    <span className="flex items-center gap-1.5">
                      {isSelected && (
                        <span className="text-[9px] font-mono font-extrabold text-[#dfff46] uppercase">ACTIVE ✓</span>
                      )}
                      <i className={`${r.icon} ${isSelected ? 'text-[#dfff46]' : r.color} text-sm`} />
                    </span>
                  </div>
                  <div className="font-black text-sm">{r.label}</div>
                  <p className={`text-[11px] leading-relaxed ${isSelected ? 'text-[#c7d8cc]' : 'text-zinc-500'}`}>
                    {r.desc}
                  </p>
                </button>
              )
            })}
          </div>
        </div>

        {/* Active Setup Summary Strip — Clear view of what is chosen or not */}
        <div className="p-3.5 rounded-xl bg-[#f4f8f5] border border-[#cde0d4] space-y-2">
          <div className="flex items-center justify-between flex-wrap gap-2 text-[11px]">
            <span className="font-extrabold text-[#183b2d] flex items-center gap-1.5">
              <i className="fa-solid fa-sliders text-emerald-700" />
              <span>Your Active Filter Summary</span>
            </span>
            {(sportFilter !== 'all' || !selectedMarketFamilies.includes('ALL') || !selectedCompetitions.includes('ALL')) && (
              <button
                type="button"
                onClick={() => {
                  setSportFilter('all')
                  setSelectedMarketFamilies(['ALL'])
                  setSelectedCompetitions(['ALL'])
                }}
                className="text-[10px] font-bold text-rose-600 hover:text-rose-800 underline cursor-pointer"
              >
                Reset All Filters
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
            <span className="px-2.5 py-1 rounded-lg bg-[#183b2d] text-[#dfff46] font-bold">
              Sport: {sportFilter === 'all' ? 'Football + Basketball' : sportFilter === 'football' ? 'Football Only' : 'Basketball Only'}
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-white border border-[#d6e3db] text-[#183b2d] font-bold">
              Slate: {dateOptions.find((d) => d.id === duration)?.label || duration}
            </span>
            {selectedMarketFamilies.includes('ALL') ? (
              <span className="px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-900 font-bold border border-emerald-200">
                Markets: ALL (Balanced Mix)
              </span>
            ) : (
              selectedMarketFamilies.map((mfId) => {
                const label = discoveredMarkets.find((m) => m.id === mfId)?.label || mfId.replace(/_/g, ' ')
                return (
                  <button
                    key={mfId}
                    type="button"
                    onClick={() => handleToggleMarketFamily(mfId)}
                    title="Click to remove this market filter"
                    className="px-2.5 py-1 rounded-lg bg-[#183b2d] text-white font-bold inline-flex items-center gap-1.5 cursor-pointer hover:bg-[#234f3d]"
                  >
                    <span>Market: {label}</span>
                    <i className="fa-solid fa-xmark text-[9px] text-[#dfff46]" />
                  </button>
                )
              })
            )}
            {selectedCompetitions.includes('ALL') ? (
              <span className="px-2.5 py-1 rounded-lg bg-white border border-[#d6e3db] text-[#33463c] font-semibold">
                Leagues: All
              </span>
            ) : (
              selectedCompetitions.map((cid) => {
                const cname = discoveredCompetitions.find((c) => c.id === cid || c.name === cid)?.name || cid
                return (
                  <button
                    key={cid}
                    type="button"
                    onClick={() => handleToggleCompetition(cid)}
                    title="Click to remove this league"
                    className="px-2.5 py-1 rounded-lg bg-amber-100 text-amber-950 border border-amber-300 font-bold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <span>{cname}</span>
                    <i className="fa-solid fa-xmark text-[9px]" />
                  </button>
                )
              })
            )}
            <span className="px-2.5 py-1 rounded-lg bg-white border border-[#d6e3db] text-[#183b2d] font-bold">
              Risk: {currentRisk.label} · {useTargetOdds ? `~${targetOdds}x Target` : `${numGames} Games`}
            </span>
          </div>
        </div>

        {/* Primary Action Buttons */}
        <div className="pt-3 border-t border-[#e3e9e5] flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="text-xs text-zinc-500 font-mono">
            Est. Target: <b className="text-[#16201c] font-bold">{useTargetOdds ? `~${targetOdds}x` : `~${estimatedOdds.toFixed(2)}x`}</b>
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={handleSurpriseMe}
              disabled={isAnalyzing}
              className="px-4 py-3.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-800 font-black text-xs transition-colors cursor-pointer flex items-center justify-center gap-1.5 shrink-0"
              title="1-Click Balanced Copy-Trade Slip"
            >
              <i className="fa-solid fa-dice text-sm" />
              <span>Surprise Me</span>
            </button>

            <button
              type="button"
              onClick={handleRunAnalysisAndGenerate}
              disabled={isAnalyzing}
              className="flex-1 sm:flex-initial px-8 py-3.5 rounded-xl bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-extrabold text-sm transition-transform active:scale-95 cursor-pointer shadow-xs flex items-center justify-center gap-2"
            >
              {isAnalyzing ? (
                <>
                  <i className="fa-solid fa-circle-notch fa-spin text-sm" />
                  <span>Analyzing Fixtures ({analysisProgress ? `${analysisProgress.current}/${analysisProgress.total}` : 'Processing…'})</span>
                </>
              ) : (
                <>
                  <i className="fa-solid fa-bolt text-sm text-[#dfff46]" />
                  <span>Generate Accumulator</span>
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {/* ── Generated Selections Slip (Clean Light Card Design) ─────────── */}
      {hasGenerated && (
        <section className="space-y-4 animate-in fade-in duration-200">
          {/* Slip Summary Header Card (Forest Green Accent) */}
          <div className="p-6 rounded-[18px] bg-[#183b2d] text-white border border-[#2d5543] shadow-xs space-y-4">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-[#2d5543] pb-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-[#dfff46] animate-pulse" />
                  <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-[#dfff46]">
                    Verified Selections Ticket
                  </span>
                </div>
                <h3 className="text-xl sm:text-2xl font-extrabold text-white">
                  {chosenPicks.length} Selections (@{combinedOdds.toFixed(2)}x Multiplier)
                </h3>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleCopySummary}
                  className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs transition-colors cursor-pointer flex items-center gap-1.5 border border-white/15"
                >
                  <i className={`fa-solid ${copiedSummary ? 'fa-check text-[#dfff46]' : 'fa-copy'}`} />
                  <span>{copiedSummary ? 'Copied Slip!' : 'Copy Summary'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleGenerateRealBookingCode}
                  disabled={isBooking || chosenPicks.length === 0}
                  className="px-5 py-2 rounded-xl bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                >
                  <i className="fa-solid fa-ticket" />
                  <span>{isBooking ? 'Booking…' : 'Get SportyBet Code'}</span>
                </button>
              </div>
            </div>

            {/* Key Numbers Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543] space-y-0.5">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase">Total Multiplier</span>
                <div className="text-xl sm:text-2xl font-mono font-black text-[#dfff46]">
                  @{combinedOdds.toFixed(2)}x
                </div>
              </div>

              <div className="p-3.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543] space-y-0.5">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase">Estimated Return</span>
                <div className="text-xl sm:text-2xl font-mono font-black text-emerald-400">
                  ₦{potentialReturn.toLocaleString()}
                </div>
              </div>

              <div className="p-3.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543] space-y-0.5">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase">Model Probability</span>
                <div className="text-xl sm:text-2xl font-mono font-black text-white">
                  {survivalProbability}%
                </div>
              </div>

              <div className="p-3.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543] space-y-0.5">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase">Stake Amount</span>
                <div className="flex items-center gap-1">
                  <span className="text-xs text-[#b4d4bd]">₦</span>
                  <input
                    type="number"
                    min="100"
                    step="500"
                    value={stake}
                    onChange={(e) => setStake(Math.max(100, Number(e.target.value)))}
                    className="w-20 bg-transparent text-sm sm:text-base font-mono font-bold text-white focus:outline-none"
                  />
                </div>
              </div>
            </div>

            {/* Assembly Explanation */}
            {assemblyResult && (
              <div className="p-3 rounded-xl bg-[#0f271e]/50 border border-[#2d5543] text-xs text-[#c7d8cc] leading-relaxed">
                <span className="font-bold text-[#dfff46] mr-1.5">Strategy Verdict:</span>
                {assemblyResult.explanation}
              </div>
            )}
          </div>

          {/* Individual Matches List */}
          <div className="space-y-3">
            {chosenPicks.map((pick, index) => {
              const challenge = challengeResults[pick.id]
              const isExpanded = !!expandedRationales[pick.id]
              const analysis = analyzedFixtures.find(f => f.fixtureId === pick.eventId)
              const opta = pick.optaStats

              return (
                <div
                  key={pick.id}
                  className="p-5 rounded-2xl bg-white border border-[#e3e9e5] hover:border-[#b4d4bd] shadow-xs transition-all space-y-3"
                >
                  {/* Top Match Info Row (wraps cleanly on mobile — zero overlap) */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-[#e3e9e5] pb-3">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                      <span className="w-5 h-5 rounded-full bg-[#f8faf8] text-[#183b2d] font-mono font-bold text-[11px] flex items-center justify-center shrink-0 border border-[#e3e9e5]">
                        {index + 1}
                      </span>
                      {opta && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold shrink-0">
                          <i className="fa-solid fa-check-double text-[9px]" />
                          Data Verified
                        </span>
                      )}
                      <span className="text-xs font-bold text-[#16201c] truncate max-w-[180px] sm:max-w-none">
                        {pick.league}
                      </span>
                      <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                        • {pick.kickoff}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setInspectInitialTab('intelligence')
                          setInspectingPick(pick)
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 border border-zinc-200 transition-colors cursor-pointer"
                      >
                        <i className="fa-solid fa-chart-simple mr-1 text-emerald-600" />
                        Inspect
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setInspectInitialTab('booming')
                          setInspectingPick(pick)
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-[#183b2d] bg-[#eef5f1] hover:bg-[#dfeee5] border border-[#c7ded0] transition-colors cursor-pointer"
                      >
                        <i className="fa-solid fa-arrows-rotate mr-1" />
                        Change Market
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemovePick(pick.id)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-rose-600 hover:bg-rose-50 border border-rose-200 transition-colors cursor-pointer"
                        title="Remove game from ticket"
                      >
                        <i className="fa-solid fa-trash-can" />
                      </button>
                    </div>
                  </div>

                  {/* Teams & Chosen Market */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <h4 className="text-base font-extrabold text-[#16201c] tracking-tight">
                        {pick.homeTeam} <span className="font-normal text-xs text-zinc-400">vs</span> {pick.awayTeam}
                      </h4>
                      <div className="flex items-center gap-2 flex-wrap text-xs">
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#eef5f1] text-[#183b2d] border border-[#c7ded0] font-mono font-bold text-[11px]">
                          {pick.badgeLabel || 'Verified Play'}
                        </span>
                        <span className="text-zinc-700 font-bold">
                          {pick.market}
                        </span>
                        <span className="text-zinc-400 text-[11px]">
                          ({pick.marketName})
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center sm:flex-col sm:items-end justify-between sm:justify-start gap-2 sm:gap-1 pt-2 sm:pt-0 border-t sm:border-t-0 border-[#f0f3f0] shrink-0">
                      <span className="text-xl sm:text-2xl font-mono font-black text-[#16201c]">
                        @{pick.odds.toFixed(2)}
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-[#f2f7ef] border border-[#d7e6cf] text-[10px] font-mono font-bold text-[#183b2d]">
                        {Math.round((pick.optaStats?.optaProb || pick.probability || 0.75) * 100)}% Win Chance
                      </span>
                    </div>
                  </div>

                  {/* Concise Statistical & Match Facts Breakdown */}
                  <div className="p-3.5 rounded-xl bg-[#f8faf8] border border-[#e3e9e5] text-xs text-[#2b3a32] leading-relaxed space-y-1.5">
                    <div>
                      <span className="font-bold text-[#16201c] mr-1.5">Why This Pick:</span>
                      {pick.modelRationale || 'Match profile and current market pricing support this selection.'}
                    </div>
                    {opta && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1.5 border-t border-[#e3e9e5]/80 text-[10px] font-mono text-[#33463c]">
                        {(pick.sport || 'football').toLowerCase() === 'basketball' ? (
                          <>
                            {opta.projectedTotalXg != null && (
                              <span>Projected Total: <strong>{opta.projectedTotalXg} pts</strong></span>
                            )}
                          </>
                        ) : (
                          <>
                            {opta.projectedTotalXg != null && (
                              <span>Expected Goals: <strong>{opta.projectedTotalXg}</strong></span>
                            )}
                            {opta.projectedCorners != null && (
                              <span>Projected Corners: <strong>{opta.projectedCorners}</strong></span>
                            )}
                          </>
                        )}
                        {opta.homeFormStr && opta.awayFormStr && (
                          <span>Form: <strong>{opta.homeFormStr}</strong> vs <strong>{opta.awayFormStr}</strong></span>
                        )}
                        {typeof opta.edge === 'number' && (
                          <span className={opta.edge >= 0 ? 'text-emerald-700 font-bold' : 'text-zinc-500'}>
                            Profit Edge: {opta.edge >= 0 ? '+' : ''}{(opta.edge * 100).toFixed(1)}%
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Clean Alternative Boom Suggestion Card */}
                  {challenge && challenge.action === 'REPLACE' && challenge.recommendedAlternative && (
                    <div className="p-3.5 rounded-xl bg-[#eef6f0] border border-[#c5e0cd] text-xs text-[#16201c] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="font-extrabold flex items-center gap-1.5 text-[#183b2d]">
                          <i className="fa-solid fa-fire text-amber-500" />
                          <span>{challenge.title}</span>
                        </div>
                        <div className="text-[11px] text-[#33463c]">
                          {challenge.explanation}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleApplySwap(pick.id, challenge.recommendedAlternative!)}
                        className="px-3.5 py-2 rounded-xl bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-extrabold text-xs transition-colors cursor-pointer shrink-0 shadow-2xs"
                      >
                        Swap to {challenge.recommendedAlternative.market} (@{challenge.recommendedAlternative.odds.toFixed(2)})
                      </button>
                    </div>
                  )}

                  {/* Alternatives Expander */}
                  {analysis && analysis.alternativesConsidered && analysis.alternativesConsidered.length > 0 && (
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => handleToggleRationale(pick.id)}
                        className="text-[11px] font-bold text-zinc-500 hover:text-zinc-800 flex items-center gap-1 cursor-pointer"
                      >
                        <i className={`fa-solid ${isExpanded ? 'fa-chevron-up' : 'fa-chevron-down'} text-[9px]`} />
                        <span>{isExpanded ? 'Hide' : 'View'} alternative markets for this game ({analysis.alternativesConsidered.length})</span>
                      </button>

                      {isExpanded && (
                        <div className="mt-2.5 space-y-1.5 pl-2 border-l-2 border-zinc-200">
                          {analysis.alternativesConsidered.map((alt, aIdx) => (
                            <div key={aIdx} className="text-xs text-zinc-600 flex items-center justify-between gap-2">
                              <span>{alt.market} — <b>{alt.selection}</b> (@{alt.decimalOdds.toFixed(2)})</span>
                              <span className="text-[10px] text-zinc-400 font-mono truncate">{alt.reasonNotChosen}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* Bottom Action Bar */}
          <div className="p-5 rounded-[18px] bg-[#183b2d] text-white border border-[#2d5543] shadow-xs flex flex-col sm:flex-row items-center justify-between gap-4">
            <div>
              <div className="text-xs text-[#b4d4bd] font-mono">
                Accumulator: <b className="text-white">{chosenPicks.length} Selections</b> · Multiplier: <b className="text-[#dfff46]">@{combinedOdds.toFixed(2)}x</b>
              </div>
              <div className="text-sm font-black text-emerald-400">
                ₦{stake.toLocaleString()} Stake → ₦{potentialReturn.toLocaleString()} Est. Return
              </div>
            </div>

            <div className="flex items-center gap-2.5 w-full sm:w-auto">
              <button
                type="button"
                onClick={handleCopySummary}
                className="flex-1 sm:flex-initial px-4 py-3 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs transition-colors cursor-pointer flex items-center justify-center gap-1.5 border border-white/20"
              >
                <i className={`fa-solid ${copiedSummary ? 'fa-check text-[#dfff46]' : 'fa-copy'}`} />
                <span>{copiedSummary ? 'Copied Slip!' : 'Copy Summary'}</span>
              </button>

              <button
                type="button"
                onClick={handleGenerateRealBookingCode}
                disabled={isBooking || chosenPicks.length === 0}
                className="flex-1 sm:flex-initial px-6 py-3 rounded-xl bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs transition-colors cursor-pointer shadow-xs flex items-center justify-center gap-2"
              >
                <i className="fa-solid fa-ticket text-sm" />
                <span>{isBooking ? 'Booking…' : 'Get SportyBet Code'}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ── SportyBet Booking Code Modal ──────────────────────────────────── */}
      {showCodeModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setShowCodeModal(false)}
        >
          <div
            className="max-w-md w-full p-6 space-y-4 bg-white border border-[#e3e9e5] rounded-3xl shadow-xl animate-in zoom-in-95 duration-200 relative"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#e3e9e5] pb-3">
              <div className="flex items-center gap-2">
                <span className="w-8 h-8 rounded-xl bg-[#183b2d] text-[#dfff46] flex items-center justify-center text-sm font-black">
                  <i className="fa-solid fa-ticket" />
                </span>
                <div>
                  <h3 className="text-base font-extrabold text-[#16201c]">SportyBet Booking Code</h3>
                  <span className="text-[10px] font-mono text-zinc-400">Direct SportyBet integration</span>
                </div>
              </div>
              <button
                onClick={() => setShowCodeModal(false)}
                className="w-8 h-8 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-500 flex items-center justify-center text-xs font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            {isBooking ? (
              <div className="py-8 text-center space-y-3">
                <i className="fa-solid fa-circle-notch fa-spin text-3xl text-[#183b2d]" />
                <div className="text-sm font-bold text-zinc-900">
                  Booking selections with SportyBet…
                </div>
                <p className="text-xs text-zinc-500">
                  Securing live SportyBet booking code for your accumulator.
                </p>
              </div>
            ) : bookingCode ? (
              <div className="space-y-4">
                <div className="bg-[#f8faf8] border border-[#e3e9e5] rounded-2xl p-5 text-center space-y-1.5">
                  <span className="text-[10px] uppercase font-bold text-zinc-400 tracking-wider">
                    Booking Code
                  </span>
                  <div className="text-4xl font-mono font-black tracking-widest text-[#16201c] select-all">
                    {bookingCode}
                  </div>
                  <span className="text-[11px] text-zinc-500 font-semibold block">
                    Valid on SportyBet App & Web
                  </span>
                </div>

                <div className="space-y-2">
                  <button
                    onClick={handleCopyCode}
                    className="w-full py-3.5 px-4 bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-extrabold text-sm rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs"
                  >
                    <i className={`fa-solid ${copiedCode ? 'fa-check' : 'fa-copy'}`} />
                    <span>{copiedCode ? 'Copied Code!' : 'Copy Booking Code'}</span>
                  </button>

                  {shareUrl && (
                    <a
                      href={shareUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full py-3 px-4 bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs rounded-xl transition-all flex items-center justify-center gap-2 text-center shadow-xs"
                    >
                      <i className="fa-solid fa-arrow-up-right-from-square text-xs" />
                      <span>Open Direct on SportyBet</span>
                    </a>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      const shareText = `Odds Factory Accumulator on SportyBet!\nBooking Code: ${bookingCode}\nTotal Multiplier: @${combinedOdds.toFixed(2)}x\n${shareUrl || ''}`
                      window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`, '_blank')
                    }}
                    className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs"
                  >
                    <i className="fa-brands fa-whatsapp text-sm" />
                    <span>Share on WhatsApp</span>
                  </button>

                  <button
                    onClick={handleSendToAudit}
                    className="w-full py-2.5 px-4 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <i className="fa-solid fa-wand-magic-sparkles text-emerald-600" />
                    <span>Open in Slip Auditor & Editor</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="py-4 space-y-3">
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 leading-relaxed max-h-36 overflow-y-auto">
                  <span className="font-bold block mb-1">Notice:</span>
                  {bookingError
                    ? (bookingError.length > 200 ? bookingError.slice(0, 200) + '…' : bookingError)
                    : 'Odds shifted on SportyBet. Re-roll to get an instantly active slip.'}
                </div>
                <button
                  onClick={() => {
                    setShowCodeModal(false)
                    handleRunAnalysisAndGenerate()
                  }}
                  className="w-full py-3 px-4 bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-bold text-xs rounded-xl cursor-pointer"
                >
                  ↻ Re-Roll Fresh Active Games
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Match Intelligence Modal ──────────────────────────────────────── */}
      {inspectingPick && (
        <MatchIntelligenceModal
          matchPick={inspectingPick}
          allEventPicks={allLivePicks}
          initialTab={inspectInitialTab}
          onSelectOutcome={handleSelectOutcomeFromModal}
          onClose={() => setInspectingPick(null)}
        />
      )}

      {/* ── Punter KYC DNA Modal ──────────────────────────────────────────── */}
      {showPunterKycModal && (
        <PunterKycModal
          isOpen={showPunterKycModal}
          onClose={() => setShowPunterKycModal(false)}
          currentDna={punterDna}
          onSave={(newDna: PunterDna) => setPunterDna(newDna)}
        />
      )}
    </div>
  )
}
