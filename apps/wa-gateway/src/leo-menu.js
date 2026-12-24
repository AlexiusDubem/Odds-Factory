/**
 * Odds Factory — UBA LEO-Style Numbered WhatsApp Menu & Conversational Router
 *
 * Supports:
 * - Greeting ("Hi", "Hello", "Menu", "0") -> crisp numbered menu
 * - Numbered choices ("1".."6", "0")
 * - Stateful follow-ups (e.g. pressing "5" then sending code, "B" to book, "N" for next)
 * - Direct shortcuts (pasting a SportyBet code or natural language anytime)
 */

import {
  askVercelAnalyst,
  auditSlipLegs,
  bookSelections,
  fetchTodayPicks,
  loadBookingCode,
} from './vercel-client.js'

const SESSION_TTL_MS = 20 * 60 * 1000
const userSessions = new Map()

function getSession(jid) {
  const now = Date.now()
  const existing = userSessions.get(jid)
  if (existing && now - existing.updatedAt < SESSION_TTL_MS) {
    return existing
  }
  const fresh = { step: 'idle', lastPicks: [], lastCommand: null, updatedAt: now }
  userSessions.set(jid, fresh)
  return fresh
}

function setSession(jid, patch) {
  const cur = getSession(jid)
  const next = { ...cur, ...patch, updatedAt: Date.now() }
  userSessions.set(jid, next)
  return next
}

export function buildMainMenu(pushName = '') {
  const hello = pushName ? `Hi *${pushName}*, welcome to *Odds Factory* 👋` : 'Welcome to *Odds Factory* 👋'
  return [
    hello,
    '_6 Core Markets: 1X2 · Over/Unders · Corners · 1UP/2UP · DC · 1H 1X2_',
    '',
    'Reply with a number:',
    '*1.* 🎯 Today\'s Top Picks',
    '*2.* 🛡️ Safe Banker (2 Odds)',
    '*3.* 📈 Daily Rollover (2 Odds)',
    '*4.* ⚡ Quick Acca (5 Odds)',
    '*5.* 🔍 Audit a SportyBet Code',
    '*6.* 🤖 Custom Slip / AI Analyst',
    '*0.* 📋 Main Menu',
    '',
    '_Or paste any SportyBet code (e.g. X60VQ9) directly._',
  ].join('\n')
}

function formatAnalystSlipResponse(data, heading, showNextHint = true) {
  if (!data?.success) {
    return `⚠️ ${data?.error || 'Could not generate a slip right now. Reply *0* for Menu.'}`
  }

  const slip = data.slip
  if (!slip || !Array.isArray(slip.picks) || slip.picks.length === 0) {
    return `${data.reply || 'No qualifying matches found right now.'}\n\nReply *0* for Menu.`
  }

  const lines = [
    `*${heading}*`,
    `Odds: *@${Number(slip.combinedOdds || 1).toFixed(2)}x* · Est. Hit: *${slip.survivalProbability || 65}%*`,
    '━━━━━━━━━━━━━━━',
  ]

  slip.picks.forEach((p, idx) => {
    const pct = Math.round((p.probability || 0.65) * 100)
    lines.push(
      `*${idx + 1}. ${p.matchLabel}*`,
      `   ▸ ${p.market} *@${Number(p.odds).toFixed(2)}* (${pct}%)`
    )
  })

  if (slip.bookingCode) {
    const openUrl = `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(slip.bookingCode)}`
    lines.push(
      '',
      `🎟️ *SportyBet Code:* \`${slip.bookingCode}\``,
      `🔗 Open: ${openUrl}`
    )
  } else if (slip.bookingError) {
    lines.push('', `⚠️ Booking note: ${slip.bookingError}`)
  }

  if (showNextHint) {
    lines.push('', '_Reply *N* for a fresh slip, or *0* for Menu._')
  } else {
    lines.push('', '_Reply *0* for Menu._')
  }

  return lines.join('\n')
}

async function handleTodayPicks(jid) {
  const data = await fetchTodayPicks('today')
  const picks = data?.picks || []
  if (!data?.success || picks.length === 0) {
    return '⚠️ No qualifying matches found right now. Reply *0* for Menu.'
  }

  const seen = new Set()
  const top = []
  for (const p of picks) {
    if (seen.has(p.eventId)) continue
    seen.add(p.eventId)
    top.push(p)
    if (top.length >= 6) break
  }

  setSession(jid, { step: 'viewed_picks', lastPicks: top, lastCommand: '1' })

  const lines = [
    `*🎯 TODAY'S TOP PICKS* (${picks.length} lines)`,
    '━━━━━━━━━━━━━━━',
  ]

  top.forEach((p, idx) => {
    const pct = Math.round((p.probability || 0.65) * 100)
    lines.push(
      `*${idx + 1}. ${p.matchLabel}*`,
      `   ▸ *${p.market}* @*${Number(p.odds).toFixed(2)}* · ${pct}%`,
      `   _${p.league} · ${p.kickoff || 'Today'}_`
    )
  })

  lines.push(
    '',
    'Reply *B* to book these on SportyBet, or *0* for Menu.'
  )
  return lines.join('\n')
}

async function handleBookCachedPicks(jid) {
  const session = getSession(jid)
  if (!session.lastPicks || session.lastPicks.length === 0) {
    return 'No picks cached yet. Reply *1* for Today\'s Picks or *0* for Menu.'
  }

  const selections = session.lastPicks
    .map((p) => ({
      eventId: String(p.eventId || '').trim(),
      marketId: String(p.marketId || '').trim(),
      outcomeId: String(p.outcomeId || '').trim(),
      ...(p.specifier ? { specifier: String(p.specifier) } : {}),
    }))
    .filter((s) => s.eventId && s.marketId && s.outcomeId)

  const booked = await bookSelections(selections)
  if (!booked?.shareCode) {
    return `⚠️ Could not book: ${booked?.error || 'SportyBet rejected selections.'}\n\nReply *0* for Menu.`
  }

  const openUrl = booked.shareURL || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booked.shareCode)}`
  return [
    `🎟️ *SportyBet Code:* \`${booked.shareCode}\``,
    `🔗 Open: ${openUrl}`,
    '',
    '_Reply *0* for Menu._',
  ].join('\n')
}

async function handleAuditCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase()
  const loaded = await loadBookingCode(code)
  const data = loaded?.data || loaded
  const outcomes = Array.isArray(data?.outcomes) ? data.outcomes : []
  const selections = Array.isArray(data?.ticket?.selections)
    ? data.ticket.selections
    : Array.isArray(data?.selections)
      ? data.selections
      : []

  if (!loaded?.success || (outcomes.length === 0 && selections.length === 0)) {
    return `⚠️ Could not load SportyBet code *${code}* (it may be expired or invalid).\n\nReply *0* for Menu.`
  }

  const byEvent = new Map()
  for (const o of outcomes) {
    if (o?.eventId) byEvent.set(String(o.eventId), o)
  }

  const legs = []
  const items = selections.length > 0 ? selections : outcomes
  for (let i = 0; i < items.length; i++) {
    const sel = items[i] || {}
    const eventId = String(sel.eventId || sel.matchId || '')
    const ev = byEvent.get(eventId) || sel
    const homeTeam = ev.homeTeamName || ev.homeTeam || sel.homeTeamName || sel.homeTeam || ''
    const awayTeam = ev.awayTeamName || ev.awayTeam || sel.awayTeamName || sel.awayTeam || ''
    if (!homeTeam || !awayTeam) continue

    const targetMktId = String(sel.marketId ?? '')
    const targetOutId = String(sel.outcomeId ?? '')
    const targetSpec = String(sel.specifier ?? '')
    const markets = Array.isArray(ev.markets) ? ev.markets : []
    const matchedMkt =
      markets.find((m) => String(m.id ?? '') === targetMktId && (!targetSpec || String(m.specifier ?? '') === targetSpec)) ||
      markets.find((m) => String(m.id ?? '') === targetMktId) ||
      markets[0]
    const matchedOut = matchedMkt?.outcomes?.find((o) => String(o.id ?? '') === targetOutId) || matchedMkt?.outcomes?.[0]

    const mDesc = matchedMkt?.desc || sel.marketName || 'Market'
    const oDesc = matchedOut?.desc || sel.outcomeName || ''
    const odds = parseFloat(matchedOut?.odds ?? sel.odds ?? '1.5') || 1.5

    legs.push({
      id: `wa-leg-${i}-${eventId}`,
      eventId,
      matchLabel: `${homeTeam} vs ${awayTeam}`,
      homeTeam,
      awayTeam,
      league: ev.sport?.category?.tournament?.name || sel.league || 'Football',
      market: oDesc ? `${mDesc}: ${oDesc}` : mDesc,
      marketId: targetMktId || String(matchedMkt?.id || '1'),
      outcomeId: targetOutId || String(matchedOut?.id || '1'),
      specifier: targetSpec || String(matchedMkt?.specifier || ''),
      odds,
      rawSelection: {
        eventId,
        marketId: targetMktId || String(matchedMkt?.id || '1'),
        outcomeId: targetOutId || String(matchedOut?.id || '1'),
        specifier: targetSpec || String(matchedMkt?.specifier || ''),
      },
    })
  }

  if (legs.length === 0) {
    return `⚠️ No football legs found in code *${code}*.\n\nReply *0* for Menu.`
  }

  const auditRes = await auditSlipLegs(legs)
  const evals = auditRes?.evals || []
  const lines = [
    `*🔍 AUDIT REPORT · ${code}* (${legs.length} legs)`,
    '━━━━━━━━━━━━━━━',
  ]

  let riskyCount = 0
  legs.forEach((leg, idx) => {
    const ev = evals.find((e) => e.legId === leg.id)
    const icon = ev?.status === 'RISKY' ? '⚠️' : ev?.status === 'VERIFIED' ? '✅' : 'ℹ️'
    if (ev?.status === 'RISKY') riskyCount++
    const probText = typeof ev?.trueProbability === 'number' ? ` · ${Math.round(ev.trueProbability * 100)}%` : ''
    lines.push(
      `${icon} *${idx + 1}. ${leg.matchLabel}*`,
      `   ▸ ${leg.market} *@${leg.odds.toFixed(2)}*${probText}`
    )
    if (ev?.closestSwap?.market) {
      lines.push(`   💡 Safer swap: *${ev.closestSwap.market}* (@${Number(ev.closestSwap.odds).toFixed(2)})`)
    }
  })

  lines.push(
    '',
    riskyCount > 0
      ? `⚠️ *${riskyCount} risky leg(s)* detected. Consider swapping above.`
      : '✅ All legs look solid against OFI stats.',
    '',
    '_Reply *0* for Menu._'
  )
  return lines.join('\n')
}

export async function handleIncomingWhatsAppText(jid, rawText, pushName = '') {
  const text = String(rawText || '').trim()
  if (!text) return null

  const lower = text.toLowerCase()
  const session = getSession(jid)

  // 0. Greetings / Menu reset
  if (/^(hi|hello|hey|menu|start|help|leo|0)$/i.test(lower)) {
    setSession(jid, { step: 'idle', lastCommand: '0' })
    return buildMainMenu(pushName)
  }

  // Extract SportyBet shareCode if pasted directly anywhere
  const urlCode = text.match(/shareCode=([A-Za-z0-9]{4,10})/i)?.[1]
  const bareCode = !text.includes(' ') && /^[A-Za-z0-9]{5,8}$/.test(text) && !/^\d+$/.test(text) ? text : null
  if (urlCode || bareCode) {
    setSession(jid, { step: 'idle' })
    return handleAuditCode(urlCode || bareCode)
  }

  // Handle stateful follow-ups first
  if (session.step === 'awaiting_audit_code') {
    setSession(jid, { step: 'idle' })
    return handleAuditCode(text)
  }

  if (session.step === 'awaiting_custom_prompt') {
    setSession(jid, { step: 'idle', lastCommand: '6' })
    const res = await askVercelAnalyst(text)
    return formatAnalystSlipResponse(res, '🤖 AI ANALYST SLIP', false)
  }

  // Book cached picks from Option 1
  if (/^(b|book)$/i.test(lower) && session.step === 'viewed_picks') {
    setSession(jid, { step: 'idle' })
    return handleBookCachedPicks(jid)
  }

  // Next / Rotate slip from Options 2, 3, 4
  if (/^(n|next)$/i.test(lower) && ['2', '3', '4'].includes(session.lastCommand)) {
    const cmd = session.lastCommand
    if (cmd === '2') {
      const res = await askVercelAnalyst('Give me 2 odds safe today')
      return formatAnalystSlipResponse(res, '🛡️ SAFE BANKER (2 ODDS)')
    }
    if (cmd === '3') {
      const res = await askVercelAnalyst('Give me 2 odds safe rollover today')
      return formatAnalystSlipResponse(res, '📈 DAILY ROLLOVER (2 ODDS)')
    }
    if (cmd === '4') {
      const res = await askVercelAnalyst('Give me 5 odds today')
      return formatAnalystSlipResponse(res, '⚡ QUICK ACCA (5 ODDS)')
    }
  }

  // Numbered UBA LEO Menu Options
  if (text === '1') {
    return handleTodayPicks(jid)
  }
  if (text === '2') {
    setSession(jid, { step: 'idle', lastCommand: '2' })
    const res = await askVercelAnalyst('Give me 2 odds safe today')
    return formatAnalystSlipResponse(res, '🛡️ SAFE BANKER (2 ODDS)')
  }
  if (text === '3') {
    setSession(jid, { step: 'idle', lastCommand: '3' })
    const res = await askVercelAnalyst('Give me 2 odds safe rollover today')
    return formatAnalystSlipResponse(res, '📈 DAILY ROLLOVER (2 ODDS)')
  }
  if (text === '4') {
    setSession(jid, { step: 'idle', lastCommand: '4' })
    const res = await askVercelAnalyst('Give me 5 odds today')
    return formatAnalystSlipResponse(res, '⚡ QUICK ACCA (5 ODDS)')
  }
  if (text === '5') {
    setSession(jid, { step: 'awaiting_audit_code', lastCommand: '5' })
    return '🔍 *Audit a SportyBet Code*\n\nReply with your booking code (e.g. *X60VQ9*) or share link.\n\n_Reply *0* to cancel._'
  }
  if (text === '6') {
    setSession(jid, { step: 'awaiting_custom_prompt', lastCommand: '6' })
    return '🤖 *AI Analyst*\n\nTell me what you want (e.g. *"10 odds corners & 1X2"*, *"5 odds 1H 1X2"*) or paste matches to audit.\n\n_Reply *0* to cancel._'
  }

  // Fallback: direct natural-language request -> AI Analyst
  setSession(jid, { step: 'idle', lastCommand: '6' })
  const res = await askVercelAnalyst(text)
  return formatAnalystSlipResponse(res, '🤖 AI ANALYST SLIP', false)
}
