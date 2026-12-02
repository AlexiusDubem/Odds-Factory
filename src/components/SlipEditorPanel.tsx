import { MatchIntelligenceModal } from './MatchIntelligenceModal'
import type { DailySurePick } from '../data/sportybetCompetitions'
import React, { useState, useCallback, useRef, useEffect } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Match, OptimizationGoal, OptimizationMode, Slip, SlipLeg, MarketOdds } from '../types'
import { analyzeMatch } from '../engine/markets'
import { SlipLegRow } from './SlipLegRow'
import { ToastContainer, useToast } from './Toast'
import { TicketPreviewModal } from './TicketPreviewModal'
import { HealthScoreCard } from './HealthScoreCard'
import { WeakLinkDetector } from './WeakLinkDetector'
import type { EditResult } from '../engine/slipEditor'
import { analyzeSmartDrops, calculateSlipHealth, evaluateLegsWithOpta, type SmartDropResult } from '../engine/smartDropping'
import { auth, db } from '../config/firebase'
import { collection, addDoc, serverTimestamp } from 'firebase/firestore'

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  matches: Match[]
  slips: Slip[]
  setSlips: (slips: Slip[]) => void
  onSlipUpdated: (slip: Slip) => void
}

// ─── Optimization mode metadata ───────────────────────────────────────────────

const GOAL_OPTIONS: {
  mode: OptimizationMode
  label: string
  icon: string
  description: string
}[] = [
  { mode: 'balanced',        label: 'Drop Risky Picks', icon: 'fa-solid fa-scissors',      description: 'Flags high-risk legs to drop so your slip has a much better chance of winning.' },
  { mode: 'target_odds',     label: 'Target Payout',    icon: 'fa-solid fa-bullseye',      description: 'Trim risky legs down until your ticket hits a safer combined odds target.' },
]

// ─── SportyBet market resolution helpers ─────────────────────────────────────

interface RawSportyMarket {
  id: string | number
  desc?: string
  name?: string
  specifier?: string
  outcomes: Array<{ id: string | number; desc?: string; name?: string }>
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function calcCombinedOdds(legs: SlipLeg[]) { return legs.reduce((a, l) => a * l.odds, 1) }
function calcSurvival(legs: SlipLeg[])      { return legs.reduce((a, l) => a * (l.probability / 100), 1) * 100 }

function parseRawSelection(pick: any) {
  const fm: any = pick.markets?.[0]
  const outcome = pick.outcome || (pick.outcomes && pick.outcomes[0]) || fm?.outcomes?.[0] || pick
  return {
    eventId:  pick.eventId  != null ? String(pick.eventId)  : pick.event_id != null ? String(pick.event_id)  : pick.matchId != null ? String(pick.matchId) : fm?.eventId != null ? String(fm.eventId) : undefined,
    marketId: pick.marketId != null ? String(pick.marketId) : pick.market_id != null ? String(pick.market_id): fm?.marketId != null ? String(fm.marketId) : fm?.id != null ? String(fm.id) : outcome?.marketId != null ? String(outcome.marketId) : undefined,
    outcomeId: pick.outcomeId != null ? String(pick.outcomeId) : pick.outcome_id != null ? String(pick.outcome_id) : pick.selectionId != null ? String(pick.selectionId) : outcome?.id != null ? String(outcome.id) : outcome?.outcomeId != null ? String(outcome.outcomeId) : outcome?.outcome_id != null ? String(outcome.outcome_id) : undefined,
    specifier: pick.specifier != null ? String(pick.specifier) : fm?.specifier != null ? String(fm.specifier) : outcome?.specifier != null ? String(outcome.specifier) : '',
  }
}

function extractRawMarkets(pick: any): RawSportyMarket[] {
  if (!Array.isArray(pick.markets)) return []
  return pick.markets.map((m: any) => ({
    id: m.id ?? m.marketId ?? '',
    desc: m.desc ?? m.name ?? m.marketName ?? '',
    specifier: m.specifier ?? '',
    outcomes: Array.isArray(m.outcomes) ? m.outcomes.map((o: any) => ({ id: o.id ?? o.outcomeId ?? '', desc: o.desc ?? o.name ?? '', odds: o.odds ?? o.odd ?? o.oddsDecimal ?? '2.0' })) : [],
  }))
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SlipEditorPanel({ matches, slips, setSlips, onSlipUpdated }: Props) {
  const { toasts, toast, dismiss } = useToast()

  const [bookingCode, setBookingCode]     = useState('')
  const [isLoading, setIsLoading]         = useState(false)
  const [goalMode, setGoalMode] = useState<OptimizationMode>('balanced')
  const [targetOdds, setTargetOdds] = useState<number | ''>(20)
  const [targetSurvival, setTargetSurvival] = useState<number | ''>(60)

  // Auto-booking state
  const [isGenerating, setIsGenerating] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isOptimizing, setIsOptimizing] = useState(false)
  const [isAuditing, setIsAuditing] = useState(false)
  const [generatedCode, setGeneratedCode] = useState<string | null>(null)
  const [inspectingPick, setInspectingPick] = useState<DailySurePick | null>(null)
  const [inspectInitialTab, setInspectInitialTab] = useState<'intelligence' | 'booming'>('intelligence')
  const [showGoalPanel, setShowGoalPanel] = useState(false)
  const [showTicketPreview, setShowTicketPreview] = useState(false)
  const [editLog, setEditLog]             = useState<EditResult[]>([])
  const [hasOptimized, setHasOptimized]   = useState(false)
  const [smartDropResult, setSmartDropResult] = useState<SmartDropResult | null>(null)
  const [aiAnalysis, setAiAnalysis]       = useState<string | null>(null)
  const [modalError, setModalError]       = useState<{title: string, message: string} | null>(null)
  const [localMatchMap, setLocalMatchMap] = useState<Map<string, Match>>(
    new Map(matches.map((m) => [m.id, m]))
  )
  const eventMarketsCache = useRef<Map<string, RawSportyMarket[]>>(new Map())
  const autoAuditedRef = useRef<Set<string>>(new Set())

  const selectedSlip = slips[0]
  const currentHealth = selectedSlip ? calculateSlipHealth(selectedSlip.legs, selectedSlip.combinedOdds) : null;

  const runOptaAudit = useCallback(async (slipToAudit: Slip, silent = false): Promise<Slip> => {
    setIsAuditing(true)
    try {
      const evals = await evaluateLegsWithOpta(slipToAudit.legs, { mode: goalMode })
      const updatedLegs: SlipLeg[] = slipToAudit.legs.map((leg) => {
        const evItem = evals.find((e) => e.legId === leg.id)
        if (!evItem) return leg
        const hasOpta = evItem.hasOptaData === true && typeof evItem.trueProbability === 'number'
        const probPct = hasOpta
          ? Math.max(1, Math.min(99, Math.round((evItem.trueProbability || 0.5) * 100)))
          : leg.probability
        const optaSummary = hasOpta && evItem.optaStats
          ? leg.sport === 'basketball'
            ? `${probPct}% chance`
            : evItem.optaStats.homeXG != null && evItem.optaStats.awayXG != null
              ? `${probPct}% chance · xG ${evItem.optaStats.homeXG.toFixed(1)}–${evItem.optaStats.awayXG.toFixed(1)}`
              : `${probPct}% chance`
          : undefined
        return {
          ...leg,
          probability: probPct,
          ev: hasOpta && typeof evItem.ev === 'number' ? evItem.ev : leg.ev,
          hasOptaData: hasOpta,
          trapWarning: evItem.trapWarning ?? null,
          optaSummary,
          tier: (probPct >= 75 ? 1 : probPct >= 58 ? 2 : 3) as 1 | 2 | 3,
          rationale: evItem.rationale || `Audited against SportyBet odds @${leg.odds.toFixed(2)} for ${leg.matchLabel}.`,
        }
      })

      const auditedSlip: Slip = {
        ...slipToAudit,
        legs: updatedLegs,
        combinedOdds: calcCombinedOdds(updatedLegs),
        survivalProbability: calcSurvival(updatedLegs),
      }
      onSlipUpdated(auditedSlip)

      const verifiedCount = updatedLegs.filter((l) => l.hasOptaData).length
      const noDataCount = updatedLegs.length - verifiedCount
      if (!silent) {
        if (noDataCount > 0) {
          toast('info', 'Ticket Audit Complete', `${verifiedCount} leg${verifiedCount !== 1 ? 's' : ''} audited cleanly; ${noDataCount} could not be resolved.`)
        } else {
          toast('success', 'All Games Audited', `Every leg (${verifiedCount}/${updatedLegs.length}) has been analyzed across live sports data and odds.`)
        }
      }
      return auditedSlip
    } catch (err: any) {
      if (!silent) toast('error', 'Audit Failed', err?.message || 'Could not reach audit engine.')
      return slipToAudit
    } finally {
      setIsAuditing(false)
    }
  }, [goalMode, onSlipUpdated, toast])

  useEffect(() => {
    if (!selectedSlip || selectedSlip.legs.length === 0) return
    if (autoAuditedRef.current.has(selectedSlip.id)) return
    const needsAudit = selectedSlip.legs.some((l) => l.hasOptaData === undefined)
    if (needsAudit) {
      autoAuditedRef.current.add(selectedSlip.id)
      runOptaAudit(selectedSlip, true)
    }
  }, [selectedSlip, runOptaAudit])



  // ── Load Booking Code ──────────────────────────────────────────────────────

  const handleLoadBookingCode = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!bookingCode.trim()) return
    setIsLoading(true)
    setEditLog([])
    setHasOptimized(false)
    eventMarketsCache.current.clear()

    try {
      // ── Multi-tier SportyBet Loading Waterfall (Vercel Serverless + Local Playwright) ──
      let json = null;
      const code = bookingCode.trim().toUpperCase();

      // Tier 1: Vercel Serverless / Local Dev Proxy (/api/load)
      try {
        const resp = await fetch(`/api/load?code=${code}`, {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
        });
        if (resp.ok) {
          const resData = await resp.json();
          if (resData && !resData.error && resData.bizCode !== 19000) {
            json = resData;
            console.log('✅ Loaded via /api/load');
          }
        }
      } catch (e: any) {
        console.warn('/api/load failed:', e?.message || e);
      }

      // Tier 2: Local Playwright Booking Server (/api/local/load or localhost:3001/load)
      if (!json) {
        try {
          const localUrls = ['/api/local/load', 'http://localhost:3001/load'];
          for (const url of localUrls) {
            try {
              const localResp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code }),
              });
              if (localResp.ok) {
                const localJson = await localResp.json();
                if (localJson && !localJson.error) {
                  json = localJson;
                  console.log('✅ Loaded via local booking server:', url);
                  break;
                }
              }
            } catch {}
          }
        } catch (localErr: any) {
          console.warn('Local booking server unreachable:', localErr?.message || localErr);
        }
      }

      // Tier 3: Vite Dev Proxy (/api/sportybet/orders/share/)
      if (!json) {
        try {
          const directResp = await fetch(`/api/sportybet/orders/share/${code}`, {
            headers: { 'Accept': 'application/json' }
          });
          if (directResp.ok) {
            const directJson = await directResp.json();
            if (directJson && directJson.bizCode !== 19000) {
              json = directJson;
              console.log('✅ Loaded via dev proxy');
            }
          }
        } catch {}
      }

      if (!json) {
        throw new Error(
          'Could not load booking code: ' + code + '.\n\n' +
          '• Check that the booking code is correct and still active on SportyBet.\n' +
          '• If on localhost, verify "node booking-server.mjs" is running.'
        );
      }

      if (json.bizCode === 19000 || json.message?.toLowerCase().includes('invalid')) {
        throw new Error(json.message ?? 'Invalid booking code')
      }

      const data = json.data ?? json
      let scrapedPicks: any[] = []
      if (Array.isArray(data))           scrapedPicks = data
      else if (data.outcomes)            scrapedPicks = data.outcomes
      else if (data.selections)          scrapedPicks = data.selections
      else if (data.ticket?.selections)  scrapedPicks = data.ticket.selections
      else if (data.legs)                scrapedPicks = data.legs
      if (!scrapedPicks.length && data.markets) scrapedPicks = data.markets

      if (!scrapedPicks || scrapedPicks.length === 0) {
        throw new Error('No picks found in this booking code or format unsupported')
      }
      const isSimulated = (text?: string): boolean => {
        if (!text) return false
        const l = String(text).toLowerCase()
        return l.includes('srl') || l.includes('simulated') || l.includes('virtual') || l.includes('electronic')
      }

      const realPicks = scrapedPicks.filter((pick: any) => {
        const pHome = pick.homeTeamName ?? pick.homeTeam ?? pick.home ?? ''
        const pAway = pick.awayTeamName ?? pick.awayTeam ?? pick.away ?? ''
        const pMarket = pick.outcomeName ?? pick.outcome_name ?? pick.marketName ?? pick.market_name ?? ''
        return !isSimulated(pHome) && !isSimulated(pAway) && !isSimulated(pMarket)
      })

      if (realPicks.length < scrapedPicks.length) {
        toast('info', 'Simulated Matches Removed', `${scrapedPicks.length - realPicks.length} Simulated Reality (SRL) match(es) were filtered out to protect ticket quality.`)
      }

      if (realPicks.length === 0) {
        throw new Error('Only simulated (SRL) matches were in this code. Only real-sport fixtures are supported.')
      }

      const legsToUse = realPicks
      const updatedMap = new Map(localMatchMap)

      const parsedLegs: SlipLeg[] = legsToUse.map((pick: any, i: number) => {
        const pHome: string = pick.homeTeamName ?? pick.homeTeam ?? pick.home ?? ''
        const pAway: string = pick.awayTeamName ?? pick.awayTeam ?? pick.away ?? ''
        let pMarket: string = pick.outcomeName ?? pick.outcome_name ?? pick.marketName ?? pick.market_name ?? ''
        let pOdds: number   = parseFloat(pick.odds ?? pick.odd ?? pick.oddsDecimal ?? '0')

        if (!pMarket && pick.markets?.length > 0) {
          const fm = pick.markets[0]
          const selOut = fm.outcomes?.find((o: any) => o.id != null && String(o.id) === String(pick.outcomeId ?? '')) ?? fm.outcomes?.[0]
          pMarket = selOut ? `${fm.desc ?? ''} — ${selOut.desc ?? ''}`.trim().replace(/^—\s*/, '') : fm.desc ?? ''
          if (!isNaN(parseFloat(selOut?.odds))) pOdds = parseFloat(selOut.odds)
        }

        const rawSelection = parseRawSelection(pick)
        const rawMarkets   = extractRawMarkets(pick)
        if (rawSelection.eventId && rawMarkets.length > 0) {
          eventMarketsCache.current.set(rawSelection.eventId, rawMarkets)
        }

        let matchedGame = matches.find((m) => {
          if (!pHome && !pAway) return false
          return (pHome && m.homeTeam.toLowerCase().includes(pHome.toLowerCase())) ||
                 (pAway && m.awayTeam.toLowerCase().includes(pAway.toLowerCase()))
        })

        if (!matchedGame) {
          const sport = (pick.sport?.name ?? pick.sportName ?? 'football').toLowerCase()
          matchedGame = {
            id: `match-${Date.now()}-${i}`,
            sport: sport,
            homeTeam: pHome || 'Home',
            awayTeam: pAway || 'Away',
            kickoff: pick.date || pick.startTime || new Date().toISOString(),
            isHome: true,
            context: [],
            motivation: 50,
            fatigue: 50,
            injuries: [],
            availableMarkets: [],
            football: {
              goalsFor: 1.5,
              goalsAgainst: 1.5,
              homeGoalsFor: 1.5,
              homeGoalsAgainst: 1.5,
              awayGoalsFor: 1.5,
              awayGoalsAgainst: 1.5,
              xG: 1.5,
              xGA: 1.5,
              cornersPerGame: 5,
              cleanSheetRate: 0.3,
              bttsRate: 0.5,
              tempo: 50
            }
          }
        }

        const realAvailableMarkets: MarketOdds[] = []
        for (const rm of rawMarkets) {
          if (!rm.desc || !rm.outcomes) continue
          for (const ro of rm.outcomes) {
            const mktName = `${rm.desc} — ${ro.desc}`.replace(/^—\s*/, '')
            const oOdds = parseFloat((ro as any).odds)
            realAvailableMarkets.push({
              market: mktName,
              odds: isNaN(oOdds) ? 2.0 : oOdds,
              marketId: String(rm.id),
              outcomeId: String(ro.id),
              specifier: rm.specifier || ''
            })
          }
        }

        if (!realAvailableMarkets.find(m => m.market === pMarket) && pMarket) {
          realAvailableMarkets.push({ market: pMarket, odds: isNaN(pOdds) ? 2.0 : pOdds })
        }

        const uniqueId = `${matchedGame?.id || 'm'}-${Date.now()}-${i}`

        const enhancedMatch: Match = {
          ...(matchedGame as Match),
          id: uniqueId,
          h2hWinRate:     50,
          formScore:      50,
          learningWeight: 50,
          availableMarkets: realAvailableMarkets.length > 0 ? realAvailableMarkets : (matchedGame?.availableMarkets || []),
        }

        updatedMap.set(uniqueId, enhancedMatch)

        const analysis    = analyzeMatch(enhancedMatch)
        const displayMkt  = pMarket || enhancedMatch.availableMarkets.at(-1)?.market || '1X2'
        const displayOdds = isNaN(pOdds) ? (enhancedMatch.availableMarkets.at(-1)?.odds ?? 2.0) : pOdds

        const impliedProb = 1 / Math.max(1.01, displayOdds)
        const hitRatePct = Math.max(5, Math.min(95, Math.round(impliedProb * 100)))
        const matchLabel = pHome && pAway ? `${pHome} vs ${pAway}` : `${enhancedMatch.homeTeam} vs ${enhancedMatch.awayTeam}`

        return {
          id: `leg-${Date.now()}-${i}`,
          matchId: uniqueId,
          matchLabel,
          sport:   pick.sport?.name ?? pick.sportName ?? enhancedMatch.sport,
          profile: analysis.profile,
          market:  displayMkt,
          odds:    displayOdds,
          probability: hitRatePct,
          ev:      0,
          tier: (impliedProb >= 0.70 ? 1 : impliedProb >= 0.50 ? 2 : 3) as 1 | 2 | 3,
          rationale: `Imported from SportyBet @${displayOdds.toFixed(2)}. Auditing live match stats & pricing…`,
          hasOptaData: undefined,
          isOriginal: true,
          rawSelection,
        }
      })

      const importedSlip = {
        id: `slip-${Date.now()}`,
        name: `Code: ${bookingCode.toUpperCase()}`,
        mode: 'single_acca' as const,
        legs: parsedLegs,
        combinedOdds: calcCombinedOdds(parsedLegs),
        survivalProbability: calcSurvival(parsedLegs),
        createdAt: new Date().toISOString(),
        stakePercent: 10,
      }
      setLocalMatchMap(updatedMap)
      setSlips([importedSlip])
      setBookingCode('')

      // Immediately audit EVERY imported leg with live Opta data (strict no-fallback)
      autoAuditedRef.current.add(importedSlip.id)
      const auditedSlip = await runOptaAudit(importedSlip, false)
      const finalLegs = auditedSlip.legs
      
      // Auto-save audited slip to dashboard and log global matches
      if (auth.currentUser) {
        try {
          const slipsRef = collection(db, 'users', auth.currentUser.uid, 'slips')
          await addDoc(slipsRef, {
            name: auditedSlip.name,
            combinedOdds: auditedSlip.combinedOdds,
            survivalProbability: auditedSlip.survivalProbability,
            legs: finalLegs,
            status: 'active',
            createdAt: serverTimestamp()
          })

          const globalMatchesRef = collection(db, 'processed_matches')
          for (const leg of finalLegs) {
            await addDoc(globalMatchesRef, {
              matchLabel: leg.matchLabel,
              sport: leg.sport,
              market: leg.market,
              odds: leg.odds,
              probability: leg.probability,
              hasOptaData: Boolean(leg.hasOptaData),
              processedAt: serverTimestamp(),
              processedBy: auth.currentUser.uid
            })
          }
        } catch (e) {
          console.error("Failed to auto-save to Firestore:", e)
        }
      }
    } catch (err: any) {
      console.error('Load failed:', err)
      toast('error', 'Load Failed', err.message ?? 'Could not load the booking code.')
    } finally {
      setIsLoading(false)
    }
  }

  // ── Save Slip to Firestore ────────────────────────────────────────────────

  const handleSaveSlip = async () => {
    if (!selectedSlip) return
    if (!auth.currentUser) {
      toast('error', 'Not Logged In', 'You must be logged in to save slips.')
      return
    }

    setIsSaving(true)
    try {
      const slipsRef = collection(db, 'users', auth.currentUser.uid, 'slips')
      await addDoc(slipsRef, {
        name: selectedSlip.name,
        combinedOdds: selectedSlip.combinedOdds,
        survivalProbability: selectedSlip.survivalProbability,
        legs: selectedSlip.legs,
        createdAt: serverTimestamp(),
        status: 'active'
      })
      toast('success', 'Slip Saved!', 'Check My Slips to view it anytime.')
    } catch (err: any) {
      console.error('Save error:', err)
      toast('error', 'Save Failed', err.message || 'Could not save slip.')
    } finally {
      setIsSaving(false)
    }
  }

  // ── Auto-Booking ──────────────────────────────────────────────────────────

  const handleGenerateCode = async () => {
    if (!selectedSlip) return
    setIsGenerating(true)
    setGeneratedCode(null)

    const selections = selectedSlip.legs.map(l => l.rawSelection).filter(Boolean)

    if (selections.length === 0) {
      toast('error', 'Generation Failed', 'No valid market data available. Load a booking code first, then optimize.')
      setIsGenerating(false)
      return
    }

    const invalidSelections = selections.filter((s: any) => !s.eventId || !s.marketId || !s.outcomeId)
    if (invalidSelections.length > 0) {
      toast('error', 'Validation Error', `${invalidSelections.length} leg(s) are missing outcome IDs. Try reloading the booking code.`)
      setIsGenerating(false)
      return
    }

    try {
      // Waterfall booking: Local Playwright -> Vercel Serverless /api/book -> Direct Dev Proxy -> Localhost:3001
      let res = null;
      const endpoints = ['/api/local/book', '/api/book', '/api/sportybet/orders/share', 'http://localhost:3001/book'];

      for (const ep of endpoints) {
        try {
          const r = await fetch(ep, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ selections, device: 'web', source: 'betslip' }),
          });
          if (r.ok) {
            res = r;
            break;
          }
        } catch {}
      }

      if (!res) {
        throw new Error('All booking endpoints failed. Ensure the server or Vercel function is active.');
      }

      const data = await res.json()
      const shareCode = data.shareCode || data.data?.shareCode

      if (shareCode) {
        setGeneratedCode(shareCode)
        toast('success', 'Code Generated!', `Your optimised booking code is ready: ${shareCode}`)
      } else {
        // SportyBet rejected — show their actual reason
        const reason = data.message || `SportyBet error code: ${data.bizCode ?? 'unknown'}`
        throw new Error(reason)
      }
    } catch (err: any) {
      console.error('Generate error:', err)
      const isServerDown = err.message?.includes('fetch') || err.message?.includes('Failed to fetch') || err.message?.includes('ECONNREFUSED')
      setModalError({
        title: isServerDown ? 'Booking Server Not Running' : 'Booking Failed',
        message: isServerDown
          ? 'The local booking server is not running.\n\nOpen a terminal in the project folder and run:\n  node booking-server.mjs\n\nThen try again.'
          : err.message || 'SportyBet rejected the booking request. The selections may have expired or contain invalid odds.'
      })
    } finally {
      setIsGenerating(false)
    }
  }

  // ── Optimize ───────────────────────────────────────────────────────────────

  const handleOptimize = useCallback(async () => {
    if (!selectedSlip) return
    const goal: OptimizationGoal = {
      mode: goalMode,
      targetOdds:     goalMode === 'target_odds'     ? Number(targetOdds) || 20     : undefined,
      targetSurvival: goalMode === 'target_survival' ? Number(targetSurvival) || 60 : undefined,
    }

    setIsOptimizing(true)
    try {
      const result = await analyzeSmartDrops(selectedSlip, goal);
      setSmartDropResult(result);
      setShowGoalPanel(false);
      
      if (result.droppedLegs.length > 0) {
        toast('info', 'Slip Review Ready', 'Risky legs flagged. Review the recommendations below or swap markets individually.');
      } else {
        toast('success', 'Strong Slip!', 'No high-risk legs found on this ticket.');
      }
    } catch (err: any) {
      toast('error', 'Audit Failed', err.message || 'Could not review your slip right now.')
      console.error(err)
    } finally {
      setIsOptimizing(false)
    }
  }, [selectedSlip, goalMode, targetOdds, targetSurvival, toast])

  const handleApplyDrops = (legIdsToDrop: string[]) => {
    if (!selectedSlip) return;
    
    // Log dropped picks to analytics database
    if (auth.currentUser && smartDropResult) {
      const droppedPicksRef = collection(db, 'dropped_picks')
      for (const droppedLeg of smartDropResult.droppedLegs) {
        if (legIdsToDrop.includes(droppedLeg.legId)) {
          const legDetail = selectedSlip.legs.find(l => l.id === droppedLeg.legId)
          if (legDetail) {
             addDoc(droppedPicksRef, {
               matchLabel: legDetail.matchLabel,
               market: legDetail.market,
               odds: legDetail.odds,
               ev: droppedLeg.ev,
               rationale: droppedLeg.rationale,
               userId: auth.currentUser.uid,
               droppedAt: serverTimestamp()
             }).catch(console.error)
          }
        }
      }
    }

    const newLegs = selectedSlip.legs.filter(l => !legIdsToDrop.includes(l.id));
    const optimizedSlipData = { 
      ...selectedSlip, 
      legs: newLegs, 
      combinedOdds: calcCombinedOdds(newLegs), 
      survivalProbability: calcSurvival(newLegs) 
    };

    onSlipUpdated(optimizedSlipData);
    setSmartDropResult(null);
    toast('success', 'Slip Optimized', 'Weak links successfully dropped.');

    // Log the final slip to recent_optimizations for the dashboard feed
    if (auth.currentUser) {
      addDoc(collection(db, 'users', auth.currentUser.uid, 'recent_optimizations'), {
        ...optimizedSlipData,
        createdAt: serverTimestamp()
      }).catch(console.error);
    }
  };

  // ── Remove / Clear ─────────────────────────────────────────────────────────

  const handleRemoveLeg = (legId: string) => {
    if (!selectedSlip) return
    const newLegs = selectedSlip.legs.filter((l) => l.id !== legId)
    onSlipUpdated({ ...selectedSlip, legs: newLegs, combinedOdds: calcCombinedOdds(newLegs), survivalProbability: calcSurvival(newLegs) })
  }

  const handleClear = () => {
    setSlips([])
    setEditLog([])
    setHasOptimized(false)
    eventMarketsCache.current.clear()
  }

  // ─── RENDER — empty state ─────────────────────────────────────────────────

  if (slips.length === 0) {
    return (
      <>
        <ToastContainer toasts={toasts} onDismiss={dismiss} />
        <div className="max-w-[720px] mx-auto my-12 text-center px-4 animate-in fade-in duration-200">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-[#e9f7e4] text-[#183b2d] flex items-center justify-center text-3xl mb-5 border border-[#cbe8c4]">
            <i className="fa-solid fa-wand-magic-sparkles" />
          </div>
          <div className="font-mono text-[10px] uppercase font-bold tracking-[0.1em] text-[#84918a] mb-2">
            Multi-Sport Ticket Audit
          </div>
          <h2 className="text-3xl sm:text-4xl font-extrabold tracking-[-1.5px] text-[#16201c] mb-3">
            Audit a SportyBet booking code
          </h2>
          <p className="text-xs sm:text-sm text-[#71807a] max-w-lg mx-auto mb-8 leading-relaxed">
            Paste any SportyBet booking code across Football, Basketball, Tennis, and more. Every leg is checked for calibrated win chance, upset traps, and safer market swaps.
          </p>

          <form onSubmit={handleLoadBookingCode} className="w-full max-w-md mx-auto space-y-3">
            <input
              id="booking-code-input"
              type="text"
              placeholder="e.g. SBT-4F8J9 or X60VQ9"
              value={bookingCode}
              onChange={(e) => setBookingCode(e.target.value.toUpperCase())}
              disabled={isLoading}
              className="w-full px-5 py-3.5 rounded-xl bg-white border border-[#e5e9e5] focus:border-[#183b2d] text-[#16201c] placeholder:text-[#8a9690] focus:outline-none text-center font-mono font-bold tracking-[0.2em] uppercase text-base shadow-xs transition-colors"
            />
            <button
              id="load-code-btn"
              type="submit"
              disabled={isLoading || !bookingCode.trim()}
              className="w-full py-3.5 px-6 rounded-xl bg-[#16201c] hover:bg-[#202d28] text-white font-extrabold text-sm flex items-center justify-center gap-2 shadow-xs cursor-pointer transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isLoading ? (
                <>
                  <i className="fa-solid fa-circle-notch fa-spin text-xs text-[#dfff46]" />
                  <span>Loading &amp; auditing ticket…</span>
                </>
              ) : (
                <>
                  <i className="fa-solid fa-bolt text-xs text-[#dfff46]" />
                  <span>Load &amp; audit ticket</span>
                </>
              )}
            </button>
          </form>

          <p className="text-[11px] text-[#8a9690] mt-6">
            Supports official SportyBet booking codes (Nigeria, Ghana, Kenya, Zambia) across Football, Basketball, Tennis, and other major sports.
          </p>
        </div>
      </>
    )
  }

  // ─── RENDER — slip loaded ─────────────────────────────────────────────────

  const survivalColor = selectedSlip.survivalProbability >= 60 ? 'text-emerald-600' : selectedSlip.survivalProbability >= 40 ? 'text-amber-500' : 'text-red-500'
  const optaVerifiedCount = selectedSlip.legs.filter((l) => l.hasOptaData).length
  const noOptaCount = selectedSlip.legs.length - optaVerifiedCount

  return (
    <>
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
      <div className="space-y-5 max-w-4xl mx-auto w-full overflow-x-hidden">

        {/* ── Header bar ──────────────────────────────────────────────────── */}
        <div className="card p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border border-[#e5e9e3]">
          <div className="w-full sm:w-auto">
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <span className="pill text-xs font-bold font-mono bg-[#f4f6f2] text-[#16201c] border border-[#e5e9e3]">
                {selectedSlip.name}
              </span>
              <span className="text-xs text-[#71807a] font-medium">{selectedSlip.legs.length} {selectedSlip.legs.length === 1 ? 'game' : 'games'}</span>
              <span className={`pill text-[10px] font-bold border ${noOptaCount === 0 ? 'bg-[#e9f7e4] text-[#183b2d] border-[#b9e5b7]' : 'bg-amber-50 text-amber-800 border-amber-200'}`}>
                {isAuditing
                  ? 'Auditing…'
                  : noOptaCount === 0
                    ? `✓ ${optaVerifiedCount}/${selectedSlip.legs.length} Audited`
                    : `${optaVerifiedCount} Audited · ${noOptaCount} Unverified`}
              </span>
            </div>
            <p className="text-xs sm:text-sm text-[#71807a]">
              Chance All Legs Win: <strong className={survivalColor}>{selectedSlip.survivalProbability < 0.1 ? '<0.1' : selectedSlip.survivalProbability.toFixed(1)}%</strong>
              {' · '}Total Odds: <strong className="font-mono text-[#16201c]">{selectedSlip.combinedOdds.toFixed(2)}x</strong>
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap sm:justify-end">
            <button
              onClick={() => runOptaAudit(selectedSlip, false)}
              disabled={isAuditing}
              className="chip font-bold text-xs cursor-pointer disabled:opacity-50"
            >
              {isAuditing ? <i className="fa-solid fa-circle-notch fa-spin mr-1 text-emerald-600" /> : <i className="fa-solid fa-satellite-dish mr-1 text-emerald-600" />}
              {isAuditing ? 'Auditing…' : 'Re-Audit Ticket'}
            </button>
            <button
              id="save-slip-btn"
              onClick={handleSaveSlip}
              disabled={isSaving || !selectedSlip}
              className="chip font-bold text-xs cursor-pointer"
            >
              {isSaving ? <i className="fa-solid fa-circle-notch fa-spin mr-1" /> : <i className="fa-regular fa-bookmark mr-1" />}
              {isSaving ? 'Saving...' : 'Save'}
            </button>
            <button
              id="clear-slip-btn"
              onClick={handleClear}
              className="chip font-bold text-xs text-rose-600 hover:text-rose-800 hover:bg-rose-50 cursor-pointer"
            >
              <i className="fa-solid fa-times mr-1" />Clear
            </button>
            <button
              id="optimize-btn"
              onClick={() => setShowGoalPanel((v) => !v)}
              className="chip font-bold text-xs cursor-pointer"
            >
              <i className="fa-solid fa-wand-magic-sparkles text-amber-500 mr-1" />Find Risky Picks
            </button>
            <button
              id="generate-code-btn"
              onClick={handleGenerateCode}
              disabled={isGenerating}
              className="primary flex items-center justify-center gap-2 text-xs font-bold py-2.5 px-4 cursor-pointer disabled:opacity-50"
            >
              {isGenerating ? <i className="fa-solid fa-circle-notch fa-spin text-lime" /> : <i className="fa-solid fa-ticket text-lime" />}
              <span>{isGenerating ? 'Booking…' : 'Get New Booking Code'}</span>
            </button>
          </div>
        </div>

        {noOptaCount > 0 && !isAuditing && (
          <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 flex items-start gap-3 text-xs text-amber-900">
            <i className="fa-solid fa-circle-exclamation text-amber-600 mt-0.5 shrink-0" />
            <div>
              <strong>Partial Data Coverage:</strong> {noOptaCount} match{noOptaCount !== 1 ? 'es' : ''} on this slip could not be resolved against live event feeds. You can swap markets using <strong>Change Market</strong> or drop unverified legs.
            </div>
          </div>
        )}

        {/* ── Dashboard Health Score & Weak Links ──────────────────────────── */}
        {currentHealth && (
          <div className="mt-6 mb-8 w-full overflow-hidden">
            <HealthScoreCard health={currentHealth} />
          </div>
        )}

        <WeakLinkDetector 
          smartDropResult={smartDropResult} 
          onApplyDrops={handleApplyDrops} 
          onCancel={() => setSmartDropResult(null)} 
        />

        {generatedCode && (
          <div className="card p-6 border-2 border-[#183b2d] bg-[#fbfcf9] rounded-2xl shadow-xs space-y-3 animate-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="pill text-[10px] bg-[#e9f7e4] text-[#1d5d3d] border border-[#b9e5b7]">
                ✓ Official SportyBet Booking Code
              </span>
              <span className="text-xs text-[#71807a]">Valid for SportyBet Web & Mobile App</span>
            </div>
            <div className="p-4 bg-white border border-[#e5e9e3] rounded-xl flex items-center justify-between gap-4">
              <div className="font-mono font-extrabold text-3xl sm:text-4xl text-[#16201c] tracking-widest select-all">
                {generatedCode}
              </div>
              <button
                onClick={() => {
                  navigator.clipboard.writeText(generatedCode)
                  toast('success', 'Copied!', 'Booking code copied to clipboard')
                }}
                className="primary py-2.5 px-5 text-xs font-bold flex items-center gap-2 cursor-pointer shrink-0"
              >
                <i className="fa-regular fa-copy text-sm text-[#dfff46]"></i>
                <span>Copy Code</span>
              </button>
            </div>
            <p className="fine m-0">
              Paste this into SportyBet → <b>Betslip</b> → <b>Load Code</b> to place your ticket instantly.
            </p>
          </div>
        )}

        {/* ── AI Analysis Panel ────────────────────────────────────────────── */}
        {aiAnalysis && (
          <div className="rounded-2xl border border-violet-200 bg-violet-50/50 p-6 space-y-4 shadow-sm backdrop-blur-md relative overflow-hidden transition-all">
            <div className="absolute top-0 right-0 p-4">
              <button onClick={() => setAiAnalysis(null)} className="text-violet-400 hover:text-violet-600 transition-colors">
                <i className="fa-solid fa-xmark text-lg" />
              </button>
            </div>
            <h3 className="text-base font-bold text-violet-900 flex items-center gap-2">
              <i className="fa-solid fa-brain text-emerald-600 animate-pulse" /> Neural Match Deep Research
            </h3>
            <div className="text-slate-700 text-sm leading-relaxed font-sans">
              <ReactMarkdown
                components={{
                  h1: ({node, ...props}) => <h1 className="text-xl font-bold mt-6 mb-3 text-violet-950" {...props} />,
                  h2: ({node, ...props}) => <h2 className="text-lg font-bold mt-5 mb-2 text-violet-950" {...props} />,
                  h3: ({node, ...props}) => <h3 className="text-md font-bold mt-4 mb-2 text-violet-900" {...props} />,
                  h4: ({node, ...props}) => <h4 className="text-base font-bold mt-3 mb-1 text-violet-900" {...props} />,
                  p: ({node, ...props}) => <p className="mb-3" {...props} />,
                  ul: ({node, ...props}) => <ul className="list-disc pl-5 mb-4 space-y-1.5" {...props} />,
                  ol: ({node, ...props}) => <ol className="list-decimal pl-5 mb-4 space-y-1.5" {...props} />,
                  li: ({node, ...props}) => <li className="pl-1" {...props} />,
                  strong: ({node, ...props}) => <strong className="font-bold text-violet-950" {...props} />,
                  em: ({node, ...props}) => <em className="italic text-violet-800" {...props} />,
                }}
              >
                {aiAnalysis}
              </ReactMarkdown>
            </div>
          </div>
        )}

        {/* ── Goal panel ────────────────────────────────────────────────────── */}
        {showGoalPanel && (
          <div className="rounded-2xl border border-accent/20 bg-accent/5 p-5 space-y-4 shadow-sm">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <i className="fa-solid fa-sliders text-accent" />Optimization Goal
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              {GOAL_OPTIONS.map((opt) => (
                <button key={opt.mode} onClick={() => setGoalMode(opt.mode)}
                  className={`flex flex-col items-center gap-2 p-3 rounded-xl border text-xs font-medium text-center transition-all ${goalMode === opt.mode ? 'bg-accent text-white border-accent shadow-sm' : 'bg-white text-slate-600 border-border hover:border-accent/40'}`}>
                  <i className={`${opt.icon} text-base`} /><span>{opt.label}</span>
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-500">{GOAL_OPTIONS.find((o) => o.mode === goalMode)?.description}</p>
            {goalMode === 'target_odds' && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-medium text-slate-700 whitespace-nowrap">Max Combined Odds</label>
                <input id="target-odds-input" type="number" min={2} max={10000} step={0.5} value={targetOdds}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value)
                    setTargetOdds(isNaN(val) ? '' : val)
                  }}
                  className="w-28 px-3 py-2 rounded-lg border border-border bg-white text-sm focus:outline-none focus:ring-2 focus:ring-accent/40" />
              </div>
            )}
            {goalMode === 'target_survival' && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-medium text-slate-700 whitespace-nowrap">Min Survival Rate (%)</label>
                <input id="target-survival-input" type="number" min={10} max={99} step={1} value={targetSurvival}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value)
                    setTargetSurvival(isNaN(val) ? '' : val)
                  }}
                  className="w-28 px-3 py-2 rounded-lg border border-border bg-white text-sm focus:outline-none focus:ring-2 focus:ring-accent/40" />
              </div>
            )}
            <div className="relative group w-full">
              <button id="apply-optimize-btn" onClick={handleOptimize} disabled={isOptimizing} className="relative inline-block w-full p-px font-semibold leading-6 text-slate-900 bg-white shadow-md cursor-pointer rounded-xl transition-transform duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed">
                <span className="absolute inset-0 rounded-xl bg-gradient-to-r from-teal-400 via-blue-500 to-purple-500 p-[2px] opacity-0 transition-opacity duration-500 group-hover:opacity-100" />
                <span className="relative z-10 block py-3 rounded-xl bg-slate-950 border border-slate-800 group-hover:border-transparent transition-colors">
                  <div className="relative z-10 flex items-center justify-center space-x-2 text-white">
                    {isOptimizing ? <i className="fa-solid fa-circle-notch fa-spin text-accent" /> : <i className="fa-solid fa-wand-magic-sparkles transition-transform duration-500 group-hover:rotate-12 text-accent" />}
                    <span className="transition-all duration-500 group-hover:translate-x-1">{isOptimizing ? 'Checking Every Leg with Opta…' : 'Check & Flag Risky Picks'}</span>
                  </div>
                </span>
              </button>
            </div>
          </div>
        )}



        {/* ── Legs ─────────────────────────────────────────────────────────── */}
        <div className="card overflow-hidden divide-y divide-[#e5e9e3] shadow-xs">
          {selectedSlip.legs.map((leg, i) => {
            const buildModalPick = (): DailySurePick => {
              const parts = leg.matchLabel.split(' vs ')
              return {
                id: leg.id,
                eventId: leg.rawSelection?.eventId || leg.matchId,
                matchLabel: leg.matchLabel,
                homeTeam: parts[0] || leg.matchLabel,
                awayTeam: parts[1] || '',
                league: leg.sport === 'football' ? 'Football' : (leg.sport || 'Football'),
                country: 'International',
                kickoff: 'Upcoming',
                market: leg.market,
                marketName: leg.market,
                marketFamily: 'all',
                marketId: leg.rawSelection?.marketId || '1',
                outcomeId: leg.rawSelection?.outcomeId || '1',
                specifier: leg.rawSelection?.specifier || '',
                odds: leg.odds,
                probability: (leg.probability || 50) / 100,
                ev: leg.ev ?? 0,
                confidenceScore: leg.probability || 50,
                confidenceTier: leg.tier || 2,
                modelType: leg.hasOptaData ? 'banker' : 'value_play',
                badgeLabel: leg.hasOptaData ? 'Data Audited' : 'Odds Check Only',
                modelRationale: leg.rationale || '',
                trapWarning: leg.trapWarning ?? null,
              }
            }
            return (
              <SlipLegRow
                key={leg.id}
                leg={leg}
                index={i}
                onInspect={() => {
                  setInspectInitialTab('intelligence')
                  setInspectingPick(buildModalPick())
                }}
                onChangeMarket={() => {
                  setInspectInitialTab('booming')
                  setInspectingPick(buildModalPick())
                }}
                onRemove={() => handleRemoveLeg(leg.id)}
              />
            )
          })}
        </div>

        {/* ── Optimization log ─────────────────────────────────────────────── */}
        {hasOptimized && editLog.length > 0 && (
          <div className="rounded-2xl border border-border bg-white p-5 shadow-sm">
            <h4 className="text-sm font-bold text-slate-900 mb-4 flex items-center gap-2">
              <i className="fa-solid fa-clipboard-list text-accent" />Audit Log
            </h4>
            <ul className="space-y-2">
              {editLog.map((entry, i) => (
                <li key={i} className={`flex items-start gap-3 text-sm ${entry.changed ? (entry.dropped ? 'text-red-500 font-medium' : 'text-slate-700') : 'text-slate-400'}`}>
                  <i className={`mt-0.5 shrink-0 ${entry.changed ? (entry.dropped ? 'fa-solid fa-trash' : 'fa-solid fa-arrow-right-arrow-left text-accent') : 'fa-solid fa-check text-slate-300'}`} />
                  {entry.message}
                </li>
              ))}
            </ul>
            <p className="text-xs text-slate-400 mt-4 pt-3 border-t border-border">
              {editLog.filter((e) => e.changed).length} change{editLog.filter((e) => e.changed).length !== 1 ? 's' : ''} made · {editLog.filter((e) => !e.changed).length} kept as-is
            </p>
          </div>
        )}
      </div>

      {showTicketPreview && <TicketPreviewModal slip={selectedSlip} onClose={() => setShowTicketPreview(false)} />}

      {inspectingPick && (
        <MatchIntelligenceModal
          matchPick={inspectingPick}
          allEventPicks={[inspectingPick]}
          initialTab={inspectInitialTab}
          onSelectOutcome={(newPick) => {
            if (!selectedSlip) return
            const newProbPct = Math.max(1, Math.min(99, Math.round(newPick.probability * 100)))
            const hasNewOpta = Boolean(newPick.optaStats) || newPick.badgeLabel === 'Data Audited' || newPick.badgeLabel === 'Opta Audited'
            const isBsk = (inspectingPick.sport || '').toLowerCase() === 'basketball'
            const optaSummary = newPick.optaStats
              ? isBsk
                ? `${newProbPct}% chance`
                : newPick.optaStats.homeXgPerGame != null && newPick.optaStats.awayXgPerGame != null
                  ? `${newProbPct}% chance · xG ${newPick.optaStats.homeXgPerGame.toFixed(1)}–${newPick.optaStats.awayXgPerGame.toFixed(1)}`
                  : `${newProbPct}% chance`
              : inspectingPick.id === newPick.id
                ? undefined
                : `${newProbPct}% chance`
            const newLegs = selectedSlip.legs.map((l) => {
              if (l.id === inspectingPick.id) {
                return {
                  ...l,
                  market: newPick.market,
                  odds: newPick.odds,
                  probability: newProbPct,
                  ev: newPick.ev,
                  hasOptaData: hasNewOpta,
                  trapWarning: newPick.trapWarning ?? null,
                  optaSummary: hasNewOpta ? optaSummary : undefined,
                  tier: newPick.confidenceTier,
                  rationale: newPick.modelRationale,
                  wasSwapped: true,
                  previousMarket: l.market,
                  rawSelection: {
                    ...l.rawSelection,
                    marketId: newPick.marketId,
                    outcomeId: newPick.outcomeId,
                    specifier: newPick.specifier,
                  },
                }
              }
              return l
            })
            const updated = {
              ...selectedSlip,
              legs: newLegs,
              combinedOdds: calcCombinedOdds(newLegs),
              survivalProbability: calcSurvival(newLegs),
            }
            onSlipUpdated(updated)
            setInspectingPick(null)
            toast('success', 'Market Changed', `Swapped to ${newPick.market} (@${newPick.odds.toFixed(2)})`)
          }}
          onClose={() => setInspectingPick(null)}
        />
      )}

      {modalError && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs animate-in fade-in duration-200 font-sans">
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-6 animate-in zoom-in-95 duration-200 border border-[#e4e9e3] space-y-4 text-center">
            <div className="w-12 h-12 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center mx-auto text-xl">
              <i className="fa-solid fa-triangle-exclamation"></i>
            </div>
            <h3 className="text-lg font-extrabold text-[#16201c]">{modalError.title}</h3>
            <p className="text-xs text-[#71807a] leading-relaxed">{modalError.message}</p>
            <button 
              onClick={() => setModalError(null)}
              className="primary w-full py-2.5 text-xs font-bold cursor-pointer"
            >
              Okay, got it
            </button>
          </div>
        </div>
      )}
    </>
  )
}
