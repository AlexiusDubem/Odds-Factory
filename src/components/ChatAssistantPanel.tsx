import React, { useState, useRef, useEffect } from 'react'
import type { DailySurePick } from '../data/sportybetCompetitions'
import type { Slip, SlipLeg } from '../types'
import { MatchIntelligenceModal } from './MatchIntelligenceModal'
import { CompactBanner, UiIcon, type SemanticIconName } from './ui/PremiumPrimitives'
import { computeSlipMetrics, computeSlipWinChancePct, formatPickProbabilityLabel, formatSlipWinChanceLabel } from '../utils/probabilityLabels'
import {
  getBookmakerPreference,
  setBookmakerPreference,
  subscribeBookmakerPreference,
  getBookmakerLabel,
  type BookmakerId,
} from '../utils/bookmakerPreference'

function parseInlineFormatting(line: string, keyPrefix: string): React.ReactNode[] {
  const tokenRegex = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`)/g
  const parts = line.split(tokenRegex)
  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={key} className="font-bold text-[#0f261d]">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return (
        <em key={key} className="italic text-[#274638]">
          {part.slice(1, -1)}
        </em>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={key}
          className="px-1.5 py-0.5 rounded bg-[#e5efe8] text-[#183b2d] font-mono text-[11px]"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    // Clean up any stray unmatched asterisks so raw markdown never leaks into UI
    return <React.Fragment key={key}>{part.replace(/\*+/g, '')}</React.Fragment>
  })
}

function FormattedChatText({ text, isUser }: { text: string; isUser: boolean }) {
  if (isUser) {
    return <div className="whitespace-pre-wrap">{text}</div>
  }

  // Break inline "1. ... 2. ..." onto separate lines for crisp scannability
  const normalized = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/([.!?:])\s+(?=\d+\.\s)/g, '$1\n')

  const lines = normalized.split('\n')

  return (
    <div className="space-y-1.5">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim()
        if (!line) return <div key={`sp-${idx}`} className="h-1" />

        const numMatch = line.match(/^(\d+\.)\s+(.*)$/)
        if (numMatch) {
          return (
            <div key={`n-${idx}`} className="flex items-start gap-2 pl-0.5">
              <span className="font-mono font-bold text-[#183b2d] shrink-0">{numMatch[1]}</span>
              <span>{parseInlineFormatting(numMatch[2], `n-${idx}`)}</span>
            </div>
          )
        }

        const bulletMatch = line.match(/^(?:[-•*])\s+(.*)$/)
        if (bulletMatch) {
          return (
            <div key={`b-${idx}`} className="flex items-start gap-2 pl-1">
              <span className="text-[#183b2d] font-bold shrink-0">•</span>
              <span>{parseInlineFormatting(bulletMatch[1], `b-${idx}`)}</span>
            </div>
          )
        }

        return <p key={`p-${idx}`} className="m-0">{parseInlineFormatting(line, `p-${idx}`)}</p>
      })}
    </div>
  )
}

interface ChatPick extends DailySurePick {
  isRisky?: boolean
  riskNote?: string | null
}

interface ChatSlip {
  title: string
  combinedOdds: number
  survivalProb: number | null
  picks: ChatPick[]
  bookingCode?: string | null
  bookingError?: string | null
  failedLegIndices?: number[]
  isBooking?: boolean
}

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  imagePreview?: string | null
  mode?: 'build_ticket' | 'parse_slip' | 'screenshot_audit' | 'qa'
  slip?: ChatSlip | null
}

interface Props {
  onSendToAudit?: (slip: Slip) => void
}

const STARTER_PROMPTS: Array<{ label: string; icon: SemanticIconName; text: string }> = [
  {
    label: 'Any Team 2UP Slip',
    icon: 'flame',
    text: 'Give me 10 odds any team 2up football games today',
  },
  {
    label: 'Midnight NBA & NHL',
    icon: 'lightning',
    text: 'Give me 50 odds basketball and ice hockey midnight games with overs, unders and individual overs',
  },
  {
    label: '10 odds Safe Football',
    icon: 'shield_check',
    text: 'Give me 10 odds safe Double Chance and Over 1.5 football games today',
  },
  {
    label: '100x Balanced Acca',
    icon: 'target',
    text: 'Build a 100 odds balanced football slip for today, no handicap',
  },
  {
    label: 'Audit & Book Code',
    icon: 'ticket',
    text: 'Arsenal vs Chelsea Over 1.5, Barcelona vs Atletico Madrid 1X — check risk and give me SportyBet code',
  },
]

const WELCOME_MSG: ChatMessage = {
  id: 'welcome',
  role: 'assistant',
  text:
    'Ask me anything, build a Football, Basketball, or Ice Hockey slip (including Any Team 2UP & strict midnight games), or upload/paste a bet slip screenshot to identify, audit, and book on SportyBet & Football.com.',
}

export function ChatAssistantPanel({ onSendToAudit }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MSG])
  const [input, setInput] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [inspectingTarget, setInspectingTarget] = useState<{ msgId: string; pick: ChatPick } | null>(null)
  const [pendingImage, setPendingImage] = useState<{ base64: string; mimeType: string; dataUrl: string; name: string } | null>(null)
  const [imageError, setImageError] = useState<string | null>(null)
  const [bookmaker, setBookmaker] = useState<BookmakerId>(() => getBookmakerPreference())
  const fileInputRef = useRef<HTMLInputElement>(null)
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    return subscribeBookmakerPreference((next) => setBookmaker(next))
  }, [])

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, isSending])

  const latestSlipPicks = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].slip?.picks?.length) return messages[i].slip!.picks
    }
    return []
  })()

  const handleAttachImageFile = async (file: File | null | undefined) => {
    if (!file) return
    setImageError(null)
    try {
      const { prepareScreenshotFile } = await import('../utils/screenshotImage')
      const prepared = await prepareScreenshotFile(file)
      setPendingImage(prepared)
    } catch (err: any) {
      setImageError(err?.message || 'Could not attach image.')
    }
  }

  const callChatApi = async (textToSend: string) => {
    const trimmed = textToSend.trim()
    const attached = pendingImage
    if ((!trimmed && !attached) || isSending) return

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: trimmed || 'Scan & audit this bet slip screenshot',
      imagePreview: attached?.dataUrl || null,
    }
    setMessages((prev) => [...prev, userMsg])
    setInput('')
    setPendingImage(null)
    setImageError(null)
    setIsSending(true)

    try {
      const endpoints = import.meta.env.PROD
        ? ['/api/chat']
        : ['/api/local/chat', '/api/chat', 'http://localhost:3001/chat']

      let data: any = null
      for (const ep of endpoints) {
        try {
          const res = await fetch(ep, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: trimmed || 'Audit this bet slip screenshot',
              history: messages.filter((m) => m.id !== 'welcome').slice(-6).map((m) => ({ role: m.role, text: m.text })),
              currentPicks: latestSlipPicks,
              bookmaker,
              ...(attached ? { imageBase64: attached.base64, imageMimeType: attached.mimeType } : {}),
            }),
            signal: AbortSignal.timeout(45000),
          })
          if (res.ok) {
            const json = await res.json()
            if (json && json.success) {
              data = json
              break
            }
          }
        } catch {
          // try next
        }
      }

      const botMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        mode: data?.mode || 'qa',
        text:
          data?.reply ||
          'Could not reach the Odds Factory chat service right now (request timed out or network error). Please try again.',
        slip: data?.slip || null,
      }
      setMessages((prev) => [...prev, botMsg])
    } finally {
      setIsSending(false)
    }
  }

  const handleRemovePick = (msgId: string, pickId: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || !m.slip) return m
        const nextPicks = m.slip.picks.filter((p) => p.id !== pickId)
        const combinedOdds = Number(nextPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
        const survivalProb = computeSlipWinChancePct(nextPicks)
        return {
          ...m,
          slip: {
            ...m.slip,
            picks: nextPicks,
            combinedOdds,
            survivalProb,
            bookingCode: null,
            bookingError: null,
          },
        }
      })
    )
  }

  const handleRemoveAllRisky = (msgId: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || !m.slip) return m
        const nextPicks = m.slip.picks.filter((p) => !p.isRisky)
        const combinedOdds = Number(nextPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
        const survivalProb = computeSlipWinChancePct(nextPicks)
        return {
          ...m,
          slip: {
            ...m.slip,
            picks: nextPicks,
            combinedOdds,
            survivalProb,
            bookingCode: null,
            bookingError: null,
          },
        }
      })
    )
  }

  const handleSwapPick = (msgId: string, oldPickId: string, newPick: DailySurePick) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || !m.slip) return m
        const nextPicks = m.slip.picks.map((p) =>
          p.id === oldPickId
            ? {
                ...newPick,
                isRisky:
                  (typeof newPick.probability === 'number' && Number.isFinite(newPick.probability) && newPick.probability < 0.55) ||
                  newPick.odds >= 2.15,
              }
            : p
        )
        const combinedOdds = Number(nextPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
        const survivalProb = computeSlipWinChancePct(nextPicks)
        return {
          ...m,
          slip: {
            ...m.slip,
            picks: nextPicks,
            combinedOdds,
            survivalProb,
            bookingCode: null,
            bookingError: null,
          },
        }
      })
    )
  }

  const handleBookSlip = async (msgId: string, picks: ChatPick[]) => {
    if (!picks.length) return
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId && m.slip
          ? { ...m, slip: { ...m.slip, isBooking: true, bookingError: null } }
          : m
      )
    )

    const selections = picks.map((p) => ({
      eventId: p.eventId,
      marketId: p.marketId,
      outcomeId: p.outcomeId,
      specifier: p.specifier || '',
      ...(p.estimateStartTime != null ? { estimateStartTime: p.estimateStartTime } : {}),
    }))

    const endpoints = import.meta.env.PROD
      ? ['/api/book']
      : ['/api/local/book', '/api/book']

    let code: string | null = null
    let errMsg: string | null = null
    let failedLegIndices: number[] = []

    for (const ep of endpoints) {
      try {
        const res = await fetch(ep, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ selections, device: 'web', source: 'betslip', bookmaker }),
        })
        if (res.ok) {
          const d = await res.json()
          const c = d?.shareCode || d?.data?.shareCode
          if (c) {
            code = c
            break
          }
          if (Array.isArray(d?.failedLegIndices) && d.failedLegIndices.length > 0) {
            failedLegIndices = d.failedLegIndices.filter((n: unknown) => typeof n === 'number')
          }
          errMsg = d?.error || d?.message || errMsg
        }
      } catch (e: any) {
        errMsg = e?.message || errMsg
      }
    }

    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId && m.slip
          ? {
              ...m,
              slip: {
                ...m.slip,
                isBooking: false,
                bookingCode: code,
                failedLegIndices: code ? [] : failedLegIndices,
                bookingError: code ? null : errMsg || 'SportyBet rejected one or more selections (a match may have kicked off).',
              },
            }
          : m
      )
    )
  }

  const handleOpenInAudit = (slip: ChatSlip) => {
    if (!onSendToAudit || !slip.picks.length) return
    const legs: SlipLeg[] = slip.picks.map((p) => {
      const hasProb = typeof p.probability === 'number' && Number.isFinite(p.probability) && p.probability > 0
      const probPct = hasProb ? Math.round(p.probability * 100) : 0
      return {
        id: p.id,
        matchId: p.eventId,
        matchLabel: p.matchLabel,
        sport: p.sport || 'football',
        profile: 'balanced',
        market: p.market,
        odds: p.odds,
        probability: probPct,
        ev: p.ev || 0,
        hasOptaData: Boolean(p.optaStats),
        tier: (hasProb && p.probability >= 0.72 ? 1 : hasProb && p.probability >= 0.56 ? 2 : 3) as 1 | 2 | 3,
        rationale: p.modelRationale || '',
        isOriginal: true,
        rawSelection: {
          eventId: p.eventId,
          marketId: p.marketId,
          outcomeId: p.outcomeId,
          specifier: p.specifier,
        },
      }
    })

    onSendToAudit({
      id: `chat-slip-${Date.now()}`,
      name: slip.title,
      mode: 'single_acca',
      legs,
      combinedOdds: slip.combinedOdds,
      survivalProbability: slip.survivalProb ?? 0,
      stakePercent: 2,
      createdAt: new Date().toISOString(),
    })
  }

  const handleCopySlipText = (msgId: string, slip: ChatSlip) => {
    const winLabel = formatSlipWinChanceLabel(slip.survivalProb ?? slip.picks)
    const lines = [
      `ODDS FACTORY CHAT SLIP`,
      `Total Odds: ${slip.combinedOdds.toFixed(2)}x • Win Chance: ${winLabel}`,
      slip.bookingCode ? `SportyBet Code: ${slip.bookingCode}` : '',
      '',
      ...slip.picks.map(
        (p, i) =>
          `${i + 1}. ${p.matchLabel} (${p.league})\n   Pick: ${p.market} @${p.odds.toFixed(2)} (${formatPickProbabilityLabel(p)})\n   Why: ${p.modelRationale || ''}`
      ),
      '',
      'Generated with Odds Factory',
    ]
      .filter(Boolean)
      .join('\n')

    navigator.clipboard.writeText(lines).then(() => {
      setCopiedId(msgId)
      setTimeout(() => setCopiedId(null), 2000)
    }).catch(() => {})
  }

  return (
    <div className="max-w-4xl mx-auto flex flex-col gap-3 pb-6 font-sans animate-in fade-in duration-200">
      <CompactBanner
        eyebrow={
          <>
            <span className="w-1.5 h-1.5 rounded-full bg-[#dfff46] animate-pulse" />
            <span>AI Analyst</span>
          </>
        }
        title="Analyst Workspace"
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <div
              role="group"
              aria-label="Chat bookmaker"
              className="inline-flex items-center p-0.5 rounded-[10px] bg-white/10 border border-white/15"
            >
              <button
                type="button"
                onClick={() => {
                  setBookmaker('sportybet')
                  setBookmakerPreference('sportybet')
                }}
                className={`h-7 px-2.5 rounded-[8px] text-[10px] font-extrabold transition-colors cursor-pointer ${
                  bookmaker === 'sportybet'
                    ? 'bg-[#dfff46] text-[#0f1914]'
                    : 'text-white/80 hover:text-white'
                }`}
              >
                SportyBet
              </button>
              <button
                type="button"
                onClick={() => {
                  setBookmaker('football')
                  setBookmakerPreference('football')
                }}
                className={`h-7 px-2.5 rounded-[8px] text-[10px] font-extrabold transition-colors cursor-pointer ${
                  bookmaker === 'football'
                    ? 'bg-[#dfff46] text-[#0f1914]'
                    : 'text-white/80 hover:text-white'
                }`}
              >
                Football.com
              </button>
            </div>
            {messages.length > 1 && (
              <button
                type="button"
                onClick={() => setMessages([WELCOME_MSG])}
                className="h-8 px-3 rounded-[10px] bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-bold text-white cursor-pointer"
              >
                Reset
              </button>
            )}
          </div>
        }
      />

      {/* Quick Prompts */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar flex-nowrap sm:flex-wrap">
        {STARTER_PROMPTS.map((sp) => (
          <button
            key={sp.label}
            type="button"
            disabled={isSending}
            onClick={() => callChatApi(sp.text)}
            className="px-3 py-1.5 rounded-[10px] bg-white hover:bg-[#edf2ed] border border-[#dce2dc] text-[#123326] text-[11px] font-bold transition-colors cursor-pointer shadow-2xs disabled:opacity-50 shrink-0 inline-flex items-center gap-1.5"
          >
            <UiIcon name={sp.icon} size={13} className="text-[#123326]" />
            <span>{sp.label}</span>
          </button>
        ))}
      </div>

      {/* Analyst Feed + Sleek Docked Composer */}
      <div className="bg-white border border-[#dce2dc] rounded-2xl shadow-[0_2px_10px_rgba(15,25,20,0.04)] flex flex-col overflow-hidden">
        <div className="p-3.5 sm:p-5 space-y-3.5 min-h-[300px] max-h-[56vh] overflow-y-auto bg-[#f7f9f6]">
          {messages.map((msg) => {
            const riskyCount = msg.slip?.picks?.filter((p) => p.isRisky).length || 0
            return (
              <div key={msg.id} className="space-y-2.5">
                {msg.role === 'user' ? (
                  <div className="flex justify-end">
                    <div className="bg-[#123326] text-[#f5f8f5] rounded-xl px-3.5 py-2.5 text-xs sm:text-[13px] font-semibold max-w-[90%] sm:max-w-[78%] shadow-2xs space-y-2">
                      {msg.imagePreview && (
                        <img
                          src={msg.imagePreview}
                          alt="Uploaded bet slip screenshot"
                          className="max-h-44 rounded-lg border border-white/15 object-contain bg-black/20"
                        />
                      )}
                      <FormattedChatText text={msg.text} isUser />
                    </div>
                  </div>
                ) : (
                  <div className="bg-white border border-[#dce2dc] rounded-xl p-3.5 sm:p-4 text-xs sm:text-[13px] text-[#0f1914] leading-relaxed shadow-2xs">
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#0e8a5c]" />
                      <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#5d6e66]">
                        OFI Analyst
                      </span>
                    </div>
                    <FormattedChatText text={msg.text} isUser={false} />
                  </div>
                )}

                {msg.slip && msg.slip.picks.length > 0 && (
                  <div className="w-full rounded-2xl border border-[#cde0d4] bg-white p-4 space-y-3 shadow-xs">
                    {/* Slip Header */}
                    <div className="flex items-start justify-between flex-wrap gap-2.5 border-b border-[#e3e9e5] pb-3">
                      <div className="space-y-1">
                        <div className="font-extrabold text-sm text-[#16201c] flex items-center gap-2 flex-wrap">
                          <span>{msg.slip.title}</span>
                          {riskyCount > 0 ? (
                            <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-mono font-bold">
                              {riskyCount} Risky Flagged
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-mono font-bold">
                              All Clean
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-[#4f6458] flex items-center gap-1.5 flex-wrap">
                          {(() => {
                            const metrics = computeSlipMetrics(msg.slip!.picks)
                            return (
                              <>
                                <span>
                                  Total Odds: <strong className="text-[#183b2d]">@{msg.slip!.combinedOdds.toFixed(2)}x</strong>
                                </span>
                                <span>·</span>
                                <span>
                                  All-Win Chance: <strong className="text-[#183b2d]">{metrics.allWinChancePct !== null ? `${metrics.allWinChancePct}%` : formatSlipWinChanceLabel(msg.slip!.survivalProb ?? msg.slip!.picks)}</strong>
                                </span>
                                <span>·</span>
                                <span title="Average long-run return per 1 unit staked based on estimated hit chance">
                                  Avg. Payback: <strong className="text-[#183b2d]">{metrics.expectedReturnPerUnit !== null ? `${metrics.expectedReturnPerUnit.toFixed(2)} per 1` : 'not rated'}</strong>
                                </span>
                                <span>·</span>
                                <span>{msg.slip!.picks.length} legs</span>
                                <span>·</span>
                                <span>
                                  ₦1k Max Return:{' '}
                                  <strong className="text-[#183b2d]">
                                    ₦{Math.round(1000 * msg.slip!.combinedOdds).toLocaleString()}
                                  </strong>
                                </span>
                                {metrics.warning && !/negative expected return/i.test(String(msg.text || '')) && (
                                  <span className="w-full mt-1 px-2 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 font-sans text-[11px] font-medium">
                                    {metrics.warning}
                                  </span>
                                )}
                              </>
                            )
                          })()}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => handleBookSlip(msg.id, msg.slip!.picks)}
                          disabled={msg.slip.isBooking}
                          className="px-3 py-1.5 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-xs cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <UiIcon name={msg.slip.isBooking ? 'refresh' : 'ticket'} size={14} className={msg.slip.isBooking ? 'animate-spin' : ''} />
                          <span>{msg.slip.isBooking ? 'Booking…' : `${getBookmakerLabel(bookmaker)} Code`}</span>
                        </button>
                        {riskyCount > 0 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveAllRisky(msg.id)}
                            className="px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-bold text-xs cursor-pointer"
                          >
                            Drop Risky ({riskyCount})
                          </button>
                        )}
                        {onSendToAudit && (
                          <button
                            type="button"
                            onClick={() => handleOpenInAudit(msg.slip!)}
                            className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-[#eef3f0] border border-[#d6e0d9] text-[#183b2d] font-bold text-xs cursor-pointer"
                          >
                            Open in Audit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleCopySlipText(msg.id, msg.slip!)}
                          className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-[#eef3f0] border border-[#d6e0d9] text-[#33463c] font-bold text-xs cursor-pointer"
                        >
                          {copiedId === msg.id ? 'Copied ✓' : 'Copy'}
                        </button>
                      </div>
                    </div>

                {msg.slip.bookingCode && (
                  <div className="p-3 rounded-xl bg-[#183b2d] text-white flex items-center justify-between flex-wrap gap-2">
                    <div className="text-xs">
                      <span className="text-[#b4d4bd] mr-2">Booking Code:</span>
                      <strong className="font-mono text-base tracking-[0.18em] text-[#dfff46]">
                        {msg.slip.bookingCode}
                      </strong>
                    </div>
                    <div className="flex items-center flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => navigator.clipboard.writeText(msg.slip!.bookingCode!)}
                        className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-bold cursor-pointer"
                      >
                        Copy Code
                      </button>
                      <a
                        href={`https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(msg.slip.bookingCode)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`px-2.5 py-1 rounded-lg text-[#111914] text-xs font-extrabold no-underline inline-flex items-center gap-1 ${
                          bookmaker === 'sportybet' ? 'bg-[#dfff46] hover:bg-[#d2f23a] order-1' : 'bg-white hover:bg-[#eef4f0] order-2'
                        }`}
                      >
                        <span>Open on SportyBet</span>
                        <span aria-hidden="true">↗</span>
                      </a>
                      <a
                        href={`https://www.football.com/ng/?shareCode=${encodeURIComponent(msg.slip.bookingCode)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`px-2.5 py-1 rounded-lg text-[#111914] text-xs font-extrabold no-underline inline-flex items-center gap-1 ${
                          bookmaker === 'football' ? 'bg-[#dfff46] hover:bg-[#d2f23a] order-1' : 'bg-white hover:bg-[#eef4f0] order-2'
                        }`}
                      >
                        <span>Open on Football.com</span>
                        <span aria-hidden="true">↗</span>
                      </a>
                    </div>
                  </div>
                )}

                {msg.slip.bookingError && (
                  <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium space-y-2">
                    <div>{msg.slip.bookingError}</div>
                    {Array.isArray(msg.slip.failedLegIndices) && msg.slip.failedLegIndices.length > 0 && (
                      <div className="space-y-1.5 pt-1 border-t border-rose-200">
                        <div className="font-bold">Rejected leg(s) (not removed automatically):</div>
                        {msg.slip.failedLegIndices.map((fi) => {
                          const leg = msg.slip!.picks[fi]
                          if (!leg) return null
                          return (
                            <div key={leg.id} className="font-mono text-[11px]">
                              • #{fi + 1} {leg.matchLabel} — {leg.market} (@{leg.odds.toFixed(2)})
                            </div>
                          )
                        })}
                        {msg.slip.picks.length > msg.slip.failedLegIndices.length && (
                          <div className="text-[11px]">
                            If removed: {msg.slip.picks.length - msg.slip.failedLegIndices.length} games · New total odds: @
                            {msg.slip.picks
                              .filter((_, i) => !msg.slip!.failedLegIndices!.includes(i))
                              .reduce((acc, p) => acc * p.odds, 1)
                              .toFixed(2)}x
                          </div>
                        )}
                        <div className="flex flex-wrap gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              const failedSet = new Set(msg.slip!.failedLegIndices!)
                              const kept = msg.slip!.picks.filter((_, i) => !failedSet.has(i))
                              const newOdds = Number(kept.reduce((acc, p) => acc * p.odds, 1).toFixed(2))
                              setMessages((prev) =>
                                prev.map((m) =>
                                  m.id === msg.id && m.slip
                                    ? {
                                        ...m,
                                        slip: {
                                          ...m.slip,
                                          picks: kept,
                                          combinedOdds: newOdds,
                                          survivalProb: computeSlipWinChancePct(kept),
                                          failedLegIndices: [],
                                          bookingError: null,
                                          bookingCode: null,
                                        },
                                      }
                                    : m
                                )
                              )
                            }}
                            className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer"
                          >
                            Remove Failed Leg(s)
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const firstIdx = (msg.slip!.failedLegIndices![0] ?? 0) + 1
                              void callChatApi(`swap leg ${firstIdx}`)
                            }}
                            className="px-2.5 py-1 rounded-lg bg-[#183b2d] hover:bg-[#204a39] text-[#dfff46] text-[11px] font-bold cursor-pointer"
                          >
                            Replace Failed Leg
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Individual Legs */}
                <div className="space-y-2">
                  {msg.slip.picks.map((pick, idx) => {
                    const hasProb = typeof pick.probability === 'number' && Number.isFinite(pick.probability) && pick.probability > 0
                    const probPct = hasProb ? Math.round(pick.probability * 100) : null
                    const probLabel = formatPickProbabilityLabel(pick)
                    return (
                      <div
                        key={pick.id}
                        className={`p-3 rounded-xl border space-y-1.5 ${
                          pick.isRisky
                            ? 'bg-rose-50/70 border-rose-200'
                            : 'bg-white border-[#e3e9e5]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2 flex-wrap">
                          <div className="min-w-0">
                            <div className="text-[10px] font-mono text-zinc-500 uppercase">
                              #{idx + 1} · {pick.league} · {pick.kickoff}
                            </div>
                            <div className="font-extrabold text-xs sm:text-sm text-[#16201c]">
                              {pick.matchLabel}
                            </div>
                            <div className="text-xs font-bold text-[#183b2d]">
                              {pick.market}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                            <span className="font-mono font-black text-sm text-[#16201c]">
                              @{pick.odds.toFixed(2)}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${
                                probPct == null
                                  ? 'bg-zinc-50 text-zinc-700 border-zinc-200'
                                  : probPct >= 68
                                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  : probPct >= 55
                                  ? 'bg-blue-50 text-blue-800 border-blue-200'
                                  : 'bg-rose-100 text-rose-800 border-rose-300'
                              }`}
                            >
                              {probLabel}
                            </span>
                            <button
                              type="button"
                              onClick={() => setInspectingTarget({ msgId: msg.id, pick })}
                              className="px-2 py-1 rounded-lg bg-[#f2f7f4] hover:bg-[#e3efe7] text-[#183b2d] text-[10px] font-bold border border-[#d6e3db] cursor-pointer"
                            >
                              Swap Market
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemovePick(msg.id, pick.id)}
                              title="Remove this leg from slip"
                              className={`px-2 py-1 rounded-lg text-[10px] font-bold cursor-pointer border ${
                                pick.isRisky
                                  ? 'bg-rose-600 hover:bg-rose-700 text-white border-rose-600'
                                  : 'bg-white hover:bg-rose-50 text-rose-600 border-rose-200'
                              }`}
                            >
                              {pick.isRisky ? 'Remove Risky' : 'Remove'}
                            </button>
                          </div>
                        </div>

                        <p className="text-[11px] text-[#33463c] leading-relaxed m-0">
                          {pick.modelRationale}
                        </p>
                      </div>
                    )
                  })}
                </div>
                </div>
              )}
            </div>
            )
          })}

          {isSending && (
            <div className="flex items-center gap-2 text-xs font-mono text-[#183b2d] bg-white border border-[#dce7df] rounded-xl px-3.5 py-2.5 w-fit shadow-2xs">
              <UiIcon name="refresh" size={14} className="animate-spin" />
              <span>Scanning live markets &amp; risk…</span>
            </div>
          )}
          <div ref={endRef} />
        </div>

        {/* Redesigned Input Composer with Screenshot Upload & Clipboard Paste */}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            callChatApi(input)
          }}
          className="border-t border-[#dce2dc] bg-white p-3 space-y-2"
        >
          {imageError && (
            <div className="px-3 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-medium">
              {imageError}
            </div>
          )}
          {pendingImage && (
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[#f2f7f4] border border-[#cde0d4]">
              <div className="flex items-center gap-2 min-w-0">
                <img
                  src={pendingImage.dataUrl}
                  alt="Pending screenshot"
                  className="w-10 h-10 rounded-lg object-cover border border-[#cde0d4] shrink-0"
                />
                <div className="min-w-0">
                  <div className="text-[11px] font-bold text-[#16201c] truncate">{pendingImage.name}</div>
                  <div className="text-[10px] text-[#5d6e66]">Screenshot ready — send to identify &amp; audit</div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPendingImage(null)}
                aria-label="Remove screenshot"
                className="w-6 h-6 rounded-lg bg-white hover:bg-rose-50 text-zinc-500 hover:text-rose-600 border border-[#dce2dc] flex items-center justify-center cursor-pointer shrink-0"
              >
                <UiIcon name="close" size={11} />
              </button>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              void handleAttachImageFile(f)
              e.target.value = ''
            }}
          />
          <div className="flex items-end gap-2 bg-[#f5f7f4] border border-[#dce2dc] focus-within:border-[#123326] focus-within:bg-white rounded-2xl px-3 py-2 transition-colors">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isSending}
              aria-label="Upload bet slip screenshot"
              title="Upload bet slip screenshot (or paste an image)"
              className="w-9 h-9 rounded-xl bg-white hover:bg-[#e8f0eb] border border-[#d6e3db] text-[#183b2d] cursor-pointer disabled:opacity-40 shrink-0 flex items-center justify-center transition-colors"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="5" width="18" height="14" rx="2" />
                <circle cx="8.5" cy="10.5" r="1.5" />
                <path d="M21 15l-4.5-4.5L9 18" />
              </svg>
            </button>
            <textarea
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items || [])
                const imgItem = items.find((it) => it.type.startsWith('image/'))
                if (imgItem) {
                  const file = imgItem.getAsFile()
                  if (file) {
                    e.preventDefault()
                    void handleAttachImageFile(file)
                  }
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  callChatApi(input)
                }
              }}
              placeholder={pendingImage ? 'Optional note (e.g. "swap risky legs") or press Send…' : 'Ask for picks, Any Team 2UP, or paste/upload a slip screenshot…'}
              className="flex-1 bg-transparent py-1.5 text-xs sm:text-sm text-[#0f1914] placeholder:text-[#7c8b83] focus:outline-none resize-none max-h-28 leading-snug"
            />
            <button
              type="submit"
              aria-label="Send"
              title="Send"
              disabled={isSending || (!input.trim() && !pendingImage)}
              className="w-9 h-9 rounded-xl bg-[#123326] hover:bg-[#1a4735] text-[#dfff46] cursor-pointer disabled:opacity-40 shrink-0 flex items-center justify-center shadow-2xs transition-all active:scale-95"
            >
              <UiIcon name="send" size={15} />
            </button>
          </div>
        </form>
      </div>

      {inspectingTarget && (
        <MatchIntelligenceModal
          matchPick={inspectingTarget.pick}
          allEventPicks={[inspectingTarget.pick]}
          initialTab="booming"
          onSelectOutcome={(newPick) => {
            handleSwapPick(inspectingTarget.msgId, inspectingTarget.pick.id, newPick)
            setInspectingTarget(null)
          }}
          onClose={() => setInspectingTarget(null)}
        />
      )}
    </div>
  )
}
