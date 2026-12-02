import { useState, useMemo, useEffect } from 'react'
import type { DailySurePick, OptaStats } from '../data/sportybetCompetitions'
import {
  deriveMatchPhysics,
  getBoomingAlternatives,
  generateEvidenceRationale,
} from '../engine/aiSelectionChallenger'
import {
  fetchLiveMatchIntelligence,
  fetchEventMarketsWithOpta,
  type LiveMatchIntelligence,
} from '../engine/geminiService'

interface Props {
  matchPick: DailySurePick
  allEventPicks: DailySurePick[]
  initialTab?: 'intelligence' | 'booming'
  onSelectOutcome?: (newPick: DailySurePick) => void
  onClose: () => void
}

export function MatchIntelligenceModal({
  matchPick,
  allEventPicks,
  initialTab = 'intelligence',
  onSelectOutcome,
  onClose,
}: Props) {
  const [activeTab, setActiveTab] = useState<'intelligence' | 'booming'>(initialTab)
  const [liveIntel, setLiveIntel] = useState<LiveMatchIntelligence | null>(null)
  const [isLoadingIntel, setIsLoadingIntel] = useState<boolean>(true)
  const [fullEventPicks, setFullEventPicks] = useState<DailySurePick[]>(allEventPicks)
  const [fetchedOpta, setFetchedOpta] = useState<OptaStats | null>(matchPick.optaStats || null)
  const [noOptaMessage, setNoOptaMessage] = useState<string | null>(null)
  const [isLoadingMarkets, setIsLoadingMarkets] = useState<boolean>(false)
  const [marketFilter, setMarketFilter] = useState<string>('ALL')

  useEffect(() => {
    let isCancelled = false
    setIsLoadingIntel(true)
    setIsLoadingMarkets(true)
    setNoOptaMessage(null)

    fetchLiveMatchIntelligence(matchPick).then((data) => {
      if (isCancelled) return
      if (data) setLiveIntel(data)
      setIsLoadingIntel(false)
    })

    // Fetch ALL SportyBet markets + Opta probabilities for this match (unlocks full Alternative Boom & Audit Market Swap)
    fetchEventMarketsWithOpta(
      matchPick.eventId,
      matchPick.homeTeam,
      matchPick.awayTeam,
      matchPick.league
    ).then((evData) => {
      if (isCancelled) return
      if (evData) {
        if (evData.optaStats) setFetchedOpta(evData.optaStats)
        if (!evData.hasOptaData && evData.message) {
          setNoOptaMessage(evData.message)
        }
        const mergedMap = new Map<string, DailySurePick>()
        for (const p of allEventPicks) mergedMap.set(`${p.marketId}-${p.outcomeId}-${p.specifier || ''}`, p)
        for (const p of (evData.picks || [])) mergedMap.set(`${p.marketId}-${p.outcomeId}-${p.specifier || ''}`, p)
        if (evData.picks?.length === 0 && evData.rawOptions?.length) {
          for (const rp of evData.rawOptions) {
            const key = `${rp.marketId}-${rp.outcomeId}-${rp.specifier || ''}`
            if (!mergedMap.has(key)) mergedMap.set(key, rp)
          }
        }
        setFullEventPicks([...mergedMap.values()])
      }
      setIsLoadingMarkets(false)
    })

    return () => {
      isCancelled = true
    }
  }, [matchPick])

  const effectivePick = useMemo(() => {
    if (fetchedOpta && !matchPick.optaStats) {
      return { ...matchPick, optaStats: fetchedOpta }
    }
    return matchPick
  }, [matchPick, fetchedOpta])

  const physics = useMemo(() => {
    return deriveMatchPhysics(effectivePick, fullEventPicks)
  }, [effectivePick, fullEventPicks])

  const hasOptaData = Boolean(
    fetchedOpta ||
    liveIntel?.hasRealData === true ||
    physics.hasRealOptaData
  )

  const filteredEventPicks = useMemo(() => {
    if (marketFilter === 'ALL') return fullEventPicks
    return fullEventPicks.filter((p) => (p.marketFamily || 'goals') === marketFilter)
  }, [fullEventPicks, marketFilter])

  const boomingTiers = useMemo(() => {
    return getBoomingAlternatives(effectivePick, filteredEventPicks)
  }, [effectivePick, filteredEventPicks])

  const totalBoomingCount = useMemo(() => {
    return getBoomingAlternatives(effectivePick, fullEventPicks).reduce((acc, t) => acc + t.picks.length, 0)
  }, [effectivePick, fullEventPicks])

  const availableFamilies = useMemo(() => {
    const fams = new Set<string>()
    for (const p of fullEventPicks) {
      if (p.eventId === matchPick.eventId && p.marketFamily && p.marketFamily !== 'all') {
        fams.add(p.marketFamily)
      }
    }
    return [...fams]
  }, [fullEventPicks, matchPick.eventId])

  const currentRationale = useMemo(() => {
    if (effectivePick.modelRationale && effectivePick.modelRationale.trim().length > 20) {
      return effectivePick.modelRationale
    }
    if (liveIntel?.hasRealData && liveIntel.aiEvidenceRationale) {
      return liveIntel.aiEvidenceRationale
    }
    return generateEvidenceRationale(effectivePick, fullEventPicks)
  }, [liveIntel, effectivePick, fullEventPicks])

  const isBasketball =
    (matchPick.sport || '').toLowerCase() === 'basketball' ||
    String(matchPick.marketFamily || '').startsWith('basketball_')
  const opta = fetchedOpta || effectivePick.optaStats
  const effectiveXG = opta?.projectedTotalXg ?? liveIntel?.expectedGoals ?? physics.expectedGoals
  const effectiveCorners = opta?.projectedCorners ?? liveIntel?.cornersPerGame ?? physics.expectedCorners
  const effectiveBtts = liveIntel?.bttsRate ?? (physics.bttsProbability !== null ? `${physics.bttsProbability}%` : null)
  const effectiveCleanSheet = liveIntel?.cleanSheetRate ?? (physics.cleanSheetProb !== null ? `${physics.cleanSheetProb}%` : null)

  const parts = matchPick.matchLabel.split(' vs ')
  const home = matchPick.homeTeam || parts[0] || matchPick.matchLabel
  const away = matchPick.awayTeam || parts[1] || ''
  const winChance = Math.round((opta?.optaProb ?? effectivePick.probability ?? 0.5) * 100)
  const edge = opta?.edge ?? (effectivePick.probability - 1 / effectivePick.odds)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/50 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="bg-white border border-[#e3e9e5] rounded-2xl max-w-3xl w-full max-h-[90vh] shadow-2xl flex flex-col overflow-hidden animate-in zoom-in-95 duration-200 font-sans">
        {/* ── Modal Header ────────────────────────────────────────────── */}
        <div className="p-5 sm:p-6 border-b border-[#e3e9e5] flex items-start justify-between gap-4 bg-[#f8faf8]">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-white border border-[#e3e9e5] text-[#33463c]">
                {matchPick.league}
              </span>
              <span className="text-[11px] font-mono text-[#71807a]">
                {matchPick.kickoff}
              </span>
              {isLoadingIntel || isLoadingMarkets ? (
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200 inline-flex items-center gap-1">
                  <i className="fa-solid fa-circle-notch fa-spin text-[9px]"></i>
                  Checking live stats feed…
                </span>
              ) : hasOptaData ? (
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 inline-flex items-center gap-1">
                  <i className="fa-solid fa-check-double text-[9px]"></i>
                  Data Verified
                </span>
              ) : (
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200 inline-flex items-center gap-1">
                  <i className="fa-solid fa-triangle-exclamation text-[9px]"></i>
                  Limited Match Data
                </span>
              )}
            </div>

            <h2 className="text-xl sm:text-2xl font-extrabold text-[#16201c] tracking-tight truncate">
              {away ? (
                <>
                  {home} <span className="font-normal text-sm text-[#71807a]">vs</span> {away}
                </>
              ) : (
                matchPick.matchLabel
              )}
            </h2>
            {hasOptaData && (
              <p className="text-xs text-[#53625b] font-medium">
                {physics.primaryGameDynamic}
              </p>
            )}
          </div>

          <button
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-white hover:bg-zinc-100 border border-[#e3e9e5] text-[#71807a] hover:text-[#16201c] flex items-center justify-center cursor-pointer transition-colors shrink-0"
            aria-label="Close"
          >
            <i className="fa-solid fa-xmark text-sm"></i>
          </button>
        </div>

        {/* ── Tab Bar ─────────────────────────────────────────────────── */}
        <div className="px-5 sm:px-6 py-3 border-b border-[#e3e9e5] bg-white flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setActiveTab('intelligence')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                activeTab === 'intelligence'
                  ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs'
                  : 'bg-[#f8faf8] text-[#33463c] border-[#e3e9e5] hover:bg-[#eef3f0]'
              }`}
            >
              <i className="fa-solid fa-chart-simple text-xs"></i>
              <span>Why This Pick</span>
            </button>
            <button
              onClick={() => setActiveTab('booming')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border ${
                activeTab === 'booming'
                  ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d] shadow-xs'
                  : 'bg-[#f8faf8] text-[#33463c] border-[#e3e9e5] hover:bg-[#eef3f0]'
              }`}
            >
              <i className="fa-solid fa-arrows-rotate text-xs"></i>
              <span>Change Market / Alternative Boom ({totalBoomingCount})</span>
            </button>
          </div>
        </div>

        {/* ── Tab Content ─────────────────────────────────────────────── */}
        <div className="p-5 sm:p-6 overflow-y-auto space-y-5 flex-1 bg-white">
          {activeTab === 'intelligence' ? (
            <div className="space-y-5">
              {/* Honest No-Data Banner when stats are unavailable */}
              {!isLoadingIntel && !hasOptaData && (
                <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-xs space-y-1">
                  <div className="font-extrabold flex items-center gap-1.5">
                    <i className="fa-solid fa-circle-info"></i>
                    <span>Limited Statistical Feed for This Match</span>
                  </div>
                  <p className="text-rose-800 leading-relaxed">
                    {noOptaMessage || liveIntel?.message || `Live team table stats are unavailable for ${home}${away ? ` vs ${away}` : ''} (${matchPick.league}). Only honest odds-implied pricing is shown when form feeds are missing.`}
                  </p>
                </div>
              )}

              {/* Current Pick Hero Card */}
              <div className="p-5 rounded-2xl bg-[#f4f8f5] border border-[#cde0d4] space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#183b2d] text-[#dfff46]">
                    Current Ticket Pick
                  </span>
                  <div className="flex items-center gap-2 font-mono text-xs font-bold text-[#183b2d]">
                    <span>{hasOptaData ? `${winChance}% Win Chance` : 'Stats Unverified'}</span>
                    <span>·</span>
                    <span className="text-sm font-black">@{matchPick.odds.toFixed(2)}</span>
                    {hasOptaData && (
                      <span className={`px-2 py-0.5 rounded text-[10px] ${edge >= 0 ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
                        {edge >= 0 ? `+${(edge * 100).toFixed(1)}% Edge` : `${(edge * 100).toFixed(1)}% Edge`}
                      </span>
                    )}
                  </div>
                </div>

                <div className="text-lg font-extrabold text-[#16201c]">
                  {matchPick.market}
                </div>

                <div className="p-3.5 bg-white rounded-xl border border-[#dce8e0] text-xs text-[#2b3a32] leading-relaxed space-y-1.5">
                  <div className="font-extrabold text-[#16201c] flex items-center gap-1.5">
                    <i className="fa-solid fa-magnifying-glass-chart text-emerald-600"></i>
                    <span>Why This Pick Was Chosen:</span>
                  </div>
                  <p className="m-0">{currentRationale}</p>
                </div>

                <div className="flex justify-end">
                  <button
                    onClick={() => setActiveTab('booming')}
                    className="px-4 py-2 rounded-xl bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] font-bold text-xs cursor-pointer flex items-center gap-1.5 transition-colors"
                  >
                    <i className="fa-solid fa-fire"></i>
                    <span>See {totalBoomingCount} Alternative Markets →</span>
                  </button>
                </div>
              </div>

              {/* Match Metrics Grid */}
              {hasOptaData && (
                <>
                  {isBasketball ? (
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">Projected Total</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {effectiveXG ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">Combined pts</div>
                      </div>
                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">{home} PPG</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {opta?.homeXgPerGame ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">Scoring avg</div>
                      </div>
                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">{away} PPG</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {opta?.awayXgPerGame ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">Scoring avg</div>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">Expected Goals</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {effectiveXG ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">
                          {effectiveXG !== null ? (effectiveXG >= 2.5 ? 'High-scoring outlook' : 'Controlled scoring') : '—'}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">Projected Corners</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {effectiveCorners ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">
                          {opta?.homeCornersPerGame != null && opta?.awayCornersPerGame != null
                            ? `${opta.homeCornersPerGame} vs ${opta.awayCornersPerGame} /g`
                            : 'Team avg'}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">Both Score (GG)</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {effectiveBtts ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">GG probability</div>
                      </div>

                      <div className="p-3.5 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] text-center space-y-1">
                        <div className="text-[10px] font-mono uppercase text-[#71807a] font-bold">Clean Sheet Chance</div>
                        <div className="font-mono font-black text-2xl text-[#16201c]">
                          {effectiveCleanSheet ?? '—'}
                        </div>
                        <div className="text-[10px] text-[#53625b]">Shutout rate</div>
                      </div>
                    </div>
                  )}

                  {/* Team Comparison Cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="p-4 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-[#16201c]">
                          {home} {opta?.homeRank ? `(#${opta.homeRank})` : ''}
                        </span>
                        {(opta?.homeFormStr || liveIntel?.homeForm?.length) && (
                          <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-white border border-[#e3e9e5] text-[#183b2d]">
                            Form: {opta?.homeFormStr || liveIntel?.homeForm?.join('-')}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#53625b] leading-relaxed m-0">
                        {liveIntel?.homeFormSummary || (opta && opta.homeXgPerGame != null && opta.homeXgaPerGame != null
                          ? (isBasketball
                              ? `Averages ${opta.homeXgPerGame} points scored and allows ${opta.homeXgaPerGame} points per game.`
                              : `Averages ${opta.homeXgPerGame} expected goals for and ${opta.homeXgaPerGame} conceded per game.`)
                          : 'Team profile derived from live match pricing.')}
                      </p>
                    </div>

                    <div className="p-4 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-[#16201c]">
                          {away} {opta?.awayRank ? `(#${opta.awayRank})` : ''}
                        </span>
                        {(opta?.awayFormStr || liveIntel?.awayForm?.length) && (
                          <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-white border border-[#e3e9e5] text-[#53625b]">
                            Form: {opta?.awayFormStr || liveIntel?.awayForm?.join('-')}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#53625b] leading-relaxed m-0">
                        {liveIntel?.awayFormSummary || (opta && opta.awayXgPerGame != null && opta.awayXgaPerGame != null
                          ? (isBasketball
                              ? `Averages ${opta.awayXgPerGame} points scored and allows ${opta.awayXgaPerGame} points per game.`
                              : `Averages ${opta.awayXgPerGame} expected goals for and ${opta.awayXgaPerGame} conceded per game.`)
                          : 'Team profile derived from live match pricing.')}
                      </p>
                    </div>
                  </div>

                  {/* Match Facts, H2H & Injury Watch */}
                  {(opta?.optaInsights?.length || opta?.h2hSummary || opta?.missingPlayersSample?.length) ? (
                    <div className="p-4 rounded-xl bg-[#fbfcf9] border border-[#e3e9e5] space-y-2.5 text-xs">
                      {opta?.h2hSummary && (
                        <div>
                          <span className="font-bold text-[#16201c]">Head-to-Head History: </span>
                          <span className="text-[#53625b]">{opta.h2hSummary}</span>
                        </div>
                      )}
                      {opta?.optaInsights && opta.optaInsights.length > 0 && (
                        <div className="space-y-1">
                          <div className="font-bold text-[#16201c]">Verified Match Facts:</div>
                          <ul className="list-disc pl-4 space-y-0.5 text-[#53625b] m-0">
                            {opta.optaInsights.map((ins, i) => (
                              <li key={i}>{ins}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {opta?.missingPlayersSample && opta.missingPlayersSample.length > 0 && (
                        <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                          <i className="fa-solid fa-kit-medical mr-1.5"></i>
                          <strong>Unavailable / Injured:</strong> {opta.missingPlayersSample.join(', ')}
                        </div>
                      )}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : (
            /* ── Alternative Boom & Market Switcher Tab ─────────────────── */
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-[#f8faf8] border border-[#e3e9e5] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-extrabold text-[#16201c] uppercase tracking-wider m-0">
                    All Analyzed Markets for This Match
                  </h3>
                  <p className="text-[11px] text-[#53625b] mt-0.5 m-0">
                    Every line is scored with statistical form, scoring pace &amp; true win probability. Pick any option below to update your ticket.
                  </p>
                </div>
                {isLoadingMarkets && (
                  <span className="text-[11px] font-mono text-[#183b2d] font-bold flex items-center gap-1.5 shrink-0">
                    <i className="fa-solid fa-circle-notch fa-spin"></i>
                    Loading all SportyBet markets…
                  </span>
                )}
              </div>

              {/* Dynamic Market Category Filter */}
              {availableFamilies.length > 1 && (
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  <button
                    type="button"
                    onClick={() => setMarketFilter('ALL')}
                    className={`px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer shrink-0 border ${
                      marketFilter === 'ALL'
                        ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                        : 'bg-white text-[#33463c] border-[#e3e9e5]'
                    }`}
                  >
                    All Markets
                  </button>
                  {availableFamilies.map((fam) => {
                    const labels: Record<string, string> = {
                      early_payout: '1UP / 2UP',
                      specials: 'Match Specials',
                      combos: 'Combo Match',
                      team_goals: 'Team Categories',
                      match_result: '1X2 & DNB',
                      double_chance: 'Double Chance',
                      goals: 'Goals & Multigoals',
                      halves: 'Halves',
                      btts: 'Both Score (GG)',
                      corners: 'Corners',
                      handicap: 'Handicap',
                      basketball_winner: 'Moneyline / Winner',
                      basketball_totals: 'Total Points O/U',
                      basketball_spread: 'Point Spread',
                      basketball_team_totals: 'Team Points',
                    }
                    return (
                      <button
                        key={fam}
                        type="button"
                        onClick={() => setMarketFilter(fam)}
                        className={`px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer shrink-0 border ${
                          marketFilter === fam
                            ? 'bg-[#183b2d] text-[#dfff46] border-[#183b2d]'
                            : 'bg-white text-[#33463c] border-[#e3e9e5]'
                        }`}
                      >
                        {labels[fam] || fam.replace(/_/g, ' ')}
                      </button>
                    )
                  })}
                </div>
              )}

              {boomingTiers.length === 0 ? (
                <div className="p-10 text-center rounded-xl border border-[#e3e9e5] bg-[#fbfcf9] space-y-2">
                  <i className="fa-solid fa-shield text-2xl text-[#84918a]"></i>
                  <p className="text-sm font-bold text-[#16201c] m-0">
                    {isLoadingMarkets ? 'Scanning SportyBet markets…' : 'No stronger alternative lines in this filter'}
                  </p>
                  <p className="text-xs text-[#71807a] m-0">
                    Try selecting "All Markets" above or keep your current selection.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {boomingTiers.map((tier) => (
                    <div key={tier.tierName} className="space-y-2.5">
                      <div className="flex items-center justify-between pb-1.5 border-b border-[#e3e9e5]">
                        <div className="flex items-center gap-2">
                          <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${tier.badgeBg} ${tier.color} ${tier.badgeBorder}`}>
                            <i className={`${tier.icon} mr-1`}></i>
                            {tier.tierName}
                          </span>
                          <span className="text-[11px] font-mono text-[#71807a]">
                            {tier.oddsRange}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono text-[#71807a]">
                          {tier.picks.length} options
                        </span>
                      </div>

                      <div className="rounded-xl border border-[#e3e9e5] divide-y divide-[#e3e9e5] overflow-hidden bg-white">
                        {tier.picks.map((pick) => {
                          const isCurrent = pick.market === matchPick.market && Math.abs(pick.odds - matchPick.odds) < 0.02
                          const pChance = Math.round((pick.optaStats?.optaProb ?? pick.probability) * 100)
                          const pEdge = pick.optaStats?.edge ?? (pick.probability - 1 / pick.odds)
                          const whyText = generateEvidenceRationale(pick, fullEventPicks)

                          return (
                            <div
                              key={pick.id}
                              className={`p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 transition-colors ${
                                isCurrent ? 'bg-[#eef6f0]' : 'hover:bg-[#fafbfa]'
                              }`}
                            >
                              <div className="flex-1 min-w-0 space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-[10px] font-mono font-bold text-[#71807a] uppercase">
                                    {pick.marketName}
                                  </span>
                                  {pick.badgeLabel && (
                                    <span className="px-2 py-0.5 rounded text-[9px] font-bold bg-[#f4f6f2] border border-[#e3e9e5] text-[#33463c]">
                                      {pick.badgeLabel}
                                    </span>
                                  )}
                                </div>
                                <div className="text-sm sm:text-base font-extrabold text-[#16201c]">
                                  {pick.market}
                                </div>
                                <p className="text-xs text-[#53625b] leading-relaxed m-0">
                                  {whyText}
                                </p>
                              </div>

                              <div className="flex sm:flex-col items-center sm:items-end justify-between w-full sm:w-auto gap-2 shrink-0">
                                <div className="text-left sm:text-right">
                                  <div className="font-mono font-black text-lg text-[#16201c]">
                                    @{pick.odds.toFixed(2)}
                                  </div>
                                  <div className="text-[10px] font-mono font-bold text-emerald-700">
                                    {pChance}% Win Chance · {pEdge >= 0 ? `+${(pEdge * 100).toFixed(1)}% Edge` : `${(pEdge * 100).toFixed(1)}% Edge`}
                                  </div>
                                </div>

                                {onSelectOutcome && (
                                  <button
                                    disabled={isCurrent}
                                    onClick={() => {
                                      onSelectOutcome(pick)
                                      onClose()
                                    }}
                                    className={`px-3.5 py-2 rounded-xl text-xs font-extrabold transition-all cursor-pointer ${
                                      isCurrent
                                        ? 'bg-[#183b2d] text-[#dfff46] cursor-default'
                                        : 'bg-[#dfff46] hover:bg-[#d2f537] text-[#16201c] shadow-2xs'
                                    }`}
                                  >
                                    {isCurrent ? 'Selected' : 'Use This Market'}
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── Modal Footer ────────────────────────────────────────────── */}
        <div className="px-5 sm:px-6 py-3.5 border-t border-[#e3e9e5] flex items-center justify-between bg-[#f8faf8]">
          <span className="text-[11px] font-mono text-[#71807a]">
            Odds Factory Match Engine · Match #{matchPick.eventId}
          </span>
          <button
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-[#183b2d] text-white text-xs font-bold cursor-pointer hover:bg-[#204a39]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
