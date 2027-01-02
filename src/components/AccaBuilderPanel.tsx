import { useState, useMemo, useEffect, useCallback, useRef } from 'react'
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
  diagnoseEmptyAccaFilter,
  isMarketFamilyAllowed,
  type EmptyFilterDiagnosis,
  type FixtureAnalysisResult,
  type TargetOddsAssemblyResult
} from '../engine/fixtureAnalyzer'
import { explainMarketInPlainEnglish } from '../engine/allowedMarkets'
import { batchGenerateEvidenceRationales } from '../engine/geminiService'
import { PunterKycModal, DEFAULT_PUNTER_DNA, type PunterDna } from './PunterKycModal'
import { CompactBanner, StatusPill, UiIcon, type SemanticIconName } from './ui/PremiumPrimitives'
import { computeSlipMetrics, computeSlipWinChancePct } from '../utils/probabilityLabels'

interface Props {
  onSendToAudit?: (slip: Slip) => void
}

export type MatchDuration = 'today' | 'tomorrow' | 'today_tomorrow' | 'midnight' | '3days' | 'weekend' | '1week'
export type RiskLevel = 1 | 2 | 3

export interface RiskConfig {
  label: string
  tag: string
  icon: SemanticIconName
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
    label: 'Safe',
    tag: 'SAFE',
    icon: 'shield_check',
    color: 'text-emerald-700',
    badgeBg: 'bg-emerald-50',
    badgeBorder: 'border-emerald-200',
    trackColor: '#10B981',
    tiers: [1],
    minOdds: 1.18,
    maxOdds: 1.58,
    minProb: 0.63,
    desc: '',
  },
  2: {
    label: 'Medium',
    tag: 'MEDIUM',
    icon: 'scale',
    color: 'text-blue-700',
    badgeBg: 'bg-blue-50',
    badgeBorder: 'border-blue-200',
    trackColor: '#3B82F6',
    tiers: [1, 2],
    minOdds: 1.28,
    maxOdds: 1.95,
    minProb: 0.52,
    desc: '',
  },
  3: {
    label: 'Risky',
    tag: 'RISKY',
    icon: 'flame',
    color: 'text-amber-700',
    badgeBg: 'bg-amber-50',
    badgeBorder: 'border-amber-200',
    trackColor: '#F59E0B',
    tiers: [2, 3],
    minOdds: 1.65,
    maxOdds: 2.95,
    minProb: 0.42,
    desc: '',
  },
}

function getEffectiveRiskForSport(
  baseRisk: RiskConfig,
  riskLvl: RiskLevel,
  sport: 'football' | 'basketball' | 'ice_hockey' | 'all',
  target?: number
): RiskConfig {
  const isNonFootballSport = sport === 'basketball' || sport === 'ice_hockey'
  if (!isNonFootballSport) return baseRisk
  if (riskLvl === 1) {
    return {
      ...baseRisk,
      minOdds: 1.12,
      maxOdds: target && target >= 25 ? 2.50 : 2.00,
      minProb: target && target >= 25 ? 0.40 : 0.48,
    }
  }
  if (riskLvl === 2) {
    return { ...baseRisk, minOdds: 1.15, maxOdds: 2.95, minProb: 0.36 }
  }
  return { ...baseRisk, minOdds: 1.25, maxOdds: 3.80, minProb: 0.28 }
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
  const [selectedSport, setSelectedSport] = useState<'football' | 'basketball' | 'ice_hockey' | 'all'>('football')
  const [duration, setDuration] = useState<MatchDuration>('today')
  const [recentPickKeys, setRecentPickKeys] = useState<Set<string>>(() => new Set())
  const [leagueScopeMode, setLeagueScopeMode] = useState<'top10' | 'all'>('top10')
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
  const [emptyDiagnosis, setEmptyDiagnosis] = useState<EmptyFilterDiagnosis | null>(null)
  const [expandedRationales, setExpandedRationales] = useState<Record<string, boolean>>({})
  const [challengeResults, setChallengeResults] = useState<Record<string, ChallengeResult>>({})
  const [inspectingPick, setInspectingPick] = useState<DailySurePick | null>(null)
  const [inspectInitialTab, setInspectInitialTab] = useState<'intelligence' | 'booming'>('intelligence')

  // ── Booking Code State ────────────────────────────────────────────────────
  const [isBooking, setIsBooking] = useState(false)
  const [bookingCode, setBookingCode] = useState<string | null>(null)
  const [bookingError, setBookingError] = useState<string | null>(null)
  const [failedBookingLegIndices, setFailedBookingLegIndices] = useState<number[]>([])
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [showCodeModal, setShowCodeModal] = useState(false)
  const [showHighRiskWarning, setShowHighRiskWarning] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [copiedSummary, setCopiedSummary] = useState(false)

  // ── Date Options with Professional Icons ──────────────────────────────────
  interface DateOptionItem {
    id: MatchDuration
    label: string
    sub: string
    icon: SemanticIconName
    iconColor: string
  }

  const dateOptions = useMemo<DateOptionItem[]>(() => {
    const now = new Date()
    const todayStr = now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    const tomorrow = new Date(now.getTime() + 86400000)
    const tmrwStr = tomorrow.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })

    const options: Array<{
      id: MatchDuration
      label: string
      sub: string
      icon: SemanticIconName
      iconColor: string
    }> = [
      { id: 'weekend', label: 'Big Weekend Slate', sub: 'Fri–Sun European action', icon: 'flame', iconColor: 'text-amber-500' },
      { id: 'today', label: `Today (${todayStr})`, sub: 'Today (WAT)', icon: 'lightning', iconColor: 'text-emerald-600' },
      { id: 'tomorrow', label: `Tomorrow (${tmrwStr})`, sub: 'Tomorrow (WAT)', icon: 'sun', iconColor: 'text-amber-500' },
      { id: 'today_tomorrow', label: 'Today & Tomorrow', sub: '48h merged slate', icon: 'calendar', iconColor: 'text-blue-500' },
      { id: 'midnight', label: 'Midnight Overnight', sub: '00:00 – 09:30 WAT strict', icon: 'moon', iconColor: 'text-indigo-500' },
      { id: '3days', label: 'Next 3 Days', sub: 'Midweek & weekend', icon: 'crosshair', iconColor: 'text-purple-500' },
      { id: '1week', label: '7-Day Longshot', sub: 'Full week acca', icon: 'calendar', iconColor: 'text-emerald-600' },
    ]
    return options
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

  // ── Fetch Real Live Matches from SportyBet + OFI Engine (Strict No-Fallback) ──
  const fetchSeqRef = useRef(0)
  const fetchLiveSportyBetMatches = useCallback(
    async (
      selectedDuration: MatchDuration = duration,
      sportMode: 'football' | 'basketball' | 'ice_hockey' | 'all' = selectedSport
    ) => {
      const reqId = ++fetchSeqRef.current
      setIsLoadingLive(true)
      setFeedError(null)
      setAutoExpandNote(null)

      const fetchEndpoint = async (dur: string, sp: string) => {
        const isProd = import.meta.env.PROD
        let activeBm = 'sportybet'
        try {
          activeBm = /^football/i.test(localStorage.getItem('odds_factory_bookmaker_pref') || '') ? 'football' : 'sportybet'
        } catch {}
        const qs = `duration=${encodeURIComponent(dur)}&sport=${encodeURIComponent(sp)}&bookmaker=${encodeURIComponent(activeBm)}`
        const urls = isProd
          ? [`/api/today-sure-picks?${qs}`]
          : [
              `/api/local/today-sure-picks?${qs}`,
              `/api/today-sure-picks?${qs}`,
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
        let data = await fetchEndpoint(selectedDuration, sportMode)
        if (reqId !== fetchSeqRef.current) return
        // Automatic single silent retry on cold serverless start before surfacing error
        if (!data) {
          await new Promise((r) => setTimeout(r, 900))
          if (reqId !== fetchSeqRef.current) return
          data = await fetchEndpoint(selectedDuration, sportMode)
          if (reqId !== fetchSeqRef.current) return
        }

        // If a tight daytime horizon returned < 20 games, widen to 48h/72h — NEVER widen strict 'midnight'
        const distinctFixturesCount = data?.picks ? new Set(data.picks.map((p: DailySurePick) => p.eventId)).size : 0
        if (
          data &&
          distinctFixturesCount < 20 &&
          selectedDuration !== 'midnight' &&
          selectedDuration !== '3days' &&
          selectedDuration !== '1week' &&
          selectedDuration !== 'weekend'
        ) {
          const fallbackHorizon = selectedDuration === 'today' ? 'today_tomorrow' : '3days'
          const wider = await fetchEndpoint(fallbackHorizon, sportMode)
          if (reqId !== fetchSeqRef.current) return
          if (wider && wider.picks.length > data.picks.length) {
            data = { ...wider, autoExpandedFrom: selectedDuration }
          }
        }

        if (data && Array.isArray(data.picks)) {
          if (reqId !== fetchSeqRef.current) return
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
            setFeedError(
              selectedDuration === 'midnight'
                ? 'No upcoming matches in the strict 00:00–09:30 WAT midnight window for this sport right now. Try switching to All 3 Sports (Football, Basketball & Ice Hockey).'
                : 'No qualifying upcoming matches are currently available for this selection. Please check back soon.'
            )
          }
          setIsLoadingLive(false)
          return
        }
      } catch {
        // Handled cleanly below without fabricated fallback data
      }

      if (reqId !== fetchSeqRef.current) return
      setAllLivePicks([])
      setDiscoveredCompetitions([])
      setDiscoveredMarkets([])
      setOptaStatsMeta({ verified: 0, skipped: 0 })
      setFeedError('Unable to reach the live SportyBet & stats feed right now.')
      setIsLiveConnected(false)
      setIsLoadingLive(false)
    },
    [duration, selectedSport]
  )

  useEffect(() => {
    fetchLiveSportyBetMatches(duration, selectedSport)
  }, [duration, selectedSport, fetchLiveSportyBetMatches])

  useEffect(() => {
    const onBmChange = () => {
      fetchLiveSportyBetMatches(duration, selectedSport)
    }
    window.addEventListener('odds-factory-bookmaker-changed', onBmChange)
    return () => window.removeEventListener('odds-factory-bookmaker-changed', onBmChange)
  }, [duration, selectedSport, fetchLiveSportyBetMatches])

  const handleDurationChange = (val: MatchDuration) => {
    setDuration(val)
  }

  const handleSportChange = (sp: 'football' | 'basketball' | 'ice_hockey' | 'all') => {
    setSelectedSport(sp)
    setSelectedCompetitions(['ALL'])
    setSelectedMarketFamilies(['ALL'])
    if (sp !== 'football') {
      setLeagueScopeMode('all')
      if (duration === 'today') {
        setDuration('today_tomorrow')
      }
    }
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

    const surpriseRisk = getEffectiveRiskForSport(currentRisk, riskLevel, selectedSport)
    const isNonFootballSelected = selectedSport === 'basketball' || selectedSport === 'ice_hockey'
    let fixtureMap = new Map<string, DailySurePick[]>()
    const buildSurpriseMap = (useTop10: boolean) => {
      const m = new Map<string, DailySurePick[]>()
      for (const p of allLivePicks) {
        if (useTop10 && !p.isTop10League) continue
        if (!isMatchInSelectedCompetitions(p.league, p.tournamentId)) continue
        if (!isMarketFamilyAllowed(p.marketFamily || '', p.marketName, selectedMarketFamilies, p.marketId, p.market)) continue
        if (!m.has(p.eventId)) m.set(p.eventId, [])
        m.get(p.eventId)!.push(p)
      }
      return m
    }
    const top10Only = leagueScopeMode === 'top10' && selectedCompetitions.includes('ALL')
    fixtureMap = buildSurpriseMap(top10Only)
    if (fixtureMap.size === 0 && top10Only && isNonFootballSelected) {
      fixtureMap = buildSurpriseMap(false)
    }

    const getCompPriority = (p?: DailySurePick) => {
      if (!p) return 0
      const dataBonus = p.optaStats ? 150 : 0
      if (p.isTop10League) return 950 + (p.leaguePriority || 0) * 0.1 + dataBonus
      return (p.leaguePriority || 250) + dataBonus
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

        const groupIsNonFootball = group[0]?.sport === 'basketball' || group[0]?.sport === 'ice_hockey'
        const gRisk =
          selectedSport === 'all' && groupIsNonFootball
            ? getEffectiveRiskForSport(currentRisk, riskLevel, group[0].sport as 'basketball' | 'ice_hockey')
            : surpriseRisk
        const rankedGroup = [...group]
          .filter(p => p.odds >= gRisk.minOdds && p.odds <= gRisk.maxOdds && (p.probability || 0) >= gRisk.minProb && !p.optaStats?.trapWarning)
          .sort((a, b) => (b.probability || 0) - (a.probability || 0))
        if (rankedGroup.length === 0) continue

        let pickChoice: DailySurePick | undefined
        if (targetFam) {
          pickChoice = rankedGroup.find(p => isMarketFamilyAllowed(p.marketFamily || '', p.marketName, [targetFam], p.marketId, p.market))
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
      setEmptyDiagnosis(null)
      setChosenPicks(surprisePicks)
      setHasGenerated(true)
    } else {
      const allRiskSpecs = ([1, 2, 3] as RiskLevel[]).map((lvl) => {
        const eff = getEffectiveRiskForSport(RISK_CONFIG[lvl], lvl, selectedSport)
        return {
          level: lvl,
          label: eff.label,
          minOdds: eff.minOdds,
          maxOdds: eff.maxOdds,
          minProb: eff.minProb,
        }
      })
      setEmptyDiagnosis(
        diagnoseEmptyAccaFilter({
          allLivePicks,
          selectedMarketFamilies,
          leagueScopeMode,
          selectedCompetitions,
          currentRisk: allRiskSpecs[riskLevel - 1],
          allRiskConfigs: allRiskSpecs,
          isCompetitionSelected: isMatchInSelectedCompetitions,
        })
      )
      setChosenPicks([])
      setHasGenerated(true)
    }
    setIsAnalyzing(false)
  }

  // ── Core Fixture Analysis & Slip Generation ──────────────────────────────
  const handleRunAnalysisAndGenerate = async (overrides?: {
    leagueScopeMode?: 'top10' | 'all'
    selectedCompetitions?: string[]
    riskLevel?: RiskLevel
  }) => {
    const activeScopeMode = overrides?.leagueScopeMode ?? leagueScopeMode
    const activeComps = overrides?.selectedCompetitions ?? selectedCompetitions
    const activeRiskLevel = overrides?.riskLevel ?? riskLevel
    const activeRisk = RISK_CONFIG[activeRiskLevel]
    const isNonFootballSport = selectedSport === 'basketball' || selectedSport === 'ice_hockey'
    const target = useTargetOdds ? targetOdds : undefined
    const gamesLimit = useTargetOdds ? undefined : numGames

    const isCompAllowed = (leagueName: string, tournamentId?: string) => {
      if (activeComps.includes('ALL') || activeComps.length === 0) return true
      const l = (leagueName || '').toLowerCase()
      for (const sel of activeComps) {
        if (tournamentId && tournamentId === sel) return true
        if (l.includes(sel.toLowerCase())) return true
      }
      return false
    }

    setIsAnalyzing(true)
    setHasGenerated(false)
    setEmptyDiagnosis(null)
    setBookingCode(null)
    setBookingError(null)
    setShareUrl(null)
    setAssemblyResult(null)
    setAnalysisProgress({ current: 0, total: 0 })

    const computeDiagnosis = () => {
      const allRiskSpecs = ([1, 2, 3] as RiskLevel[]).map((lvl) => {
        const eff = getEffectiveRiskForSport(RISK_CONFIG[lvl], lvl, selectedSport, target)
        return {
          level: lvl,
          label: eff.label,
          minOdds: eff.minOdds,
          maxOdds: eff.maxOdds,
          minProb: eff.minProb,
        }
      })
      return diagnoseEmptyAccaFilter({
        allLivePicks,
        selectedMarketFamilies,
        leagueScopeMode: activeScopeMode,
        selectedCompetitions: activeComps,
        currentRisk: allRiskSpecs[activeRiskLevel - 1],
        allRiskConfigs: allRiskSpecs,
        isCompetitionSelected: isCompAllowed,
      })
    }

    try {
      // Step 1: Filter live markets cleanly — auto-relax Top 10 ONLY for basketball/ice hockey when 0 top10 fixtures exist
      const buildFixtureMap = (useTop10: boolean) => {
        const m = new Map<string, DailySurePick[]>()
        for (const pick of allLivePicks) {
          if (useTop10 && !pick.isTop10League) continue
          if (!isCompAllowed(pick.league, pick.tournamentId)) continue
          if (!isMarketFamilyAllowed(pick.marketFamily || '', pick.marketName, selectedMarketFamilies, pick.marketId, pick.market)) continue
          if (!m.has(pick.eventId)) m.set(pick.eventId, [])
          m.get(pick.eventId)!.push(pick)
        }
        return m
      }

      const applyTop10 = activeScopeMode === 'top10' && activeComps.includes('ALL')
      let fixtureMap = buildFixtureMap(applyTop10)
      if (fixtureMap.size === 0 && applyTop10 && isNonFootballSport) {
        fixtureMap = buildFixtureMap(false)
      }

      const getCompPriority = (picks: DailySurePick[]) => {
        if (!picks || picks.length === 0) return 0
        const first = picks[0]
        const dataBonus = first.optaStats ? 150 : 0
        if (first.isTop10League) return 950 + (first.leaguePriority || 0) * 0.1 + dataBonus
        return (first.leaguePriority || 250) + dataBonus
      }

      const fixturePool = Array.from(fixtureMap.values()).sort((a, b) => {
        const pA = getCompPriority(a)
        const pB = getCompPriority(b)
        if (pA !== pB) return pB - pA
        return (a[0]?.hoursFromNow ?? 48) - (b[0]?.hoursFromNow ?? 48)
      })

      if (fixturePool.length === 0) {
        setEmptyDiagnosis(computeDiagnosis())
        setChosenPicks([])
        setHasGenerated(true)
        setIsAnalyzing(false)
        return
      }

      setAnalysisProgress({ current: 0, total: fixturePool.length })

      // Step 2: Independently analyze each fixture (using sport-appropriate odds/probability thresholds)
      const effectiveRisk = getEffectiveRiskForSport(activeRisk, activeRiskLevel, selectedSport, target)

      const runFixtureEvalPass = async (minO: number, maxO: number, minP: number) => {
        const results: FixtureAnalysisResult[] = []
        let doneCount = 0
        for (const marketsForFixture of fixturePool) {
          const fixtureSport = marketsForFixture[0]?.sport
          const fixtureIsNonFootball = fixtureSport === 'basketball' || fixtureSport === 'ice_hockey'
          const fMinO = selectedSport === 'all' && fixtureIsNonFootball ? Math.min(minO, 1.12) : minO
          const fMaxO = selectedSport === 'all' && fixtureIsNonFootball ? Math.max(maxO, 2.85) : maxO
          const fMinP = selectedSport === 'all' && fixtureIsNonFootball ? Math.min(minP, 0.40) : minP
          const analysis = analyzeFixtureIndependently(
            marketsForFixture,
            selectedMarketFamilies,
            fMinO,
            fMaxO,
            fMinP
          )
          results.push(analysis)
          doneCount++
          setAnalysisProgress({ current: doneCount, total: fixturePool.length })
          if (doneCount % 2 === 0) {
            await new Promise<void>(resolve => setTimeout(resolve, 0))
          }
        }
        return results
      }

      let risk = effectiveRisk
      let evaluatedFixtures = await runFixtureEvalPass(risk.minOdds, risk.maxOdds, risk.minProb)

      // Step 3: Assemble combination matching Target Multiplier or Top N Games
      let assembly = assembleTargetOddsTicket(evaluatedFixtures, target, gamesLimit)

      // Non-football empty-result fallback pass so valid Basketball / Ice Hockey fixtures aren't starved
      if (isNonFootballSport && assembly.selectedFixtures.length === 0) {
        const fallbackRisk = { ...risk, minOdds: 1.10, maxOdds: 3.20, minProb: 0.36 }
        const fallbackEval = await runFixtureEvalPass(fallbackRisk.minOdds, fallbackRisk.maxOdds, fallbackRisk.minProb)
        const fallbackAssembly = assembleTargetOddsTicket(fallbackEval, target, gamesLimit)
        if (fallbackAssembly.selectedFixtures.length > 0) {
          risk = fallbackRisk
          evaluatedFixtures = fallbackEval
          assembly = fallbackAssembly
        }
      }

      // If chasing a high target multiplier (e.g. 50x / 100x) and strict risk cut off too many fixtures,
      // automatically widen the odds/prob window so the user's target odds is not artificially strangled.
      if (target && target >= 20 && assembly.achievedOdds < target * 0.72) {
        const widenedRisk = {
          ...risk,
          minOdds: 1.12,
          maxOdds: Math.max(risk.maxOdds, isNonFootballSport ? 3.50 : 2.85),
          minProb: Math.min(risk.minProb, isNonFootballSport ? 0.32 : 0.44),
        }
        const widenedEval = await runFixtureEvalPass(widenedRisk.minOdds, widenedRisk.maxOdds, widenedRisk.minProb)
        const widenedAssembly = assembleTargetOddsTicket(widenedEval, target, gamesLimit)
        if (widenedAssembly.achievedOdds > assembly.achievedOdds) {
          risk = widenedRisk
          evaluatedFixtures = widenedEval
          assembly = widenedAssembly
        }
      }

      setAnalyzedFixtures(evaluatedFixtures)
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
      // Case B: User clicked ALL Markets on Football -> Balanced mix across all core families (never choke Basketball/Hockey)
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
                  !(String(p.market || '').toLowerCase() === 'over 0.5 goals' && String(p.marketId || '') === '18') &&
                  isMarketFamilyAllowed(p.marketFamily || '', p.marketName, [wantedFam], p.marketId, p.market) &&
                  p.odds >= risk.minOdds &&
                  p.odds <= risk.maxOdds &&
                  (p.probability || 0) >= risk.minProb &&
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
        } else if (explicitFamilies.length === 0 && !isNonFootballSport) {
          const coreFamilies = new Set(['early_payout', 'goals', 'double_chance', 'match_result', 'corners', 'halves', 'team_goals', 'handicap', 'btts', 'dnb'])
          const diversePoolFamilies = new Set(['early_payout', 'goals', 'double_chance', 'match_result', 'corners', 'halves', 'team_goals', 'handicap', 'btts', 'dnb', 'combos', 'cards'])
          const maxCore = Math.max(2, Math.ceil(finalPicks.length * 0.28))
          const maxNiche = Math.max(2, Math.ceil(finalPicks.length * 0.22))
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
              // Before deferring, try picking an under-represented diversified market ON THIS SAME FIXTURE!
              const evBook = fixtureMap.get(p.eventId) || []
              const altOnSameMatch = evBook
                .filter(c =>
                  !(String(c.market || '').toLowerCase() === 'over 0.5 goals' && String(c.marketId || '') === '18') &&
                  (c.marketFamily || 'other') !== fam &&
                  diversePoolFamilies.has(c.marketFamily || 'other') &&
                  (familyCounts[c.marketFamily || 'other'] || 0) < (coreFamilies.has(c.marketFamily || 'other') ? maxCore : maxNiche) &&
                  c.odds >= risk.minOdds &&
                  c.odds <= risk.maxOdds &&
                  (c.probability || 0) >= risk.minProb &&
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

      // Rotate away from recently shown pick+market pairs when an equally sure alternative exists
      if (recentPickKeys.size > 0 && finalPicks.length > 0) {
        finalPicks = finalPicks.map((p) => {
          const key = `${p.eventId}:${p.marketId}:${p.outcomeId}:${p.specifier || ''}`
          if (!recentPickKeys.has(key)) return p
          const analysis = evaluatedFixtures.find((a) => a.fixtureId === p.eventId)
          const freshAlt = (analysis?.qualifiedAlternatives || []).find((alt) => {
            const altKey = `${p.eventId}:${alt.rawPick.marketId}:${alt.rawPick.outcomeId}:${alt.rawPick.specifier || ''}`
            return !recentPickKeys.has(altKey) &&
              alt.decimalOdds >= risk.minOdds &&
              alt.decimalOdds <= risk.maxOdds &&
              alt.modelProbability >= risk.minProb
          })
          if (!freshAlt) return p
          return {
            ...freshAlt.rawPick,
            probability: freshAlt.modelProbability,
            confidenceScore: Math.round(freshAlt.modelProbability * 100),
            ev: freshAlt.ev,
            edge: freshAlt.edge,
            modelRationale: analysis?.reason || freshAlt.rawPick.modelRationale,
          }
        })
      }

      setRecentPickKeys((prev) => {
        const next = new Set(prev)
        for (const p of finalPicks) {
          next.add(`${p.eventId}:${p.marketId}:${p.outcomeId}:${p.specifier || ''}`)
        }
        return next.size > 150 ? new Set(Array.from(next).slice(-90)) : next
      })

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

      if (finalPicks.length === 0) {
        setEmptyDiagnosis(computeDiagnosis())
      } else {
        setEmptyDiagnosis(null)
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
    return computeSlipWinChancePct(chosenPicks)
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

  // ── SportyBet Booking Code API (with High-Risk Confirmation Warning) ──────
  const isHighRiskSlip =
    combinedOdds >= 15 ||
    chosenPicks.length >= 8 ||
    (survivalProbability !== null && survivalProbability < 15)

  const handleRequestBookCode = () => {
    if (chosenPicks.length === 0) return
    if (isHighRiskSlip) {
      setShowHighRiskWarning(true)
      return
    }
    void handleGenerateRealBookingCode()
  }

  const handleGenerateRealBookingCode = async () => {
    if (chosenPicks.length === 0) return
    setIsBooking(true)
    setBookingError(null)
    setFailedBookingLegIndices([])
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
      if (p.estimateStartTime != null) {
        item.estimateStartTime = p.estimateStartTime
      }
      return item
    })

    let activeBm = 'sportybet'
    try {
      activeBm = /^football/i.test(localStorage.getItem('odds_factory_bookmaker_pref') || '') ? 'football' : 'sportybet'
    } catch {}
    const payload = { selections, outcomes: selections, device: 'web', source: 'betslip', bookmaker: activeBm }

    try {
      const bookEndpoints = import.meta.env.PROD
        ? ['/api/book']
        : ['/api/local/book', '/api/book', '/api/sportybet/orders/share', 'http://localhost:3001/book']
      let res: Response | null = null
      for (const ep of bookEndpoints) {
        const candidate = await fetch(ep, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => null)
        if (candidate && candidate.ok) {
          res = candidate
          break
        }
      }

      if (res) {
        const data = await res.json().catch(() => null)
        const code = data?.shareCode || data?.data?.shareCode || data?.shareURL?.split('shareCode=')?.[1] || data?.data?.shareURL?.split('shareCode=')?.[1]
        
        if (code) {
          setBookingCode(code)
          setFailedBookingLegIndices([])
          setShareUrl(data.shareURL || data.data?.shareURL || data.shareUrl || `https://www.sportybet.com/ng/m/sport/football?shareCode=${code}`)
          return
        } else {
          if (Array.isArray(data?.failedLegIndices) && data.failedLegIndices.length > 0) {
            setFailedBookingLegIndices(data.failedLegIndices.filter((n: unknown) => typeof n === 'number'))
          }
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
    const legs: SlipLeg[] = chosenPicks.map((p) => {
      const hasProb = typeof p.probability === 'number' && Number.isFinite(p.probability) && p.probability > 0
      return {
        id: p.id,
        matchId: p.eventId,
        matchLabel: p.matchLabel,
        sport: p.sport || 'football',
        profile: 'balanced',
        market: p.market,
        odds: p.odds,
        probability: hasProb ? p.probability : 0,
        ev: typeof p.ev === 'number' && Number.isFinite(p.ev) ? p.ev : 0,
        tier: (p.confidenceTier === 1 ? 1 : p.confidenceTier === 2 ? 2 : 3) as 1 | 2 | 3,
        rationale: p.modelRationale || '',
        rawSelection: {
          eventId: p.eventId,
          marketId: p.marketId,
          outcomeId: p.outcomeId,
          specifier: p.specifier,
          estimateStartTime: p.estimateStartTime ?? null,
        },
      }
    })

    const slip: Slip = {
      id: `slip-${Date.now()}`,
      name: `Odds Factory Multi (${combinedOdds.toFixed(2)}x)`,
      mode: 'single_acca',
      legs,
      combinedOdds,
      survivalProbability: survivalProbability ?? 0,
      createdAt: new Date().toISOString(),
      stakePercent: 10,
      stakeAmount: stake,
      status: 'pending',
    }

    onSendToAudit(slip)
  }

  return (
    <div className="space-y-4 max-w-6xl mx-auto px-1 sm:px-3 font-sans pb-10">
      <CompactBanner
        eyebrow={
          <>
            <span className="w-1.5 h-1.5 rounded-full bg-[#dfff46] animate-pulse" />
            <span>
              Live Feed · {allLivePicks.length} markets · {discoveredCompetitions.length || '30+'} leagues
              {isLiveConnected && lastFeedTime ? ` · ${new Date(lastFeedTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
            </span>
          </>
        }
        title={
          <>
            Model <span className="text-[#dfff46]">Picks</span>
          </>
        }
        actions={
          <>
            <button
              type="button"
              onClick={() => setShowPunterKycModal(true)}
              className="h-9 px-3 rounded-[10px] bg-white/10 hover:bg-white/15 text-white border border-white/20 font-bold text-xs transition-colors flex items-center gap-1.5 cursor-pointer"
              title="Set your preferences"
            >
              <UiIcon name="dna" size={14} className="text-[#dfff46]" />
              <span>DNA</span>
            </button>
            <button
              type="button"
              onClick={handleSurpriseMe}
              disabled={isAnalyzing}
              className="h-9 px-3.5 rounded-[10px] bg-[#dfff46] hover:bg-[#d2f23a] text-[#0f1914] font-black text-xs transition-transform active:scale-95 cursor-pointer shadow-xs flex items-center gap-1.5"
            >
              <UiIcon name="dice" size={14} />
              <span>Quick Pick</span>
            </button>
          </>
        }
      />

      {/* ── Control Box: Condition Selectors ─────────── */}
      <section className="bg-white border border-[#e3e9e5] rounded-2xl p-4 sm:p-5 space-y-4 shadow-xs">
        <div className="flex items-center justify-between border-b border-[#e3e9e5] pb-2.5 flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="w-6 h-6 rounded-lg bg-[#183b2d] text-[#dfff46] flex items-center justify-center">
              <UiIcon name="sliders" size={13} />
            </span>
            <h3 className="text-sm font-extrabold text-[#0f1914] tracking-tight m-0">
              Setup
            </h3>
          </div>
          <span className="text-[11px] font-mono text-zinc-500">
            {isLoadingLive
              ? 'Loading…'
              : optaStatsMeta.verified > 0
              ? `${optaStatsMeta.verified} games`
              : 'Ready'}
          </span>
        </div>

        {/* 0. Leagues */}
        <div className="space-y-1.5">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <UiIcon name="trophy" size={14} className="text-[#123326]" />
              <span>Leagues</span>
            </span>
          </label>
          <div className="flex items-center gap-1.5 flex-wrap">
            {([
              { id: 'top10', label: 'Top 10', icon: 'crown' as SemanticIconName },
              { id: 'all', label: 'All Leagues', icon: 'globe' as SemanticIconName },
            ] as const).map((mode) => {
              const count = mode.id === 'top10'
                ? new Set(allLivePicks.filter(p => p.isTop10League).map(p => p.eventId)).size
                : new Set(allLivePicks.map(p => p.eventId)).size
              const active = leagueScopeMode === mode.id
              return (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => {
                    setLeagueScopeMode(mode.id)
                    setSelectedCompetitions(['ALL'])
                  }}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                    active
                      ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs'
                      : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#33463c] border-[#e3e9e5]'
                  }`}
                >
                  <UiIcon name={mode.icon} size={14} />
                  <span>{mode.label}</span>
                  <span className={`text-[10px] font-mono px-1.5 rounded ${active ? 'bg-white/15 text-[#dfff46]' : 'bg-zinc-200 text-zinc-700'}`}>
                    {count}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        {autoExpandNote && !feedError && (
          <div className="px-3 py-2 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-900 flex items-center gap-2">
            <UiIcon name="picks" size={14} className="text-emerald-600 shrink-0" />
            <span>{autoExpandNote}</span>
          </div>
        )}

        {feedError && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 min-w-0">
              <UiIcon name="warning" size={14} className="text-amber-600 shrink-0" />
              <span className="truncate">{feedError}</span>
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

        {/* 0. Sport Selector (3 Covered Sports) */}
        <div className="space-y-1.5">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <UiIcon name="trophy" size={14} className="text-[#183b2d]" />
              <span>Sport Coverage</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-400 font-normal">Football · Basketball · Ice Hockey</span>
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {([
              { id: 'football', label: 'Football', sub: 'OFI ML + Live Stats' },
              { id: 'basketball', label: 'Basketball', sub: 'NBA · NCAA · Global' },
              { id: 'ice_hockey', label: 'Ice Hockey', sub: 'NHL · IIHF · Global' },
              { id: 'all', label: 'All 3 Sports', sub: 'Merged multi-sport' },
            ] as const).map((sp) => (
              <button
                key={sp.id}
                type="button"
                onClick={() => handleSportChange(sp.id)}
                className={`p-2.5 rounded-xl text-left border transition-all cursor-pointer flex flex-col justify-between ${
                  selectedSport === sp.id
                    ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                    : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#22332a] border-[#e3e9e5]'
                }`}
              >
                <div className="font-extrabold text-xs truncate">{sp.label}</div>
                <div className={`text-[10px] font-mono mt-0.5 truncate ${selectedSport === sp.id ? 'text-[#b4d4bd]' : 'text-zinc-500'}`}>
                  {sp.sub}
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* 1. Date & Timeframe Selector */}
        <div className="space-y-1.5">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <UiIcon name="calendar" size={14} className="text-[#183b2d]" />
              <span>Timeframe</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-400 font-normal">Select slate</span>
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
            {dateOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleDurationChange(opt.id)}
                className={`p-2.5 rounded-xl text-left border transition-all cursor-pointer flex flex-col justify-between ${
                  duration === opt.id
                    ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                    : 'bg-[#f8faf8] hover:bg-[#eef3f0] text-[#22332a] border-[#e3e9e5]'
                }`}
              >
                <div className="flex items-center gap-1.5 font-extrabold text-xs">
                  <UiIcon
                    name={opt.icon}
                    size={13}
                    className={duration === opt.id ? 'text-[#dfff46]' : opt.iconColor}
                  />
                  <span className="truncate">{opt.label}</span>
                </div>
                <div className={`text-[10px] font-mono mt-0.5 truncate ${duration === opt.id ? 'text-[#b4d4bd]' : 'text-zinc-500'}`}>
                  {opt.sub}
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* 2. Dynamic SportyBet Football Markets Discovered */}
        {(() => {
          const visibleSportPicks = leagueScopeMode === 'top10' && selectedCompetitions.includes('ALL')
            ? allLivePicks.filter(p => p.isTop10League)
            : allLivePicks
          const visibleMarkets = discoveredMarkets
          const visibleComps = leagueScopeMode === 'top10'
            ? discoveredCompetitions.filter(c => c.isTop10League || !selectedCompetitions.includes('ALL'))
            : discoveredCompetitions

          return (
            <>
              <div className="space-y-2 pt-2 border-t border-[#e3e9e5]">
                <div className="flex items-center justify-between text-xs font-bold text-[#35483f] flex-wrap gap-2">
                  <span className="flex items-center gap-1.5">
                    <UiIcon name="stack" size={14} className="text-[#183b2d]" />
                    <span>Markets</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className={`font-mono text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      selectedMarketFamilies.includes('ALL')
                        ? 'bg-[#eef5f0] text-[#183b2d]'
                        : 'bg-[#183b2d] text-[#dfff46]'
                    }`}>
                      {selectedMarketFamilies.includes('ALL')
                        ? `All ${visibleMarkets.length || ''} (Auto-Mix)`
                        : `${selectedMarketFamilies.length} Selected`}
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
                    className={`px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                      selectedMarketFamilies.includes('ALL')
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                        : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                    }`}
                  >
                    <UiIcon
                      name={selectedMarketFamilies.includes('ALL') ? 'check_circle' : 'stack'}
                      size={13}
                      className={selectedMarketFamilies.includes('ALL') ? 'text-[#dfff46]' : 'text-zinc-400'}
                    />
                    <span>ALL Markets</span>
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
                        className={`px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                          isSelected
                            ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                            : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                        }`}
                      >
                        <UiIcon
                          name={isSelected ? 'check_square' : 'square'}
                          size={13}
                          className={isSelected ? 'text-[#dfff46]' : 'text-zinc-300'}
                        />
                        <span>{mkt.label}</span>
                        <span className={`text-[9px] font-mono px-1.5 rounded ${isSelected ? 'bg-white/15 text-[#dfff46]' : 'bg-zinc-100 text-zinc-500'}`}>
                          {mkt.fixtureCount}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 3. Dynamic Competition Filter */}
              <div className="space-y-2 pt-2 border-t border-[#e3e9e5]">
                <div className="flex items-center justify-between text-xs font-bold text-[#35483f] flex-wrap gap-2">
                  <span className="flex items-center gap-1.5">
                    <UiIcon name="trophy" size={14} className="text-amber-500" />
                    <span>Leagues</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className={`font-mono text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      selectedCompetitions.includes('ALL')
                        ? 'bg-[#eef5f0] text-[#183b2d]'
                        : 'bg-[#183b2d] text-[#dfff46]'
                    }`}>
                      {selectedCompetitions.includes('ALL') ? 'All Active Leagues' : `${selectedCompetitions.length} League${selectedCompetitions.length > 1 ? 's' : ''}`}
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
                <div className="flex items-center gap-1.5 flex-wrap max-h-40 overflow-y-auto no-scrollbar">
                  <button
                    type="button"
                    onClick={() => handleToggleCompetition('ALL')}
                    className={`px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                      selectedCompetitions.includes('ALL')
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                        : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                    }`}
                  >
                    <UiIcon
                      name={selectedCompetitions.includes('ALL') ? 'check_circle' : 'globe'}
                      size={13}
                      className={selectedCompetitions.includes('ALL') ? 'text-[#dfff46]' : 'text-zinc-400'}
                    />
                    <span>All Active Leagues</span>
                  </button>
                  {visibleComps.map((comp) => {
                    const isSelected = selectedCompetitions.includes(comp.id) || selectedCompetitions.includes(comp.name)
                    return (
                      <button
                        key={comp.id}
                        type="button"
                        onClick={() => handleToggleCompetition(comp.id)}
                        className={`px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                          isSelected
                            ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs ring-1 ring-[#183b2d]'
                            : 'bg-white hover:bg-[#f2f7f4] text-[#4b5d53] border-[#dfe6e1]'
                        }`}
                      >
                        <UiIcon
                          name={isSelected ? 'check_square' : 'trophy'}
                          size={13}
                          className={isSelected ? 'text-[#dfff46]' : 'text-amber-500/80'}
                        />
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

        {/* 4. Target Odds / Games */}
        <div className="pt-2.5 border-t border-[#e3e9e5] space-y-2.5">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="text-xs font-bold text-[#35483f] flex items-center gap-1.5">
              <UiIcon name="crosshair" size={14} className="text-[#123326]" />
              <span>Target</span>
            </div>
            <div className="flex items-center gap-1 p-0.5 bg-[#f2f5f2] rounded-xl border border-[#dce2dc]">
              <button
                type="button"
                onClick={() => setUseTargetOdds(true)}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  useTargetOdds ? 'bg-white text-[#0f1914] shadow-2xs' : 'text-[#5d6e66] hover:text-[#0f1914]'
                }`}
              >
                Odds
              </button>
              <button
                type="button"
                onClick={() => setUseTargetOdds(false)}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  !useTargetOdds ? 'bg-white text-[#0f1914] shadow-2xs' : 'text-[#5d6e66] hover:text-[#0f1914]'
                }`}
              >
                Games
              </button>
            </div>
          </div>

          {useTargetOdds ? (
            <div className="flex items-center gap-1.5 flex-wrap">
              {[2, 3, 4, 5, 10, 20, 50, 100].map((val) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => {
                    setTargetOdds(val)
                    setCustomOddsInput(String(val))
                  }}
                  className={`px-3 py-1.5 rounded-[10px] text-xs font-bold border transition-all cursor-pointer tabular-nums ${
                    targetOdds === val
                      ? 'bg-[#123326] text-[#dfff46] border-[#123326] shadow-xs'
                      : 'bg-[#f5f7f4] hover:bg-[#ebf0ea] text-[#33463c] border-[#dce2dc]'
                  }`}
                >
                  {val} odds
                </button>
              ))}
              <div className="flex items-center gap-1.5 bg-white border border-[#dce2dc] focus-within:border-[#123326] rounded-[10px] px-2.5 py-1.5 transition-colors">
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
                  className="w-16 bg-transparent text-xs font-mono font-bold text-[#0f1914] focus:outline-none tabular-nums"
                  placeholder="Custom"
                />
                <span className="text-[11px] font-mono font-semibold text-[#5d6e66]">odds</span>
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

        {/* 5. Risk Level */}
        <div className="pt-2.5 border-t border-[#e3e9e5] space-y-2">
          <label className="flex items-center justify-between text-xs font-bold text-[#35483f]">
            <span className="flex items-center gap-1.5">
              <UiIcon name="shield_check" size={14} className="text-[#123326]" />
              <span>Risk</span>
            </span>
          </label>
          <div className="grid grid-cols-3 gap-2">
            {([1, 2, 3] as RiskLevel[]).map((lvl) => {
              const r = RISK_CONFIG[lvl]
              const isSelected = riskLevel === lvl
              return (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setRiskLevel(lvl)}
                  className={`py-2.5 px-3 rounded-[10px] border text-center transition-all cursor-pointer flex items-center justify-center gap-1.5 font-extrabold text-xs sm:text-sm ${
                    isSelected
                      ? 'bg-[#123326] text-[#dfff46] border-[#123326] shadow-xs'
                      : 'bg-[#f5f7f4] hover:bg-[#ebf0ea] text-[#22332a] border-[#dce2dc]'
                  }`}
                >
                  <UiIcon name={r.icon} size={15} className={isSelected ? 'text-[#dfff46]' : r.color} />
                  <span>{r.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Active Setup Summary Strip */}
        <div className="p-3 rounded-xl bg-[#f4f8f5] border border-[#cde0d4] space-y-1.5">
          <div className="flex items-center justify-between flex-wrap gap-2 text-[11px]">
            <span className="font-extrabold text-[#183b2d] flex items-center gap-1.5">
              <UiIcon name="sliders" size={13} className="text-emerald-700" />
              <span>Active Filters</span>
            </span>
            {(leagueScopeMode !== 'top10' || !selectedMarketFamilies.includes('ALL') || !selectedCompetitions.includes('ALL')) && (
              <button
                type="button"
                onClick={() => {
                  setLeagueScopeMode('top10')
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
            <span className="px-2 py-0.5 rounded-lg bg-[#183b2d] text-[#dfff46] font-bold">
              {leagueScopeMode === 'top10' ? 'Top 10 Leagues' : 'All Global Leagues'}
            </span>
            <span className="px-2 py-0.5 rounded-lg bg-white border border-[#d6e3db] text-[#183b2d] font-bold">
              {dateOptions.find((d) => d.id === duration)?.label || duration}
            </span>
            {selectedMarketFamilies.includes('ALL') ? (
              <span className="px-2 py-0.5 rounded-lg bg-emerald-100 text-emerald-900 font-bold border border-emerald-200">
                Markets: ALL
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
                    className="px-2 py-0.5 rounded-lg bg-[#183b2d] text-white font-bold inline-flex items-center gap-1 cursor-pointer hover:bg-[#234f3d]"
                  >
                    <span>{label}</span>
                    <UiIcon name="close" size={10} className="text-[#dfff46]" />
                  </button>
                )
              })
            )}
            {selectedCompetitions.includes('ALL') ? (
              <span className="px-2 py-0.5 rounded-lg bg-white border border-[#d6e3db] text-[#33463c] font-semibold">
                All Leagues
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
                    className="px-2 py-0.5 rounded-lg bg-amber-100 text-amber-950 border border-amber-300 font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>{cname}</span>
                    <UiIcon name="close" size={10} />
                  </button>
                )
              })
            )}
            <span className="px-2 py-0.5 rounded-lg bg-white border border-[#d6e3db] text-[#183b2d] font-bold">
              {currentRisk.label} · {useTargetOdds ? `~${targetOdds}x` : `${numGames}G`}
            </span>
          </div>
        </div>

        {/* Primary Action Buttons */}
        <div className="pt-2.5 border-t border-[#e3e9e5] flex flex-col sm:flex-row items-center justify-between gap-2.5">
          <div className="text-xs text-zinc-500 font-mono">
            Est. Target: <b className="text-[#16201c] font-bold">{useTargetOdds ? `~${targetOdds}x` : `~${estimatedOdds.toFixed(2)}x`}</b>
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={handleSurpriseMe}
              disabled={isAnalyzing}
              className="px-3.5 py-2.5 rounded-[10px] bg-[#f2f5f2] hover:bg-[#e5ebe5] text-[#0f1914] font-extrabold text-xs transition-colors cursor-pointer flex items-center justify-center gap-1.5 shrink-0 border border-[#dce2dc]"
            >
              <UiIcon name="dice" size={15} />
              <span>Quick Pick</span>
            </button>

            <button
              type="button"
              onClick={() => void handleRunAnalysisAndGenerate()}
              disabled={isAnalyzing}
              className="flex-1 sm:flex-initial px-6 py-2.5 rounded-[10px] bg-[#123326] hover:bg-[#1a4735] text-[#dfff46] font-extrabold text-xs sm:text-sm transition-transform active:scale-95 cursor-pointer shadow-xs flex items-center justify-center gap-2"
            >
              {isAnalyzing ? (
                <>
                  <UiIcon name="refresh" size={15} className="animate-spin" />
                  <span>Analyzing ({analysisProgress ? `${analysisProgress.current}/${analysisProgress.total}` : '…'})</span>
                </>
              ) : (
                <>
                  <UiIcon name="lightning" size={15} className="text-[#dfff46]" />
                  <span>Build Slip</span>
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {/* ── Generated Selections Slip ─────────── */}
      {hasGenerated && chosenPicks.length === 0 && (
        <section className="p-5 sm:p-6 rounded-2xl bg-white border border-amber-200 shadow-xs space-y-3 animate-in fade-in duration-200">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
              <UiIcon name="warning" size={18} className="text-amber-600" />
            </div>
            <div className="space-y-1">
              <h3 className="text-base font-extrabold text-zinc-900 m-0">
                No qualifying selections found
              </h3>
              <p className="text-xs sm:text-sm text-zinc-600 m-0 leading-relaxed">
                {emptyDiagnosis?.reason || 'No upcoming fixtures met your current market, league, and risk constraints. Unselected markets were not added.'}
              </p>
            </div>
          </div>

          {(emptyDiagnosis?.canWidenLeagues || emptyDiagnosis?.recommendedRiskLevel) && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {emptyDiagnosis.canWidenLeagues && (
                <button
                  type="button"
                  onClick={() => {
                    setLeagueScopeMode('all')
                    setSelectedCompetitions(['ALL'])
                    void handleRunAnalysisAndGenerate({ leagueScopeMode: 'all', selectedCompetitions: ['ALL'] })
                  }}
                  className="px-3.5 py-2 rounded-xl bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-bold text-xs transition-colors cursor-pointer"
                >
                  Widen to All Leagues
                </button>
              )}
              {emptyDiagnosis.recommendedRiskLevel && emptyDiagnosis.recommendedRiskLabel && (
                <button
                  type="button"
                  onClick={() => {
                    const nextRisk = emptyDiagnosis.recommendedRiskLevel!
                    setRiskLevel(nextRisk)
                    void handleRunAnalysisAndGenerate({ riskLevel: nextRisk })
                  }}
                  className="px-3.5 py-2 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-900 font-bold text-xs border border-zinc-200 transition-colors cursor-pointer"
                >
                  Switch to {emptyDiagnosis.recommendedRiskLabel} Risk
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {hasGenerated && chosenPicks.length > 0 && (
        <section className="space-y-3 animate-in fade-in duration-200">
          {/* Slip Summary Header Card */}
          <div className="p-4 sm:p-5 rounded-2xl bg-[#183b2d] text-white border border-[#2d5543] shadow-xs space-y-3">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 border-b border-[#2d5543] pb-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#dfff46] animate-pulse" />
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#dfff46]">
                    Verified Ticket
                  </span>
                </div>
                <h3 className="text-lg sm:text-xl font-extrabold text-white m-0">
                  {chosenPicks.length} Selections (@{combinedOdds.toFixed(2)}x)
                </h3>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleCopySummary}
                  className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs transition-colors cursor-pointer flex items-center gap-1.5 border border-white/15"
                >
                  <UiIcon
                    name={copiedSummary ? 'check' : 'copy'}
                    size={13}
                    className={copiedSummary ? 'text-[#dfff46]' : ''}
                  />
                  <span>{copiedSummary ? 'Copied' : 'Copy Slip'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRequestBookCode}
                  disabled={isBooking || chosenPicks.length === 0}
                  className="px-4 py-1.5 rounded-xl bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                >
                  <UiIcon name="ticket" size={14} />
                  <span>{isBooking ? 'Booking…' : 'SportyBet Code'}</span>
                </button>
              </div>
            </div>

            {/* Key Numbers Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="p-2.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543]">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase block">Total Odds</span>
                <div className="text-lg sm:text-xl font-mono font-black text-[#dfff46]">
                  @{combinedOdds.toFixed(2)}x
                </div>
              </div>

              <div className="p-2.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543]">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase block">Est. Return</span>
                <div className="text-lg sm:text-xl font-mono font-black text-emerald-400">
                  ₦{potentialReturn.toLocaleString()}
                </div>
              </div>

              <div className="p-2.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543]">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase block">All-Legs Win Chance</span>
                <div className="text-lg sm:text-xl font-mono font-black text-white">
                  {survivalProbability !== null ? `${survivalProbability}%` : 'not rated'}
                </div>
              </div>

              <div className="p-2.5 bg-[#0f271e]/70 rounded-xl border border-[#2d5543]">
                <span className="text-[10px] font-mono text-[#b4d4bd] uppercase block">Stake</span>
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

            {(() => {
              const sm = computeSlipMetrics(chosenPicks)
              return (
                <>
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-[#c7d8cc] px-1">
                    <span>
                      Expected Return:{' '}
                      <strong className={sm.isNegativeExpectedReturn ? 'text-amber-300' : 'text-white'}>
                        {sm.expectedReturnPerUnit !== null ? `${sm.expectedReturnPerUnit.toFixed(2)}x per 1 unit` : 'not rated'}
                      </strong>
                    </span>
                  </div>
                  {sm.warning && (
                    <div className="p-2.5 rounded-xl bg-amber-950/60 border border-amber-400/50 text-xs text-amber-200 leading-snug">
                      {sm.warning}
                    </div>
                  )}
                </>
              )
            })()}

            {assemblyResult && (
              <div className="p-2.5 rounded-xl bg-[#0f271e]/50 border border-[#2d5543] text-xs text-[#c7d8cc] leading-snug">
                <span className="font-bold text-[#dfff46] mr-1">Verdict:</span>
                {assemblyResult.explanation}
              </div>
            )}
          </div>

          {/* Individual Matches List */}
          <div className="space-y-2.5">
            {chosenPicks.map((pick, index) => {
              const challenge = challengeResults[pick.id]
              const isExpanded = !!expandedRationales[pick.id]
              const analysis = analyzedFixtures.find(f => f.fixtureId === pick.eventId)
              const opta = pick.optaStats

              return (
                <div
                  key={pick.id}
                  className="p-3.5 sm:p-4 rounded-2xl bg-white border border-[#e3e9e5] hover:border-[#b4d4bd] shadow-xs transition-all space-y-2.5"
                >
                  {/* Top Match Info Row */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#e3e9e5] pb-2">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <span className="w-5 h-5 rounded-full bg-[#f8faf8] text-[#183b2d] font-mono font-bold text-[11px] flex items-center justify-center shrink-0 border border-[#e3e9e5]">
                        {index + 1}
                      </span>
                      {opta && (
                        <StatusPill variant="verified" icon="check_circle">
                          Verified
                        </StatusPill>
                      )}
                      <span className="text-xs font-bold text-[#16201c] truncate max-w-[180px] sm:max-w-none">
                        {pick.league}
                      </span>
                      <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                        · {pick.kickoff}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setInspectInitialTab('intelligence')
                          setInspectingPick(pick)
                        }}
                        className="px-2 py-1 rounded-lg text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 border border-zinc-200 transition-colors cursor-pointer inline-flex items-center gap-1"
                      >
                        <UiIcon name="chart" size={12} className="text-emerald-600" />
                        <span>Inspect</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setInspectInitialTab('booming')
                          setInspectingPick(pick)
                        }}
                        className="px-2 py-1 rounded-lg text-[11px] font-semibold text-[#183b2d] bg-[#eef5f1] hover:bg-[#dfeee5] border border-[#c7ded0] transition-colors cursor-pointer inline-flex items-center gap-1"
                      >
                        <UiIcon name="swap" size={12} />
                        <span>Swap Market</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemovePick(pick.id)}
                        className="p-1.5 rounded-lg text-[11px] font-semibold text-rose-600 hover:bg-rose-50 border border-rose-200 transition-colors cursor-pointer inline-flex items-center justify-center"
                        title="Remove game from ticket"
                      >
                        <UiIcon name="trash" size={13} />
                      </button>
                    </div>
                  </div>

                  {/* Teams & Chosen Market */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <h4 className="text-sm sm:text-base font-extrabold text-[#16201c] tracking-tight m-0">
                        {pick.homeTeam} <span className="font-normal text-xs text-zinc-400">vs</span> {pick.awayTeam}
                      </h4>
                      <div className="flex items-center gap-1.5 flex-wrap text-xs">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#eef5f1] text-[#183b2d] border border-[#c7ded0] font-mono font-bold text-[10px]">
                          {pick.badgeLabel || 'Verified'}
                        </span>
                        <span className="text-zinc-800 font-bold">
                          {pick.market}
                        </span>
                        <span className="text-zinc-400 text-[11px]">
                          ({pick.marketName})
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center sm:flex-col sm:items-end justify-between sm:justify-start gap-2 sm:gap-0.5 pt-1.5 sm:pt-0 border-t sm:border-t-0 border-[#f0f3f0] shrink-0">
                      <span className="text-lg sm:text-xl font-mono font-black text-[#16201c]">
                        @{pick.odds.toFixed(2)}
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-[#f2f7ef] border border-[#d7e6cf] text-[10px] font-mono font-bold text-[#183b2d]">
                        {(() => {
                          const pVal = pick.optaStats?.optaProb ?? pick.probability
                          return typeof pVal === 'number' && Number.isFinite(pVal) && pVal > 0
                            ? `${Math.round(pVal * 100)}% ${pick.ratingLabel || 'Est.'}`
                            : 'not rated'
                        })()}
                      </span>
                    </div>
                  </div>

                  {/* Plain-English Market Explanation + Why It Was Picked */}
                  <div className="p-3 rounded-xl bg-[#f5f8f5] border border-[#dce4de] text-xs text-[#22332a] leading-relaxed space-y-1.5">
                    <div className="flex items-start gap-2">
                      <span className="px-1.5 py-0.5 rounded bg-[#123326] text-[#dfff46] font-mono text-[9px] font-bold uppercase tracking-wider shrink-0 mt-0.5">
                        How it wins
                      </span>
                      <span className="font-semibold text-[#0f1914]">
                        {explainMarketInPlainEnglish(pick.market, pick.homeTeam, pick.awayTeam, pick.marketId, pick.marketName)}
                      </span>
                    </div>
                    {pick.modelRationale && (
                      <div className="text-[#3d4f45] pt-1 border-t border-[#e3e9e5]">
                        <span className="font-bold text-[#0f1914] mr-1">Why:</span>
                        {pick.modelRationale}
                      </div>
                    )}
                    {opta && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 border-t border-[#e3e9e5]/80 text-[10px] font-mono text-[#33463c] tabular-nums">
                        {opta.projectedTotalXg != null && (
                          <span>xG: <strong>{opta.projectedTotalXg}</strong></span>
                        )}
                        {opta.projectedCorners != null && (
                          <span>Corners: <strong>{opta.projectedCorners}</strong></span>
                        )}
                        {opta.homeFormStr && opta.awayFormStr && (
                          <span>Form: <strong>{opta.homeFormStr}</strong> vs <strong>{opta.awayFormStr}</strong></span>
                        )}
                        {typeof opta.edge === 'number' && (
                          <span className="text-zinc-500">
                            Model−Book: {opta.edge >= 0 ? '+' : ''}{(opta.edge * 100).toFixed(1)}%
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Clean Alternative Suggestion Card */}
                  {challenge && challenge.action === 'REPLACE' && challenge.recommendedAlternative && (
                    <div className="p-3 rounded-xl bg-[#eef6f0] border border-[#c5e0cd] text-xs text-[#16201c] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <div className="space-y-0.5">
                        <div className="font-extrabold flex items-center gap-1.5 text-[#183b2d]">
                          <UiIcon name="flame" size={14} className="text-amber-500" />
                          <span>{challenge.title}</span>
                        </div>
                        <div className="text-[11px] text-[#33463c]">
                          {challenge.explanation}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleApplySwap(pick.id, challenge.recommendedAlternative!)}
                        className="px-3 py-1.5 rounded-xl bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-extrabold text-xs transition-colors cursor-pointer shrink-0 shadow-2xs"
                      >
                        Swap to {challenge.recommendedAlternative.market} (@{challenge.recommendedAlternative.odds.toFixed(2)})
                      </button>
                    </div>
                  )}

                  {/* Alternatives Expander */}
                  {analysis && analysis.alternativesConsidered && analysis.alternativesConsidered.length > 0 && (
                    <div className="pt-0.5">
                      <button
                        type="button"
                        onClick={() => handleToggleRationale(pick.id)}
                        className="text-[11px] font-bold text-zinc-500 hover:text-zinc-800 flex items-center gap-1 cursor-pointer"
                      >
                        <UiIcon name={isExpanded ? 'caret_up' : 'caret_down'} size={12} />
                        <span>{isExpanded ? 'Hide' : 'Other'} markets ({analysis.alternativesConsidered.length})</span>
                      </button>

                      {isExpanded && (
                        <div className="mt-2 space-y-1 pl-2 border-l-2 border-zinc-200">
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
          <div className="p-4 rounded-2xl bg-[#183b2d] text-white border border-[#2d5543] shadow-xs flex flex-col sm:flex-row items-center justify-between gap-3">
            <div>
              <div className="text-xs text-[#b4d4bd] font-mono">
                <b className="text-white">{chosenPicks.length} Legs</b> · <b className="text-[#dfff46]">@{combinedOdds.toFixed(2)}x</b>
              </div>
              <div className="text-sm font-black text-emerald-400">
                ₦{stake.toLocaleString()} → ₦{potentialReturn.toLocaleString()}
              </div>
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <button
                type="button"
                onClick={handleCopySummary}
                className="flex-1 sm:flex-initial px-3.5 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs transition-colors cursor-pointer flex items-center justify-center gap-1.5 border border-white/20"
              >
                <UiIcon name={copiedSummary ? 'check' : 'copy'} size={14} className={copiedSummary ? 'text-[#dfff46]' : ''} />
                <span>{copiedSummary ? 'Copied' : 'Copy Slip'}</span>
              </button>

              <button
                type="button"
                onClick={handleGenerateRealBookingCode}
                disabled={isBooking || chosenPicks.length === 0}
                className="flex-1 sm:flex-initial px-5 py-2.5 rounded-xl bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs transition-colors cursor-pointer shadow-xs flex items-center justify-center gap-1.5"
              >
                <UiIcon name="ticket" size={14} />
                <span>{isBooking ? 'Booking…' : 'Get SportyBet Code'}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ── High-Risk Slip Confirmation Warning Modal ─────────────────────── */}
      {showHighRiskWarning && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setShowHighRiskWarning(false)}
        >
          <div
            className="max-w-md w-full p-5 space-y-4 bg-white border border-amber-300 rounded-2xl shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <UiIcon name="warning" size={18} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-extrabold text-zinc-900 m-0">High-Risk Accumulator Warning</h3>
                <p className="text-xs text-zinc-600 m-0 leading-relaxed">
                  This slip has <b>{chosenPicks.length} legs</b> at <b>@{combinedOdds.toFixed(2)}x</b> combined odds.
                  Estimated chance that <b>all legs win</b>:{' '}
                  <b>{survivalProbability !== null ? `${survivalProbability}%` : 'not rated'}</b>.
                  Every leg must win for the slip to pay out.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowHighRiskWarning(false)}
                className="px-3.5 py-2 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-800 font-bold text-xs cursor-pointer"
              >
                Cancel &amp; Trim Legs
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowHighRiskWarning(false)
                  void handleGenerateRealBookingCode()
                }}
                className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-extrabold text-xs cursor-pointer"
              >
                Book Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── SportyBet Booking Code Modal ──────────────────────────────────── */}
      {showCodeModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setShowCodeModal(false)}
        >
          <div
            className="max-w-md w-full max-h-[92dvh] overflow-y-auto p-4 sm:p-5 space-y-4 bg-white border border-[#e3e9e5] rounded-2xl shadow-xl animate-in zoom-in-95 duration-200 relative"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#e3e9e5] pb-2.5">
              <div className="flex items-center gap-2">
                <span className="w-8 h-8 rounded-xl bg-[#183b2d] text-[#dfff46] flex items-center justify-center">
                  <UiIcon name="ticket" size={16} />
                </span>
                <div>
                  <h3 className="text-sm font-extrabold text-[#16201c] m-0">SportyBet Code</h3>
                  <span className="text-[10px] font-mono text-zinc-400">Direct booking integration</span>
                </div>
              </div>
              <button
                onClick={() => setShowCodeModal(false)}
                className="w-8 h-8 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-500 flex items-center justify-center cursor-pointer"
                aria-label="Close booking modal"
              >
                <UiIcon name="close" size={14} />
              </button>
            </div>

            {isBooking ? (
              <div className="py-6 text-center space-y-2.5">
                <UiIcon name="refresh" size={28} className="text-[#183b2d] mx-auto animate-spin" />
                <div className="text-sm font-bold text-zinc-900">
                  Booking with SportyBet &amp; Football.com…
                </div>
              </div>
            ) : bookingCode ? (
              <div className="space-y-3">
                <div className="bg-[#f8faf8] border border-[#e3e9e5] rounded-2xl p-4 text-center space-y-1">
                  <span className="text-[10px] uppercase font-bold text-zinc-400 tracking-wider">
                    Booking Code
                  </span>
                  <div className="text-3xl sm:text-4xl font-mono font-black tracking-widest text-[#16201c] select-all">
                    {bookingCode}
                  </div>
                  <span className="text-[11px] text-zinc-500 font-semibold block">
                    Valid on SportyBet &amp; Football.com App &amp; Web
                  </span>
                </div>

                <div className="space-y-2">
                  <button
                    onClick={handleCopyCode}
                    className="w-full py-3 px-4 bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-extrabold text-sm rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs"
                  >
                    <UiIcon name={copiedCode ? 'check' : 'copy'} size={15} />
                    <span>{copiedCode ? 'Copied Code!' : 'Copy Booking Code'}</span>
                  </button>

                  {bookingCode && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <a
                        href={shareUrl || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(bookingCode)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="w-full py-2.5 px-3 bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-black text-xs rounded-xl transition-all flex items-center justify-center gap-1.5 text-center shadow-xs"
                      >
                        <UiIcon name="external" size={14} />
                        <span>Open on SportyBet</span>
                      </a>
                      <a
                        href={`https://www.football.com/ng/?shareCode=${encodeURIComponent(bookingCode)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="w-full py-2.5 px-3 bg-[#111914] hover:bg-[#1e2c24] text-[#dfff46] font-black text-xs rounded-xl transition-all flex items-center justify-center gap-1.5 text-center shadow-xs"
                      >
                        <UiIcon name="external" size={14} />
                        <span>Open on Football.com</span>
                      </a>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      const sportyLink = shareUrl || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(bookingCode)}`
                      const footballLink = `https://www.football.com/ng/?shareCode=${encodeURIComponent(bookingCode)}`
                      const shareText = `Odds Factory Accumulator!\nBooking Code: ${bookingCode}\nTotal Multiplier: @${combinedOdds.toFixed(2)}x\nSportyBet: ${sportyLink}\nFootball.com: ${footballLink}`
                      window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`, '_blank')
                    }}
                    className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs"
                  >
                    <UiIcon name="share" size={14} />
                    <span>Share on WhatsApp</span>
                  </button>

                  <button
                    onClick={handleSendToAudit}
                    className="w-full py-2.5 px-4 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <UiIcon name="audit" size={14} className="text-emerald-600" />
                    <span>Open in Slip Auditor</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="py-3 space-y-3">
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 leading-relaxed max-h-40 overflow-y-auto space-y-1.5">
                  <span className="font-bold block">Booking failed — no legs were dropped automatically:</span>
                  <div>
                    {bookingError
                      ? (bookingError.length > 200 ? bookingError.slice(0, 200) + '…' : bookingError)
                      : 'Odds shifted on SportyBet. Review the failed leg(s) below.'}
                  </div>
                  {failedBookingLegIndices.length > 0 && (
                    <div className="pt-1 border-t border-amber-200/80 space-y-1">
                      <span className="font-bold block">Rejected leg(s):</span>
                      {failedBookingLegIndices.map((idx) => {
                        const leg = chosenPicks[idx]
                        if (!leg) return null
                        return (
                          <div key={leg.id} className="font-mono text-[11px] text-rose-800">
                            • #{idx + 1} {leg.matchLabel} — {leg.market} (@{leg.odds.toFixed(2)})
                          </div>
                        )
                      })}
                      {chosenPicks.length > failedBookingLegIndices.length && (
                        <div className="text-[11px] text-amber-800 pt-0.5">
                          If removed: {chosenPicks.length - failedBookingLegIndices.length} games · New total odds: @
                          {chosenPicks
                            .filter((_, i) => !failedBookingLegIndices.includes(i))
                            .reduce((acc, p) => acc * p.odds, 1)
                            .toFixed(2)}x
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {failedBookingLegIndices.length > 0 && chosenPicks.length > failedBookingLegIndices.length && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const failedSet = new Set(failedBookingLegIndices)
                        setChosenPicks((prev) => prev.filter((_, idx) => !failedSet.has(idx)))
                        setFailedBookingLegIndices([])
                        setBookingError(null)
                        setShowCodeModal(false)
                      }}
                      className="w-full py-2.5 px-3 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded-xl cursor-pointer"
                    >
                      Remove Failed Leg(s)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const failedSet = new Set(failedBookingLegIndices)
                        const usedEvents = new Set(chosenPicks.map((p) => p.eventId))
                        const replacements = allLivePicks.filter(
                          (p) =>
                            !usedEvents.has(p.eventId) &&
                            isMarketFamilyAllowed(p.marketFamily || '', p.marketName, selectedMarketFamilies, p.marketId, p.market) &&
                            p.odds >= currentRisk.minOdds &&
                            p.odds <= currentRisk.maxOdds &&
                            (p.probability || 0) >= currentRisk.minProb &&
                            !p.optaStats?.trapWarning
                        )
                        let rIdx = 0
                        const nextPicks: DailySurePick[] = []
                        chosenPicks.forEach((p, idx) => {
                          if (!failedSet.has(idx)) {
                            nextPicks.push(p)
                          } else {
                            while (rIdx < replacements.length && usedEvents.has(replacements[rIdx].eventId)) rIdx++
                            if (rIdx < replacements.length) {
                              usedEvents.add(replacements[rIdx].eventId)
                              nextPicks.push(replacements[rIdx])
                              rIdx++
                            }
                          }
                        })
                        setChosenPicks(nextPicks)
                        setFailedBookingLegIndices([])
                        setBookingError(null)
                        setShowCodeModal(false)
                      }}
                      className="w-full py-2.5 px-3 bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-bold text-xs rounded-xl cursor-pointer"
                    >
                      Replace Failed Leg(s)
                    </button>
                  </div>
                )}

                <button
                  onClick={() => {
                    setShowCodeModal(false)
                    void handleRunAnalysisAndGenerate()
                  }}
                  className="w-full py-2.5 px-4 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 font-bold text-xs rounded-xl cursor-pointer inline-flex items-center justify-center gap-1.5"
                >
                  <UiIcon name="refresh" size={14} />
                  <span>Re-Roll Fresh Games</span>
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
