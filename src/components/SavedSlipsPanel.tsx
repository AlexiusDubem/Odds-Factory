import { useEffect, useRef, useState } from 'react'
import { collection, query, orderBy, onSnapshot, doc, deleteDoc, writeBatch } from 'firebase/firestore'
import { onAuthStateChanged } from 'firebase/auth'
import { db, auth } from '../config/firebase'
import type { Slip } from '../types'
import { UiIcon } from './ui/PremiumPrimitives'
import { deduplicateSlips, formatSlipDate } from '../utils/slipHistory'
import { computeSlipMetrics, computeSlipWinChancePct, formatPickProbabilityLabel, formatSlipWinChanceLabel } from '../utils/probabilityLabels'

export function SavedSlipsPanel({ onLoadSlip }: { onLoadSlip: (slip: Slip) => void }) {
  const [savedSlips, setSavedSlips] = useState<Slip[]>([])
  const [loading, setLoading] = useState(true)
  const [expandedSlipIds, setExpandedSlipIds] = useState<Set<string>>(new Set())
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkMode, setBulkMode] = useState(false)
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false)
  const longPressTimerRef = useRef<number | null>(null)
  const longPressTriggeredRef = useRef(false)

  useEffect(() => {
    let unsubSlips: (() => void) | null = null

    const subscribeForUser = (uid: string) => {
      if (unsubSlips) {
        unsubSlips()
        unsubSlips = null
      }
      const slipsRef = collection(db, 'users', uid, 'slips')
      const q = query(slipsRef, orderBy('createdAt', 'desc'))

      unsubSlips = onSnapshot(
        q,
        (snapshot) => {
          const slipsData: Slip[] = []
          snapshot.forEach((d) => {
            slipsData.push({ id: d.id, ...d.data() } as Slip)
          })
          setSavedSlips(deduplicateSlips(slipsData))
          setLoading(false)
        },
        (error) => {
          console.error('Error fetching slips:', error)
          setLoading(false)
        }
      )
    }

    const unsubAuth = onAuthStateChanged(auth, (currentUser) => {
      if (!currentUser) {
        if (unsubSlips) {
          unsubSlips()
          unsubSlips = null
        }
        setSavedSlips([])
        setLoading(false)
        return
      }
      subscribeForUser(currentUser.uid)
    })

    return () => {
      unsubAuth()
      if (unsubSlips) unsubSlips()
    }
  }, [])

  const toggleExpand = (slipId: string) => {
    setExpandedSlipIds((prev) => {
      const next = new Set(prev)
      if (next.has(slipId)) {
        next.delete(slipId)
      } else {
        next.add(slipId)
      }
      return next
    })
  }

  const handleDeleteSlip = async (slipId: string) => {
    if (!auth.currentUser) return
    setIsDeleting(true)
    try {
      await deleteDoc(doc(db, 'users', auth.currentUser.uid, 'slips', slipId))
      setConfirmDeleteId(null)
    } catch (err) {
      console.error(err)
    } finally {
      setIsDeleting(false)
    }
  }

  const toggleSelectSlip = (slipId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(slipId)) next.delete(slipId)
      else next.add(slipId)
      if (next.size === 0) {
        setBulkMode(false)
        setConfirmBulkDelete(false)
      }
      return next
    })
  }

  const startLongPress = (slipId: string) => {
    longPressTriggeredRef.current = false
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current)
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true
      setBulkMode(true)
      setSelectedIds((prev) => {
        const next = new Set(prev)
        next.add(slipId)
        return next
      })
    }, 480)
  }

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  const handleBulkDelete = async () => {
    if (!auth.currentUser || selectedIds.size === 0) return
    setIsDeleting(true)
    try {
      const uid = auth.currentUser.uid
      const ids = Array.from(selectedIds)
      for (let i = 0; i < ids.length; i += 400) {
        const batch = writeBatch(db)
        for (const id of ids.slice(i, i + 400)) {
          batch.delete(doc(db, 'users', uid, 'slips', id))
        }
        await batch.commit()
      }
      setSelectedIds(new Set())
      setBulkMode(false)
      setConfirmBulkDelete(false)
    } catch (err) {
      console.error('Bulk delete failed:', err)
    } finally {
      setIsDeleting(false)
    }
  }

  const handleCopySummary = (slip: Slip) => {
    const winChanceLabel = formatSlipWinChanceLabel(
      typeof slip.survivalProbability === 'number' && Number.isFinite(slip.survivalProbability) && slip.survivalProbability > 0
        ? slip.survivalProbability
        : slip.legs
    )
    const lines = [
      `ODDS FACTORY SLIP: ${slip.name || 'Accumulator Ticket'}`,
      `Combined Odds: ${slip.combinedOdds ? slip.combinedOdds.toFixed(2) : '1.00'}×`,
      `Survival Chance: ${winChanceLabel}`,
      `Selections (${slip.legs?.length || 0}):`,
      ...(slip.legs || []).map((leg, idx) =>
        `${idx + 1}. ${leg.matchLabel} — ${leg.market} @${Number(leg.odds).toFixed(2)}`
      ),
      '',
      'Generated with Odds Factory'
    ]
    const text = lines.join('\n')
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(slip.id)
      setTimeout(() => setCopiedId(null), 2000)
    }).catch(() => {})
  }

  const formatDate = (raw?: unknown) => formatSlipDate(raw)

  const getModeBadge = (mode?: string) => {
    switch (mode) {
      case 'single_acca':
        return { label: 'MODEL ACCA', color: 'bg-emerald-50 text-emerald-800 border-emerald-200' }
      case 'bank_pool':
        return { label: 'BANK POOL', color: 'bg-teal-50 text-teal-800 border-teal-200' }
      case 'night_midnight':
        return { label: 'MIDNIGHT', color: 'bg-indigo-50 text-indigo-800 border-indigo-200' }
      default:
        return { label: 'AUDITED SLIP', color: 'bg-[#e9f7e4] text-[#287252] border-[#cce7c5]' }
    }
  }

  if (loading) {
    return (
      <div className="space-y-6 max-w-4xl mx-auto pb-12 font-sans animate-in fade-in duration-200">
        <section className="space-y-2">
          <div className="font-mono text-[10px] uppercase font-bold tracking-[0.08em] text-[#84918a]">
            Ticket library
          </div>
          <h2 className="text-3xl sm:text-4xl font-extrabold tracking-[-1.5px] text-[#16201c] leading-[1.12]">
            Saved tickets.
          </h2>
        </section>

        <div className="space-y-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="card p-5 animate-pulse space-y-4">
              <div className="flex justify-between items-center">
                <div className="h-5 bg-zinc-200 rounded w-1/3"></div>
                <div className="h-6 bg-zinc-200 rounded w-20"></div>
              </div>
              <div className="h-4 bg-zinc-100 rounded w-1/2"></div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto pb-12 font-sans animate-in fade-in duration-200">
      {/* ── Page Intro ──────────────────────────────────────────────────── */}
      <section className="space-y-2">
        <div className="font-mono text-[10px] uppercase font-bold tracking-[0.08em] text-[#84918a]">
          Saved History
        </div>
        <h2 className="text-3xl sm:text-4xl font-extrabold tracking-[-1.5px] text-[#16201c] leading-[1.12]">
          Your saved slips.
        </h2>
        <p className="text-xs sm:text-sm text-[#71807a] max-w-xl leading-relaxed">
          Review every accumulator you built or audited, inspect calibrated win chances, and reopen any ticket to tweak markets.
        </p>
      </section>

      {/* ── Section Title & Bulk Controls ────────────────────────────────── */}
      <div className="flex items-center justify-between flex-wrap gap-2 pt-2">
        <div className="flex items-baseline gap-2.5">
          <h3 className="text-base font-extrabold tracking-[-0.5px] text-[#16201c] m-0">
            Recent tickets
          </h3>
          <span className="font-mono text-[10px] font-medium text-[#688177]">
            {savedSlips.length} {savedSlips.length === 1 ? 'TICKET' : 'TICKETS'}
          </span>
        </div>

        {savedSlips.length > 0 && (
          <div className="flex items-center gap-2">
            {!bulkMode ? (
              <button
                type="button"
                onClick={() => setBulkMode(true)}
                className="px-2.5 py-1 rounded-lg border border-[#dce2dc] bg-white hover:bg-[#f2f5f2] text-[#33463c] text-[11px] font-bold cursor-pointer inline-flex items-center gap-1"
                title="Or long-press any slip to select multiple"
              >
                <UiIcon name="check_square" size={13} />
                <span>Select</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (selectedIds.size === savedSlips.length) {
                      setSelectedIds(new Set())
                    } else {
                      setSelectedIds(new Set(savedSlips.map((s) => s.id)))
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg border border-[#dce2dc] bg-white hover:bg-[#f2f5f2] text-[#123326] text-[11px] font-bold cursor-pointer"
                >
                  {selectedIds.size === savedSlips.length ? 'Deselect All' : 'Select All'}
                </button>
                {selectedIds.size > 0 && (
                  <button
                    type="button"
                    onClick={() => setConfirmBulkDelete(true)}
                    className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer inline-flex items-center gap-1"
                  >
                    <UiIcon name="trash" size={12} />
                    <span>Delete ({selectedIds.size})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setBulkMode(false)
                    setSelectedIds(new Set())
                    setConfirmBulkDelete(false)
                  }}
                  className="px-2.5 py-1 rounded-lg border border-[#dce2dc] bg-white text-[#5d6e66] text-[11px] font-bold cursor-pointer"
                >
                  Done
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {confirmBulkDelete && selectedIds.size > 0 && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-center justify-between flex-wrap gap-2 text-xs text-rose-900">
          <span className="font-bold flex items-center gap-1.5">
            <UiIcon name="warning" size={14} className="text-rose-600" />
            Delete {selectedIds.size} selected {selectedIds.size === 1 ? 'slip' : 'slips'}?
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleBulkDelete}
              disabled={isDeleting}
              className="px-3 py-1 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-lg cursor-pointer"
            >
              {isDeleting ? 'Deleting…' : 'Yes, Delete'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmBulkDelete(false)}
              className="px-2.5 py-1 bg-white border border-rose-300 text-zinc-700 font-semibold rounded-lg cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {savedSlips.length === 0 ? (
        <div className="card p-8 text-center space-y-2.5">
          <div className="w-11 h-11 mx-auto rounded-xl bg-[#f7f8f4] text-[#84918a] flex items-center justify-center border border-zinc-200">
            <UiIcon name="ticket" size={20} />
          </div>
          <h4 className="text-sm font-extrabold text-[#16201c] m-0">No saved tickets yet</h4>
          <p className="text-xs text-[#71807a] max-w-xs mx-auto leading-snug m-0">
            Build or audit a ticket to save it here.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {savedSlips.map((slip) => {
            const isExpanded = expandedSlipIds.has(slip.id)
            const hasTraps = slip.droppedPicks && slip.droppedPicks.length > 0
            const rawHealth =
              typeof slip.survivalProbability === 'number' && Number.isFinite(slip.survivalProbability) && slip.survivalProbability > 0
                ? slip.survivalProbability
                : computeSlipWinChancePct(slip.legs)
            const healthScore = rawHealth != null ? Math.round(rawHealth) : null
            const badge = getModeBadge(slip.mode)

            const healthColor =
              healthScore == null
                ? 'bg-zinc-50 text-zinc-700 border-zinc-200'
                : healthScore >= 65
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : healthScore >= 40
                ? 'bg-amber-50 text-amber-800 border-amber-200'
                : 'bg-rose-50 text-rose-800 border-rose-200'

            const isSelected = selectedIds.has(slip.id)
            return (
              <div
                key={slip.id}
                onMouseDown={() => startLongPress(slip.id)}
                onMouseUp={cancelLongPress}
                onMouseLeave={cancelLongPress}
                onTouchStart={() => startLongPress(slip.id)}
                onTouchEnd={cancelLongPress}
                onTouchCancel={cancelLongPress}
                onClick={() => {
                  if (longPressTriggeredRef.current) {
                    longPressTriggeredRef.current = false
                    return
                  }
                  if (bulkMode) toggleSelectSlip(slip.id)
                }}
                className={`card overflow-hidden border shadow-xs transition-all select-none ${
                  isSelected
                    ? 'border-[#123326] ring-2 ring-[#123326]/20 bg-[#f4f9f5]'
                    : 'border-[#e5e9e5] hover:border-[#ced7ce] bg-white'
                } ${bulkMode ? 'cursor-pointer' : ''}`}
              >
                {/* ── Main Ticket Header Row ──────────────────────────────────── */}
                <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="min-w-0 space-y-1.5 flex items-start gap-3">
                    {bulkMode && (
                      <span className={`mt-0.5 shrink-0 ${isSelected ? 'text-[#123326]' : 'text-[#8a9690]'}`}>
                        <UiIcon name={isSelected ? 'check_square' : 'square'} size={18} />
                      </span>
                    )}
                    <div className="min-w-0 space-y-1.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono font-black text-sm sm:text-base text-[#16201c]">
                        {slip.name || 'Accumulator Ticket'}
                      </span>
                      <span className={`inline-block font-mono text-[9px] font-bold px-2 py-0.5 rounded-full border ${badge.color}`}>
                        {badge.label}
                      </span>
                      {hasTraps && (
                        <span className="inline-block font-mono text-[9px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                          {slip.droppedPicks?.length} RISKY {slip.droppedPicks?.length === 1 ? 'PICK' : 'PICKS'} DROPPED
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 text-xs text-[#71807a] flex-wrap">
                      <span className="font-medium text-[#16201c]">
                        {slip.legs?.length || 0} {(slip.legs?.length === 1 ? 'game' : 'games')}
                      </span>
                      <span>•</span>
                      <span className="font-mono text-[11px] text-[#84918a]">
                        {formatDate(slip.createdAt)}
                      </span>
                    </div>
                    </div>
                  </div>

                  {/* Right side stats and actions */}
                  <div className="flex items-center justify-between sm:justify-end gap-4 sm:gap-6 pt-2 sm:pt-0 border-t sm:border-t-0 border-[#f0f2ee]">
                    {/* Combined Odds */}
                    <div className="text-left sm:text-right">
                      <span className="text-[10px] text-[#84918a] block font-mono uppercase tracking-wider">
                        Total Odds
                      </span>
                      <b className="font-mono font-black text-base sm:text-lg text-[#16201c]">
                        {slip.combinedOdds ? slip.combinedOdds.toFixed(2) : '1.00'}×
                      </b>
                    </div>

                    {/* Win Chance */}
                    <div className="text-left sm:text-right">
                      <span className="text-[10px] text-[#84918a] block font-mono uppercase tracking-wider">
                        All-Win Chance
                      </span>
                      <span className={`inline-block font-mono font-black text-xs px-2.5 py-0.5 rounded-full border ${healthColor}`}>
                        {healthScore != null ? `${healthScore}%` : 'Not rated'}
                      </span>
                    </div>

                    {(() => {
                      const sm = computeSlipMetrics(Array.isArray(slip.legs) ? slip.legs : [])
                      return (
                        <div className="text-left sm:text-right">
                          <span className="text-[10px] text-[#84918a] block font-mono uppercase tracking-wider">
                            Exp. Return
                          </span>
                          <span className={`font-mono font-black text-xs ${sm.isNegativeExpectedReturn ? 'text-amber-700' : 'text-[#16201c]'}`} title={sm.warning || undefined}>
                            {sm.expectedReturnPerUnit !== null ? `${sm.expectedReturnPerUnit.toFixed(2)}x` : 'Not rated'}
                            {sm.isNegativeExpectedReturn ? ' ⚠️' : ''}
                          </span>
                        </div>
                      )
                    })()}

                    {/* Action buttons */}
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => onLoadSlip(slip)}
                        className="px-3 py-1.5 rounded-lg bg-[#16201c] hover:bg-[#202d28] text-white font-extrabold text-xs transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
                        title="Load into Slip Auditor"
                      >
                        <span>Audit</span>
                        <UiIcon name="audit" size={12} className="text-[#dfff46]" />
                      </button>

                      <button
                        onClick={() => handleCopySummary(slip)}
                        className="p-1.5 px-2 rounded-lg border border-zinc-200 text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer text-xs inline-flex items-center"
                        title="Copy slip summary"
                      >
                        <UiIcon name={copiedId === slip.id ? 'check' : 'copy'} size={14} className={copiedId === slip.id ? 'text-emerald-600' : ''} />
                      </button>

                      <button
                        onClick={() => setConfirmDeleteId(confirmDeleteId === slip.id ? null : slip.id)}
                        title="Delete ticket"
                        className="p-1.5 px-2 rounded-lg text-zinc-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer text-xs inline-flex items-center"
                      >
                        <UiIcon name="trash" size={14} />
                      </button>

                      <button
                        onClick={() => toggleExpand(slip.id)}
                        className="p-1.5 px-2 rounded-lg text-zinc-500 hover:bg-zinc-100 transition-colors cursor-pointer text-xs inline-flex items-center"
                        title={isExpanded ? 'Collapse selections' : 'Expand selections'}
                      >
                        <UiIcon name={isExpanded ? 'caret_up' : 'caret_down'} size={14} />
                      </button>
                    </div>
                  </div>
                </div>

                {/* ── In-UI Delete Confirmation ───────────────────────────────── */}
                {confirmDeleteId === slip.id && (
                  <div className="bg-rose-50 border-t border-rose-200 p-3 px-4 flex items-center justify-between text-xs text-rose-900 animate-in fade-in duration-150">
                    <span className="font-semibold flex items-center gap-1.5">
                      <UiIcon name="warning" size={14} className="text-rose-600" />
                      Delete this saved ticket?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => handleDeleteSlip(slip.id)}
                        disabled={isDeleting}
                        className="px-3 py-1 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-lg cursor-pointer transition-colors"
                      >
                        {isDeleting ? 'Deleting…' : 'Yes, Delete'}
                      </button>
                      <button
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2.5 py-1 bg-white border border-rose-300 text-zinc-700 font-semibold rounded-lg hover:bg-zinc-50 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {/* ── Expanded Leg View ───────────────────────────────────────── */}
                {isExpanded && (
                  <div className="border-t border-[#e5e9e5] bg-[#fafbfa] p-4 sm:p-5 space-y-2.5 animate-in fade-in duration-200">
                    <div className="text-[11px] font-bold text-[#84918a] uppercase tracking-wider font-mono">
                      Selections breakdown ({slip.legs?.length || 0})
                    </div>

                    {(!slip.legs || slip.legs.length === 0) ? (
                      <p className="text-xs text-zinc-500 italic py-2">
                        No individual leg details stored for this ticket.
                      </p>
                    ) : (
                      <div className="divide-y divide-[#ecefe9] border border-[#e5e9e5] rounded-xl overflow-hidden bg-white">
                        {slip.legs.map((leg, idx) => {
                          const rawProb = typeof leg.probability === 'number' && Number.isFinite(leg.probability) && leg.probability > 0
                            ? (leg.probability > 1 ? leg.probability / 100 : leg.probability)
                            : null
                          const probLabel = formatPickProbabilityLabel({
                            ...leg,
                            probability: rawProb,
                          })
                          const evVal = typeof leg.ev === 'number' && Number.isFinite(leg.ev)
                            ? leg.ev
                            : rawProb != null && typeof leg.odds === 'number' && Number.isFinite(leg.odds)
                              ? (rawProb * leg.odds - 1)
                              : null
                          const evText = evVal != null
                            ? (evVal >= 0 ? `+${(evVal * 100).toFixed(1)}% Model Diff` : `${(evVal * 100).toFixed(1)}% Model Diff`)
                            : null

                          return (
                            <div
                              key={leg.id || idx}
                              className="p-3 sm:px-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-[#fbfcfb] transition-colors"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs font-black text-zinc-400">
                                    {idx + 1}.
                                  </span>
                                  <span className="text-xs font-bold text-[#16201c] truncate">
                                    {leg.matchLabel}
                                  </span>
                                </div>
                                <div className="text-[11px] text-zinc-600 pl-4 flex items-center gap-2 flex-wrap">
                                  <span className="font-semibold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                                    {leg.market}
                                  </span>
                                  <span className="text-zinc-500 font-mono text-[10px]">
                                    Win Chance: {probLabel}
                                  </span>
                                  {leg.hasOptaData === true && (
                                    <span className="text-[10px] font-bold text-[#183b2d] bg-[#e9f7e4] border border-[#b9e5b7] px-1.5 py-0.5 rounded">
                                      Data Audited
                                    </span>
                                  )}
                                  {leg.hasOptaData === false && (
                                    <span className="text-[10px] font-bold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                                      Odds Check Only
                                    </span>
                                  )}
                                  {evText && (
                                    <span className="text-zinc-400 font-mono text-[10px]">
                                      {evText}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-3 pl-4 sm:pl-0">
                                <span className="font-mono font-bold text-xs text-[#16201c] bg-zinc-100 px-2.5 py-1 rounded-lg">
                                  @{Number(leg.odds).toFixed(2)}
                                </span>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
