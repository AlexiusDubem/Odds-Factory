import { useState, useEffect, useCallback } from 'react'
import type { DailySurePick } from '../data/sportybetCompetitions'
import type { Slip, SlipLeg } from '../types'
import { ALLOWED_MARKET_FAMILIES, ALLOWED_MARKET_FAMILY_META } from '../engine/allowedMarkets'
import { isMarketFamilyAllowed } from '../engine/fixtureAnalyzer'
import { auth, db, isFirebaseConfigured } from '../config/firebase'
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore'
import { CompactBanner, MetricTile, StatusPill, UiIcon } from './ui/PremiumPrimitives'
import { computeSlipMetrics } from '../utils/probabilityLabels'

type RolloverSport = 'football'
type RolloverRisk = 'conservative' | 'balanced' | 'aggressive'

interface RolloverConfig {
  planName: string
  dailyTargetOdds: number
  totalDays: number
  initialStake: number
  sport: RolloverSport
  riskLevel: RolloverRisk
  preferredMarkets: string[]
  tcAccepted: boolean
  tcAcceptedAt: string
  tcVersion: string
}

interface RolloverDayEntry {
  day: number
  date: string
  status: 'won' | 'lost'
  odds: number
  stakeBefore: number
  stakeAfter: number
  bookingCode?: string | null
  legsSummary: string[]
}

interface RolloverRunRecord {
  id: string
  planName: string
  startedAt: string
  endedAt: string
  outcome: 'completed' | 'reset' | 'lost'
  daysCompleted: number
  totalDays: number
  initialStake: number
  finalBankroll: number
}

interface IssuedDaySlip {
  day: number
  issuedAt: string
  bookingCode?: string | null
  legs: DailySurePick[]
}

interface LegSettlementStatus {
  legId: string
  eventId: string
  matchLabel: string
  market: string
  odds: number
  status: 'won' | 'lost' | 'void' | 'half_won' | 'half_lost' | 'pending'
  scoreText: string
  reason: string
}

interface RolloverVerificationReport {
  overallStatus: 'WON' | 'CUT' | 'VOID' | 'IN_PROGRESS'
  effectiveOdds: number
  wonCount: number
  lostCount: number
  halfWonCount?: number
  halfLostCount?: number
  voidCount: number
  pendingCount: number
  checkedAt: string
  results: LegSettlementStatus[]
}

interface ActiveRolloverState {
  id: string
  config: RolloverConfig
  currentDay: number
  currentStake: number
  status: 'active' | 'completed' | 'busted'
  startedAt: string
  activeDaySlip?: IssuedDaySlip | null
  daysLog: RolloverDayEntry[]
  pastRuns: RolloverRunRecord[]
}

interface Props {
  onSendToAudit?: (slip: Slip) => void
}

const TC_VERSION = '2026-12-v1'
const LOCAL_STORAGE_KEY = 'odds_factory_rollover_state_v1'

const RISK_PROFILES: Record<
  RolloverRisk,
  { label: string; minProb: number; minOdds: number; maxOdds: number; maxLegs: number; desc: string }
> = {
  conservative: {
    label: 'Conservative',
    minProb: 0.74,
    minOdds: 1.15,
    maxOdds: 1.52,
    maxLegs: 5,
    desc: '',
  },
  balanced: {
    label: 'Medium',
    minProb: 0.62,
    minOdds: 1.18,
    maxOdds: 1.95,
    maxLegs: 8,
    desc: '',
  },
  aggressive: {
    label: 'Risky',
    minProb: 0.52,
    minOdds: 1.28,
    maxOdds: 2.55,
    maxLegs: 10,
    desc: '',
  },
}

const MARKET_OPTIONS = [
  { id: 'ALL', label: 'All Allowed Markets' },
  ...ALLOWED_MARKET_FAMILIES.map((id) => ({
    id,
    label: ALLOWED_MARKET_FAMILY_META[id].label,
  })),
]

function isTopLeague(p: DailySurePick): boolean {
  if (p.isTop10League) return true
  const l = String(p.league || '').toLowerCase()
  return (
    (l.includes('england') && l.includes('premier league')) ||
    (l.includes('spain') && /laliga|la liga/i.test(l)) ||
    (l.includes('italy') && l.includes('serie a')) ||
    (l.includes('germany') && l.includes('bundesliga') && !l.includes('2.')) ||
    (l.includes('france') && l.includes('ligue 1')) ||
    (/champions league|europa league|conference league/i.test(l) && !/afc|caf|concacaf/i.test(l)) ||
    l.includes('eredivisie') ||
    l.includes('primeira liga')
  )
}

function getRolloverStabilityBonus(p: DailySurePick, preferredMarkets: string[]): number {
  const m = String(p.market || '').toLowerCase()
  const fam = String(p.marketFamily || '').toLowerCase()
  const userExplicitlyPickedFam = !preferredMarkets.includes('ALL') && preferredMarkets.some((x) => x.toLowerCase() === fam)

  // Block / heavily penalize Over 0.5 Goals micro-odds spamming unless explicitly requested
  if (m.includes('over 0.5 goals') && !m.includes('1h') && !m.includes('2h') && String(p.marketId || '') === '18') {
    return -0.35
  }

  // Highest structural protection: 1X/X2 double chance, 1UP early payout, Over 1.5 high-xG, Team Over 0.5, DNB/Handicap
  if (fam === 'double_chance' && (m.includes('home or draw') || m.includes('draw or away') || m.includes('1x') || m.includes('x2'))) {
    return 0.14
  }
  if (fam === 'early_payout' && m.includes('1up')) {
    return 0.13
  }
  if (m.includes('over 1.5 goals') || m.includes('asian over 2.0')) {
    return 0.12
  }
  if (fam === 'team_goals' && !m.includes('2.5')) {
    return 0.10
  }
  if (fam === 'handicap' && (m.includes('+1.5') || m.includes('+2.0') || m.includes('dnb'))) {
    return 0.10
  }
  if (fam === 'early_payout' && m.includes('2up')) {
    return 0.05
  }
  if (fam === 'match_result' && (p.probability || 0) >= 0.64) {
    return 0.08
  }
  if ((fam === 'btts' || fam === 'corners') && (p.probability || 0) >= 0.64) {
    return 0.05
  }

  // Higher-variance props penalized unless explicitly chosen by the user or high-prob
  if (!userExplicitlyPickedFam && (fam === 'cards' || fam === 'combos' || m.includes('over 2.5')) && (p.probability || 0) < 0.66) {
    return -0.12
  }
  return 0
}

function buildRolloverDailySlip(
  allPicks: DailySurePick[],
  config: RolloverConfig,
  excludeEventIds: Set<string> = new Set()
): DailySurePick[] {
  const rp = RISK_PROFILES[config.riskLevel] || RISK_PROFILES.conservative
  const target = Math.max(1.2, config.dailyTargetOdds)

  // Compute dynamic leg capacity & ceiling so 5x / 10x / 15x targets actually reach their odds cleanly
  const anchorLegOdds =
    config.riskLevel === 'conservative' ? 1.36 : config.riskLevel === 'balanced' ? 1.48 : 1.62
  const estLegsNeeded = Math.max(1, Math.ceil(Math.log(target) / Math.log(anchorLegOdds)))
  const dynamicMaxLegs = Math.max(rp.maxLegs, Math.min(24, estLegsNeeded + 5))
  const dynamicMaxOdds =
    target >= 8 ? Math.max(rp.maxOdds, 2.45) : target >= 4 ? Math.max(rp.maxOdds, 2.05) : Math.max(rp.maxOdds, Math.min(2.6, target * 1.05))
  const idealLegOdds =
    target <= 1.65
      ? target
      : target <= 3.1
      ? Math.sqrt(target)
      : Math.min(dynamicMaxOdds, Math.max(rp.minOdds, Math.pow(target, 1 / Math.min(dynamicMaxLegs, Math.max(3, estLegsNeeded)))))

  const getRolloverLineSig = (p: DailySurePick): string => {
    const m = String(p.market || '').toLowerCase()
    if (m.includes('over 1.5')) return 'over_1.5'
    if (m.includes('over 2.5')) return 'over_2.5'
    if (m.includes('over 0.5') && !m.includes('1h') && !m.includes('2h')) return 'over_0.5'
    if (m.includes('1up')) return '1up'
    if (m.includes('2up')) return '2up'
    if (m.includes('double chance') || m.includes('1x') || m.includes('x2')) return 'double_chance'
    if (m.includes('btts') || m.includes('gg')) return 'btts'
    if (m.includes('corner')) return 'corners'
    if (m.includes('card')) return 'cards'
    return String(p.marketFamily || 'other').toLowerCase()
  }

  const tryAssembleWithFloor = (probFloor: number, ignoreExcluded = false): DailySurePick[] => {
    const eligible = allPicks.filter((p) => {
      if ((p.sport || 'football').toLowerCase() !== 'football') return false
      if (!ignoreExcluded && excludeEventIds.has(String(p.eventId))) return false
      const mLower = String(p.market || '').toLowerCase()
      const famLower = String(p.marketFamily || '').toLowerCase()
      const isFtOver05 = mLower === 'over 0.5 goals' || (mLower.includes('over 0.5') && String(p.marketId || '') === '18')
      if (isFtOver05 && p.odds < 1.18) return false

      // HARD POLICY: Only allowed markets (1X2, Over/Unders, Corners, 1X2 1UP/2UP, Double Chance, 1H 1X2)
      if (!isMarketFamilyAllowed(p.marketFamily || '', p.marketName || '', ['ALL'], p.marketId, p.market)) return false

      if (!config.preferredMarkets.includes('ALL')) {
        const fam = String(p.marketFamily || '').toLowerCase()
        const allowed =
          config.preferredMarkets.some((m) => m.toLowerCase() === fam) ||
          isMarketFamilyAllowed(p.marketFamily || '', p.marketName || '', config.preferredMarkets, p.marketId, p.market)
        if (!allowed) return false
      } else {
        if (famLower === 'match_result' && config.riskLevel === 'conservative' && (p.odds || 0) > 1.50) return false
      }
      // Strict OFI protection: never allow flagged traps, unbacked coin-flips, or negative-EV junk into Rollover
      if (p.optaStats?.trapWarning) return false
      if (typeof p.edge === 'number' && p.edge < -0.008) return false
      if ((p.probability || 0) < probFloor) return false
      return p.odds >= Math.max(rp.minOdds, 1.16) && p.odds <= dynamicMaxOdds
    })

    if (eligible.length === 0) return []

    const byEvent = new Map<string, DailySurePick[]>()
    for (const p of eligible) {
      if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
      byEvent.get(p.eventId)!.push(p)
    }

    const scoreLeg = (p: DailySurePick) => {
      const prob = typeof p.probability === 'number' && Number.isFinite(p.probability) && p.probability > 0
        ? p.probability
        : (p.odds > 1 ? Math.min(0.92, (1 / p.odds) * 0.94) : 0)
      const edge = Math.max(-0.008, Math.min(0.14, p.edge || 0))
      const formBonus = p.optaStats?.homeFormStr && p.optaStats.homeFormStr !== 'N/A' ? 0.11 : 0
      const ofiBonus = p.ofiVersion ? 0.05 : 0
      const leagueBonus = isTopLeague(p) ? 0.16 : 0
      const stability = getRolloverStabilityBonus(p, config.preferredMarkets)
      const dist = Math.abs(Math.log(Math.max(1.05, p.odds) / Math.max(1.16, idealLegOdds)))
      const fitBonus = Math.max(0, 1 - dist / 0.68) * (target >= 4 ? 0.22 : 0.14)
      return prob * 0.72 + edge * 1.1 + formBonus + ofiBonus + leagueBonus + stability + fitBonus
    }

    const rankedEvents = [...byEvent.values()]
      .map((list) => [...list].sort((a, b) => scoreLeg(b) - scoreLeg(a)))
      .sort((a, b) => scoreLeg(b[0]) - scoreLeg(a[0]))

    if (rankedEvents.length === 0) return []

    // 1) For small single-bet targets <= 1.65, pick highest-probability qualifying line
    if (target <= 1.65) {
      const single = rankedEvents
        .flatMap((l) => l)
        .filter((p) => p.odds >= target * 0.94 && p.odds <= target * 1.18)
        .sort((a, b) => scoreLeg(b) - scoreLeg(a))[0]
      if (single) return [single]
    }

    // 2) For compact 2-leg targets (<= 3.4x), find highest combined probability diverse 2-leg pair near target
    if (target <= 3.4) {
      const topLines = rankedEvents.slice(0, 18).flatMap((l) => l.slice(0, 3))
      let bestCombo: DailySurePick[] | null = null
      let bestComboScore = -999
      for (let i = 0; i < topLines.length; i++) {
        for (let j = i + 1; j < topLines.length; j++) {
          const a = topLines[i]
          const b = topLines[j]
          if (a.eventId === b.eventId) continue
          const prod = a.odds * b.odds
          if (prod >= target * 0.93 && prod <= target * 1.24) {
            const pA = typeof a.probability === 'number' && a.probability > 0 ? a.probability : (a.odds > 1 ? (1 / a.odds) * 0.94 : 0)
            const pB = typeof b.probability === 'number' && b.probability > 0 ? b.probability : (b.odds > 1 ? (1 / b.odds) * 0.94 : 0)
            const hitProb = pA * pB
            const err = Math.abs(prod - target) / target
            const varietyBoost = config.preferredMarkets.includes('ALL') && getRolloverLineSig(a) !== getRolloverLineSig(b) ? 0.12 : 0
            const s = hitProb * 2.0 + varietyBoost - err * 0.45
            if (s > bestComboScore) {
              bestComboScore = s
              bestCombo = [a, b]
            }
          }
        }
      }
      if (bestCombo) return bestCombo
    }

    // 3) Multi-leg build with strict Market & Line-Signature Variety Enforcement
    const picked: DailySurePick[] = []
    const usedEvents = new Set<string>()
    const sigCounts: Record<string, number> = {}
    const famCounts: Record<string, number> = {}
    const enforceVariety = config.preferredMarkets.includes('ALL')
    const maxPerSig = estLegsNeeded <= 4 ? 1 : 2
    const maxPerFam = estLegsNeeded <= 4 ? 2 : Math.max(2, Math.ceil(dynamicMaxLegs * 0.28))
    let curOdds = 1.0

    for (const list of rankedEvents) {
      if (picked.length >= dynamicMaxLegs) break
      if (curOdds >= target * 0.94 && picked.length >= 2) break
      if (usedEvents.has(list[0].eventId)) continue

      let chosen = list[0]
      if (enforceVariety) {
        const diverseOpt = list.find((opt) => {
          const sig = getRolloverLineSig(opt)
          const fam = String(opt.marketFamily || 'other').toLowerCase()
          return (sigCounts[sig] || 0) < maxPerSig && (famCounts[fam] || 0) < maxPerFam
        })
        if (diverseOpt) {
          chosen = diverseOpt
        } else if (rankedEvents.length - picked.length > 3) {
          // Skip repeating exact same market if enough fresh fixtures remain
          const sig0 = getRolloverLineSig(list[0])
          if ((sigCounts[sig0] || 0) >= maxPerSig) continue
        }
      }

      const cSig = getRolloverLineSig(chosen)
      const cFam = String(chosen.marketFamily || 'other').toLowerCase()
      picked.push(chosen)
      usedEvents.add(chosen.eventId)
      sigCounts[cSig] = (sigCounts[cSig] || 0) + 1
      famCounts[cFam] = (famCounts[cFam] || 0) + 1
      curOdds *= chosen.odds
    }

    // Upgrade pass: if curOdds is still below 93% of target, upgrade highest-upside verified lines on same events
    if (picked.length > 0 && curOdds < target * 0.93) {
      for (let idx = picked.length - 1; idx >= 0; idx--) {
        if (curOdds >= target * 0.94) break
        const cur = picked[idx]
        const evAlts = byEvent.get(cur.eventId) || []
        const neededRatio = (target / curOdds) * cur.odds
        const upgrade = evAlts
          .filter((x) => x.odds > cur.odds * 1.04 && x.odds <= neededRatio * 1.22)
          .sort((a, b) => (b.probability || 0) - (a.probability || 0))[0]
        if (upgrade) {
          curOdds = (curOdds / cur.odds) * upgrade.odds
          picked[idx] = upgrade
        }
      }
    }

    return picked
  }

  // Strict OFI Safety Guard: NEVER dip into coin-flip junk just to force high odds
  let bestSlip = tryAssembleWithFloor(rp.minProb, false)
  let bestProd = bestSlip.reduce((a, p) => a * p.odds, 1)

  if (bestProd < target * 0.88) {
    const hardSafeFloor = config.riskLevel === 'conservative' ? 0.69 : config.riskLevel === 'balanced' ? 0.62 : 0.56
    if (hardSafeFloor < rp.minProb) {
      const candidate = tryAssembleWithFloor(hardSafeFloor, false)
      const prod = candidate.reduce((a, p) => a * p.odds, 1)
      if (prod > bestProd) {
        bestSlip = candidate
        bestProd = prod
      }
    }
  }

  // If fresh non-excluded matches were insufficient, fall back to full slate cleanly
  if ((bestSlip.length === 0 || bestProd < target * 0.80) && excludeEventIds.size > 0) {
    const fullCandidate = tryAssembleWithFloor(rp.minProb, true)
    const fullProd = fullCandidate.reduce((a, p) => a * p.odds, 1)
    if (fullCandidate.length > 0 && fullProd > bestProd) {
      bestSlip = fullCandidate
    }
  }

  return bestSlip
}

export function RolloverPanel({ onSendToAudit }: Props) {
  const [rolloverState, setRolloverState] = useState<ActiveRolloverState | null>(null)
  const [loadingState, setLoadingState] = useState(true)
  const [showSetupForm, setShowSetupForm] = useState(false)
  const [showTcModal, setShowTcModal] = useState(false)

  // Intake Form States
  const [planName, setPlanName] = useState('7-Day 2.0x Disciplined Rollover')
  const [dailyTargetOdds, setDailyTargetOdds] = useState<number>(2.0)
  const [totalDays, setTotalDays] = useState<number>(7)
  const [initialStake, setInitialStake] = useState<number>(5000)
  const [sport] = useState<RolloverSport>('football')
  const [riskLevel, setRiskLevel] = useState<RolloverRisk>('conservative')
  const [preferredMarkets, setPreferredMarkets] = useState<string[]>(['ALL'])
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  const [acceptedCopyTrade, setAcceptedCopyTrade] = useState(false)

  // Live Daily Feed States
  const [dailyPicks, setDailyPicks] = useState<DailySurePick[]>([])
  const [rotatedEventIds, setRotatedEventIds] = useState<string[]>([])
  const [isLoadingPicks, setIsLoadingPicks] = useState(false)
  const [feedMessage, setFeedMessage] = useState<string | null>(null)

  // SportyBet Booking State
  const [isBooking, setIsBooking] = useState(false)
  const [bookingCode, setBookingCode] = useState<string | null>(null)
  const [bookingError, setBookingError] = useState<string | null>(null)
  const [copiedSlip, setCopiedSlip] = useState(false)

  // Live Match Settlement Verification State
  const [isCheckingResults, setIsCheckingResults] = useState(false)
  const [verificationReport, setVerificationReport] = useState<RolloverVerificationReport | null>(null)
  const [autoGreenBanner, setAutoGreenBanner] = useState<string | null>(null)

  // Load persisted rollover state from Firestore or localStorage
  useEffect(() => {
    let mounted = true
    const load = async () => {
      try {
        const localRaw = localStorage.getItem(LOCAL_STORAGE_KEY)
        if (localRaw && mounted) {
          const parsed = JSON.parse(localRaw)
          if (parsed && parsed.config) {
            setRolloverState(parsed)
          }
        }
      } catch {}

      if (isFirebaseConfigured && auth.currentUser) {
        try {
          const snap = await getDoc(doc(db, 'users', auth.currentUser.uid))
          if (snap.exists() && mounted) {
            const remote = snap.data()?.rolloverState as ActiveRolloverState | undefined
            if (remote?.config) {
              setRolloverState(remote)
              try {
                localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(remote))
              } catch {}
            }
          }
        } catch (err) {
          console.warn('Rollover load warning:', err)
        }
      }
      if (mounted) setLoadingState(false)
    }
    load()
    return () => {
      mounted = false
    }
  }, [])

  const persistState = useCallback(async (nextState: ActiveRolloverState | null) => {
    setRolloverState(nextState)
    try {
      if (nextState) {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(nextState))
      } else {
        localStorage.removeItem(LOCAL_STORAGE_KEY)
      }
    } catch {}

    if (isFirebaseConfigured && auth.currentUser && nextState) {
      try {
        await setDoc(
          doc(db, 'users', auth.currentUser.uid),
          {
            rolloverState: nextState,
            rolloverConsent: nextState.config.tcAccepted
              ? {
                  accepted: true,
                  acceptedAt: nextState.config.tcAcceptedAt,
                  version: nextState.config.tcVersion,
                  copyTradeAcknowledged: true,
                }
              : null,
            rolloverUpdatedAt: serverTimestamp(),
          },
          { merge: true }
        )
      } catch (err) {
        console.warn('Rollover Firestore sync error:', err)
      }
    }
  }, [])

  const handleRecordDayResult = useCallback(
    async (result: 'won' | 'lost', overrideOdds?: number, stateOverride?: ActiveRolloverState) => {
      const targetState = stateOverride || rolloverState
      if (!targetState || targetState.status !== 'active') return
      const day = targetState.currentDay
      if (targetState.daysLog.some((d) => d.day === day)) return

      const sourcePicks = targetState.activeDaySlip?.day === day && targetState.activeDaySlip.legs.length > 0
        ? targetState.activeDaySlip.legs
        : dailyPicks
      const computedOdds = sourcePicks.length > 0
        ? Number(sourcePicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
        : targetState.config.dailyTargetOdds
      const usedOdds = overrideOdds && overrideOdds > 0 ? overrideOdds : computedOdds
      const stakeBefore = targetState.currentStake
      const stakeAfter = result === 'won' ? Math.round(stakeBefore * usedOdds) : 0

      const entry: RolloverDayEntry = {
        day,
        date: new Date().toISOString(),
        status: result,
        odds: usedOdds,
        stakeBefore,
        stakeAfter,
        bookingCode: targetState.activeDaySlip?.bookingCode || bookingCode,
        legsSummary: sourcePicks.map((p) => `${p.matchLabel}: ${p.market} @${p.odds.toFixed(2)}`),
      }

      const updatedLog = [...targetState.daysLog, entry]

      if (result === 'won') {
        const finishedAll = day >= targetState.config.totalDays
        const wonRuns: RolloverRunRecord[] = finishedAll
          ? [
              {
                id: targetState.id,
                planName: targetState.config.planName,
                startedAt: targetState.startedAt,
                endedAt: new Date().toISOString(),
                outcome: 'completed' as const,
                daysCompleted: day,
                totalDays: targetState.config.totalDays,
                initialStake: targetState.config.initialStake,
                finalBankroll: stakeAfter,
              },
              ...targetState.pastRuns,
            ].slice(0, 12)
          : targetState.pastRuns

        const nextState: ActiveRolloverState = {
          ...targetState,
          currentDay: finishedAll ? day : day + 1,
          currentStake: stakeAfter,
          status: finishedAll ? 'completed' : 'active',
          activeDaySlip: null,
          daysLog: updatedLog,
          pastRuns: wonRuns,
        }
        await persistState(nextState)
        setVerificationReport(null)
        if (!finishedAll) {
          setDailyPicks([])
          setBookingCode(null)
          fetchTodayRolloverPicks(nextState.config, nextState)
        }
      } else {
        const lostRuns: RolloverRunRecord[] = [
          {
            id: targetState.id,
            planName: targetState.config.planName,
            startedAt: targetState.startedAt,
            endedAt: new Date().toISOString(),
            outcome: 'lost' as const,
            daysCompleted: Math.max(0, day - 1),
            totalDays: targetState.config.totalDays,
            initialStake: targetState.config.initialStake,
            finalBankroll: 0,
          },
          ...targetState.pastRuns,
        ].slice(0, 12)

        const nextState: ActiveRolloverState = {
          ...targetState,
          currentStake: 0,
          status: 'busted',
          activeDaySlip: targetState.activeDaySlip || null,
          daysLog: updatedLog,
          pastRuns: lostRuns,
        }
        await persistState(nextState)
      }
    },
    [rolloverState, dailyPicks, bookingCode, persistState]
  )

  const checkActiveDayResults = useCallback(
    async (picksToCheck: DailySurePick[], stateSnapshot?: ActiveRolloverState) => {
      const targetState = stateSnapshot || rolloverState
      if (!targetState || targetState.status !== 'active' || picksToCheck.length === 0) return

      setIsCheckingResults(true)
      const eps = import.meta.env.PROD
        ? ['/api/eval-legs']
        : ['/api/local/eval-legs', '/api/eval-legs', 'http://localhost:3001/eval-legs']

      let data: any = null
      for (const ep of eps) {
        try {
          const res = await fetch(ep, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mode: 'rollover_check',
              issuedDate: targetState.activeDaySlip?.issuedAt || targetState.startedAt,
              legs: picksToCheck.map((p) => ({
                id: p.id,
                eventId: p.eventId,
                matchLabel: p.matchLabel,
                homeTeam: p.homeTeam,
                awayTeam: p.awayTeam,
                sport: p.sport || 'football',
                league: p.league,
                market: p.market,
                marketName: p.marketName,
                marketId: p.marketId,
                specifier: p.specifier,
                outcomeId: p.outcomeId,
                odds: p.odds,
                kickoff: p.kickoff,
              })),
            }),
          })
          if (res.ok) {
            const j = await res.json()
            if (j?.success && Array.isArray(j.results)) {
              data = j
              break
            }
          }
        } catch {}
      }

      setIsCheckingResults(false)
      if (!data) return

      const report: RolloverVerificationReport = {
        overallStatus: data.overallStatus,
        effectiveOdds: data.effectiveOdds,
        wonCount: data.wonCount,
        lostCount: data.lostCount,
        voidCount: data.voidCount,
        pendingCount: data.pendingCount,
        checkedAt: new Date().toISOString(),
        results: data.results,
      }
      setVerificationReport(report)

      // Persist settled outcomes to OFI continuous-learning telemetry log
      if (isFirebaseConfigured && Array.isArray(data.learningLogs) && data.learningLogs.length > 0) {
        for (const ll of data.learningLogs) {
          setDoc(
            doc(db, 'ofi_learning_logs', String(ll.predictionId || `${ll.eventId}-${ll.market}`).replace(/[^\w-]/g, '_')),
            {
              ...ll,
              userId: auth.currentUser?.uid || 'anonymous',
              recordedAt: serverTimestamp(),
            },
            { merge: true }
          ).catch(() => {})
        }
      }

      // Auto-advance & compound when EVERY leg on Day X is verified green!
      if (report.overallStatus === 'WON') {
        const msg =
          targetState.currentDay >= targetState.config.totalDays
            ? `Day ${targetState.currentDay} verified ALL GREEN (@${report.effectiveOdds.toFixed(2)}x) — Rollover Program Completed!`
            : `Day ${targetState.currentDay} verified ALL GREEN (@${report.effectiveOdds.toFixed(2)}x) — Compounded automatically to Day ${targetState.currentDay + 1}!`
        setAutoGreenBanner(msg)
        await handleRecordDayResult('won', report.effectiveOdds, targetState)
      }
    },
    [rolloverState, handleRecordDayResult]
  )

  const fetchTodayRolloverPicks = useCallback(
    async (cfg: RolloverConfig, stateToUpdate?: ActiveRolloverState, rotateFresh = false) => {
      setIsLoadingPicks(true)
      setFeedMessage(null)
      setBookingCode(null)
      setBookingError(null)
      setVerificationReport(null)

      const excludeSet = rotateFresh
        ? new Set<string>([...rotatedEventIds, ...dailyPicks.map((p) => String(p.eventId))])
        : new Set<string>()

      const fetchDuration = async (dur: string) => {
        let activeBm = 'sportybet'
        try {
          activeBm = /^football/i.test(localStorage.getItem('odds_factory_bookmaker_pref') || '') ? 'football' : 'sportybet'
        } catch {}
        const qs = `duration=${encodeURIComponent(dur)}&bookmaker=${encodeURIComponent(activeBm)}`
        const eps = import.meta.env.PROD
          ? [`/api/today-sure-picks?${qs}`]
          : [
              `/api/local/today-sure-picks?${qs}`,
              `/api/today-sure-picks?${qs}`,
              `http://localhost:3001/today-sure-picks?${qs}`,
            ]
        for (const ep of eps) {
          try {
            const res = await fetch(ep)
            if (res.ok) {
              const d = await res.json()
              if (d && Array.isArray(d.picks) && d.picks.length > 0) return d.picks as DailySurePick[]
            }
          } catch {}
        }
        return []
      }

      let built = buildRolloverDailySlip(await fetchDuration('today'), cfg, excludeSet)
      let combined = built.reduce((a, p) => a * p.odds, 1)

      // Expand to today_tomorrow, then 3days if today's slate alone cannot hit the configured daily odds (e.g. 5x or 10x)
      for (const fallbackDur of ['today_tomorrow', '3days']) {
        if (built.length > 0 && combined >= cfg.dailyTargetOdds * 0.90) break
        const widerRaw = await fetchDuration(fallbackDur)
        const widerBuilt = buildRolloverDailySlip(widerRaw, cfg, excludeSet)
        const widerCombined = widerBuilt.reduce((a, p) => a * p.odds, 1)
        if (widerBuilt.length > 0 && (built.length === 0 || widerCombined > combined)) {
          built = widerBuilt
          combined = widerCombined
        }
      }

      if (rotateFresh && built.length > 0) {
        setRotatedEventIds((prev) => [...new Set([...prev, ...dailyPicks.map((p) => String(p.eventId))])].slice(-18))
      }

      setDailyPicks(built)
      if (built.length === 0) {
        setFeedMessage(
          'No upcoming fixtures currently meet your exact risk probability floor and preferred markets. Try switching to Optimal Mixed Markets or Balanced risk.'
        )
      } else {
        const baseState = stateToUpdate || rolloverState
        if (baseState && baseState.status === 'active') {
          const nextState: ActiveRolloverState = {
            ...baseState,
            activeDaySlip: {
              day: baseState.currentDay,
              issuedAt: new Date().toISOString(),
              bookingCode: null,
              legs: built,
            },
          }
          await persistState(nextState)
        }
      }
      setIsLoadingPicks(false)
    },
    [rolloverState, persistState, rotatedEventIds, dailyPicks]
  )

  // Restore saved activeDaySlip for Day X and automatically verify match results,
  // OR fetch today's fresh picks when starting a new day.
  useEffect(() => {
    if (!rolloverState || rolloverState.status !== 'active' || showSetupForm) return
    const saved = rolloverState.activeDaySlip
    if (saved && saved.day === rolloverState.currentDay && Array.isArray(saved.legs) && saved.legs.length > 0) {
      if (dailyPicks.length === 0) {
        setDailyPicks(saved.legs)
        if (saved.bookingCode) setBookingCode(saved.bookingCode)
        checkActiveDayResults(saved.legs, rolloverState)
      }
      return
    }
    if (dailyPicks.length === 0 && !isLoadingPicks) {
      fetchTodayRolloverPicks(rolloverState.config, rolloverState)
    }
  }, [rolloverState?.id, rolloverState?.status, rolloverState?.currentDay, showSetupForm])

  const handleToggleMarketPref = (id: string) => {
    if (id === 'ALL') {
      setPreferredMarkets(['ALL'])
      return
    }
    setPreferredMarkets((prev) => {
      const clean = prev.filter((x) => x !== 'ALL')
      if (clean.includes(id)) {
        const next = clean.filter((x) => x !== id)
        return next.length === 0 ? ['ALL'] : next
      }
      return [...clean, id]
    })
  }

  const handleStartProgram = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!acceptedTerms || !acceptedCopyTrade) return

    const safeDailyOdds = Math.max(1.25, Math.min(25, Number(dailyTargetOdds) || 2.0))
    const safeDays = Math.max(2, Math.min(60, Math.round(Number(totalDays) || 7)))
    const safeStake = Math.max(100, Math.round(Number(initialStake) || 1000))

    const config: RolloverConfig = {
      planName: planName.trim() || `${safeDays}-Day ${safeDailyOdds.toFixed(2)}x Copy-Trade Rollover`,
      dailyTargetOdds: safeDailyOdds,
      totalDays: safeDays,
      initialStake: safeStake,
      sport,
      riskLevel,
      preferredMarkets: preferredMarkets.length ? preferredMarkets : ['ALL'],
      tcAccepted: true,
      tcAcceptedAt: new Date().toISOString(),
      tcVersion: TC_VERSION,
    }

    const nextState: ActiveRolloverState = {
      id: `roll-${Date.now()}`,
      config,
      currentDay: 1,
      currentStake: safeStake,
      status: 'active',
      startedAt: new Date().toISOString(),
      activeDaySlip: null,
      daysLog: [],
      pastRuns: rolloverState?.pastRuns || [],
    }

    await persistState(nextState)
    setShowSetupForm(false)
    setVerificationReport(null)
    setAutoGreenBanner(null)
    setDailyPicks([])
    fetchTodayRolloverPicks(config, nextState)
  }

  const rolloverMetrics = computeSlipMetrics(dailyPicks)
  const combinedOdds = rolloverMetrics.combinedOdds
  const todayHitChancePct = rolloverMetrics.allWinChancePct

  const [failedBookingLegIndices, setFailedBookingLegIndices] = useState<number[]>([])

  const handleBookRolloverSlip = async () => {
    if (!dailyPicks.length) return
    setIsBooking(true)
    setBookingError(null)
    setFailedBookingLegIndices([])
    const selections = dailyPicks.map((p) => ({
      eventId: p.eventId,
      marketId: p.marketId,
      outcomeId: p.outcomeId,
      specifier: p.specifier || '',
      ...(p.estimateStartTime != null ? { estimateStartTime: p.estimateStartTime } : {}),
    }))
    const eps = import.meta.env.PROD ? ['/api/book'] : ['/api/local/book', '/api/book']
    let code: string | null = null
    let errMsg: string | null = null
    let failedIndices: number[] = []

    for (const ep of eps) {
      try {
        let activeBm = 'sportybet'
        try {
          activeBm = /^football/i.test(localStorage.getItem('odds_factory_bookmaker_pref') || '') ? 'football' : 'sportybet'
        } catch {}
        const res = await fetch(ep, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ selections, device: 'web', source: 'betslip', bookmaker: activeBm }),
        })
        if (res.ok) {
          const d = await res.json()
          const c = d?.shareCode || d?.data?.shareCode
          if (c) {
            code = c
            break
          }
          if (Array.isArray(d?.failedLegIndices) && d.failedLegIndices.length > 0) {
            failedIndices = d.failedLegIndices.filter((n: unknown) => typeof n === 'number')
          }
          errMsg = d?.error || d?.message || errMsg
        }
      } catch (err: any) {
        errMsg = err?.message || errMsg
      }
    }

    setIsBooking(false)
    setBookingCode(code)
    setFailedBookingLegIndices(code ? [] : failedIndices)
    if (code && rolloverState?.activeDaySlip) {
      await persistState({
        ...rolloverState,
        activeDaySlip: {
          ...rolloverState.activeDaySlip,
          bookingCode: code,
        },
      })
    }
    if (!code) {
      setBookingError(errMsg || 'SportyBet could not book one of the legs right now. Tap Sync Live Slate to refresh.')
    }
  }

  const handleRestartFromDayOne = async () => {
    if (!rolloverState) return
    const nextState: ActiveRolloverState = {
      ...rolloverState,
      id: `roll-${Date.now()}`,
      currentDay: 1,
      currentStake: rolloverState.config.initialStake,
      status: 'active',
      startedAt: new Date().toISOString(),
      activeDaySlip: null,
      daysLog: [],
    }
    await persistState(nextState)
    setVerificationReport(null)
    setAutoGreenBanner(null)
    setDailyPicks([])
    setBookingCode(null)
    fetchTodayRolloverPicks(nextState.config, nextState)
  }

  const handleSendToAudit = () => {
    if (!onSendToAudit || !dailyPicks.length || !rolloverState) return
    const legs: SlipLeg[] = dailyPicks.map((p) => ({
      id: p.id,
      matchId: p.eventId,
      matchLabel: p.matchLabel,
      sport: p.sport || 'football',
      profile: 'balanced',
      market: p.market,
      odds: p.odds,
      probability: typeof p.probability === 'number' && Number.isFinite(p.probability) && p.probability > 0 ? Math.round(p.probability * 100) : 0,
      ev: p.ev || 0,
      hasOptaData: Boolean(p.optaStats),
      tier: (p.probability >= 0.72 ? 1 : p.probability >= 0.56 ? 2 : 3) as 1 | 2 | 3,
      rationale: p.modelRationale || '',
      isOriginal: true,
      rawSelection: {
        eventId: p.eventId,
        marketId: p.marketId,
        outcomeId: p.outcomeId,
        specifier: p.specifier,
        estimateStartTime: p.estimateStartTime ?? null,
      },
    }))
    onSendToAudit({
      id: `rollover-day${rolloverState.currentDay}-${Date.now()}`,
      name: `${rolloverState.config.planName} · Day ${rolloverState.currentDay}`,
      mode: 'single_acca',
      legs,
      combinedOdds,
      survivalProbability: todayHitChancePct ?? 0,
      stakePercent: 2,
      createdAt: new Date().toISOString(),
    })
  }

  const handleCopySlip = () => {
    if (!rolloverState || !dailyPicks.length) return
    const lines = [
      `ODDS FACTORY COPY-TRADE ROLLOVER — DAY ${rolloverState.currentDay}/${rolloverState.config.totalDays}`,
      `Odds: @${combinedOdds.toFixed(2)}x | Day Stake: ₦${rolloverState.currentStake.toLocaleString()} | Est. Return: ₦${Math.round(rolloverState.currentStake * combinedOdds).toLocaleString()}`,
      bookingCode ? `SportyBet Code: ${bookingCode}` : '',
      '',
      ...dailyPicks.map(
        (p, i) => {
          const probLabel = typeof p.probability === 'number' && Number.isFinite(p.probability) && p.probability > 0
            ? `${Math.round(p.probability * 100)}% est. win chance`
            : 'not rated'
          return `${i + 1}. ${p.matchLabel} (${p.league})\n   Pick: ${p.market} @${p.odds.toFixed(2)} (${probLabel})\n   Why: ${p.modelRationale}`
        }
      ),
      '',
      'Copy-Trade Notice: Voluntary analytical selection only. No outcome is guaranteed; stake responsibly.',
    ]
      .filter(Boolean)
      .join('\n')
    navigator.clipboard.writeText(lines).then(() => {
      setCopiedSlip(true)
      setTimeout(() => setCopiedSlip(false), 2000)
    }).catch(() => {})
  }

  // Compounding simulation preview for the intake form
  const formProjectedFinal = Math.round(
    (Number(initialStake) || 0) * Math.pow(Math.max(1.1, Number(dailyTargetOdds) || 2), Math.max(1, Number(totalDays) || 7))
  )

  if (loadingState) {
    return (
      <div className="max-w-4xl mx-auto p-8 text-center text-xs font-mono text-[#64786c] flex items-center justify-center gap-2">
        <UiIcon name="refresh" size={14} className="animate-spin text-[#183b2d]" />
        <span>Loading Rollover…</span>
      </div>
    )
  }

  // ── 1. ONBOARDING / CONFIGURATION + MANDATORY COPY-TRADE T&Cs ────────────
  if (!rolloverState || showSetupForm) {
    return (
      <div className="w-full max-w-4xl mx-auto min-w-0 overflow-x-hidden space-y-4 pb-24 font-sans animate-in fade-in duration-200">
        <CompactBanner
          eyebrow="Copy-Trade Compounding"
          title="Rollover Program Setup"
          actions={
            rolloverState ? (
              <button
                type="button"
                onClick={() => setShowSetupForm(false)}
                className="w-full sm:w-auto px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-bold text-white cursor-pointer"
              >
                ← Back to Plan
              </button>
            ) : null
          }
        />

        <form onSubmit={handleStartProgram} className="bg-white border border-[#dce4de] rounded-2xl p-4 sm:p-5 space-y-4 shadow-xs">
          {/* Row 1: Plan Name & Initial Stake */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5 min-w-0">
              <label className="text-xs font-bold text-[#16201c] block">1. Program Title</label>
              <input
                type="text"
                value={planName}
                onChange={(e) => setPlanName(e.target.value)}
                placeholder="e.g. 7-Day 2.0x Rollover"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#f7faf8] border border-[#dce4de] text-xs font-semibold text-[#16201c] focus:outline-none focus:border-[#183b2d]"
              />
            </div>

            <div className="space-y-2 min-w-0">
              <label className="text-xs font-bold text-[#16201c] block">
                2. Day 1 Starting Stake (₦)
              </label>
              <input
                type="number"
                min={100}
                step={100}
                value={initialStake}
                onChange={(e) => setInitialStake(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#f7faf8] border border-[#dce4de] text-xs font-mono font-bold text-[#16201c] focus:outline-none focus:border-[#183b2d]"
              />
              <div className="flex items-center gap-1.5 flex-wrap">
                {[1000, 2000, 5000, 10000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setInitialStake(amt)}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-mono font-bold border cursor-pointer ${
                      initialStake === amt
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                        : 'bg-[#f7faf8] text-[#33463c] border-[#dce4de]'
                    }`}
                  >
                    ₦{(amt / 1000).toFixed(0)}k
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Row 2: Daily Target Odds & Days */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div className="space-y-2 min-w-0">
              <label className="text-xs font-bold text-[#16201c] block">
                3. Daily Target Odds (@{Number(dailyTargetOdds || 2).toFixed(2)}x / day)
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                {[1.5, 2.0, 3.0, 5.0, 10.0].map((od) => (
                  <button
                    key={od}
                    type="button"
                    onClick={() => setDailyTargetOdds(od)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-mono font-bold border cursor-pointer ${
                      dailyTargetOdds === od
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                        : 'bg-[#f7faf8] text-[#33463c] border-[#dce4de] hover:bg-[#eef4f0]'
                    }`}
                  >
                    {od.toFixed(2)}x
                  </button>
                ))}
                <input
                  type="number"
                  min={1.25}
                  max={25}
                  step={0.1}
                  value={dailyTargetOdds}
                  onChange={(e) => setDailyTargetOdds(parseFloat(e.target.value) || 2.0)}
                  className="w-24 px-2.5 py-1.5 rounded-xl bg-white border border-[#dce4de] text-xs font-mono font-bold text-[#16201c]"
                />
              </div>
            </div>

            <div className="space-y-2 min-w-0">
              <label className="text-xs font-bold text-[#16201c] block">
                4. Rollover Duration ({totalDays} Days)
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                {[5, 7, 10, 14, 30].map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setTotalDays(d)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold border cursor-pointer ${
                      totalDays === d
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                        : 'bg-[#f7faf8] text-[#33463c] border-[#dce4de] hover:bg-[#eef4f0]'
                    }`}
                  >
                    {d}d
                  </button>
                ))}
                <input
                  type="number"
                  min={2}
                  max={60}
                  value={totalDays}
                  onChange={(e) => setTotalDays(parseInt(e.target.value, 10) || 7)}
                  className="w-20 px-2.5 py-1.5 rounded-xl bg-white border border-[#dce4de] text-xs font-mono font-bold text-[#16201c]"
                />
              </div>
            </div>
          </div>

          {/* Projected Total */}
          <div className="p-3.5 rounded-xl bg-[#f3f8f4] border border-[#d2e2d7] flex items-center justify-between flex-wrap gap-2">
            <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#4f6458]">
              Projected Total
            </div>
            <div className="text-sm font-extrabold text-[#0f1914] tabular-nums">
              Day 1: ₦{Number(initialStake || 0).toLocaleString()} → Day {totalDays}:{' '}
              <span className="text-[#123326]">₦{formProjectedFinal.toLocaleString()}</span>
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-bold text-[#16201c] block">5. Risk</label>
            <div className="grid grid-cols-3 gap-2">
              {(['conservative', 'balanced', 'aggressive'] as RolloverRisk[]).map((rk) => {
                const info = RISK_PROFILES[rk]
                const active = riskLevel === rk
                return (
                  <button
                    key={rk}
                    type="button"
                    onClick={() => setRiskLevel(rk)}
                    className={`py-2.5 px-3 rounded-[10px] border text-center cursor-pointer transition-all font-extrabold text-xs sm:text-sm ${
                      active
                        ? 'bg-[#123326] text-[#dfff46] border-[#123326] shadow-xs'
                        : 'bg-[#f5f7f4] text-[#22332a] border-[#dce2dc] hover:bg-[#ebf0ea]'
                    }`}
                  >
                    {info.label}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Row 4: Market Types */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-[#16201c] block">7. Markets</label>
            <div className="flex items-center gap-1.5 flex-wrap">
              {MARKET_OPTIONS.map((m) => {
                const selected = preferredMarkets.includes(m.id)
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleToggleMarketPref(m.id)}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                        : 'bg-white text-[#33463c] border-[#dce4de] hover:bg-[#eef4f0]'
                    }`}
                  >
                    {m.label}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Row 5: Legal Copy-Trade T&Cs Agreement */}
          <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3.5 space-y-2.5">
            <div className="flex items-center gap-1.5 text-amber-900 font-extrabold text-[11px] uppercase tracking-wider">
              <UiIcon name="scale" size={14} />
              <span>Copy-Trade Terms ({TC_VERSION})</span>
            </div>

            <div className="max-h-28 overflow-y-auto rounded-lg bg-white border border-amber-200 p-2.5 text-[11px] text-zinc-700 leading-snug space-y-1.5">
              <p className="m-0"><strong>1. Research Only:</strong> Statistical estimates carry zero guarantee of profit or winning outcomes.</p>
              <p className="m-0"><strong>2. Voluntary Copy-Trade:</strong> You choose independently to replicate selections on third-party books at your sole risk.</p>
              <p className="m-0"><strong>3. Compounding Risk:</strong> A single losing day forfeits that run&apos;s accumulated stake. 18+ only.</p>
            </div>

            <label className="flex items-start gap-2.5 text-xs text-zinc-800 font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={acceptedTerms}
                onChange={(e) => setAcceptedTerms(e.target.checked)}
                className="mt-0.5 accent-[#183b2d] w-4 h-4 shrink-0"
              />
              <span>
                I have read and agree to the Copy-Trade Terms &amp; Conditions, and understand that sports betting carries loss risk with <strong>no guaranteed wins</strong>.
              </span>
            </label>

            <label className="flex items-start gap-2.5 text-xs text-zinc-800 font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={acceptedCopyTrade}
                onChange={(e) => setAcceptedCopyTrade(e.target.checked)}
                className="mt-0.5 accent-[#183b2d] w-4 h-4 shrink-0"
              />
              <span>
                I understand I am choosing at my own free will to <strong>copy Odds Factory analytical trade models</strong> at my own financial risk.
              </span>
            </label>
          </div>

          <button
            type="submit"
            disabled={!acceptedTerms || !acceptedCopyTrade}
            className="w-full py-3.5 rounded-xl bg-[#183b2d] hover:bg-[#22523f] disabled:bg-zinc-300 disabled:text-zinc-500 text-[#dfff46] font-extrabold text-sm cursor-pointer disabled:cursor-not-allowed transition-colors shadow-xs"
          >
            Accept Copy-Trade T&amp;Cs &amp; Start Day 1 Rollover
          </button>
        </form>
      </div>
    )
  }

  // ── 2. ACTIVE ROLLOVER COCKPIT ───────────────────────────────────────────
  const cfg = rolloverState.config
  const targetDayProjection = Math.round(
    cfg.initialStake * Math.pow(cfg.dailyTargetOdds, cfg.totalDays)
  )

  return (
    <div className="w-full max-w-4xl mx-auto min-w-0 overflow-x-hidden space-y-5 pb-24 font-sans animate-in fade-in duration-200">
      {/* Top Status Banner */}
      <section className="rounded-[18px] bg-[#183b2d] text-white p-4 sm:p-6 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="px-2.5 py-0.5 rounded-full bg-[#dfff46] text-[#16201c] font-mono text-[10px] font-black uppercase">
                {rolloverState.status === 'completed'
                  ? 'PROGRAM COMPLETED'
                  : rolloverState.status === 'busted'
                  ? `STOPPED ON DAY ${rolloverState.currentDay}`
                  : `ACTIVE · DAY ${rolloverState.currentDay} OF ${cfg.totalDays}`}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-white/10 text-[#c7d8cc] font-mono text-[10px]">
                {RISK_PROFILES[cfg.riskLevel]?.label || cfg.riskLevel}
              </span>
              <button
                type="button"
                onClick={() => setShowTcModal((v) => !v)}
                className="px-2 py-0.5 rounded-full bg-white/10 hover:bg-white/20 text-[#dfff46] font-mono text-[10px] cursor-pointer"
              >
                Copy-Trade T&amp;Cs Signed ✓
              </button>
            </div>
            <h2 className="text-lg sm:text-2xl font-extrabold tracking-tight m-0 break-words">{cfg.planName}</h2>
          </div>

          <button
            type="button"
            onClick={() => setShowSetupForm(true)}
            className="w-full sm:w-auto px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-bold text-white cursor-pointer shrink-0"
          >
            Reconfigure / New Plan
          </button>
        </div>

        {/* 4 Compact Summary Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <MetricTile tone="dark" label="Start Stake" value={`₦${cfg.initialStake.toLocaleString()}`} />
          <MetricTile tone="dark" label="Current Stake" value={<span className="text-[#dfff46]">₦{rolloverState.currentStake.toLocaleString()}</span>} />
          <MetricTile tone="dark" label="Daily Goal" value={`@${cfg.dailyTargetOdds.toFixed(2)}x`} />
          <MetricTile
            tone="dark"
            label={`Day ${cfg.totalDays} Target`}
            value={
              targetDayProjection >= 1_000_000
                ? `₦${(targetDayProjection / 1_000_000).toFixed(2)}M`
                : `₦${targetDayProjection.toLocaleString()}`
            }
          />
        </div>

        {/* Stepper Bar */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          {Array.from({ length: Math.min(cfg.totalDays, 30) }, (_, idx) => {
            const dNum = idx + 1
            const log = rolloverState.daysLog.find((l) => l.day === dNum)
            const isCurrent = rolloverState.status === 'active' && dNum === rolloverState.currentDay
            return (
              <div
                key={dNum}
                className={`px-2.5 py-1 rounded-lg font-mono text-[10px] font-bold shrink-0 border ${
                  log?.status === 'won'
                    ? 'bg-emerald-500/25 border-emerald-400 text-[#dfff46]'
                    : log?.status === 'lost'
                    ? 'bg-rose-500/30 border-rose-400 text-rose-100'
                    : isCurrent
                    ? 'bg-[#dfff46] border-[#dfff46] text-[#16201c]'
                    : 'bg-white/5 border-white/10 text-[#b4d4bd]'
                }`}
              >
                D{dNum} {log?.status === 'won' ? '✓' : log?.status === 'lost' ? '✕' : isCurrent ? '●' : ''}
              </div>
            )
          })}
        </div>
      </section>

      {showTcModal && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950 space-y-1.5">
          <div className="font-extrabold flex items-center justify-between">
            <span>Signed Copy-Trade Terms &amp; Conditions ({cfg.tcVersion})</span>
            <button onClick={() => setShowTcModal(false)} className="text-xs font-bold underline cursor-pointer">
              Hide
            </button>
          </div>
          <p className="m-0">
            Accepted on {new Date(cfg.tcAcceptedAt).toLocaleString()}. You voluntarily choose to copy Odds Factory&apos;s statistical model selections at your own financial risk. No sporting event or rollover outcome is guaranteed.
          </p>
        </div>
      )}

      {/* Program Completed or Lost State */}
      {rolloverState.status === 'completed' && (
        <section className="rounded-2xl border border-emerald-300 bg-emerald-50 p-5 text-center space-y-2.5">
          <div className="w-10 h-10 rounded-full bg-emerald-100 text-emerald-700 mx-auto flex items-center justify-center">
            <UiIcon name="trophy" size={20} />
          </div>
          <h3 className="text-lg font-extrabold text-emerald-950 m-0">
            {cfg.totalDays}-Day Rollover Completed — ₦{rolloverState.currentStake.toLocaleString()}
          </h3>
          <p className="text-xs text-emerald-800 m-0">
            Withdraw profits responsibly or configure a fresh rollover run.
          </p>
          <div className="flex items-center justify-center gap-2 pt-2">
            <button
              onClick={handleRestartFromDayOne}
              className="px-4 py-2.5 rounded-xl bg-[#183b2d] text-[#dfff46] font-extrabold text-xs cursor-pointer"
            >
              Start Fresh Run (₦{cfg.initialStake.toLocaleString()})
            </button>
            <button
              onClick={() => setShowSetupForm(true)}
              className="px-4 py-2.5 rounded-xl bg-white border border-emerald-300 text-emerald-900 font-bold text-xs cursor-pointer"
            >
              Configure New Plan
            </button>
          </div>
        </section>
      )}

      {rolloverState.status === 'busted' && (
        <section className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center space-y-3">
          <h3 className="text-lg font-extrabold text-rose-950 m-0">
            Rollover Run Stopped on Day {rolloverState.currentDay}
          </h3>
          <p className="text-xs text-rose-800 max-w-md mx-auto m-0">
            Compounding carries unavoidable sports variance. Only restart if within your disciplined bankroll budget.
          </p>
          <div className="flex items-center justify-center gap-2 pt-2 flex-wrap">
            <button
              onClick={handleRestartFromDayOne}
              className="px-4 py-2.5 rounded-xl bg-[#183b2d] text-[#dfff46] font-extrabold text-xs cursor-pointer"
            >
              Restart From Day 1 (₦{cfg.initialStake.toLocaleString()})
            </button>
            <button
              onClick={() => setShowSetupForm(true)}
              className="px-4 py-2.5 rounded-xl bg-white border border-rose-300 text-rose-900 font-bold text-xs cursor-pointer"
            >
              Adjust Daily Target Odds
            </button>
          </div>
        </section>
      )}

      {/* Today's Copy-Trade Daily Slip */}
      {rolloverState.status === 'active' && (
        <section className="bg-white border border-[#dce4de] rounded-[20px] p-4 sm:p-5 space-y-4 shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-[#e3e9e5] pb-3.5">
            <div className="min-w-0">
              <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#4f6458]">
                Day {rolloverState.currentDay} Authoritative Copy-Trade Slip
              </div>
              <h3 className="text-base sm:text-lg font-extrabold text-[#16201c] m-0">
                Today&apos;s Highest-Probability Model Combination ({dailyPicks.length} Legs)
              </h3>
              {dailyPicks.length > 0 && (
                <div className="text-xs font-mono text-[#4f6458] mt-1 flex items-center gap-x-2 gap-y-1 flex-wrap">
                  <span>
                    Total Odds: <strong className="text-[#183b2d]">@{combinedOdds.toFixed(2)}x</strong> (Target {cfg.dailyTargetOdds.toFixed(2)}x)
                  </span>
                  <span>·</span>
                  <span>
                    All-Win Chance: <strong className="text-[#183b2d]">{todayHitChancePct !== null ? `${todayHitChancePct}%` : 'not rated'}</strong>
                  </span>
                  <span>·</span>
                  <span>
                    Exp. Return: <strong className="text-[#183b2d]">{rolloverMetrics.expectedReturnPerUnit !== null ? `${rolloverMetrics.expectedReturnPerUnit.toFixed(2)}x` : 'not rated'}</strong>
                  </span>
                  <span>·</span>
                  <span>
                    Stake ₦{rolloverState.currentStake.toLocaleString()} →{' '}
                    <strong className="text-[#183b2d]">
                      ₦{Math.round(rolloverState.currentStake * combinedOdds).toLocaleString()}
                    </strong>
                  </span>
                  {rolloverMetrics.warning && (
                    <span className="w-full mt-1 px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 font-sans text-[11px] font-medium">
                      {rolloverMetrics.warning}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap w-full sm:w-auto">
              <button
                type="button"
                disabled={isCheckingResults || isLoadingPicks || dailyPicks.length === 0}
                onClick={() => checkActiveDayResults(dailyPicks, rolloverState)}
                className="flex-1 sm:flex-initial px-3 py-2 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] text-xs font-extrabold cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                <UiIcon name={isCheckingResults ? 'refresh' : 'check_circle'} size={14} className={isCheckingResults ? 'animate-spin' : ''} />
                <span>{isCheckingResults ? 'Checking…' : 'Check Results'}</span>
              </button>
              <button
                type="button"
                disabled={isLoadingPicks}
                onClick={() => fetchTodayRolloverPicks(cfg, rolloverState, true)}
                className="flex-1 sm:flex-initial px-3 py-2 rounded-xl bg-white hover:bg-[#eef5f0] border border-[#dce4de] text-[#183b2d] text-xs font-extrabold cursor-pointer disabled:opacity-50"
                title="Draw a fresh combination from different matches today"
              >
                Different Picks
              </button>
              <button
                type="button"
                disabled={isLoadingPicks}
                onClick={() => fetchTodayRolloverPicks(cfg, rolloverState, false)}
                className="flex-1 sm:flex-initial px-3 py-2 rounded-xl bg-white hover:bg-[#f4f8f5] border border-[#dce4de] text-[#33463c] text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                Sync Slate
              </button>
            </div>
          </div>

          {autoGreenBanner && (
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs font-bold flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <UiIcon name="check_circle" size={15} className="text-emerald-700 shrink-0" />
                <span>{autoGreenBanner}</span>
              </span>
              <button
                type="button"
                onClick={() => setAutoGreenBanner(null)}
                className="text-emerald-700 hover:underline text-[11px] cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {verificationReport && verificationReport.overallStatus === 'CUT' && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-950 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="font-extrabold text-xs sm:text-sm flex items-center gap-1.5">
                  <UiIcon name="warning" size={15} className="text-rose-700 shrink-0" />
                  <span>Day {rolloverState.currentDay} Slip Cut (Match Variance)</span>
                </div>
                <StatusPill variant="lost">
                  {verificationReport.lostCount} Cut
                </StatusPill>
              </div>
              <p className="text-xs text-rose-900 m-0 leading-snug">
                {verificationReport.results
                  .filter((r) => r.status === 'lost')
                  .map((r) => r.reason)
                  .join(' ')}
              </p>
              <div className="flex items-center gap-2 flex-wrap pt-1">
                <button
                  type="button"
                  onClick={async () => {
                    await handleRecordDayResult('lost')
                    await handleRestartFromDayOne()
                  }}
                  className="px-3.5 py-2 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-xs cursor-pointer"
                >
                  I Agree — Restart From Day 1 (₦{cfg.initialStake.toLocaleString()})
                </button>
                <button
                  type="button"
                  onClick={() => handleRecordDayResult('lost')}
                  className="px-3 py-2 rounded-xl bg-white hover:bg-rose-100 border border-rose-300 text-rose-800 font-bold text-xs cursor-pointer"
                >
                  Log Cut &amp; Pause Run
                </button>
              </div>
            </div>
          )}

          {isLoadingPicks ? (
            <div className="py-8 text-center text-xs font-mono text-[#4f6458] flex items-center justify-center gap-2">
              <UiIcon name="refresh" size={14} className="animate-spin text-[#183b2d]" />
              <span>Building Day {rolloverState.currentDay}…</span>
            </div>
          ) : feedMessage ? (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-2.5">
              <p className="m-0 font-semibold">{feedMessage}</p>
              <div className="flex flex-wrap items-center gap-2">
                {rolloverState && !rolloverState.config.preferredMarkets.includes('ALL') && (
                  <button
                    type="button"
                    onClick={async () => {
                      const nextCfg = { ...rolloverState.config, preferredMarkets: ['ALL'] }
                      const nextState = { ...rolloverState, config: nextCfg }
                      setPreferredMarkets(['ALL'])
                      await persistState(nextState)
                      await fetchTodayRolloverPicks(nextCfg, nextState)
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#183b2d] text-[#dfff46] font-bold text-[11px] cursor-pointer"
                  >
                    Widen to All Markets &amp; Retry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowSetupForm(true)}
                  className="px-3 py-1.5 rounded-lg bg-amber-900 text-white font-bold text-[11px] cursor-pointer"
                >
                  Adjust Filters
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-2.5">
                {dailyPicks.map((pick, idx) => {
                  const hasProb = typeof pick.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0
                  const probPct = hasProb ? Math.round(pick.probability * 100) : null
                  const legCheck = verificationReport?.results?.find((r) => r.legId === pick.id)
                  return (
                    <div
                      key={pick.id}
                      className={`p-3.5 rounded-xl border space-y-1.5 ${
                        legCheck?.status === 'won'
                          ? 'bg-emerald-50/50 border-emerald-300'
                          : legCheck?.status === 'lost'
                          ? 'bg-rose-50/60 border-rose-300'
                          : 'bg-[#fafcfa] border-[#e3e9e5]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="min-w-0">
                          <div className="text-[10px] font-mono uppercase text-zinc-500 flex items-center gap-2 flex-wrap">
                            <span>
                              Leg #{idx + 1} · {pick.sport === 'basketball' ? 'Basketball' : pick.sport === 'ice_hockey' ? 'Ice Hockey' : 'Football'} · {pick.league} · {pick.kickoff}
                            </span>
                            {legCheck && (
                              <span
                                className={`px-1.5 py-0.5 rounded font-bold ${
                                  legCheck.status === 'won'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : legCheck.status === 'lost'
                                    ? 'bg-rose-100 text-rose-800'
                                    : legCheck.status === 'void'
                                    ? 'bg-zinc-200 text-zinc-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {legCheck.status === 'won'
                                  ? `✓ GREEN · ${legCheck.scoreText}`
                                  : legCheck.status === 'lost'
                                  ? `✕ CUT · ${legCheck.scoreText}`
                                  : legCheck.status === 'void'
                                  ? `↩ VOID · ${legCheck.scoreText}`
                                  : `⏳ ${legCheck.scoreText}`}
                              </span>
                            )}
                          </div>
                          <div className="font-extrabold text-sm text-[#16201c]">{pick.matchLabel}</div>
                          <div className="text-xs font-bold text-[#183b2d]">{pick.market}</div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          <span className="font-mono font-black text-base text-[#16201c]">
                            @{pick.odds.toFixed(2)}
                          </span>
                          <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 font-mono text-[10px] font-bold">
                            {probPct !== null ? `${probPct}% ${pick.ratingLabel || 'Est. Chance'}` : 'not rated'}
                          </span>
                        </div>
                      </div>
                      {legCheck ? (
                        <p className="text-[11px] font-medium text-[#16201c] leading-relaxed m-0">
                          Result Check: {legCheck.reason}
                        </p>
                      ) : (
                        <p className="text-[11px] text-[#33463c] leading-relaxed m-0">{pick.modelRationale}</p>
                      )}
                    </div>
                  )
                })}
              </div>

              {bookingCode && (
                <div className="p-3.5 rounded-xl bg-[#183b2d] text-white flex items-center justify-between flex-wrap gap-2">
                  <div className="text-xs">
                    <span className="text-[#b4d4bd] mr-2">Copy-Trade Code:</span>
                    <strong className="font-mono text-base tracking-[0.18em] text-[#dfff46]">{bookingCode}</strong>
                  </div>
                  <div className="flex items-center flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => navigator.clipboard.writeText(bookingCode)}
                      className="px-3 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-bold cursor-pointer"
                    >
                      Copy Code
                    </button>
                    <a
                      href={`https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(bookingCode)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1 rounded-lg bg-[#dfff46] hover:bg-[#d2f23a] text-[#111914] text-xs font-extrabold no-underline inline-flex items-center gap-1"
                    >
                      <span>Open on SportyBet</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                    <a
                      href={`https://www.football.com/ng/?shareCode=${encodeURIComponent(bookingCode)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1 rounded-lg bg-white hover:bg-[#eef4f0] text-[#111914] text-xs font-extrabold no-underline inline-flex items-center gap-1"
                    >
                      <span>Open on Football.com</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                  </div>
                </div>
              )}

              {bookingError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs space-y-2">
                  <div>{bookingError}</div>
                  {failedBookingLegIndices.length > 0 && (
                    <div className="pt-1.5 border-t border-rose-200 space-y-1.5">
                      <div className="font-bold">Flagged leg(s) (not removed automatically):</div>
                      {failedBookingLegIndices.map((fi) => {
                        const leg = dailyPicks[fi]
                        if (!leg) return null
                        return (
                          <div key={leg.id} className="font-mono text-[11px]">
                            • #{fi + 1} {leg.matchLabel} — {leg.market} (@{leg.odds.toFixed(2)})
                          </div>
                        )
                      })}
                      {dailyPicks.length > failedBookingLegIndices.length && (
                        <button
                          type="button"
                          onClick={() => {
                            const failedSet = new Set(failedBookingLegIndices)
                            setDailyPicks((prev) => prev.filter((_, idx) => !failedSet.has(idx)))
                            setFailedBookingLegIndices([])
                            setBookingError(null)
                          }}
                          className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer"
                        >
                          Remove Flagged Leg(s)
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Booking + Day Settlement Controls */}
              <div className="flex items-center justify-between flex-wrap gap-3 pt-2 border-t border-[#e3e9e5]">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    disabled={isBooking}
                    onClick={handleBookRolloverSlip}
                    className="px-4 py-2 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-xs cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <UiIcon name={isBooking ? 'refresh' : 'ticket'} size={14} className={isBooking ? 'animate-spin' : ''} />
                    <span>{isBooking ? 'Booking…' : 'Book Code'}</span>
                  </button>
                  {onSendToAudit && (
                    <button
                      type="button"
                      onClick={handleSendToAudit}
                      className="px-3 py-2 rounded-xl bg-white hover:bg-[#eef4f0] border border-[#dce4de] text-[#183b2d] font-bold text-xs cursor-pointer"
                    >
                      Open in Audit
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCopySlip}
                    className="px-3 py-2 rounded-xl bg-white hover:bg-[#eef4f0] border border-[#dce4de] text-[#33463c] font-bold text-xs cursor-pointer"
                  >
                    {copiedSlip ? 'Copied ✓' : 'Copy Slip'}
                  </button>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => handleRecordDayResult('won')}
                    className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs cursor-pointer"
                  >
                    ✓ Day {rolloverState.currentDay} Won (Compound)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRecordDayResult('lost')}
                    className="px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-bold text-xs cursor-pointer"
                  >
                    ✕ Day {rolloverState.currentDay} Lost
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      )}

      {/* Day-by-Day Ledger */}
      {rolloverState.daysLog.length > 0 && (
        <section className="bg-white border border-[#dce4de] rounded-[20px] p-5 space-y-3 shadow-xs">
          <h3 className="text-sm font-extrabold text-[#16201c] m-0">Compounding Ledger (Current Run)</h3>
          <div className="divide-y divide-[#eef2ee]">
            {rolloverState.daysLog.map((d) => (
              <div key={d.day} className="py-2.5 flex items-center justify-between flex-wrap gap-2 text-xs">
                <div>
                  <span className="font-mono font-bold text-[#183b2d]">Day {d.day}</span>
                  <span className="text-zinc-400 mx-2">·</span>
                  <span className="text-zinc-600">@{d.odds.toFixed(2)}x</span>
                  {d.bookingCode && (
                    <span className="inline-flex items-center gap-1 ml-2">
                      <a
                        href={`https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(d.bookingCode)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-1.5 py-0.5 rounded bg-[#eef5f0] hover:bg-[#dcebe0] font-mono text-[10px] text-[#183b2d] no-underline inline-flex items-center gap-0.5"
                        title="Open directly on SportyBet"
                      >
                        SportyBet {d.bookingCode} ↗
                      </a>
                      <a
                        href={`https://www.football.com/ng/?shareCode=${encodeURIComponent(d.bookingCode)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-1.5 py-0.5 rounded bg-zinc-100 hover:bg-zinc-200 font-mono text-[10px] text-zinc-800 no-underline inline-flex items-center gap-0.5"
                        title="Open directly on Football.com"
                      >
                        Football.com ↗
                      </a>
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-3 font-mono">
                  <span className="text-zinc-600">
                    ₦{d.stakeBefore.toLocaleString()} → <strong>₦{d.stakeAfter.toLocaleString()}</strong>
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded font-bold text-[10px] uppercase ${
                      d.status === 'won' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                    }`}
                  >
                    {d.status}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Past Rollover History */}
      {rolloverState.pastRuns.length > 0 && (
        <section className="bg-white border border-[#dce4de] rounded-[20px] p-5 space-y-3 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-extrabold text-[#16201c] m-0">Previous Rollover Runs</h3>
            <button
              type="button"
              onClick={() => {
                const updated = { ...rolloverState, pastRuns: [] }
                setRolloverState(updated)
                persistState(updated)
              }}
              className="px-2.5 py-1 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold cursor-pointer inline-flex items-center gap-1"
            >
              <UiIcon name="trash" size={12} />
              <span>Clear All</span>
            </button>
          </div>
          <div className="divide-y divide-[#eef2ee]">
            {rolloverState.pastRuns.map((run) => (
              <div key={run.id} className="py-2.5 flex items-center justify-between flex-wrap gap-2 text-xs">
                <div>
                  <span className="font-bold text-[#16201c]">{run.planName}</span>
                  <span className="text-zinc-400 mx-2">·</span>
                  <span className="text-zinc-500">
                    {run.daysCompleted}/{run.totalDays} days
                  </span>
                </div>
                <div className="flex items-center gap-2.5 font-mono">
                  <span className="text-zinc-600">
                    ₦{run.initialStake.toLocaleString()} → <strong>₦{run.finalBankroll.toLocaleString()}</strong>
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded font-bold text-[10px] uppercase ${
                      run.outcome === 'completed' ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-600'
                    }`}
                  >
                    {run.outcome}
                  </span>
                  <button
                    type="button"
                    title="Delete this past run"
                    onClick={() => {
                      const updated = {
                        ...rolloverState,
                        pastRuns: rolloverState.pastRuns.filter((r) => r.id !== run.id),
                      }
                      setRolloverState(updated)
                      persistState(updated)
                    }}
                    className="p-1 rounded-md text-zinc-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer transition-colors"
                  >
                    <UiIcon name="trash" size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <p className="text-[10px] text-[#71807a] text-center m-0 px-3">
        Copy-Trade Reminder: All Rollover selections reflect statistical probabilities and are shared strictly for analytical reference. You voluntarily choose whether to place or copy any bet on third-party platforms at your own risk.
      </p>
    </div>
  )
}
