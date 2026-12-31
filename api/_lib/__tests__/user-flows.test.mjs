import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import ts from 'typescript'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.endsWith('.ts') &&
      !/\.[a-z]+$/i.test(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const source = fs.readFileSync(new URL(url), 'utf8')
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: url,
      })
      return { format: 'module', source: outputText, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { routeLeoMessage } = await import('../whatsapp-cloud.js')
const { handleIncomingWhatsAppText } = await import('../../../apps/wa-gateway/src/leo-menu.js')
const { default: telegramWebhook } = await import('../../telegram/webhook.js')
const { formatSlipWinChanceLabel, computeSlipWinChancePct, formatPickProbabilityLabel } = await import(
  '../../../src/utils/probabilityLabels.ts'
)
const { deduplicateSlips, formatSlipDate } = await import('../../../src/utils/slipHistory.ts')

function makeMockEvent(id, home, away) {
  return {
    eventId: id,
    homeTeamName: home,
    awayTeamName: away,
    estimateStartTime: Date.now() + 3 * 60 * 60 * 1000,
    sport: {
      id: 'sr:sport:1',
      category: {
        name: 'England',
        tournament: { name: 'Premier League' },
      },
    },
    markets: [
      {
        id: '1',
        desc: '1X2',
        specifier: '',
        outcomes: [
          { id: '1', desc: 'Home', odds: '1.55', isActive: 1 },
          { id: '2', desc: 'Draw', odds: '4.10', isActive: 1 },
          { id: '3', desc: 'Away', odds: '5.80', isActive: 1 },
        ],
      },
      {
        id: '10',
        desc: 'Double Chance',
        specifier: '',
        outcomes: [
          { id: '9', desc: '1X', odds: '1.18', isActive: 1 },
          { id: '10', desc: '12', odds: '1.22', isActive: 1 },
          { id: '11', desc: 'X2', odds: '2.25', isActive: 1 },
        ],
      },
      {
        id: '18',
        desc: 'Over/Under',
        specifier: 'total=1.5',
        outcomes: [
          { id: '12', desc: 'Over 1.5', odds: '1.25', isActive: 1 },
          { id: '13', desc: 'Under 1.5', odds: '3.60', isActive: 1 },
        ],
      },
    ],
  }
}

test('WhatsApp Cloud: menu, code checking with SportyBet bizCode 10000, invalid code escalation, and rollover', async () => {
  const originalFetch = global.fetch
  const ev1 = makeMockEvent('sr:match:wc1', 'Arsenal', 'Chelsea')
  const ev2 = makeMockEvent('sr:match:wc2', 'Liverpool', 'Everton')

  global.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/share/GOOD99')) {
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          data: {
            outcomes: [ev1],
            ticket: {
              selections: [{ eventId: ev1.eventId, marketId: '18', outcomeId: '12', specifier: 'total=1.5' }],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (u.includes('/share/BAD000') || u.includes('/share/BAD001')) {
      return new Response(
        JSON.stringify({ bizCode: 19001, message: 'Code expired', data: {} }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (u.includes('pcUpcomingEvents')) {
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          data: { tournaments: [{ name: 'Premier League', events: [ev1, ev2] }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (u.includes('/orders/share') && String(init.method || 'GET').toUpperCase() === 'POST') {
      return new Response(
        JSON.stringify({ bizCode: 10000, data: { shareCode: 'WCBK01', shareURL: 'https://www.sportybet.com/ng/?shareCode=WCBK01' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ events: [], items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    const waId = `wa-flow-${Date.now()}`
    const menu = await routeLeoMessage(waId, 'hi', 'Alex')
    assert.match(menu, /1\. Today's Picks/i)
    assert.match(menu, /3\. Daily Rollover/i)
    assert.match(menu, /4\. Check or Edit a Code/i)
    assert.match(menu, /5\. Open the Web App/i)

    // Code checking with real SportyBet bizCode:10000 shape (no `success: true`)
    const step4 = await routeLeoMessage(waId, '4')
    assert.match(step4, /Check or Edit a Code/i)
    const auditReply = await routeLeoMessage(waId, 'GOOD99')
    assert.match(auditReply, /AUDIT REPORT · GOOD99/i)
    assert.match(auditReply, /Arsenal vs Chelsea/i)
    assert.doesNotMatch(auditReply, /Could not load SportyBet code/i)

    // 2 consecutive invalid codes escalate to smoother-experience web link
    await routeLeoMessage(waId, '4')
    const fail1 = await routeLeoMessage(waId, 'BAD000')
    assert.match(fail1, /Could not load SportyBet code/i)
    await routeLeoMessage(waId, '4')
    const fail2 = await routeLeoMessage(waId, 'BAD001')
    assert.match(fail2, /smoother/i)
    assert.match(fail2, /\/audit/i)

    // Rollover flow builds + auto-books + includes /rollover link
    const step3 = await routeLeoMessage(waId, '3')
    assert.match(step3, /Daily Rollover/i)
    const rollReply = await routeLeoMessage(waId, '2')
    assert.match(rollReply, /DAILY ROLLOVER/i)
    assert.match(rollReply, /WCBK01/i)
    assert.match(rollReply, /\/rollover/i)
  } finally {
    global.fetch = originalFetch
  }
})

test('Booking failure recovery works consistently on WhatsApp Cloud, WhatsApp Gateway, and Telegram without dropping legs silently', async () => {
  const originalFetch = global.fetch
  const originalTgToken = process.env.TELEGRAM_BOT_TOKEN
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-flow'

  const ev1 = makeMockEvent('sr:match:bf1', 'Arsenal', 'Chelsea')
  const ev2 = makeMockEvent('sr:match:bf2', 'Liverpool', 'Everton')
  const ev3 = makeMockEvent('sr:match:bf3', 'Man City', 'Newcastle')
  const sentTelegram = []

  global.fetch = async (url, init = {}) => {
    const u = String(url)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}

    if (u.includes('api.telegram.org')) {
      if (u.includes('/sendMessage')) {
        sentTelegram.push(body)
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentTelegram.length + 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    if (u.includes('/api/today-sure-picks')) {
      return new Response(
        JSON.stringify({
          success: true,
          picks: [
            {
              id: 'p1',
              eventId: ev1.eventId,
              matchLabel: 'Arsenal vs Chelsea',
              league: 'Premier League',
              kickoff: 'Today 18:00',
              market: 'Over/Under: Over 1.5',
              marketId: '18',
              outcomeId: '12',
              specifier: 'total=1.5',
              odds: 1.4,
              probability: 0.78,
            },
            {
              id: 'p2',
              eventId: ev2.eventId,
              matchLabel: 'Liverpool vs Everton',
              league: 'Premier League',
              kickoff: 'Today 20:00',
              market: 'Over/Under: Over 1.5',
              marketId: '18',
              outcomeId: '12',
              specifier: 'total=1.5',
              odds: 1.45,
              probability: 0.76,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    if (u.includes('/api/book') || (u.includes('/orders/share') && String(init.method || 'GET').toUpperCase() === 'POST')) {
      const sels = body.selections || []
      const hasFailedLeg = sels.some((s) => s.eventId === ev2.eventId)
      if (hasFailedLeg) {
        if (u.includes('/api/book')) {
          return new Response(
            JSON.stringify({
              success: false,
              error: 'Leg #2 closed',
              failedLegIndices: [sels.findIndex((s) => s.eventId === ev2.eventId)],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({ bizCode: 19002, message: 'Selection suspended' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          shareCode: 'RECV99',
          shareURL: 'https://www.sportybet.com/ng/?shareCode=RECV99',
          data: { shareCode: 'RECV99', shareURL: 'https://www.sportybet.com/ng/?shareCode=RECV99' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    if (u.includes('pcUpcomingEvents')) {
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          data: { tournaments: [{ name: 'Premier League', events: [ev1, ev2, ev3] }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    return new Response(JSON.stringify({ events: [], items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    // 1. WhatsApp Gateway: Option 1 -> B (fails on leg 2) -> R removes failed leg & rebooks
    const jid = `wa-gw-bf-${Date.now()}@s.whatsapp.net`
    const gwPicks = await handleIncomingWhatsAppText(jid, '1', 'Alex')
    assert.match(gwPicks, /TODAY'S TOP PICKS/i)
    const gwFail = await handleIncomingWhatsAppText(jid, 'B', 'Alex')
    assert.match(gwFail, /Booking failed on:/i)
    assert.match(gwFail, /Liverpool vs Everton/i)
    assert.match(gwFail, /No leg was dropped automatically/i)
    const gwRecovered = await handleIncomingWhatsAppText(jid, 'R', 'Alex')
    assert.match(gwRecovered, /RECV99/i)
    assert.match(gwRecovered, /Arsenal vs Chelsea/i)

    // 2. Telegram: /rollover 2 -> booking fails on leg 2 -> shows brec:remove & brec:replace buttons -> brec:replace passes currentPicks & succeeds
    const callTg = async (update) => {
      let status = 200
      let payload = null
      const res = {
        status(code) { status = code; return this },
        json(d) { payload = d; return this },
        setHeader() {},
      }
      await telegramWebhook({ method: 'POST', headers: {}, query: {}, body: update }, res)
      return { status, payload }
    }

    const chatId = 99004411
    await callTg({
      message: { chat: { id: chatId }, from: { first_name: 'Alex' }, text: '/rollover 2' },
    })
    const rollMsg = sentTelegram.at(-1)
    assert.ok(rollMsg, 'Telegram should send rollover message')
    assert.match(rollMsg.text, /Booking failed on:/i)
    assert.match(rollMsg.text, /Liverpool vs Everton/i)
    const callbacks = (rollMsg.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data)
    assert.ok(callbacks.includes('brec:remove'), 'Telegram rollover failure should include brec:remove')
    assert.ok(callbacks.includes('brec:replace'), 'Telegram rollover failure should include brec:replace')

    // Click brec:replace -> swaps failed leg with ev3 (Man City vs Newcastle) using currentPicks and books RECV99!
    await callTg({
      callback_query: { id: 'cq-1', from: { first_name: 'Alex' }, message: { chat: { id: chatId } }, data: 'brec:replace' },
    })
    const replaceMsg = sentTelegram.at(-1)
    assert.match(replaceMsg.text, /RECV99/i)
    assert.doesNotMatch(replaceMsg.text, /don't have a slip to edit/i)
  } finally {
    global.fetch = originalFetch
    if (originalTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN
    else process.env.TELEGRAM_BOT_TOKEN = originalTgToken
  }
})

test('History and Web Chat probability helpers never invent 70%/65% defaults or print NaN%', () => {
  const unratedLegs = [
    { market: 'Corners Over 9.5', marketFamily: 'corners', probability: null },
    { market: '1X2: Home', marketFamily: 'match_result', probability: 0.72 },
  ]
  assert.equal(computeSlipWinChancePct(unratedLegs), null)
  assert.equal(formatSlipWinChanceLabel(null), 'not rated')
  assert.equal(formatSlipWinChanceLabel(unratedLegs), 'not rated')
  assert.equal(formatPickProbabilityLabel({ market: 'Corners Over 9.5', marketFamily: 'corners', probability: null }), 'market-based')
  assert.equal(formatPickProbabilityLabel({ market: '1X2: Home', marketFamily: 'match_result', probability: null }), 'not rated')

  // Verify SavedSlipsPanel and ChatAssistantPanel contain zero fake 70/0.65 defaults
  const savedPanel = fs.readFileSync(path.join(repoRoot, 'src/components/SavedSlipsPanel.tsx'), 'utf8')
  const chatPanel = fs.readFileSync(path.join(repoRoot, 'src/components/ChatAssistantPanel.tsx'), 'utf8')
  assert.doesNotMatch(savedPanel, /survivalProbability\s*\|\|\s*70/)
  assert.doesNotMatch(chatPanel, /probability\s*\|\|\s*0\.65/)

  // History dedup & date formatting sanity
  assert.notEqual(formatSlipDate({ seconds: 1735689600 }), 'Invalid Date')
  assert.notEqual(formatSlipDate('not-a-date'), 'Invalid Date')
  const deduped = deduplicateSlips([
    { id: '1', name: 'Slip A', combinedOdds: 2.5, legs: [{ matchLabel: 'A vs B', market: 'Over 1.5' }], createdAt: '2026-12-30T10:00:00Z' },
    { id: '2', name: 'Slip A', combinedOdds: 2.5, legs: [{ matchLabel: 'A vs B', market: 'Over 1.5' }], createdAt: '2026-12-30T10:00:30Z' },
  ])
  assert.equal(deduped.length, 1)
})
