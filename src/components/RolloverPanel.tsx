import { useState, useEffect, useCallback } from 'react'
import type { DailySurePick } from '../data/sportybetCompetitions'
import type { Slip, SlipLeg } from '../types'
import { isMarketFamilyAllowed } from '../engine/fixtureAnalyzer'
import { MatchIntelligenceModal } from './MatchIntelligenceModal'
import { auth, db, isFirebaseConfigured } from '../config/firebase'
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore'

type RolloverSport = 'all' | 'football' | 'basketball'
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

interface ActiveRolloverState {
  id: string
  config: RolloverConfig
  currentDay: number
  currentStake: number
  status: 'active' | 'completed' | 'busted'
  startedAt: string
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
    label: 'Conservative (Highest Probability)',
    minProb: 0.68,
    minOdds: 1.15,
    maxOdds: 1.58,
    maxLegs: 4,
    desc: 'Prioritizes lowest variance lines (~68%+ estimated probability) across 1–4 tight legs.',
  },
  balanced: {
    label: 'Balanced Copy-Trade',
    minProb: 0.60,
    minOdds: 1.20,
    maxOdds: 1.88,
    maxLegs: 5,
    desc: 'Balances solid probability (~60%+) with fewer legs to hit your daily odds target cleanly.',
  },
  aggressive: {
    label: 'Higher-Yield Daily Target',
    minProb: 0.52,
    minOdds: 1.28,
    maxOdds: 2.35,
    maxLegs: 6,
    desc: 'Allows higher individual leg odds (~52%+ est. prob) for faster 2.5x–5.0x daily targets.',
  },
}

const MARKET_OPTIONS = [
  { id: 'ALL', label: 'Optimal Mixed Markets' },
  { id: 'double_chance', label: 'Double Chance (1X / X2)' },
  { id: 'early_payout', label: '1UP / 2UP Early Payout' },
  { id: 'goals', label: 'Over / Under Goals' },
  { id: 'team_goals', label: 'Team Goals' },
  { id: 'corners', label: 'Corners' },
  { id: 'handicap', label: 'Asian Handicap' },
  { id: 'match_result', label: 'Match Result (1X2)' },
  { id: 'basketball_winner', label: 'Basketball Winner' },
  { id: 'basketball_totals', label: 'Basketball Totals' },
]

function isTopLeague(league = ''): boolean {
  return /(premier league|laliga|la liga|serie a|bundesliga|ligue 1|champions league|europa league|conference league|eredivisie|primeira liga|nba|euroleague|fa cup)/i.test(
    league
  )
}

function buildRolloverDailySlip(
  allPicks: DailySurePick[],
  config: RolloverConfig,
  variantOffset = 0
): DailySurePick[] {
  const rp = RISK_PROFILES[config.riskLevel] || RISK_PROFILES.conservative
  const target = Math.max(1.2, config.dailyTargetOdds)

  const eligible = allPicks.filter((p) => {
    if (config.sport !== 'all' && p.sport !== config.sport) return false
    if (!config.preferredMarkets.includes('ALL')) {
      const fam = String(p.marketFamily || '').toLowerCase()
      const allowed =
        config.preferredMarkets.some((m) => m.toLowerCase() === fam) ||
        isMarketFamilyAllowed(p.marketFamily || '', p.marketName || '', config.preferredMarkets)
      if (!allowed) return false
    }
    if (p.optaStats?.trapWarning && (p.probability || 0) < 0.56) return false
    if ((p.probability || 0) < rp.minProb) return false
    const maxCap = Math.max(rp.maxOdds, Math.min(2.6, target * 1.05))
    return p.odds >= rp.minOdds && p.odds <= maxCap
  })

  if (eligible.length === 0) return []

  // Group all candidate lines by fixture
  const byEvent = new Map<string, DailySurePick[]>()
  for (const p of eligible) {
    if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
    byEvent.get(p.eventId)!.push(p)
  }

  // Ideal leg target when spreading across 2 legs vs 1 leg
  const preferTwoLegs = target >= 1.65 && target <= 3.2
  const idealLegOdds = preferTwoLegs
    ? Math.sqrt(target)
    : target <= 1.55
    ? target
    : Math.pow(target, 1 / Math.min(rp.maxLegs, 3))

  const scoreLeg = (p: DailySurePick) => {
    const prob = p.probability || 0.65
    const edge = Math.max(-0.03, Math.min(0.14, p.edge || 0))
    const formBonus = p.optaStats?.homeFormStr && p.optaStats.homeFormStr !== 'N/A' ? 0.05 : 0
    const leagueBonus = isTopLeague(p.league) ? 0.04 : 0
    const dist = Math.abs(Math.log(Math.max(1.05, p.odds) / Math.max(1.12, idealLegOdds)))
    const fitBonus = Math.max(0, 1 - dist / 0.65) * 0.22
    return prob * 0.68 + edge * 0.9 + formBonus + leagueBonus + fitBonus
  }

  // Pick top scored line per fixture, then rank fixtures cleanly
  const rankedEvents = [...byEvent.values()]
    .map((list) => {
      const sorted = [...list].sort((a, b) => scoreLeg(b) - scoreLeg(a))
      return sorted
    })
    .sort((a, b) => scoreLeg(b[0]) - scoreLeg(a[0]))

  if (rankedEvents.length === 0) return []

  // Rotate top pool slightly when user clicks "Try Alternative Legs"
  const poolWindow = rankedEvents.slice(0, Math.min(rankedEvents.length, 18))
  const shift = poolWindow.length > 3 ? (variantOffset * 2) % Math.max(1, poolWindow.length - 2) : 0
  const rotatedEvents = [...poolWindow.slice(shift), ...poolWindow.slice(0, shift)]

  // 1) If target <= 1.65 and a single strong line hits cleanly in [0.95*target, 1.15*target], allow 1-leg conservative option
  if (target <= 1.65) {
    const single = rotatedEvents
      .flatMap((l) => l)
      .filter((p) => p.odds >= target * 0.94 && p.odds <= target * 1.18 && (p.probability || 0) >= rp.minProb)
      .sort((a, b) => (b.probability || 0) - (a.probability || 0))[0]
    if (single) return [single]
  }

  // 2) Search best 2-leg and 3-leg combinations prioritizing highest combined hit probability near target odds
  const topLines = rotatedEvents.slice(0, 14).flatMap((l) => l.slice(0, 2))
  let bestCombo: DailySurePick[] | null = null
  let bestComboScore = -999

  for (let i = 0; i < topLines.length; i++) {
    for (let j = i + 1; j < topLines.length; j++) {
      const a = topLines[i]
      const b = topLines[j]
      if (a.eventId === b.eventId) continue
      const prod = a.odds * b.odds
      if (prod >= target * 0.93 && prod <= target * 1.24) {
        const hitProb = (a.probability || 0.65) * (b.probability || 0.65)
        const err = Math.abs(prod - target) / target
        const s = hitProb * 2.0 - err * 0.45
        if (s > bestComboScore) {
          bestComboScore = s
          bestCombo = [a, b]
        }
      }
    }
  }

  if (bestCombo) return bestCombo

  // 3) Greedy build up to maxLegs minimizing leg count while reaching >= 0.94 * target
  const picked: DailySurePick[] = []
  const usedEvents = new Set<string>()
  let curOdds = 1.0

  for (const list of rotatedEvents) {
    if (picked.length >= rp.maxLegs) break
    if (curOdds >= target * 0.95) break
    const cand = list[0]
    if (!cand || usedEvents.has(cand.eventId)) continue
    picked.push(cand)
    usedEvents.add(cand.eventId)
    curOdds *= cand.odds
  }

  // Step up last leg slightly if still under target * 0.92
  if (picked.length > 0 && curOdds < target * 0.92) {
    for (let idx = picked.length - 1; idx >= 0; idx--) {
      if (curOdds >= target * 0.94) break
      const cur = picked[idx]
      const evAlts = byEvent.get(cur.eventId) || []
      const neededRatio = (target / curOdds) * cur.odds
      const upgrade = evAlts
        .filter((x) => x.odds > cur.odds && x.odds <= neededRatio * 1.18)
        .sort((a, b) => (b.probability || 0) - (a.probability || 0))[0]
      if (upgrade) {
        curOdds = (curOdds / cur.odds) * upgrade.odds
        picked[idx] = upgrade
      }
    }
  }

  return picked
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
  const [sport, setSport] = useState<RolloverSport>('all')
  const [riskLevel, setRiskLevel] = useState<RolloverRisk>('conservative')
  const [preferredMarkets, setPreferredMarkets] = useState<string[]>(['ALL'])
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  const [acceptedCopyTrade, setAcceptedCopyTrade] = useState(false)

  // Live Daily Feed States
  const [allLivePicks, setAllLivePicks] = useState<DailySurePick[]>([])
  const [dailyPicks, setDailyPicks] = useState<DailySurePick[]>([])
  const [variantOffset, setVariantOffset] = useState(0)
  const [isLoadingPicks, setIsLoadingPicks] = useState(false)
  const [feedMessage, setFeedMessage] = useState<string | null>(null)
  const [inspectingPick, setInspectingPick] = useState<DailySurePick | null>(null)

  // SportyBet Booking State
  const [isBooking, setIsBooking] = useState(false)
  const [bookingCode, setBookingCode] = useState<string | null>(null)
  const [bookingError, setBookingError] = useState<string | null>(null)
  const [copiedSlip, setCopiedSlip] = useState(false)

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

  const fetchTodayRolloverPicks = useCallback(
    async (cfg: RolloverConfig, offset = 0) => {
      setIsLoadingPicks(true)
      setFeedMessage(null)
      setBookingCode(null)
      setBookingError(null)

      const fetchDuration = async (dur: string) => {
        const eps = import.meta.env.PROD
          ? [`/api/today-sure-picks?duration=${dur}&sport=${cfg.sport}`]
          : [
              `/api/local/today-sure-picks?duration=${dur}&sport=${cfg.sport}`,
              `/api/today-sure-picks?duration=${dur}&sport=${cfg.sport}`,
              `http://localhost:3001/today-sure-picks?duration=${dur}&sport=${cfg.sport}`,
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

      let raw = await fetchDuration('today')
      let built = buildRolloverDailySlip(raw, cfg, offset)

      // If today alone doesn't contain enough qualifying lines under strict filters to hit target odds, check today_tomorrow
      const combined = built.reduce((a, p) => a * p.odds, 1)
      if (built.length === 0 || combined < cfg.dailyTargetOdds * 0.85) {
        const wider = await fetchDuration('today_tomorrow')
        const widerBuilt = buildRolloverDailySlip(wider, cfg, offset)
        if (widerBuilt.length > 0 && widerBuilt.reduce((a, p) => a * p.odds, 1) > combined) {
          raw = wider
          built = widerBuilt
        }
      }

      setAllLivePicks(raw)
      setDailyPicks(built)
      if (built.length === 0) {
        setFeedMessage(
          'No upcoming fixtures currently meet your exact risk probability floor and preferred markets. Try switching to Optimal Mixed Markets or Balanced risk.'
        )
      }
      setIsLoadingPicks(false)
    },
    []
  )

  // Automatically fetch Day X picks when an active rollover program loads
  useEffect(() => {
    if (rolloverState?.status === 'active' && !showSetupForm && dailyPicks.length === 0 && !isLoadingPicks) {
      fetchTodayRolloverPicks(rolloverState.config, variantOffset)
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

    const safeDailyOdds = Math.max(1.25, Math.min(10, Number(dailyTargetOdds) || 2.0))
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
      daysLog: [],
      pastRuns: rolloverState?.pastRuns || [],
    }

    await persistState(nextState)
    setShowSetupForm(false)
    setVariantOffset(0)
    fetchTodayRolloverPicks(config, 0)
  }

  const combinedOdds = Number(dailyPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
  const todayHitChancePct = Number(
    (dailyPicks.reduce((a, p) => a * (p.probability || 0.65), 1) * 100).toFixed(1)
  )

  const handleBookRolloverSlip = async () => {
    if (!dailyPicks.length) return
    setIsBooking(true)
    setBookingError(null)
    const selections = dailyPicks.map((p) => ({
      eventId: p.eventId,
      marketId: p.marketId,
      outcomeId: p.outcomeId,
      specifier: p.specifier || '',
    }))
    const eps = import.meta.env.PROD ? ['/api/book'] : ['/api/local/book', '/api/book']
    let code: string | null = null
    let errMsg: string | null = null

    for (const ep of eps) {
      try {
        const res = await fetch(ep, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ selections, device: 'web', source: 'betslip' }),
        })
        if (res.ok) {
          const d = await res.json()
          const c = d?.shareCode || d?.data?.shareCode
          if (c) {
            code = c
            break
          }
          errMsg = d?.error || d?.message || errMsg
        }
      } catch (err: any) {
        errMsg = err?.message || errMsg
      }
    }

    setIsBooking(false)
    setBookingCode(code)
    if (!code) {
      setBookingError(errMsg || 'SportyBet could not book one of the legs right now. Try rotating variant legs.')
    }
  }

  const handleRecordDayResult = async (result: 'won' | 'lost') => {
    if (!rolloverState || rolloverState.status !== 'active') return
    const day = rolloverState.currentDay
    const usedOdds = dailyPicks.length > 0 ? combinedOdds : rolloverState.config.dailyTargetOdds
    const stakeBefore = rolloverState.currentStake
    const stakeAfter = result === 'won' ? Math.round(stakeBefore * usedOdds) : 0

    const entry: RolloverDayEntry = {
      day,
      date: new Date().toISOString(),
      status: result,
      odds: usedOdds,
      stakeBefore,
      stakeAfter,
      bookingCode,
      legsSummary: dailyPicks.map((p) => `${p.matchLabel}: ${p.market} @${p.odds.toFixed(2)}`),
    }

    const updatedLog = [...rolloverState.daysLog, entry]

    if (result === 'won') {
      const finishedAll = day >= rolloverState.config.totalDays
      const wonRuns: RolloverRunRecord[] = finishedAll
        ? [
            {
              id: rolloverState.id,
              planName: rolloverState.config.planName,
              startedAt: rolloverState.startedAt,
              endedAt: new Date().toISOString(),
              outcome: 'completed' as const,
              daysCompleted: day,
              totalDays: rolloverState.config.totalDays,
              initialStake: rolloverState.config.initialStake,
              finalBankroll: stakeAfter,
            },
            ...rolloverState.pastRuns,
          ].slice(0, 12)
        : rolloverState.pastRuns

      const nextState: ActiveRolloverState = {
        ...rolloverState,
        currentDay: finishedAll ? day : day + 1,
        currentStake: stakeAfter,
        status: finishedAll ? 'completed' : 'active',
        daysLog: updatedLog,
        pastRuns: wonRuns,
      }
      await persistState(nextState)
      if (!finishedAll) {
        setDailyPicks([])
        setBookingCode(null)
        setVariantOffset(0)
        fetchTodayRolloverPicks(nextState.config, 0)
      }
    } else {
      const lostRuns: RolloverRunRecord[] = [
        {
          id: rolloverState.id,
          planName: rolloverState.config.planName,
          startedAt: rolloverState.startedAt,
          endedAt: new Date().toISOString(),
          outcome: 'lost' as const,
          daysCompleted: Math.max(0, day - 1),
          totalDays: rolloverState.config.totalDays,
          initialStake: rolloverState.config.initialStake,
          finalBankroll: 0,
        },
        ...rolloverState.pastRuns,
      ].slice(0, 12)

      const nextState: ActiveRolloverState = {
        ...rolloverState,
        currentStake: 0,
        status: 'busted',
        daysLog: updatedLog,
        pastRuns: lostRuns,
      }
      await persistState(nextState)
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
      daysLog: [],
    }
    await persistState(nextState)
    setDailyPicks([])
    setBookingCode(null)
    setVariantOffset(0)
    fetchTodayRolloverPicks(nextState.config, 0)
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
      probability: Math.round((p.probability || 0.65) * 100),
      ev: p.ev || 0,
      hasOptaData: Boolean(p.optaStats || p.sport === 'basketball'),
      tier: (p.probability >= 0.72 ? 1 : p.probability >= 0.56 ? 2 : 3) as 1 | 2 | 3,
      rationale: p.modelRationale || '',
      isOriginal: true,
      rawSelection: {
        eventId: p.eventId,
        marketId: p.marketId,
        outcomeId: p.outcomeId,
        specifier: p.specifier,
      },
    }))
    onSendToAudit({
      id: `rollover-day${rolloverState.currentDay}-${Date.now()}`,
      name: `${rolloverState.config.planName} · Day ${rolloverState.currentDay}`,
      mode: 'single_acca',
      legs,
      combinedOdds,
      survivalProbability: todayHitChancePct,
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
        (p, i) =>
          `${i + 1}. ${p.matchLabel} (${p.league})\n   Pick: ${p.market} @${p.odds.toFixed(2)} (${Math.round((p.probability || 0.65) * 100)}% est. win chance)\n   Why: ${p.modelRationale}`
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
      <div className="max-w-4xl mx-auto p-12 text-center text-xs font-mono text-[#64786c]">
        <i className="fa-solid fa-circle-notch fa-spin mr-2 text-[#183b2d]" />
        Loading your Rollover Copy-Trade workspace…
      </div>
    )
  }

  // ── 1. ONBOARDING / CONFIGURATION + MANDATORY COPY-TRADE T&Cs ────────────
  if (!rolloverState || showSetupForm) {
    return (
      <div className="max-w-4xl mx-auto space-y-6 pb-20 font-sans animate-in fade-in duration-200">
        <section className="rounded-[18px] bg-[#183b2d] text-white p-5 sm:p-7 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#dfff46]">
              Disciplined Copy-Trade Compounding
            </div>
            <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight m-0">
              Configure Your Rollover Program
            </h2>
            <p className="text-xs text-[#c7d8cc] max-w-xl m-0 leading-relaxed">
              Set your preferred daily odds target, rollover length, sports, and risk tolerance. Each day our model surfaces the highest-probability verified matches matching your profile for you to voluntarily copy.
            </p>
          </div>
          {rolloverState && (
            <button
              type="button"
              onClick={() => setShowSetupForm(false)}
              className="px-4 py-2 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-bold text-white cursor-pointer shrink-0"
            >
              ← Back to Active Plan
            </button>
          )}
        </section>

        <form onSubmit={handleStartProgram} className="bg-white border border-[#dce4de] rounded-[20px] p-5 sm:p-7 space-y-6 shadow-xs">
          {/* Row 1: Plan Name & Initial Stake */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[#16201c] block">1. Program Title</label>
              <input
                type="text"
                value={planName}
                onChange={(e) => setPlanName(e.target.value)}
                placeholder="e.g. 7-Day 2.0x Rollover"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#f7faf8] border border-[#dce4de] text-xs font-semibold text-[#16201c] focus:outline-none focus:border-[#183b2d]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[#16201c] block">
                2. Day 1 Starting Stake (₦)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={100}
                  step={100}
                  value={initialStake}
                  onChange={(e) => setInitialStake(Number(e.target.value))}
                  className="flex-1 px-3.5 py-2.5 rounded-xl bg-[#f7faf8] border border-[#dce4de] text-xs font-mono font-bold text-[#16201c] focus:outline-none focus:border-[#183b2d]"
                />
                {[1000, 5000, 10000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setInitialStake(amt)}
                    className={`px-2.5 py-2 rounded-lg text-[11px] font-mono font-bold border cursor-pointer ${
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
            <div className="space-y-2">
              <label className="text-xs font-bold text-[#16201c] block">
                3. Daily Target Odds (@{Number(dailyTargetOdds || 2).toFixed(2)}x / day)
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                {[1.5, 1.8, 2.0, 2.5, 3.0].map((od) => (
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
                  max={10}
                  step={0.05}
                  value={dailyTargetOdds}
                  onChange={(e) => setDailyTargetOdds(parseFloat(e.target.value) || 2.0)}
                  className="w-24 px-2.5 py-1.5 rounded-xl bg-white border border-[#dce4de] text-xs font-mono font-bold text-[#16201c]"
                />
              </div>
            </div>

            <div className="space-y-2">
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

          {/* Compounding Math Preview */}
          <div className="p-4 rounded-2xl bg-[#f3f8f4] border border-[#d2e2d7] flex items-center justify-between flex-wrap gap-3">
            <div>
              <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#4f6458]">
                Compounding Trajectory Preview
              </div>
              <div className="text-sm font-extrabold text-[#16201c]">
                Day 1: ₦{Number(initialStake || 0).toLocaleString()} → Day {totalDays}:{' '}
                <span className="text-[#183b2d]">₦{formProjectedFinal.toLocaleString()}</span>
              </div>
            </div>
            <div className="text-[11px] text-[#4f6458] max-w-sm leading-snug">
              Projection assumes every day settles as a win. A single losing day forfeits that run&apos;s rollover stake.
            </div>
          </div>

          {/* Row 3: Sport & Risk Level */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-[#16201c] block">5. Sport Focus</label>
            <div className="grid grid-cols-3 gap-2">
              {([
                { id: 'all', label: 'Football & Basketball', icon: 'fa-layer-group' },
                { id: 'football', label: 'Football Only', icon: 'fa-futbol' },
                { id: 'basketball', label: 'Basketball Only', icon: 'fa-basketball' },
              ] as const).map((sp) => (
                <button
                  key={sp.id}
                  type="button"
                  onClick={() => setSport(sp.id)}
                  className={`p-3 rounded-xl border text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-all ${
                    sport === sp.id
                      ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                      : 'bg-[#f7faf8] text-[#33463c] border-[#dce4de] hover:bg-[#eef4f0]'
                  }`}
                >
                  <i className={`fa-solid ${sp.icon}`} />
                  <span>{sp.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-bold text-[#16201c] block">6. Risk Profile</label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(['conservative', 'balanced', 'aggressive'] as RolloverRisk[]).map((rk) => {
                const info = RISK_PROFILES[rk]
                const active = riskLevel === rk
                return (
                  <button
                    key={rk}
                    type="button"
                    onClick={() => setRiskLevel(rk)}
                    className={`p-3.5 rounded-xl border text-left space-y-1 cursor-pointer transition-all ${
                      active
                        ? 'bg-[#eef6f0] border-[#183b2d] ring-1 ring-[#183b2d]'
                        : 'bg-[#fafcfa] border-[#dce4de] hover:border-[#b7cbbd]'
                    }`}
                  >
                    <div className="font-extrabold text-xs text-[#16201c]">{info.label}</div>
                    <p className="text-[11px] text-[#52615b] leading-snug m-0">{info.desc}</p>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Row 4: Market Types */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-[#16201c] block">7. Preferred Market Types</label>
            <div className="flex items-center gap-2 flex-wrap">
              {MARKET_OPTIONS.map((m) => {
                const selected = preferredMarkets.includes(m.id)
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleToggleMarketPref(m.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold border cursor-pointer transition-colors ${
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
          <div className="rounded-2xl border border-amber-300 bg-amber-50/70 p-4 sm:p-5 space-y-3">
            <div className="flex items-center gap-2 text-amber-900 font-extrabold text-xs uppercase tracking-wider">
              <i className="fa-solid fa-scale-balanced" />
              <span>Copy-Trade Disclosure &amp; Terms and Conditions ({TC_VERSION})</span>
            </div>

            <div className="max-h-40 overflow-y-auto rounded-xl bg-white border border-amber-200 p-3.5 text-[11px] text-zinc-700 leading-relaxed space-y-2">
              <p className="m-0">
                <strong>1. Statistical Research Only — Zero Guaranteed Outcomes:</strong> Odds Factory is a data analytics and probability modeling software tool. Sports matches involve unpredictable real-world events; NO pick, accumulator, or rollover step is ever guaranteed or &ldquo;sure&rdquo;.
              </p>
              <p className="m-0">
                <strong>2. Voluntary Copy-Trading Choice:</strong> By enabling this Rollover feature, you explicitly elect to voluntarily copy Odds Factory&apos;s algorithmic trade combinations on third-party sportsbooks (such as SportyBet) at your own sole discretion.
              </p>
              <p className="m-0">
                <strong>3. Financial Risk &amp; Limitation of Liability:</strong> Rollover staking compounds winnings daily, which also means a single unsuccessful day results in losing the active rollover bankroll. Odds Factory provides this platform &ldquo;as is&rdquo; with no warranty of profit and accepts zero liability for financial loss, odds movement, postponed fixtures, or bookmaker limits.
              </p>
              <p className="m-0">
                <strong>4. Legal Age &amp; Responsible Play:</strong> You confirm you are 18+ years old, permitted by local law to place sports wagers, and staking only funds you can afford to lose.
              </p>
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
    <div className="max-w-4xl mx-auto space-y-5 pb-20 font-sans animate-in fade-in duration-200">
      {/* Top Status Banner */}
      <section className="rounded-[18px] bg-[#183b2d] text-white p-5 sm:p-6 shadow-xs space-y-4">
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div className="space-y-1">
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
            <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight m-0">{cfg.planName}</h2>
          </div>

          <button
            type="button"
            onClick={() => setShowSetupForm(true)}
            className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-bold text-white cursor-pointer"
          >
            Reconfigure / New Plan
          </button>
        </div>

        {/* 4 Summary Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="rounded-xl bg-white/10 p-3">
            <div className="text-[10px] font-mono text-[#b4d4bd] uppercase">Starting Stake</div>
            <div className="text-base font-extrabold font-mono">₦{cfg.initialStake.toLocaleString()}</div>
          </div>
          <div className="rounded-xl bg-white/10 p-3">
            <div className="text-[10px] font-mono text-[#b4d4bd] uppercase">Current Stake</div>
            <div className="text-base font-extrabold font-mono text-[#dfff46]">
              ₦{rolloverState.currentStake.toLocaleString()}
            </div>
          </div>
          <div className="rounded-xl bg-white/10 p-3">
            <div className="text-[10px] font-mono text-[#b4d4bd] uppercase">Daily Odds Goal</div>
            <div className="text-base font-extrabold font-mono">@{cfg.dailyTargetOdds.toFixed(2)}x</div>
          </div>
          <div className="rounded-xl bg-white/10 p-3">
            <div className="text-[10px] font-mono text-[#b4d4bd] uppercase">Day {cfg.totalDays} Goal</div>
            <div className="text-base font-extrabold font-mono">₦{targetDayProjection.toLocaleString()}</div>
          </div>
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
        <section className="rounded-2xl border border-emerald-300 bg-emerald-50 p-6 text-center space-y-3">
          <div className="text-3xl">🏆</div>
          <h3 className="text-xl font-extrabold text-emerald-950 m-0">
            {cfg.totalDays}-Day Rollover Completed — ₦{rolloverState.currentStake.toLocaleString()} Final Balance!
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
        <section className="bg-white border border-[#dce4de] rounded-[20px] p-5 space-y-4 shadow-xs">
          <div className="flex items-start justify-between flex-wrap gap-3 border-b border-[#e3e9e5] pb-3.5">
            <div>
              <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#4f6458]">
                Day {rolloverState.currentDay} Analytical Copy-Trade Slip
              </div>
              <h3 className="text-lg font-extrabold text-[#16201c] m-0">
                Today&apos;s Highest-Probability Model Combination
              </h3>
              {dailyPicks.length > 0 && (
                <div className="text-xs font-mono text-[#4f6458] mt-1 flex items-center gap-2 flex-wrap">
                  <span>
                    Combined Odds: <strong className="text-[#183b2d]">@{combinedOdds.toFixed(2)}x</strong> (Target {cfg.dailyTargetOdds.toFixed(2)}x)
                  </span>
                  <span>·</span>
                  <span>
                    Est. Single-Day Hit Chance: <strong className="text-[#183b2d]">{todayHitChancePct}%</strong>
                  </span>
                  <span>·</span>
                  <span>
                    Stake ₦{rolloverState.currentStake.toLocaleString()} →{' '}
                    <strong className="text-[#183b2d]">
                      ₦{Math.round(rolloverState.currentStake * combinedOdds).toLocaleString()}
                    </strong>
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                disabled={isLoadingPicks}
                onClick={() => {
                  const nextOffset = variantOffset + 1
                  setVariantOffset(nextOffset)
                  if (allLivePicks.length > 0) {
                    setDailyPicks(buildRolloverDailySlip(allLivePicks, cfg, nextOffset))
                    setBookingCode(null)
                  } else {
                    fetchTodayRolloverPicks(cfg, nextOffset)
                  }
                }}
                className="px-3 py-1.5 rounded-xl bg-[#f4f8f5] hover:bg-[#e5efe8] border border-[#d6e3db] text-[#183b2d] text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                ↻ Rotate Legs
              </button>
              <button
                type="button"
                disabled={isLoadingPicks}
                onClick={() => fetchTodayRolloverPicks(cfg, variantOffset)}
                className="px-3 py-1.5 rounded-xl bg-white hover:bg-[#f4f8f5] border border-[#dce4de] text-[#33463c] text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                Sync Live Slate
              </button>
            </div>
          </div>

          {isLoadingPicks ? (
            <div className="py-10 text-center text-xs font-mono text-[#4f6458]">
              <i className="fa-solid fa-circle-notch fa-spin mr-2 text-[#183b2d]" />
              Scanning live SportyBet odds &amp; team form to build Day {rolloverState.currentDay}…
            </div>
          ) : feedMessage ? (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-2">
              <p className="m-0 font-semibold">{feedMessage}</p>
              <button
                type="button"
                onClick={() => setShowSetupForm(true)}
                className="px-3 py-1.5 rounded-lg bg-amber-900 text-white font-bold text-[11px] cursor-pointer"
              >
                Adjust Filters
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-2.5">
                {dailyPicks.map((pick, idx) => {
                  const probPct = Math.round((pick.probability || 0.65) * 100)
                  return (
                    <div
                      key={pick.id}
                      className="p-3.5 rounded-xl border border-[#e3e9e5] bg-[#fafcfa] space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="min-w-0">
                          <div className="text-[10px] font-mono uppercase text-zinc-500">
                            Leg #{idx + 1} · {pick.sport === 'basketball' ? 'Basketball' : 'Football'} · {pick.league} · {pick.kickoff}
                          </div>
                          <div className="font-extrabold text-sm text-[#16201c]">{pick.matchLabel}</div>
                          <div className="text-xs font-bold text-[#183b2d]">{pick.market}</div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          <span className="font-mono font-black text-base text-[#16201c]">
                            @{pick.odds.toFixed(2)}
                          </span>
                          <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 font-mono text-[10px] font-bold">
                            {probPct}% Est. Chance
                          </span>
                          <button
                            type="button"
                            onClick={() => setInspectingPick(pick)}
                            className="px-2.5 py-1 rounded-lg bg-white hover:bg-[#e8f2ec] border border-[#d6e3db] text-[#183b2d] text-[10px] font-bold cursor-pointer"
                          >
                            Swap Market
                          </button>
                          {dailyPicks.length > 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                setDailyPicks((prev) => prev.filter((x) => x.id !== pick.id))
                                setBookingCode(null)
                              }}
                              className="px-2 py-1 rounded-lg bg-white hover:bg-rose-50 border border-rose-200 text-rose-600 text-[10px] font-bold cursor-pointer"
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="text-[11px] text-[#33463c] leading-relaxed m-0">{pick.modelRationale}</p>
                    </div>
                  )
                })}
              </div>

              {bookingCode && (
                <div className="p-3.5 rounded-xl bg-[#183b2d] text-white flex items-center justify-between flex-wrap gap-2">
                  <div className="text-xs">
                    <span className="text-[#b4d4bd] mr-2">SportyBet Copy-Trade Code:</span>
                    <strong className="font-mono text-base tracking-[0.18em] text-[#dfff46]">{bookingCode}</strong>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard.writeText(bookingCode)}
                    className="px-3 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-bold cursor-pointer"
                  >
                    Copy Code
                  </button>
                </div>
              )}

              {bookingError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">
                  {bookingError}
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
                    <i className={`fa-solid ${isBooking ? 'fa-circle-notch fa-spin' : 'fa-ticket'}`} />
                    <span>{isBooking ? 'Booking…' : 'Get SportyBet Code'}</span>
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
                    <span className="ml-2 px-1.5 py-0.5 rounded bg-[#eef5f0] font-mono text-[10px] text-[#183b2d]">
                      {d.bookingCode}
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
          <h3 className="text-sm font-extrabold text-[#16201c] m-0">Previous Rollover Runs</h3>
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
                <div className="flex items-center gap-3 font-mono">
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
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <p className="text-[10px] text-[#71807a] text-center m-0 px-3">
        Copy-Trade Reminder: All Rollover selections reflect statistical probabilities and are shared strictly for analytical reference. You voluntarily choose whether to place or copy any bet on third-party platforms at your own risk.
      </p>

      {inspectingPick && (
        <MatchIntelligenceModal
          matchPick={inspectingPick}
          allEventPicks={allLivePicks.filter((p) => p.eventId === inspectingPick.eventId)}
          initialTab="booming"
          onSelectOutcome={(newPick) => {
            setDailyPicks((prev) => prev.map((p) => (p.id === inspectingPick.id ? newPick : p)))
            setBookingCode(null)
            setInspectingPick(null)
          }}
          onClose={() => setInspectingPick(null)}
        />
      )}
    </div>
  )
}
