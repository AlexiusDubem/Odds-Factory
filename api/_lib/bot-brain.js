/**
 * Odds Factory — Shared Bot Brain (WhatsApp Gateway, WhatsApp Cloud, Telegram)
 *
 * Unifies the 3 messaging channels around one canonical implementation for:
 * 1. Multi-turn conversation memory (appendTurnHistory)
 * 2. Natural AI-first slip & chat formatting (NO rigid header/divider/menu-footer spam)
 * 3. Canonical SportyBet booking-selection mapping (preserving estimateStartTime & matchStatus)
 * 4. Canonical SportyBet share-code leg extraction (zero drift across channels)
 */

import {
  computeSlipMetrics,
  formatPickProbabilityLabel,
  formatSlipMetricsSummary,
  formatSlipWinChanceLabel,
} from './probability-labels.js'

export function escapeTelegramHtml(text = '') {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Appends a conversational turn to a channel session's history buffer,
 * keeping the most recent `maxTurns` messages so `/api/chat` has real memory.
 */
export function appendTurnHistory(existingHistory = [], role = 'user', text = '', maxTurns = 10) {
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 420)
  const base = Array.isArray(existingHistory)
    ? existingHistory.filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string')
    : []
  if (!cleanText) return base.slice(-maxTurns)
  const normalizedRole = role === 'assistant' ? 'assistant' : 'user'
  return [...base, { role: normalizedRole, text: cleanText }].slice(-maxTurns)
}

/**
 * Converts slip picks into SportyBet booking selection payloads while preserving
 * kickoff/status fields required by the pre-booking started/duplicate guard.
 */
export function buildBookingSelections(picks = []) {
  if (!Array.isArray(picks)) return []
  return picks
    .map((p) => {
      if (!p) return null
      const eventId = String(p.eventId || p.rawSelection?.eventId || '').trim()
      const marketId = String(p.marketId || p.rawSelection?.marketId || '').trim()
      const outcomeId = String(p.outcomeId || p.rawSelection?.outcomeId || '').trim()
      const specifier = p.specifier ?? p.rawSelection?.specifier
      const estimateStartTime = p.estimateStartTime ?? p.rawSelection?.estimateStartTime
      const matchStatus = p.matchStatus ?? p.status ?? p.rawSelection?.matchStatus
      if (!eventId || !marketId || !outcomeId) return null
      return {
        eventId,
        marketId,
        outcomeId,
        ...(specifier ? { specifier: String(specifier) } : {}),
        ...(estimateStartTime ? { estimateStartTime } : {}),
        ...(matchStatus ? { matchStatus } : {}),
      }
    })
    .filter(Boolean)
}

function isSimulatedFixtureName(text = '') {
  const l = String(text || '').toLowerCase()
  return l.includes('srl') || l.includes('simulated') || l.includes('virtual') || l.includes('electronic')
}

function detectSportFromSportyEvent(ev = {}, sel = {}) {
  const sportId = String(ev?.sport?.id || sel?.sportId || '').toLowerCase()
  const sportName = String(ev?.sport?.name || sel?.sport || '').toLowerCase()
  if (sportId.includes(':2') || sportName.includes('basketball')) return 'basketball'
  if (sportId.includes(':4') || sportName.includes('hockey')) return 'ice_hockey'
  return 'football'
}

/**
 * Canonical SportyBet share-code leg extractor shared by WA Gateway, WA Cloud, and Telegram.
 */
export function extractAuditedLegsFromShareData(shareJson = {}, idPrefix = 'leg') {
  const data = shareJson?.data || shareJson || {}
  const outcomes = Array.isArray(data.outcomes) ? data.outcomes : []
  const selections = Array.isArray(data.ticket?.selections)
    ? data.ticket.selections
    : Array.isArray(data.selections)
      ? data.selections
      : []

  const byEvent = new Map()
  for (const o of outcomes) {
    if (o?.eventId) byEvent.set(String(o.eventId), o)
  }

  const rawItems = selections.length > 0 ? selections : outcomes
  const legs = []

  for (let i = 0; i < rawItems.length; i++) {
    const sel = rawItems[i] || {}
    const eventId = String(sel.eventId || sel.matchId || '')
    const ev = byEvent.get(eventId) || sel

    const homeTeam = ev.homeTeamName || ev.homeTeam || sel.homeTeamName || sel.homeTeam || ''
    const awayTeam = ev.awayTeamName || ev.awayTeam || sel.awayTeamName || sel.awayTeam || ''
    if (!homeTeam || !awayTeam || isSimulatedFixtureName(homeTeam) || isSimulatedFixtureName(awayTeam)) continue

    const targetMktId = sel.marketId != null ? String(sel.marketId) : ''
    const targetOutId = sel.outcomeId != null ? String(sel.outcomeId) : ''
    const targetSpec = sel.specifier != null ? String(sel.specifier) : ''

    const markets = Array.isArray(ev.markets) ? ev.markets : []
    const matchedMkt =
      markets.find(
        (m) =>
          String(m.id ?? '') === targetMktId &&
          (!targetSpec || String(m.specifier ?? '') === targetSpec)
      ) ||
      markets.find((m) => String(m.id ?? '') === targetMktId) ||
      markets[0]

    const matchedOut =
      matchedMkt?.outcomes?.find((o) => String(o.id ?? '') === targetOutId) ||
      matchedMkt?.outcomes?.[0]

    const mDesc = matchedMkt?.desc || sel.marketName || 'Market'
    const oDesc = matchedOut?.desc || sel.outcomeName || ''
    const marketLabel = oDesc ? `${mDesc}: ${oDesc}` : mDesc
    const parsedOdds = parseFloat(matchedOut?.odds ?? sel.odds ?? '')
    const odds = Number.isFinite(parsedOdds) && parsedOdds > 1 ? parsedOdds : 1.5
    const sport = detectSportFromSportyEvent(ev, sel)
    const league =
      ev.sport?.category?.tournament?.name ||
      sel.league ||
      (sport === 'basketball' ? 'Basketball' : sport === 'ice_hockey' ? 'Ice Hockey' : 'Football')
    const estimateStartTime = ev.estimateStartTime ?? sel.estimateStartTime ?? null
    const matchStatus = ev.matchStatus ?? ev.status ?? sel.matchStatus ?? null

    legs.push({
      id: `${idPrefix}-${i}-${eventId}`,
      eventId,
      matchLabel: `${homeTeam} vs ${awayTeam}`,
      homeTeam,
      awayTeam,
      league,
      sport,
      market: marketLabel,
      marketId: targetMktId || String(matchedMkt?.id || '1'),
      outcomeId: targetOutId || String(matchedOut?.id || '1'),
      specifier: targetSpec || String(matchedMkt?.specifier || ''),
      odds,
      estimateStartTime,
      matchStatus,
      rawSelection: {
        eventId,
        marketId: targetMktId || String(matchedMkt?.id || '1'),
        outcomeId: targetOutId || String(matchedOut?.id || '1'),
        specifier: targetSpec || String(matchedMkt?.specifier || ''),
        ...(estimateStartTime ? { estimateStartTime } : {}),
        ...(matchStatus ? { matchStatus } : {}),
      },
    })
  }

  return legs
}

/**
 * Formats a conversational chat reply naturally (no forced "Reply 0 for Menu" footer spam).
 */
export function formatNaturalChatReply(replyText, { channel = 'whatsapp', extraLink = null } = {}) {
  const base = String(replyText || '').trim() || 'Tell me what sport, odds, or SportyBet code you want to look at.'
  const parts = [channel === 'telegram' ? escapeTelegramHtml(base) : base]
  if (extraLink?.url && extraLink?.label) {
    parts.push(
      channel === 'telegram'
        ? `${escapeTelegramHtml(extraLink.label)}: ${escapeTelegramHtml(extraLink.url)}`
        : `${extraLink.label}: ${extraLink.url}`
    )
  }
  return parts.join('\n\n')
}

/**
 * Formats an AI-built or edited slip naturally:
 * - Leads with the AI's own conversational `data.reply` instead of discarding it!
 * - Drops rigid `*🤖 AI ANALYST SLIP*` / `━━━━━━━━━` / `Reply *0* for Menu` boilerplate.
 * - Keeps exact verified numbers (Total Odds, All-Win Chance, Expected Return, single neg-EV warning)
 *   and preserves user-confirmed booking failure recovery (never silently drops legs).
 */
export function formatNaturalSlipMessage(
  data,
  {
    channel = 'whatsapp',
    heading = '',
    includeRationales = true,
    maxLegsShown = 25,
    extraLink = null,
    rolloverUrl = null,
  } = {}
) {
  const isTg = channel === 'telegram'
  const fmt = (s) => (isTg ? escapeTelegramHtml(s) : String(s || ''))
  const b = (s) => (isTg ? `<b>${fmt(s)}</b>` : `*${s}*`)
  const i = (s) => (isTg ? `<i>${fmt(s)}</i>` : `_${s}_`)
  const code = (s) => (isTg ? `<code>${fmt(s)}</code>` : `\`${s}\``)

  if (!data?.success) {
    return fmt(data?.error || 'Hit a snag building that slip — try again in a moment.')
  }

  const slip = data.slip
  if (!slip || !Array.isArray(slip.picks) || slip.picks.length === 0) {
    return formatNaturalChatReply(data.reply || 'No qualifying matches popped up for that filter right now.', {
      channel,
      extraLink,
    })
  }

  const metrics = slip.slipMetrics || computeSlipMetrics(slip.picks)
  const summary = formatSlipMetricsSummary(slip.picks)
  const totalOdds = Number(slip.combinedOdds || metrics.combinedOdds || 1).toFixed(2)
  const hitText =
    metrics.allWinChancePct !== null
      ? `${metrics.allWinChancePct}%`
      : formatSlipWinChanceLabel(slip.survivalProbability ?? slip.survivalProb ?? slip.picks)
  const expText =
    metrics.expectedReturnPerUnit !== null
      ? `${metrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit`
      : summary.expectedReturnLabel

  const lines = []

  // Lead with the AI's own natural conversational opener (never discard data.reply!)
  const aiLead = String(data.reply || '').trim()
  if (aiLead) {
    lines.push(fmt(aiLead))
  } else if (heading) {
    lines.push(b(heading))
  }

  lines.push(
    '',
    `${b(`${slip.picks.length} legs · @${totalOdds}x`)} · All-win chance: ${b(hitText)}${expText && expText !== 'not rated' ? ` · Avg. payback: ${b(expText)}` : ''}`
  )

  // Print the negative-EV warning ONCE (skip if already included in aiLead)
  const leadHasNegWarning = /negative expected return/i.test(aiLead)
  if (metrics.warning && !leadHasNegWarning) {
    lines.push(fmt(metrics.warning))
  }

  lines.push('')

  slip.picks.slice(0, maxLegsShown).forEach((p, idx) => {
    const probText = formatPickProbabilityLabel(p)
    const kickoffTag = p.kickoff && p.kickoff !== 'Upcoming' ? ` · ${p.kickoff}` : ''
    lines.push(
      `${b(`${idx + 1}. ${p.matchLabel}`)} — ${fmt(p.market)} ${b(`@${Number(p.odds).toFixed(2)}`)} (${fmt(probText)})${fmt(kickoffTag)}`
    )
    if (includeRationales && p.modelRationale) {
      lines.push(`   ${i(String(p.modelRationale).slice(0, 140))}`)
    }
  })

  if (slip.picks.length > maxLegsShown) {
    lines.push(i(`+ ${slip.picks.length - maxLegsShown} more legs included in the booking code.`))
  }

  if (slip.bookingCode) {
    const enc = encodeURIComponent(slip.bookingCode)
    const sportyUrl = `https://www.sportybet.com/ng/?shareCode=${enc}`
    const footballUrl = `https://www.football.com/ng/?shareCode=${enc}`
    lines.push(
      '',
      `Booking Code: ${code(slip.bookingCode)}`,
      isTg
        ? `<a href="${escapeTelegramHtml(sportyUrl)}">Open on SportyBet</a> · <a href="${escapeTelegramHtml(footballUrl)}">Open on Football.com</a>`
        : `SportyBet: ${sportyUrl}\nFootball.com: ${footballUrl}`
    )
  } else if (Array.isArray(slip.failedLegIndices) && slip.failedLegIndices.length > 0) {
    const failedLabels = slip.failedLegIndices
      .map((idx) => {
        const leg = slip.picks[idx]
        return leg ? `#${idx + 1} ${leg.matchLabel} (${leg.market} @${Number(leg.odds).toFixed(2)})` : `#${idx + 1}`
      })
      .join('; ')
    const remaining = slip.picks.filter((_, idx) => !slip.failedLegIndices.includes(idx))
    const newOdds = remaining.reduce((acc, p) => acc * Number(p.odds || 1), 1).toFixed(2)
    lines.push(
      '',
      `${b('Booking failed on:')} ${fmt(failedLabels)}`,
      remaining.length > 0
        ? `No leg was dropped automatically. Without those: ${b(`${remaining.length} games`)} at ${b(`@${newOdds}x`)}.`
        : 'No leg was dropped automatically.',
      isTg
        ? 'Tap Remove or Replace below, or tell me how you want to edit the slip.'
        : 'Reply *R* to remove the failed leg(s), *S* to replace them, or tell me what to change.'
    )
  } else if (slip.bookingError) {
    lines.push('', `Booking note: ${fmt(slip.bookingError)}`)
  } else if (!isTg) {
    lines.push('', i('Say "book it" (or C) for the SportyBet / Football.com code, or tell me any leg to swap or drop.'))
  }

  if (rolloverUrl) {
    lines.push('', `Track your daily rollover here: ${fmt(rolloverUrl)}`)
  } else if (extraLink?.url && extraLink?.label) {
    lines.push('', `${fmt(extraLink.label)}: ${fmt(extraLink.url)}`)
  }

  return lines.join('\n')
}
