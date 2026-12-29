import type { Slip, SlipLeg, OptimizationGoal } from '../types'

export interface DroppingMetrics {
  legId: string
  hasOptaData?: boolean
  optaStats?: any
  trapWarning?: string | null
  trueProbability: number
  ev: number
  confidenceScore: number
  volatility: number
  sspIncrease: number
  oddsReduction: number
  impactScore: number
  rationale: string       // Opta or honest no-data explanation
  matchLabel: string
  market: string
}

export interface SmartDropResult {
  optimizedSlip: Slip
  droppedLegs: DroppingMetrics[]
  originalHealth: SlipHealth
  optimizedHealth: SlipHealth
}

export interface SlipHealth {
  riskScore: number
  stabilityScore: number
  confidenceScore: number
  dataCoveragePct?: number
  valueScore: number
  overallScore: number
}

export function normalizeProbability(prob: number | undefined | null, fallback = 0.5): number {
  if (prob === undefined || prob === null || isNaN(prob)) return fallback
  const normalized = prob > 1 ? prob / 100 : prob
  return Math.min(0.99, Math.max(0.01, normalized))
}

// ─── Health calculator ──────────────────────────────────────────────────────

export function calculateSlipHealth(legs: SlipLeg[], combinedOdds: number): SlipHealth {
  if (legs.length === 0) return { riskScore: 0, stabilityScore: 0, confidenceScore: 0, dataCoveragePct: 0, valueScore: 0, overallScore: 0 }

  const ratedLegs = legs.filter((l) => typeof l.probability === 'number' && Number.isFinite(l.probability) && l.probability > 0)
  const combinedProb = ratedLegs.length === legs.length
    ? legs.reduce((acc, leg) => acc * normalizeProbability(leg.probability, 0.5), 1)
    : legs.reduce((acc, leg) => acc * (leg.odds > 1 ? 1 / leg.odds : 0.5), 1)

  let risk = (1 - combinedProb) * 100
  if (combinedOdds > 50) risk = Math.min(99, risk + 5)

  // Real data coverage: percentage of legs backed by OFI/match data
  const backedCount = legs.filter((l) => Boolean(l.hasOptaData)).length
  const dataCoveragePct = Math.round((backedCount / legs.length) * 100)
  const confidence = dataCoveragePct

  const backedLegs = legs.filter((l) => Boolean(l.hasOptaData) && typeof l.probability === 'number' && l.odds > 1)
  const avgEv = backedLegs.length > 0
    ? backedLegs.reduce((acc, leg) => {
        const prob = normalizeProbability(leg.probability, 0.5)
        const singleLegOdds = Math.min(leg.odds || 2.0, 15.0)
        return acc + ((prob * singleLegOdds) - 1)
      }, 0) / backedLegs.length
    : 0

  const value = Math.max(0, Math.min(100, 50 + (avgEv * 100)))
  const stability = Math.max(0, Math.min(100, 100 - (legs.length * 5) + (confidence * 0.2)))

  return {
    riskScore: Math.round(risk),
    stabilityScore: Math.round(stability),
    confidenceScore: dataCoveragePct,
    dataCoveragePct,
    valueScore: Math.round(value),
    overallScore: Math.max(0, Math.min(100, Math.round((stability * 0.4) + (confidence * 0.3) + (value * 0.3) - (risk > 90 ? 10 : 0)))),
  }
}

// ─── Honest No-Opta Rationale (Strict No-Fallback) ───────────────────────────
// Never fabricates stats when live Opta coverage is missing.

function buildNoOptaNotice(
  matchLabel: string,
  market: string,
  odds: number
): string {
  const formattedOdds = (odds || 1.85).toFixed(2)
  return `Limited live feed coverage for ${matchLabel} (${market} @${formattedOdds}). Try swapping markets or dropping unverified legs.`
}

// ─── Gemini Direct API Evaluator ─────────────────────────────────────────────

export interface OptaLegEval {
  legId: string
  hasOptaData?: boolean
  status?: 'VERIFIED' | 'RISKY' | 'NO_DATA'
  trueProbability: number | null
  ev: number | null
  edge?: number | null
  volatility: number
  shouldDrop: boolean
  trapWarning?: string | null
  suggestedAlternative?: string | null
  closestSwap?: {
    market: string
    marketId: string
    outcomeId: string
    specifier?: string
    probability: number
    odds: number
  } | null
  rationale: string
  optaStats?: any
}

export async function evaluateLegsWithOpta(legs: SlipLeg[], goal: OptimizationGoal): Promise<OptaLegEval[]> {
  const payload = {
    legs: legs.map(l => ({
      id: l.id,
      matchLabel: l.matchLabel,
      market: l.market,
      marketId: l.rawSelection?.marketId || '1',
      specifier: l.rawSelection?.specifier || '',
      odds: Math.min(l.odds, 20),
      probability: l.probability,
      tier: l.tier,
      homeTeam: (l.matchLabel || '').split(' vs ')[0]?.trim() ?? '',
      awayTeam: (l.matchLabel || '').split(' vs ')[1]?.trim() ?? '',
      sport: 'football',
    })),
    goal,
  }

  const isLocalHost = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
  const endpoints = isLocalHost
    ? ['/api/local/eval-legs', '/api/eval-legs', 'http://localhost:3001/eval-legs']
    : ['/api/eval-legs']

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })

      if (res.ok) {
        const ct = res.headers.get('content-type') || ''
        if (!ct.includes('application/json')) continue
        const data = await res.json()
        if (data.success && Array.isArray(data.evals) && data.evals.length > 0) {
          return data.evals
        }
      }
    } catch {
      // Try next endpoint
    }
  }

  // STRICT NO-FALLBACK: If OFI server is unreachable, state clearly instead of inventing numbers
  return legs.map(l => ({
    legId: l.id,
    hasOptaData: false,
    status: 'NO_DATA' as const,
    trueProbability: null,
    ev: null,
    edge: null,
    volatility: 0.5,
    shouldDrop: false,
    rationale: `Unable to reach Odds Factory Intelligence (OFI) engine to verify ${l.matchLabel}.`,
  }))
}

// ─── Main engine ─────────────────────────────────────────────────────────────

export async function analyzeSmartDrops(slip: Slip, goal: OptimizationGoal): Promise<SmartDropResult> {
  const originalHealth = calculateSlipHealth(slip.legs, slip.combinedOdds)
  const OSP = slip.survivalProbability
  const OSO = slip.combinedOdds

  // ── Get live Opta evaluations for every leg (strict no-fallback) ───────────
  const optaEvals = await evaluateLegsWithOpta(slip.legs, goal)

  // ── Build dropping metrics ─────────────────────────────────────────────────
  const droppingMetrics: DroppingMetrics[] = slip.legs.map(leg => {
    const oEval = optaEvals.find(e => e.legId === leg.id) ?? {
      legId: leg.id,
      hasOptaData: false,
      status: 'NO_DATA' as const,
      trueProbability: null,
      ev: null,
      edge: null,
      volatility: 0.5,
      shouldDrop: false,
      trapWarning: null,
      rationale: buildNoOptaNotice(leg.matchLabel, leg.market, leg.odds),
    }

    const hasOpta = oEval.hasOptaData === true && typeof oEval.trueProbability === 'number'
    const impliedProb = leg.odds > 1 ? 1 / leg.odds : 0.5
    const rawProb = hasOpta
      ? normalizeProbability(oEval.trueProbability, impliedProb)
      : normalizeProbability(leg.probability, impliedProb)

    const rawSingleOdds = Math.min(leg.odds || 2.0, 15.0)
    const computedEv = hasOpta && typeof oEval.ev === 'number'
      ? oEval.ev
      : (rawProb * rawSingleOdds - 1)
    const boundedEV = hasOpta ? Math.max(-0.85, Math.min(0.60, computedEv)) : 0

    const ospNorm = OSP > 1 ? OSP / 100 : OSP
    const ssp = OSP > 0 && rawProb > 0 ? (ospNorm / rawProb) * 100 : 0
    const sso = OSO > 0 && leg.odds > 0 ? OSO / leg.odds : 0
    const sspIncrease = ssp - OSP
    const oddsReduction = OSO - sso

    // Rank legs by how much risk/trap they add (unverified or risky legs prioritized cleanly)
    const trapPenalty = oEval.trapWarning ? 12 : 0
    const unverifiedPenalty = !hasOpta ? 4 : 0
    const impactScore = (sspIncrease * 50) - (boundedEV * 12) + (oEval.volatility * 6) + trapPenalty + unverifiedPenalty

    return {
      legId:           leg.id,
      hasOptaData:     hasOpta,
      optaStats:       oEval.optaStats,
      trapWarning:     oEval.trapWarning ?? null,
      trueProbability: rawProb,
      ev:              boundedEV,
      confidenceScore: hasOpta ? Math.round(rawProb * 100) : ((leg.tier || 2) / 3) * 100,
      volatility:      oEval.volatility,
      sspIncrease,
      oddsReduction,
      impactScore,
      rationale:       oEval.rationale || buildNoOptaNotice(leg.matchLabel, leg.market, leg.odds),
      matchLabel:      leg.matchLabel,
      market:          leg.market,
    }
  })

  // ── Rank: highest risk / impact = drop first ───────────────────────────────
  droppingMetrics.sort((a, b) => b.impactScore - a.impactScore)

  // ── Decide how many to drop based on goal ──────────────────────────────────
  let dropCount = 0

  if (goal.mode === 'target_survival' && goal.targetSurvival) {
    let currentProb = OSP
    for (const m of droppingMetrics) {
      if (currentProb >= goal.targetSurvival / 100) break
      currentProb += m.sspIncrease
      dropCount++
    }
  } else if (goal.mode === 'target_odds' && goal.targetOdds) {
    let currentOdds = OSO
    for (const m of droppingMetrics) {
      if (currentOdds <= goal.targetOdds) break
      const legOdds = slip.legs.find(l => l.id === m.legId)?.odds || 1
      currentOdds = currentOdds / legOdds
      dropCount++
    }
  } else if (goal.mode === 'best_ev') {
    dropCount = droppingMetrics.filter(m => (m.hasOptaData && m.ev < 0) || !!m.trapWarning).length
  } else if (goal.mode === 'safe_mode') {
    dropCount = droppingMetrics.filter(m => m.trueProbability < 0.72 || !!m.trapWarning).length
  } else if (goal.mode === 'dreamer') {
    dropCount = droppingMetrics.filter(m => (m.hasOptaData && m.ev < -0.25) || m.volatility > 0.85).length
  } else {
    // balanced mode — only flag genuine OFI weak links / negative-EV traps (never force-drop clean picks)
    const optaDrops = optaEvals.filter(e => e.shouldDrop).map(e => e.legId)
    const riskyByOpta = droppingMetrics.filter(m =>
      (m.hasOptaData && (m.ev < -0.025 || m.volatility > 0.62 || m.trueProbability < 0.54)) || !!m.trapWarning
    ).map(m => m.legId)
    const toDrop = new Set([...optaDrops, ...riskyByOpta])
    const maxDrops = Math.max(1, Math.ceil(slip.legs.length * 0.45))
    dropCount = Math.min(toDrop.size, maxDrops)
  }

  const legsToDrop = droppingMetrics.slice(0, dropCount).map(m => m.legId)

  // ── Build optimized slip with updated Opta metrics on kept legs ─────────────
  const keptLegs = slip.legs
    .filter(l => !legsToDrop.includes(l.id))
    .map(l => {
      const metric = droppingMetrics.find(m => m.legId === l.id)
      const optaSummary = metric?.optaStats
        ? metric.optaStats.homeXG != null && metric.optaStats.awayXG != null
          ? `${Math.round((metric.trueProbability || 0.5) * 100)}% chance · Expected goals ${metric.optaStats.homeXG.toFixed(1)}–${metric.optaStats.awayXG.toFixed(1)}`
          : `${Math.round((metric.trueProbability || 0.5) * 100)}% chance`
        : l.optaSummary
      return {
        ...l,
        probability: metric?.hasOptaData ? metric.trueProbability : l.probability,
        ev: metric?.hasOptaData ? metric.ev : l.ev,
        hasOptaData: metric?.hasOptaData ?? false,
        trapWarning: metric?.trapWarning ?? null,
        optaSummary,
        rationale: metric?.rationale || l.rationale,
      }
    })

  const newOdds = keptLegs.reduce((acc, l) => acc * l.odds, 1)
  const newProb = keptLegs.reduce((acc, l) => acc * normalizeProbability(l.probability, 0.5), 1)

  const optimizedSlip: Slip = {
    ...slip,
    id: slip.id + '-opt',
    legs: keptLegs,
    combinedOdds: newOdds,
    survivalProbability: newProb,
  }

  return {
    optimizedSlip,
    droppedLegs: droppingMetrics.slice(0, dropCount),
    originalHealth,
    optimizedHealth: calculateSlipHealth(keptLegs, newOdds),
  }
}
