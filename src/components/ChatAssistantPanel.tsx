import { useState, useRef, useEffect } from 'react'
import type { DailySurePick } from '../data/sportybetCompetitions'
import type { Slip, SlipLeg } from '../types'
import { MatchIntelligenceModal } from './MatchIntelligenceModal'

interface ChatPick extends DailySurePick {
  isRisky?: boolean
  riskNote?: string | null
}

interface ChatSlip {
  title: string
  combinedOdds: number
  survivalProb: number
  picks: ChatPick[]
  bookingCode?: string | null
  bookingError?: string | null
  isBooking?: boolean
}

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  mode?: 'build_ticket' | 'parse_slip' | 'qa'
  slip?: ChatSlip | null
}

interface Props {
  onSendToAudit?: (slip: Slip) => void
}

const STARTER_PROMPTS = [
  {
    label: '🔥 100 Odds Over 1.5 Today',
    text: 'Odds Factory pls give me sure booming 100 odds over 1.5 games for the day',
  },
  {
    label: '🛡️ 10x Safe Double Chance & 1UP',
    text: 'Give me 10 odds safe Double Chance and 1UP games across football & basketball today',
  },
  {
    label: '🎯 5 Games 1X2 & Corners',
    text: 'Give me 5 sure games with 1X2 and Corners today',
  },
  {
    label: '📋 Check Games & Get Code',
    text: 'Arsenal vs Chelsea Over 1.5, Barcelona vs Atletico Madrid 1X, Lakers vs Celtics Lakers Win — check risk and give me SportyBet code',
  },
]

export function ChatAssistantPanel({ onSendToAudit }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text:
        'Tell me what ticket you want in plain English (e.g. "Give me 100 odds Over 1.5 games today") OR paste your own list of matches & markets to check stats, flag risky legs, and generate your SportyBet booking code.',
    },
  ])
  const [input, setInput] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [inspectingTarget, setInspectingTarget] = useState<{ msgId: string; pick: ChatPick } | null>(null)
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, isSending])

  const latestSlipPicks = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].slip?.picks?.length) return messages[i].slip!.picks
    }
    return []
  })()

  const callChatApi = async (textToSend: string) => {
    const trimmed = textToSend.trim()
    if (!trimmed || isSending) return

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: trimmed,
    }
    setMessages((prev) => [...prev, userMsg])
    setInput('')
    setIsSending(true)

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
            message: trimmed,
            history: messages.slice(-6).map((m) => ({ role: m.role, text: m.text })),
            currentPicks: latestSlipPicks,
          }),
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
        'Could not reach the Odds Factory chat service right now. Please try again in a moment.',
      slip: data?.slip || null,
    }
    setMessages((prev) => [...prev, botMsg])
    setIsSending(false)
  }

  const handleRemovePick = (msgId: string, pickId: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || !m.slip) return m
        const nextPicks = m.slip.picks.filter((p) => p.id !== pickId)
        const combinedOdds = Number(nextPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
        const survivalProb = Number(
          (nextPicks.reduce((a, p) => a * (p.probability || 0.65), 1) * 100).toFixed(1)
        )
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
                isRisky: (newPick.probability || 0.65) < 0.55 || newPick.odds >= 2.15,
              }
            : p
        )
        const combinedOdds = Number(nextPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
        const survivalProb = Number(
          (nextPicks.reduce((a, p) => a * (p.probability || 0.65), 1) * 100).toFixed(1)
        )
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
    }))

    const endpoints = import.meta.env.PROD
      ? ['/api/book']
      : ['/api/local/book', '/api/book']

    let code: string | null = null
    let errMsg: string | null = null

    for (const ep of endpoints) {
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
                bookingError: code ? null : errMsg || 'SportyBet rejected one or more selections (a match may have kicked off).',
              },
            }
          : m
      )
    )
  }

  const handleOpenInAudit = (slip: ChatSlip) => {
    if (!onSendToAudit || !slip.picks.length) return
    const legs: SlipLeg[] = slip.picks.map((p) => ({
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
      id: `chat-slip-${Date.now()}`,
      name: slip.title,
      mode: 'single_acca',
      legs,
      combinedOdds: slip.combinedOdds,
      survivalProbability: slip.survivalProb,
      stakePercent: 2,
      createdAt: new Date().toISOString(),
    })
  }

  const handleCopySlipText = (msgId: string, slip: ChatSlip) => {
    const lines = [
      `ODDS FACTORY CHAT SLIP`,
      `Total Odds: ${slip.combinedOdds.toFixed(2)}x • Win Chance: ${slip.survivalProb}%`,
      slip.bookingCode ? `SportyBet Code: ${slip.bookingCode}` : '',
      '',
      ...slip.picks.map(
        (p, i) =>
          `${i + 1}. ${p.matchLabel} (${p.league})\n   Pick: ${p.market} @${p.odds.toFixed(2)} (${Math.round((p.probability || 0.65) * 100)}% chance)\n   Why: ${p.modelRationale || ''}`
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
    <div className="max-w-4xl mx-auto space-y-4 pb-20 font-sans animate-in fade-in duration-200">
      {/* Header Banner */}
      <section className="rounded-[18px] bg-[#183b2d] text-white p-5 sm:p-6 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#dfff46] flex items-center gap-1.5">
            <i className="fa-solid fa-comments" />
            <span>Odds Factory Chat Analyst</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight m-0">
            Ask for custom slips or paste games for a SportyBet code
          </h2>
          <p className="text-xs text-[#c7d8cc] m-0">
            Powered by live Football &amp; Basketball stats + calibrated probability checks + risk warnings.
          </p>
        </div>
      </section>

      {/* Quick Prompts */}
      <div className="flex items-center gap-2 flex-wrap">
        {STARTER_PROMPTS.map((sp) => (
          <button
            key={sp.label}
            type="button"
            disabled={isSending}
            onClick={() => callChatApi(sp.text)}
            className="px-3 py-1.5 rounded-full bg-white hover:bg-[#eef5f0] border border-[#dce4de] text-[#183b2d] text-xs font-bold transition-colors cursor-pointer shadow-2xs disabled:opacity-50"
          >
            {sp.label}
          </button>
        ))}
      </div>

      {/* Chat Thread */}
      <div className="bg-white border border-[#e3e9e5] rounded-[18px] p-4 sm:p-5 space-y-4 min-h-[380px] max-h-[65vh] overflow-y-auto shadow-xs">
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'} space-y-2`}
          >
            <div
              className={`max-w-[92%] sm:max-w-[85%] rounded-2xl px-4 py-3 text-xs sm:text-sm leading-relaxed ${
                msg.role === 'user'
                  ? 'bg-[#183b2d] text-white font-medium rounded-br-xs'
                  : 'bg-[#f4f8f5] border border-[#dce7df] text-[#16201c] rounded-bl-xs'
              }`}
            >
              {msg.text}
            </div>

            {msg.slip && msg.slip.picks.length > 0 && (
              <div className="w-full rounded-2xl border border-[#cde0d4] bg-[#fbfdfb] p-4 space-y-3 shadow-xs">
                {/* Slip Header */}
                <div className="flex items-center justify-between flex-wrap gap-2 border-b border-[#e3e9e5] pb-2.5">
                  <div>
                    <div className="font-extrabold text-sm text-[#16201c]">{msg.slip.title}</div>
                    <div className="text-[11px] font-mono text-[#4f6458]">
                      Total Odds: <strong className="text-[#183b2d]">@{msg.slip.combinedOdds.toFixed(2)}x</strong>
                      {' · '}Est. Hit Chance: <strong className="text-[#183b2d]">{msg.slip.survivalProb}%</strong>
                      {' · '}{msg.slip.picks.length} legs
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleBookSlip(msg.id, msg.slip!.picks)}
                      disabled={msg.slip.isBooking}
                      className="px-3 py-1.5 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-xs cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <i className={`fa-solid ${msg.slip.isBooking ? 'fa-circle-notch fa-spin' : 'fa-ticket'}`} />
                      <span>{msg.slip.isBooking ? 'Booking…' : 'Get SportyBet Code'}</span>
                    </button>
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
                      <span className="text-[#b4d4bd] mr-2">SportyBet Booking Code:</span>
                      <strong className="font-mono text-base tracking-[0.18em] text-[#dfff46]">
                        {msg.slip.bookingCode}
                      </strong>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigator.clipboard.writeText(msg.slip!.bookingCode!)}
                      className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-bold cursor-pointer"
                    >
                      Copy Code
                    </button>
                  </div>
                )}

                {msg.slip.bookingError && (
                  <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium">
                    {msg.slip.bookingError}
                  </div>
                )}

                {/* Individual Legs */}
                <div className="space-y-2">
                  {msg.slip.picks.map((pick, idx) => {
                    const probPct = Math.round((pick.probability || 0.65) * 100)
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
                                probPct >= 68
                                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  : probPct >= 55
                                  ? 'bg-blue-50 text-blue-800 border-blue-200'
                                  : 'bg-rose-100 text-rose-800 border-rose-300'
                              }`}
                            >
                              {probPct}% Win Chance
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
        ))}

        {isSending && (
          <div className="flex items-center gap-2 text-xs font-mono text-[#183b2d] bg-[#f4f8f5] border border-[#dce7df] rounded-2xl px-4 py-3 w-fit">
            <i className="fa-solid fa-circle-notch fa-spin" />
            <span>Scanning SportyBet markets, verifying stats &amp; analyzing risk…</span>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* Input Form */}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          callChatApi(input)
        }}
        className="flex items-end gap-2 bg-white border border-[#dce4de] rounded-2xl p-2 shadow-xs"
      >
        <textarea
          rows={2}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              callChatApi(input)
            }
          }}
          placeholder='Ask e.g. "Give me sure 50 odds Over 1.5 games today" OR paste games: "Arsenal vs Chelsea Over 1.5, Lakers Win — give me SportyBet code"'
          className="flex-1 bg-transparent px-3 py-2 text-xs sm:text-sm text-[#16201c] placeholder:text-zinc-400 focus:outline-none resize-none"
        />
        <button
          type="submit"
          disabled={isSending || !input.trim()}
          className="px-5 py-3 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-xs sm:text-sm cursor-pointer disabled:opacity-50 shrink-0 flex items-center gap-1.5"
        >
          <i className="fa-solid fa-paper-plane" />
          <span>Send</span>
        </button>
      </form>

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
