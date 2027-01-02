/**
 * Vercel Serverless Function: POST /api/chat
 *
 * Interactive Odds Factory Conversational Assistant:
 * 1. "build_ticket": Natural-language accumulator commands (e.g. "100 odds over 1.5 games today")
 * 2. "parse_slip": Paste matches + markets -> resolve live SportyBet lines, audit risk & stats,
 *    flag risky legs (Suggest REMOVE), and enable instant SportyBet booking code generation!
 * 3. "qa": Grounded conversational Q&A & analysis on matches, odds, and risk.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import { callGemini, stripUserPii } from './_lib/gemini-client.js'
import { parseBetSlipScreenshot } from './_lib/screenshot-parser.js'
import picksHandler from './today-sure-picks.js'
import loadHandler from './load.js'
import evalLegsHandler from './eval-legs.js'
import bookHandler from './book.js'
import { buildBookingSelections, extractAuditedLegsFromShareData } from './_lib/bot-brain.js'
import { scanLiveBookmakerCustomMarkets } from './_lib/custom-market-scanner.js'
import { batchAnalyzeWithOFIAndScraper } from './_lib/ofi-unified-intel.js'
import { CORE_SPORTYBET_MARKET_IDS } from './_lib/allowed-markets.js'
import { verifyGatewayRequest } from './_lib/wa-auth.js'
import { logPicksToLedger } from './_lib/prediction-ledger.js'
import { computeSlipMetrics, computeSlipWinChancePct, formatPickProbabilityLabel, formatSlipWinChanceLabel, getPickRatingLabel, isUnmodelledMarket } from './_lib/probability-labels.js'
import { evaluateSelectionProbability, validateLlmNumberGrounding } from './_lib/probability-engine.js'
import { attachShadowReviewsToPicks } from './_lib/shadow-llm-review.js'
import { attachShadowNewsTagsToPicks } from './_lib/prematch-news-tags.js'
import { sanitizePickExplanation } from './_lib/explanation-guard.js'
import {
  applyAiResponseGuardrails,
  shouldIncludeNewYearGreeting,
  SYSTEM_GUARDRAILS_PROMPT,
} from './_lib/ai-guardrails.js'
import { formatMarketRulesContext } from './_lib/market-rules.js'
import {
  getBalanceGroup,
  getMaxPerBalanceGroup,
  orderWithoutConsecutiveRepeats,
  selectBalancedSlipLegs,
} from './_lib/slip-balance.js'
import {
  scorePickByValue,
  isStrongQualifiedPick,
  explainTargetShortfall,
} from './_lib/selection-ranker.js'
import {
  parseBotIntent,
  mergeDeterministicAndAiIntent,
  parseTargetOddsFromText,
  extractPastedSlipLegs,
  sanitizeParsedLegs,
  parseBookingCodeAndInstruction,
} from './_lib/bot-parser.js'
import {
  detectSlipMarketClashes,
  isJunkOrTrapDefaultMarket,
  assessPunterPickRisk,
} from './_lib/slip-quality.js'
import {
  loadAdaptiveMemory,
  getAdaptiveMemorySnapshot,
  getLearningStatusSummary,
} from './_lib/self-learning.js'
import {
  buildFixtureOptaProfile,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
  buildMarketDerivedFootballProfile,
  getEspnMatchesWindow,
  getSportyMarketFamily,
  teamsMatch,
} from './_lib/opta-engine.js'
import { isInMidnightWindow } from './_lib/multi-sport-feed.js'

/**
 * Generates a natural, non-template plain-text reply strictly grounded in JSON facts
 * (zero raw user text or PII). Falls back cleanly when LLM is unavailable or returns empty.
 */
async function generateNaturalReply(geminiImpl, { instruction = '', factsJson = {}, fallback = '' } = {}) {
  try {
    const out = await geminiImpl({
      prompt: `You are Odds Factory — talk freely like a sharp, warm, honest human sports buddy.
NO stiff bot templates, NO markdown asterisks, NO decorative dividers.
${SYSTEM_GUARDRAILS_PROMPT}

TASK: ${instruction}
VERIFIED_FACTS=${JSON.stringify(factsJson)}

Write 1–3 concise, plain-English sentences strictly grounded in VERIFIED_FACTS. Never invent any fixture, code, percentage, or promise.`,
      json: false,
      temperature: 0.45,
      maxOutputTokens: 280,
      timeoutMs: 4500,
    })
    return applyAiResponseGuardrails(typeof out === 'string' ? out : '', fallback)
  } catch {
    return applyAiResponseGuardrails('', fallback)
  }
}

const SB_HEADERS = {
  'Accept': 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Referer': 'https://www.sportybet.com/ng/',
}

const BOOKMAKER_ORIGINS = {
  sportybet: 'https://www.sportybet.com',
  football: 'https://www.football.com',
}

function resolveBookmaker(bodyBookmaker = '', userText = '') {
  const txt = String(userText || '').toLowerCase()
  if (/\bfootball\.?com\b/i.test(txt)) return 'football'
  if (/\bsporty(?:bet)?\b/i.test(txt)) return 'sportybet'
  return /^football/i.test(String(bodyBookmaker || '').trim()) ? 'football' : 'sportybet'
}

async function fetchBookmakerEvent(eventId, bookmaker = 'sportybet', fetchImpl = fetch, timeoutMs = 5000) {
  const order = bookmaker === 'football' ? ['football', 'sportybet'] : ['sportybet', 'football']
  for (const bm of order) {
    const origin = BOOKMAKER_ORIGINS[bm]
    try {
      const resp = await fetchImpl(
        `${origin}/api/ng/factsCenter/event?eventId=${encodeURIComponent(eventId)}&productId=3&_t=${Date.now()}`,
        {
          headers: { ...SB_HEADERS, Origin: origin, Referer: `${origin}/ng/` },
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      const txt = await resp.text()
      if (!txt || !txt.trim().startsWith('{')) continue
      const data = JSON.parse(txt)?.data
      if (data) return data
    } catch {
      // failover to secondary bookmaker host
    }
  }
  return null
}

function norm(s = '') {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function teamNameMatchesEvent(queryTeam = '', evHome = '', evAway = '') {
  if (!queryTeam) return false
  return teamsMatch(queryTeam, evHome, '') || teamsMatch(queryTeam, evAway, '')
}

async function fetchLiveSportyEventsDirectory(bookmaker = 'sportybet') {
  const hostOrder = bookmaker === 'football' ? ['football', 'sportybet'] : ['sportybet', 'football']
  const fetchSportPage = async (sportId, sportKey, marketIdParam, pageNum = 1) => {
    for (const bm of hostOrder) {
      const origin = BOOKMAKER_ORIGINS[bm]
      try {
        const resp = await fetch(
          `${origin}/api/ng/factsCenter/pcUpcomingEvents?sportId=${encodeURIComponent(sportId)}&marketId=${marketIdParam}&pageSize=100&pageNum=${pageNum}&timeline=168&_t=${Date.now()}`,
          {
            headers: { ...SB_HEADERS, Origin: origin, Referer: `${origin}/ng/` },
            signal: AbortSignal.timeout(8500),
          }
        )
        const txt = await resp.text()
        if (!txt || !txt.trim().startsWith('{')) continue
        const json = JSON.parse(txt)
        const list = []
        for (const t of (json?.data?.tournaments || [])) {
          const cat = t.categoryName || ''
          for (const ev of (t.events || [])) {
            list.push({
              eventId: ev.eventId,
              homeTeam: ev.homeTeamName,
              awayTeam: ev.awayTeamName,
              league: cat && !String(t.name || '').toLowerCase().includes(cat.toLowerCase()) ? `${cat} · ${t.name}` : (t.name || ''),
              sport: sportKey,
              estimateStartTime: ev.estimateStartTime,
              markets: ev.markets || [],
            })
          }
        }
        return { list, totalNum: Number(json?.data?.totalNum || 0) }
      } catch {
        // try failover bookmaker host
      }
    }
    return { list: [], totalNum: 0 }
  }

  const fbMkt = CORE_SPORTYBET_MARKET_IDS.join('%2C')
  const [p1, bb1, bb2, hk1, hk2] = await Promise.all([
    fetchSportPage('sr:sport:1', 'football', fbMkt, 1),
    fetchSportPage('sr:sport:2', 'basketball', '219%2C223%2C225%2C227%2C228', 1),
    fetchSportPage('sr:sport:2', 'basketball', '219%2C223%2C225%2C227%2C228', 2),
    fetchSportPage('sr:sport:4', 'ice_hockey', '406%2C1%2C10%2C18%2C19%2C20', 1),
    fetchSportPage('sr:sport:4', 'ice_hockey', '406%2C1%2C10%2C18%2C19%2C20', 2),
  ])

  const totalPages = p1.totalNum > 0 ? Math.min(20, Math.max(1, Math.ceil(p1.totalNum / 100))) : 5
  const allLists = [p1.list, bb1.list, bb2.list, hk1.list, hk2.list]
  const BATCH_SIZE = 6
  for (let startPg = 2; startPg <= totalPages; startPg += BATCH_SIZE) {
    const reqs = []
    for (let pg = startPg; pg < Math.min(totalPages + 1, startPg + BATCH_SIZE); pg++) {
      reqs.push(fetchSportPage('sr:sport:1', 'football', fbMkt, pg))
    }
    const resList = await Promise.all(reqs)
    for (const r of resList) {
      if (r?.list?.length) allLists.push(r.list)
    }
  }

  const seen = new Set()
  const merged = []
  for (const ev of allLists.flat()) {
    if (ev?.eventId && !seen.has(ev.eventId)) {
      seen.add(ev.eventId)
      merged.push(ev)
    }
  }
  return merged
}

function matchWantedMarketInEvent(wantedText = '', evData = {}, homeTeam = '', awayTeam = '', options = {}) {
  const strictExact = Boolean(options?.strictExact)
  const w = norm(wantedText)
  const hNorm = norm(homeTeam)
  const aNorm = norm(awayTeam)
  const candidates = []
  const wantsBothTeamsCard = (w.includes('card') || w.includes('booking')) && (w.includes('both') || w.includes('each'))

  for (const m of (evData.markets || [])) {
    const mId = String(m.id)
    const mDesc = m.desc || ''
    const mLower = mDesc.toLowerCase()
    const spec = m.specifier || ''

    for (const o of (m.outcomes || [])) {
      const odds = parseFloat(o.odds)
      if (!odds || isNaN(odds) || odds <= 1.01) continue
      const oDesc = (o.desc || '').trim()
      const oLower = oDesc.toLowerCase()
      const label = `${mDesc}: ${oDesc}`

      let score = 0
      // Extract decimal/integer line from raw wantedText (preserving dots and ignoring 1h/2h/1x2/1up/2up)
      const cleanedRawForLine = String(wantedText || '')
        .toLowerCase()
        .replace(/\b(?:1st|2nd|first|second)\s+half\b/g, ' ')
        .replace(/\b[12]h\b/g, ' ')
        .replace(/\b[12]up\b/g, ' ')
        .replace(/\b1\s*[*×x]\s*2\b/g, ' ')
        .replace(/\b(?:1x|x2|12)\b/g, ' ')
      const numMatch = cleanedRawForLine.match(/(\d+(?:\.\d+)?)/)
      const lineNum = numMatch ? numMatch[1] : null

      if (w.includes('1h') || w.includes('1st half') || w.includes('first half') || w.includes('2h') || w.includes('2nd half') || w.includes('second half') || w.includes('halves')) {
        const is2H = w.includes('2h') || w.includes('2nd half') || w.includes('second half')
        if (w.includes('corner')) {
          if ((mId === '177' || mId === '900302' || mId === '900303' || mLower.includes('1st half') && mLower.includes('corner')) && (!lineNum || spec.includes(lineNum) || oLower.includes(lineNum))) score = 96
        } else if (w.includes('over') || w.includes('under')) {
          const targetId = is2H ? '90' : '68'
          const side = w.includes('under') ? 'under' : 'over'
          if (mId === targetId && (!lineNum || spec.includes(lineNum) || oLower.includes(lineNum)) && oLower.includes(side)) score = 98
        } else if (w.includes('btts') || w.includes('gg') || w.includes('ng')) {
          const wantNo = /\bno\b|\bng\b/.test(w)
          if (mId === '75' && (wantNo ? (oLower === 'no' || oLower.includes('ng')) : (oLower === 'yes' || oLower.includes('gg')))) score = 98
        } else if (w.includes('double chance') || w.includes('1x') || w.includes('x2') || w.includes('12')) {
          const targetId = is2H ? '85' : '63'
          if (mId === targetId) score = 96
        } else {
          const targetId = is2H ? '83' : '60'
          if (mId === targetId) {
            if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 98
            else if ((w.includes('draw') || /\bx\b/.test(w)) && (oLower === 'draw' || o.id === '2')) score = 98
            else if (oLower === 'home' || o.id === '1') score = 95
          }
        }
      } else if (w.includes('team goal') || w.includes('team total') || ((w.includes('home over') || w.includes('home under') || w.includes('away over') || w.includes('away under')) && !w.includes('corner') && !w.includes('card'))) {
        const wantAway = w.includes('away')
        const wantUnder = w.includes('under')
        const targetId = wantAway ? '20' : '19'
        if ((mId === targetId || (mId === '19' || mId === '20')) && (!lineNum || spec.includes(lineNum) || oLower.includes(lineNum)) && (wantUnder ? oLower.includes('under') : oLower.includes('over'))) {
          score = mId === targetId ? 98 : 88
        }
      } else if (w.includes('shot') || /\bsot\b/.test(w)) {
        const shotIds = new Set(['900393', '900394', '900546', '900547', '900552', '900553'])
        if (shotIds.has(mId) || mLower.includes('shot')) {
          score = (!lineNum || spec.includes(lineNum) || oLower.includes(lineNum)) ? 96 : 86
        }
      } else if (
        /\b(home|draw|away|gg|btts)\b.*\bor\b.*\b(gg|btts|over|under|clean sheet)\b/.test(w) ||
        w.includes('any clean sheet')
      ) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        const outcomeOk = wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74')
        const wantDraw = /\bdraw\b/.test(w)
        const wantAway = /\baway\b/.test(w) || (aNorm && w.includes(aNorm))
        const wantHome = /\bhome\b/.test(w) || (hNorm && w.includes(hNorm))
        if (outcomeOk) {
          if (w.includes('clean sheet')) {
            if (wantHome && mId === '863') score = 100
            else if (wantDraw && mId === '864') score = 100
            else if (wantAway && mId === '865') score = 100
            else if (['863', '864', '865'].includes(mId)) score = 95
            else if ((mId === '31' || mId === '32') && !/\bor\b/.test(w)) score = 92
          } else if ((w.includes('gg') || w.includes('btts')) && w.includes('over')) {
            if (mId === '800833') score = 100
          } else if (w.includes('gg') || w.includes('btts')) {
            if (wantHome && mId === '860') score = 100
            else if (wantDraw && mId === '861') score = 100
            else if (wantAway && mId === '862') score = 100
            else if (['860', '861', '862'].includes(mId)) score = 95
          } else if (w.includes('under')) {
            if (wantHome && mId === '855') score = 100
            else if (wantDraw && mId === '857') score = 100
            else if (wantAway && mId === '859') score = 100
            else if (['855', '857', '859'].includes(mId)) score = 95
          } else if (w.includes('over')) {
            if (wantHome && mId === '854') score = 100
            else if (wantDraw && mId === '856') score = 100
            else if (wantAway && mId === '858') score = 100
            else if (['854', '856', '858'].includes(mId)) score = 95
          }
        }
      } else if (w.includes('combo') || w.includes('&') || w.includes('win to nil') || w.includes('clean sheet') || w.includes('win either half') || w.includes('and over') || w.includes('and gg')) {
        const comboIds = new Set([
          '31', '32', '33', '34', '35', '36', '37', '50', '51', '56', '57', '58',
          '540', '541', '542', '543', '544', '545', '546', '547',
          '854', '855', '856', '857', '858', '859', '860', '861', '862', '863', '864', '865', '1179', '800833',
        ])
        if (comboIds.has(mId) || mLower.includes('&') || mLower.includes('clean sheet')) score = 92
      } else if (w.includes('any team 2up') || w.includes('any team to up') || w.includes('any team 2 up') || w.includes('any team two up') || w.includes('any team leads by 2')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (mId === '60301' && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = 100
      } else if (w.includes('any team 1up') || w.includes('any team 1 up') || w.includes('any team leads by 1')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (mId === '60300' && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = 100
      } else if (w.includes('any team 3up') || w.includes('any team 3 up') || w.includes('any team leads by 3')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (mId === '60302' && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = 100
      } else if (w.includes('any team over 1') || w.includes('any team 2+')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (mId === '60045' && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = 100
      } else if (w.includes('drawsave') || w.includes('draw save')) {
        if (mId === '60101') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 100
          else if (oLower === 'home' || o.id === '1') score = 96
        }
      } else if (w.includes('never down')) {
        if (mId === '60210') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 100
          else if (oLower === 'home' || o.id === '1') score = 96
        }
      } else if (w.includes('goals in a row') || w.includes('in a row')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (['60010', '60011', '60012', '60020', '60021', '60022'].includes(mId) && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = mId === '60010' ? 100 : 94
      } else if (w.includes('highest scoring half')) {
        if (mId === '52' || mId === '53' || mId === '54') {
          if (w.includes('1st') && oLower.includes('1st')) score = 100
          else if (w.includes('2nd') && oLower.includes('2nd')) score = 100
          else if (w.includes('equal') && oLower.includes('equal')) score = 100
          else if (mId === '52') score = 94
        }
      } else if (w.includes('goal in both halves') || w.includes('goals in both halves')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (mId === '900984' && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = 100
      } else if (w.includes('no draw') && (w.includes('btts') || w.includes('gg'))) {
        const wantNo = /\bno\b/.test(w.replace('no draw', '')) && !/\byes\b/.test(w)
        if (mId === '900041' && (wantNo ? (oLower === 'no' || o.id === '40') : (oLower === 'yes' || o.id === '39'))) score = 100
      } else if (w.includes('penalty')) {
        const wantNo = /\bno\b/.test(w) && !/\byes\b/.test(w)
        if (mId === '900987' && (wantNo ? (oLower === 'no' || o.id === '76') : (oLower === 'yes' || o.id === '74'))) score = 100
      } else if (w.includes('goalkeeper save') || w.includes('keeper save')) {
        if (mId === '800829' && (oLower === 'yes' || o.id === '74')) score = 100
      } else if (w.includes('multigoal') || w.includes('special') || w.includes('odd even') || w.includes('correct score') || w.includes('ht ft') || w.includes('both halves') || w.includes('winning margin')) {
        const specIds = new Set(['15', '47', '548', '549', '550', '552', '553', '60000', '60010', '60045', '60180', '60210', '60300', '60301', '800829', '900027', '900984', '900987'])
        if (specIds.has(mId) || mLower.includes('multigoal') || mLower.includes('odd/even') || mLower.includes('correct score') || mLower.includes('winning margin')) score = 92
      } else if (w.includes('over 1 5') || w.includes('o1 5') || w.includes('over 1.5') || (w.includes('over') && lineNum === '1.5')) {
        if (mId === '18' && spec === 'total=1.5' && oLower.includes('over')) score = 100
      } else if (w.includes('over 2 5') || w.includes('o2 5') || w.includes('over 2.5') || (w.includes('over') && lineNum === '2.5')) {
        if (mId === '18' && spec === 'total=2.5' && oLower.includes('over')) score = 100
      } else if (w.includes('over 0 5') || w.includes('o0 5') || w.includes('over 0.5') || (w.includes('over') && lineNum === '0.5')) {
        if (mId === '18' && spec === 'total=0.5' && oLower.includes('over')) score = 100
      } else if (w.includes('corner') && lineNum) {
        const side = w.includes('under') ? 'under' : 'over'
        if (mLower.includes('corner') && (spec.includes(lineNum) || oLower.includes(lineNum)) && oLower.includes(side)) score = 95
      } else if (w.includes('corner')) {
        if (mId === '166' && oLower.includes('over 8.5')) score = 90
        else if (mId === '162' || mId === '165' || mId === '166' || mId === '177' || mLower.includes('corner')) score = 80
      } else if (wantsBothTeamsCard) {
        if (mLower.includes('both') && (mLower.includes('card') || mLower.includes('booking')) && (oLower === 'yes' || oLower.includes('yes'))) score = 100
      } else if (w.includes('card') || w.includes('booking')) {
        if (['136', '137', '138', '800063', '800064', '800065', '900304', '900305', '900306', '900307'].includes(mId) || mLower.includes('card') || mLower.includes('booking')) score = 90
      } else if (w.includes('btts') || w === 'gg' || w === 'ng' || w.includes('both teams to score') || (w.includes('both teams') && !w.includes('card') && !w.includes('booking'))) {
        const wantNo = /\bno\b|\bng\b/.test(w)
        if ((mId === '29' || mId === '30' || mLower.includes('gg/ng')) && (wantNo ? (oLower === 'no' || oLower.includes('ng')) : (oLower === 'yes' || oLower.includes('gg')))) score = 100
      } else if (w.includes('1up')) {
        if (mId === '60200') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 100
          else if ((w.includes('home') || (hNorm && w.includes(hNorm))) && (oLower === 'home' || o.id === '1')) score = 100
          else if (!w.includes('away') && (oLower === 'home' || o.id === '1')) score = 85
        } else if (mId === '60303' && (w.includes('home') || (hNorm && w.includes(hNorm))) && (oLower === 'yes' || o.id === '74')) score = 98
        else if (mId === '60306' && (w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'yes' || o.id === '74')) score = 98
      } else if (w.includes('2up') || w.includes('to up') || w.includes('early payout')) {
        if (mId === '60100' || mId === '60200') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '3')) score = 100
          else if (oLower === 'home' || o.id === '1') score = 90
        } else if (mId === '60304' && (w.includes('home') || (hNorm && w.includes(hNorm))) && (oLower === 'yes' || o.id === '74')) score = 98
        else if (mId === '60307' && (w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'yes' || o.id === '74')) score = 98
        else if (mId === '60301' && (oLower === 'yes' || o.id === '74')) score = 88
      } else if (w.includes('1x') || w.includes('home or draw')) {
        if (mId === '10' && (oLower === 'home/draw' || oLower === '1x' || oLower.includes('home or draw'))) score = 100
      } else if (w.includes('x2') || w.includes('away or draw') || w.includes('draw or away')) {
        if (mId === '10' && (oLower === 'draw/away' || oLower === 'x2' || oLower.includes('draw or away'))) score = 100
      } else if (w.includes('12') || w.includes('home or away') || w.includes('double chance')) {
        if (mId === '10' && (oLower === 'home/away' || oLower === '12' || oLower.includes('home or away'))) score = 100
      } else if (w.includes('dnb') || w.includes('draw no bet')) {
        if (mId === '11') {
          if ((w.includes('away') || (aNorm && w.includes(aNorm))) && (oLower === 'away' || o.id === '2')) score = 95
          else if (oLower === 'home' || o.id === '1') score = 95
        }
      } else if (w.includes('handicap') || w.includes('spread') || /[+-]\d+(?:\.\d+)?/.test(wantedText)) {
        if (mId === '14' || mId === '16' || mId === '223' || mLower.includes('handicap')) {
          score = lineNum && (oLower.includes(lineNum) || spec.includes(lineNum)) ? 96 : 86
        }
      } else if (w.includes('over') && lineNum) {
        if ((mId === '18' || mId === '225' || mId === '227' || mId === '228') && spec.includes(lineNum) && oLower.includes('over')) score = 92
      } else if (w.includes('under') && lineNum) {
        if ((mId === '18' || mId === '225' || mId === '227' || mId === '228') && spec.includes(lineNum) && oLower.includes('under')) score = 92
      } else if (w === '1' || w === 'home' || w.includes('home win') || w.includes('straight win') || w.includes('winner') || w.includes('moneyline') || w === 'win' || w.includes('match result') || w.includes('1x2') || (hNorm && w.includes(hNorm) && !w.includes('over') && !w.includes('corner'))) {
        if ((mId === '1' || mId === '219' || mId === '406') && (oLower === 'home' || o.id === '1' || o.id === '4')) score = 96
      } else if (w === '2' || w === 'away' || w.includes('away win') || (aNorm && w.includes(aNorm) && !w.includes('over') && !w.includes('corner'))) {
        if ((mId === '1' || mId === '219' || mId === '406') && (oLower === 'away' || o.id === '3' || o.id === '5')) score = 96
      } else if (w === 'x' || w === 'draw') {
        if (mId === '1' && (oLower === 'draw' || o.id === '2')) score = 96
      }

      // Token overlap backup if not matched specifically (disabled for strict exact-market lookups)
      if (score === 0 && !strictExact && !wantsBothTeamsCard) {
        const comb = norm(`${mDesc} ${oDesc} ${spec}`)
        const wTokens = w.split(' ').filter((t) => t.length >= 2)
        const hits = wTokens.filter((t) => comb.includes(t)).length
        if (wTokens.length > 0 && hits >= Math.max(1, Math.ceil(wTokens.length * 0.6))) {
          score = 40 + hits * 10
        }
      }

      if (score > 0) {
        candidates.push({
          score,
          marketId: mId,
          marketName: mDesc,
          marketFamily: getSportyMarketFamily(mId, mDesc),
          outcomeId: String(o.id),
          outcomeDesc: oDesc,
          specifier: spec,
          label,
          odds: Number(odds.toFixed(2)),
        })
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score)
  return candidates[0] || null
}

function pickMatchesLeagueFilters(pick, leagueFilters = []) {
  if (!Array.isArray(leagueFilters) || leagueFilters.length === 0) return true
  const leagueLow = String(pick?.league || '').toLowerCase()
  return leagueFilters.some((f) => {
    const token = String(f || '').toLowerCase().trim()
    return token && leagueLow.includes(token)
  })
}

function isTopCompetitionName(league = '') {
  const l = String(league || '').toLowerCase()
  return (
    (l.includes('england') && l.includes('premier league')) ||
    (l.includes('spain') && /laliga|la liga/i.test(l)) ||
    (l.includes('italy') && l.includes('serie a')) ||
    (l.includes('germany') && l.includes('bundesliga') && !l.includes('2.')) ||
    (l.includes('france') && l.includes('ligue 1')) ||
    (/champions league|europa league|conference league/i.test(l) && !/afc|caf|concacaf/i.test(l)) ||
    l.includes('eredivisie') ||
    l.includes('primeira liga')
  )
}

async function runBuildTicket(intent, userMessage, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const geminiImpl = deps.callGemini || callGemini
  const activeBookmaker = resolveBookmaker(intent.bookmaker || deps.bookmaker, userMessage)
  const requestedSports = Array.isArray(intent.sports) && intent.sports.length > 0
    ? intent.sports
    : [intent.sport && intent.sport !== 'mixed' ? intent.sport : 'football']
  const sportQueryParam =
    intent.sport === 'all' || requestedSports.length >= 3
      ? 'all'
      : requestedSports.join(',')
  const hasNonFootball = requestedSports.some((s) => s !== 'football')
  const isFootballOnly = requestedSports.length === 1 && requestedSports[0] === 'football'

  const fetchSlate = deps.fetchSlate || (async (dur, sportParam = sportQueryParam) => {
    let payload
    await picksHandler(
      { method: 'GET', query: { duration: dur, sport: sportParam, bookmaker: activeBookmaker } },
      { status() { return this }, setHeader() {}, json(d) { payload = d } }
    )
    return payload?.picks || []
  })

  let effectiveDuration = intent.duration || 'today_tomorrow'
  let autoExtendedNote = ''

  const wantedMarkets = Array.isArray(intent.markets) && intent.markets.length > 0 ? intent.markets : ['ALL']
  const excludedMarkets = new Set((Array.isArray(intent.excludedMarkets) ? intent.excludedMarkets : []).map((m) => String(m || '').toLowerCase()))
  const excludedBalanceGroups = new Set((Array.isArray(intent.excludedBalanceGroups) ? intent.excludedBalanceGroups : []).map((g) => String(g || '').toLowerCase()))
  const strictIds = Array.isArray(intent.strictMarketIds) ? intent.strictMarketIds.map(String) : []
  const strictOnly = Boolean(intent.strictMarketsOnly) || strictIds.length > 0
  const exactPhrase = String(intent.exactMarketPhrase || '').toLowerCase().trim()
  const teamSideRule = intent.teamSideRule || null
  const outcomePolarity = intent.outcomePolarity || null
  const rawTargetOdds = intent.targetOdds || parseTargetOddsFromText(userMessage)
  const targetOdds = rawTargetOdds ? Math.max(1.5, Math.min(10000, Number(rawTargetOdds))) : null
  const targetLegs = intent.numGames ? Math.max(2, Math.min(35, Number(intent.numGames))) : null
  const leagueFilters = Array.isArray(intent.leagueFilters) ? intent.leagueFilters.filter(Boolean) : []
  const teamFilters = Array.isArray(intent.teamFilters) ? intent.teamFilters.map((t) => String(t || '').toLowerCase().trim()).filter(Boolean) : []

  // Direct Live Bookmaker Scanner for exact Yes/No, Underdog/Favorite, or Football.com-specific markets
  // (bypasses SportyBet-only OFI filtering & 1.15 odds floor so @1.04-@1.14 Underdog 2UP No & Football.com-only lines ALWAYS work!)
  const isStrictCustomPolarityOrSide =
    isFootballOnly &&
    strictIds.length > 0 &&
    (teamSideRule === 'underdog' || teamSideRule === 'favorite' || Boolean(outcomePolarity))
  const shouldAlsoDirectScanBookmaker =
    isFootballOnly &&
    strictIds.length > 0 &&
    !deps.fetchSlate &&
    (isStrictCustomPolarityOrSide || activeBookmaker === 'football')

  let allPicks = []
  let usedDirectCustomOnly = false
  const scanCustomFn = deps.scanCustomMarkets || scanLiveBookmakerCustomMarkets

  if (isStrictCustomPolarityOrSide && (!deps.fetchSlate || deps.scanCustomMarkets)) {
    let customPicks = await scanCustomFn({
      bookmaker: activeBookmaker,
      strictMarketIds: strictIds,
      teamSideRule,
      outcomePolarity,
      duration: effectiveDuration,
      leagueFilters,
      teamFilters,
      fetchImpl,
    }).catch(() => [])

    const maxCustomOdds = customPicks.slice(0, 28).reduce((acc, p) => acc * (p.odds || 1), 1)
    if (
      effectiveDuration !== 'midnight' &&
      (customPicks.length < (targetLegs || 8) || (targetOdds && maxCustomOdds < targetOdds * 0.85))
    ) {
      const widerCustom = await scanCustomFn({
        bookmaker: activeBookmaker,
        strictMarketIds: strictIds,
        teamSideRule,
        outcomePolarity,
        duration: '1week',
        leagueFilters,
        teamFilters,
        fetchImpl,
      }).catch(() => [])
      if (widerCustom.length > customPicks.length) {
        customPicks = widerCustom
        autoExtendedNote = `Checked the 7-day ${activeBookmaker === 'football' ? 'Football.com' : 'SportyBet'} schedule to find enough live ${exactPhrase || 'matching'} games.`
      }
    }
    allPicks = customPicks
    usedDirectCustomOnly = true
  } else {
    allPicks = await fetchSlate(effectiveDuration, sportQueryParam)
    if (shouldAlsoDirectScanBookmaker) {
      const extraBmPicks = await scanCustomFn({
        bookmaker: activeBookmaker,
        strictMarketIds: strictIds,
        teamSideRule,
        outcomePolarity,
        duration: effectiveDuration,
        leagueFilters,
        teamFilters,
        fetchImpl,
      }).catch(() => [])
      if (extraBmPicks.length > 0) {
        const seenKeys = new Set(allPicks.map((p) => `${p.eventId}-${p.marketId}-${p.outcomeId}`))
        for (const ep of extraBmPicks) {
          const k = `${ep.eventId}-${ep.marketId}-${ep.outcomeId}`
          if (!seenKeys.has(k)) {
            seenKeys.add(k)
            allPicks.push(ep)
          }
        }
      }
    }
  }

  const isPickExcluded = (p) => {
    if (excludedMarkets.size === 0 && excludedBalanceGroups.size === 0) return false
    const fam = String(p?.marketFamily || '').toLowerCase()
    const mLow = `${p?.marketName || ''} ${p?.market || ''}`.toLowerCase()
    const grp = getBalanceGroup(p)
    if (excludedBalanceGroups.has(grp)) return true
    if (excludedMarkets.has(fam)) return true
    if (excludedMarkets.has('handicap') && /\b(handicap|asian\s+handicap|hcp|spread)\b/.test(mLow)) return true
    if (excludedMarkets.has('clean_sheet') && mLow.includes('clean sheet')) return true
    if (excludedMarkets.has('halves') && (grp === 'first_half' || grp === 'second_half')) return true
    return false
  }

  const wantsMicroOdds =
    usedDirectCustomOnly ||
    outcomePolarity === 'no' ||
    teamSideRule === 'underdog' ||
    exactPhrase.includes('0.5') ||
    /\b(1\.10|1\.12|over\s*0\.5|ultra\s*safe|tiny\s*odds)\b/i.test(userMessage)
  const minQualityProb =
    intent.riskProfile === 'safe'
      ? (hasNonFootball ? 0.52 : 0.68)
      : hasNonFootball
      ? (targetOdds && targetOdds >= 50 ? 0.34 : 0.42)
      : targetOdds && targetOdds >= 50
      ? 0.50
      : 0.56
  const minLegOdds = usedDirectCustomOnly
    ? 1.02
    : hasNonFootball
    ? 1.12
    : wantsMicroOdds
    ? 1.12
    : targetOdds && targetOdds >= 80
    ? 1.22
    : intent.riskProfile === 'safe'
    ? 1.18
    : 1.20
  const maxLegOdds = usedDirectCustomOnly
    ? 6.5
    : hasNonFootball
      ? (targetOdds && targetOdds >= 50 ? 3.50 : 2.85)
      : intent.riskProfile === 'safe'
        ? 1.75
        : targetOdds && targetOdds >= 100
        ? 2.85
        : 2.35

  const isPunterSlip = Boolean(intent.isPunterSlip)
  const effectiveRiskProfile = isPunterSlip ? 'safe' : intent.riskProfile
  const explicitMarketOverride =
    !wantedMarkets.includes('ALL') || Boolean(exactPhrase) || strictIds.length > 0
  const adaptiveMemory = getAdaptiveMemorySnapshot()

  const maxLegs =
    targetLegs ||
    (isPunterSlip && (!targetOdds || targetOdds <= 6)
      ? 5
      : usedDirectCustomOnly && targetOdds
      ? Math.min(35, Math.max(16, Math.ceil(Math.log(targetOdds) / Math.log(1.06))))
      : usedDirectCustomOnly
      ? 10
      : targetOdds >= 1000
      ? 35
      : targetOdds >= 300
      ? 32
      : targetOdds >= 80
      ? 28
      : targetOdds >= 25
      ? 20
      : targetOdds >= 10
      ? 14
      : 10)
  const idealPerLeg = targetOdds
    ? Math.min(maxLegOdds, Math.max(minLegOdds, Math.pow(targetOdds, 1 / Math.max(3, Math.min(maxLegs, targetLegs || (targetOdds >= 500 ? 22 : targetOdds >= 80 ? 16 : 10))))))
    : effectiveRiskProfile === 'safe'
    ? 1.28
    : effectiveRiskProfile === 'booming'
    ? 1.54
    : 1.38

  const scoreCandidate = (p) => {
    if (usedDirectCustomOnly && teamSideRule === 'underdog' && outcomePolarity === 'no') {
      const sweetSpot = p.odds >= 1.10 && p.odds <= 1.32 ? 2.4 : p.odds >= 1.07 && p.odds <= 1.38 ? 1.6 : p.odds >= 1.05 ? 0.8 : 0.1
      return (p.probability || 0.7) + sweetSpot
    }
    const isOver05Market = String(p.market || '').toLowerCase().includes('over 0.5')
    const microPenalty = isOver05Market && !wantsMicroOdds ? -0.35 : 0
    return (
      scorePickByValue(p, {
        idealPerLeg,
        rolloverSafe: effectiveRiskProfile === 'safe',
        preferredFamilies: wantedMarkets,
        adaptiveMemory,
      }) + microPenalty
    )
  }

  const groupEligibleByEvent = (sourcePicks, floorOdds, enforceStrict = strictOnly) => {
    const matches = sourcePicks.filter((p) => {
      if (isPickExcluded(p)) return false
      if (!explicitMarketOverride && !usedDirectCustomOnly && isJunkOrTrapDefaultMarket(p)) return false
      if (intent.top10Only && !p.isTop10League && !isTopCompetitionName(p.league)) return false
      if (leagueFilters.length > 0 && !pickMatchesLeagueFilters(p, leagueFilters)) return false
      if (teamFilters.length > 0) {
        const label = `${p.homeTeam || ''} ${p.awayTeam || ''} ${p.matchLabel || ''}`.toLowerCase()
        if (!teamFilters.some((tf) => label.includes(tf))) return false
      }
      const mText = String(p.market || '').toLowerCase()
      const mName = String(p.marketName || '').toLowerCase()
      const mCombined = `${mText} ${mName}`
      if (!wantsMicroOdds && (mText === 'over 0.5 goals' || (mText.includes('over 0.5') && !mText.includes('1h') && !mText.includes('2h') && String(p.marketId || '') === '18'))) {
        return false
      }
      if (exactPhrase) {
        const matchedStrictId = strictIds.length > 0 && strictIds.includes(String(p.marketId || ''))
        if (!matchedStrictId) {
          const phraseNorm = exactPhrase.replace(/\b(home|away)\s+or\s+/g, '$1 team or ')
          if (exactPhrase === 'home or away') {
            if (!mCombined.includes('home or away') && !mCombined.includes('home/away') && !/\b12\b/.test(mCombined)) return false
          } else if (exactPhrase === 'home or draw') {
            if (!mCombined.includes('home or draw') && !mCombined.includes('home/draw') && !/\b1x\b/.test(mCombined)) return false
          } else if (exactPhrase === 'draw or away') {
            if (!mCombined.includes('draw or away') && !mCombined.includes('away or draw') && !mCombined.includes('draw/away') && !/\bx2\b/.test(mCombined)) return false
          } else if (
            !mCombined.includes(exactPhrase) &&
            !mCombined.includes(phraseNorm) &&
            !mCombined.replace(/\bteam\s+/g, '').includes(exactPhrase.replace(/\bteam\s+/g, ''))
          ) {
            return false
          }
        }
      }
      if (enforceStrict && strictIds.length > 0 && !strictIds.includes(String(p.marketId || ''))) return false
      if (enforceStrict && !wantedMarkets.includes('ALL')) {
        const fam = String(p.marketFamily || '').toLowerCase()
        if (!wantedMarkets.some((w) => w.toLowerCase() === fam)) return false
      }
      if (p.optaStats?.trapWarning) return false
      if (outcomePolarity === 'no') {
        const isNo = String(p.outcomeId || '') === '76' || /\bno\b|\bng\b/i.test(mText)
        if (!isNo) return false
      } else if (outcomePolarity === 'yes') {
        const isYes = String(p.outcomeId || '') === '74' || /\byes\b|\bgg\b/i.test(mText)
        if (!isYes) return false
      }
      if (typeof p.edge === 'number' && p.edge < -0.015) return false
      if (isPunterSlip && !usedDirectCustomOnly && !explicitMarketOverride) {
        if (!assessPunterPickRisk(p, 'safe').allowed) return false
      }
      const effectiveProb = typeof p.probability === 'number' && Number.isFinite(p.probability)
        ? p.probability
        : (typeof p.marketProbability === 'number' && Number.isFinite(p.marketProbability) ? p.marketProbability : (p.odds > 1 ? 1 / p.odds : 0))
      const explicitlyRequestedFamily = !wantedMarkets.includes('ALL') && wantedMarkets.some((w) => w.toLowerCase() === String(p.marketFamily || '').toLowerCase())
      const minProbRequired = explicitlyRequestedFamily
        ? (effectiveRiskProfile === 'safe' ? minQualityProb : (isUnmodelledMarket(p) ? Math.min(minQualityProb, 0.35) : Math.min(minQualityProb, 0.42)))
        : minQualityProb
      if (!exactPhrase && !usedDirectCustomOnly && effectiveProb < minProbRequired) return false
      if (!usedDirectCustomOnly && effectiveRiskProfile === 'safe' && p.odds > 1.75) return false
      return p.odds >= floorOdds && p.odds <= maxLegOdds
    })

    const byEvent = new Map()
    for (const p of matches) {
      if (!byEvent.has(p.eventId)) byEvent.set(p.eventId, [])
      byEvent.get(p.eventId).push(p)
    }
    for (const list of byEvent.values()) {
      list.sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
    }
    return byEvent
  }

  let byEvent = groupEligibleByEvent(allPicks, minLegOdds)
  if (!usedDirectCustomOnly && byEvent.size < (targetLegs || 8)) {
    // Soften floor slightly to include @1.16+ only when filtered pool is tight
    const softMap = groupEligibleByEvent(allPicks, 1.15)
    if (softMap.size > byEvent.size) byEvent = softMap
  }

  // If chasing big target odds or weekend games and pool isn't rich enough yet, expand cleanly up to 1week
  const currentMaxAchievable = [...byEvent.values()]
    .map((l) => l[0]?.odds || 1)
    .sort((a, b) => b - a)
    .slice(0, maxLegs)
    .reduce((acc, o) => acc * o, 1)

  // NEVER silently expand strict 'midnight' (00:00–09:30 WAT) into daytime 3days/1week fixtures!
  if (
    !usedDirectCustomOnly &&
    effectiveDuration !== 'midnight' &&
    (byEvent.size === 0 ||
      (targetOdds && currentMaxAchievable < targetOdds * 0.85 && effectiveDuration !== '1week') ||
      (targetLegs && byEvent.size < targetLegs && effectiveDuration !== '1week'))
  ) {
    const widerDur = effectiveDuration === 'today' ? '3days' : '1week'
    const widerPicks = await fetchSlate(widerDur, sportQueryParam)
    let widerMap = groupEligibleByEvent(widerPicks, minLegOdds)
    if (widerMap.size < (targetLegs || 8)) {
      const softWider = groupEligibleByEvent(widerPicks, 1.15)
      if (softWider.size > widerMap.size) widerMap = softWider
    }
    if (widerMap.size > byEvent.size) {
      byEvent = widerMap
      autoExtendedNote = `Extended to the ${widerDur === '3days' ? '72-hour' : '7-day'} live slate to maximize qualifying ${exactPhrase || 'eligible'} matches toward your ${targetOdds ? `${targetOdds}x ` : ''}target.`
    }
  }

  const postExtendMax = [...byEvent.values()]
    .map((l) => l[0]?.odds || 1)
    .sort((a, b) => b - a)
    .slice(0, maxLegs)
    .reduce((acc, o) => acc * o, 1)

  const needsExoticLookup =
    isFootballOnly &&
    (byEvent.size === 0 || (Boolean(exactPhrase) && Boolean(targetOdds) && postExtendMax < targetOdds * 0.85)) &&
    (wantedMarkets.some((m) => m !== 'ALL') || exactPhrase || /\b(streak|in\s+a\s+row|corner|card|red\s+card|correct\s+score|margin|multigoal|clean\s+sheet|win\s+to\s+nil|odd\/?even|handicap|shot|combo|team\s+goal)\b/i.test(userMessage))

  if (needsExoticLookup) {
    // Exotic / Specific Market Live Fallback: inspect full SportyBet event markets for matching fixtures
    const uniqueCandidates = []
    const seenCand = new Set(byEvent.keys())
    for (const p of allPicks) {
      if (seenCand.has(p.eventId)) continue
      if (intent.top10Only && !p.isTop10League && !isTopCompetitionName(p.league)) continue
      if (leagueFilters.length > 0 && !pickMatchesLeagueFilters(p, leagueFilters)) continue
      if (teamFilters.length > 0) {
        const label = `${p.homeTeam || ''} ${p.awayTeam || ''} ${p.matchLabel || ''}`.toLowerCase()
        if (!teamFilters.some((tf) => label.includes(tf))) continue
      }
      seenCand.add(p.eventId)
      uniqueCandidates.push(p)
      if (uniqueCandidates.length >= 12) break
    }
    const fetchedFull = await Promise.all(
      uniqueCandidates.map(async (cand) => {
        try {
          const evData = await fetchBookmakerEvent(cand.eventId, activeBookmaker, fetchImpl, 4500)
          if (!evData) return null
          const matchedLine = matchWantedMarketInEvent(
            exactPhrase || userMessage,
            evData,
            cand.homeTeam,
            cand.awayTeam,
            { strictExact: Boolean(exactPhrase) }
          )
          if (!matchedLine) return null
          return {
            ...cand,
            id: `chat-exotic-${cand.eventId}-${matchedLine.marketId}-${matchedLine.outcomeId}-${matchedLine.specifier || '0'}`,
            market: matchedLine.label,
            marketName: matchedLine.marketName,
            marketFamily: wantedMarkets[0] !== 'ALL' ? wantedMarkets[0] : 'specials',
            marketId: matchedLine.marketId,
            outcomeId: matchedLine.outcomeId,
            specifier: matchedLine.specifier,
            odds: matchedLine.odds,
            probability: null,
            rawModelProbability: null,
            marketProbability: matchedLine.odds > 1 ? Number((1 / matchedLine.odds).toFixed(6)) : null,
            probabilitySource: 'market-based',
            edge: null,
            modelRationale: '',
          }
        } catch {
          return null
        }
      })
    )
    for (const item of fetchedFull) {
      if (item && !isPickExcluded(item)) byEvent.set(item.eventId, [item])
    }
  }

  if (byEvent.size === 0) {
    const sportLabelText = intent.sportLabel || (isFootballOnly ? 'football' : requestedSports.join(' / ').replace(/_/g, ' '))
    const windowText = effectiveDuration === 'midnight' ? 'strict midnight window (00:00–09:30 WAT)' : 'upcoming live slate'
    const scopeText = leagueFilters.length > 0
      ? `requested league (${leagueFilters.join(', ')})`
      : exactPhrase
        ? exactPhrase
        : wantedMarkets[0] === 'ALL'
          ? (excludedMarkets.size > 0
              ? `${sportLabelText} markets (excluding ${[...excludedMarkets].join(', ')})`
              : `${sportLabelText} fixtures`)
          : wantedMarkets.join(', ')
    return {
      success: true,
      mode: 'build_ticket',
      targetReached: false,
      reply: `Could not reach ${targetOdds ? `${targetOdds}x ` : ''}using only ${scopeText} on the ${windowText} right now${effectiveDuration === 'midnight' ? ' — I did not sneak daytime games into your midnight slip. Try widening to all 3 sports (Football, Basketball & Ice Hockey) overnight or ask for Today\'s slate.' : '. No other markets were substituted.'}`,
      slip: null,
    }
  }

  // Rank distinct events by their best qualified candidate (with slight ±0.025 jitter for ticket freshness)
  const rankedEventLists = [...byEvent.values()]
    .map((list) => {
      const topBonus = isPunterSlip && (list[0]?.isTop10League || isTopCompetitionName(list[0]?.league)) ? 0.35 : 0
      return {
        list,
        rank: scoreCandidate(list[0]) + topBonus + (Math.random() - 0.5) * 0.05,
      }
    })
    .sort((a, b) => b.rank - a.rank)
    .map((entry) => entry.list)

  const balancedResult = selectBalancedSlipLegs(rankedEventLists, {
    targetOdds,
    targetLegs,
    maxLegs,
    explicitMarketOverride,
    stopRatio: 0.94,
    minLegsWhenTarget: 2,
  })
  let selected = balancedResult.legs
  let accOdds = balancedResult.combinedOdds

  // Upgrade pass: if user requested a big target (e.g. 100x / 2000x) and accOdds is still below 88% of target,
  // step up selected legs to higher-odds verified lines on the same events while preserving balance caps.
  const distinctNonFootballGroups = hasNonFootball && !requestedSports.includes('football')
    ? Math.max(1, new Set(rankedEventLists.flat().map((p) => getBalanceGroup(p))).size)
    : null
  const minUpgradeProb = hasNonFootball ? 0.34 : 0.50

  if (targetOdds && accOdds < targetOdds * 0.88 && selected.length > 0) {
    const cap = explicitMarketOverride ? selected.length : getMaxPerBalanceGroup(selected.length, distinctNonFootballGroups)
    const groupCounts = {}
    for (const s of selected) {
      const g = getBalanceGroup(s)
      groupCounts[g] = (groupCounts[g] || 0) + 1
    }
    const upgradeCandidates = []
    for (let i = 0; i < selected.length; i++) {
      const cur = selected[i]
      const curGrp = getBalanceGroup(cur)
      const alts = byEvent.get(cur.eventId) || []
      const stronger = alts
        .filter((a) => {
          if (!(a.odds > cur.odds * 1.08 && (a.probability || 0) >= minUpgradeProb && (a.edge ?? 0) >= -0.015 && !a.optaStats?.trapWarning)) return false
          if (explicitMarketOverride) return true
          const aGrp = getBalanceGroup(a)
          return aGrp === curGrp || (groupCounts[aGrp] || 0) < cap
        })
        .sort((a, b) => scoreCandidate(b) - scoreCandidate(a))[0]
      if (stronger) {
        upgradeCandidates.push({ index: i, cur, stronger, gain: stronger.odds / cur.odds })
      }
    }
    upgradeCandidates.sort((a, b) => scoreCandidate(b.stronger) - scoreCandidate(a.stronger))
    for (const up of upgradeCandidates) {
      if (accOdds >= targetOdds * 0.96) break
      const oldGrp = getBalanceGroup(selected[up.index])
      const newGrp = getBalanceGroup(up.stronger)
      if (!explicitMarketOverride && newGrp !== oldGrp && (groupCounts[newGrp] || 0) >= cap) continue
      accOdds = (accOdds / selected[up.index].odds) * up.stronger.odds
      groupCounts[oldGrp] = Math.max(0, (groupCounts[oldGrp] || 1) - 1)
      groupCounts[newGrp] = (groupCounts[newGrp] || 0) + 1
      selected[up.index] = up.stronger
    }

    // Additional backfill pass for Basketball / Ice Hockey high-odds targets when unused fixtures remain
    if (hasNonFootball && accOdds < targetOdds * 0.90 && selected.length < maxLegs) {
      const usedEvents = new Set(selected.map((s) => s.eventId))
      for (const opts of rankedEventLists) {
        if (selected.length >= maxLegs || accOdds >= targetOdds * 0.96) break
        const evId = opts[0]?.eventId
        if (!evId || usedEvents.has(evId)) continue
        const prevGrp = selected.length > 0 ? getBalanceGroup(selected[selected.length - 1]) : null
        const picked = opts.find((o) => getBalanceGroup(o) !== prevGrp) || opts[0]
        if (!picked) continue
        usedEvents.add(evId)
        selected.push(picked)
        accOdds *= Number(picked.odds || 1)
      }
    }

    if (!explicitMarketOverride) {
      selected = orderWithoutConsecutiveRepeats(selected)
    }
  }

  const combinedOdds = Number(accOdds.toFixed(2))
  const survivalProb = computeSlipWinChancePct(selected)
  const survivalLabel = survivalProb !== null ? `${survivalProb}%` : 'not rated'

  const newsMap = await batchAnalyzeWithOFIAndScraper(selected, { maxFixtures: Math.min(10, selected.length), timeoutMs: 2600 }).catch(() => new Map())

  // AI translates OFI structured picks + verified match dossier + news into sharp <20-word pundit prose.
  // NEVER sends raw user text or PII to third-party AI providers.
  const legSummary = selected.map((p, i) => {
    const newsCtx = newsMap.get(p.eventId) || newsMap.get(`${p.homeTeam} vs ${p.awayTeam}`)
    const o = p.optaStats || {}
    const d = o.matchDossier || {}
    const facts = [
      o.homeRank && o.awayRank ? `Table:#${o.homeRank} vs #${o.awayRank}` : '',
      o.homeFormStr && o.homeFormStr !== 'N/A' ? `L5:${o.homeFormStr} vs ${o.awayFormStr || '—'}` : '',
      d.homeVenueFormStr ? `HomeVenue:${d.homeVenueFormStr}(${d.homeHomeGfPerGame ?? '—'}GF/${d.homeHomeGaPerGame ?? '—'}GA)` : '',
      d.awayVenueFormStr ? `AwayRoad:${d.awayVenueFormStr}(${d.awayAwayGfPerGame ?? '—'}GF/${d.awayAwayGaPerGame ?? '—'}GA)` : '',
      d.moreLeakySide && d.moreLeakySide !== 'even' ? `MoreLeaky:${d.moreLeakySide}` : '',
      d.h2h?.summary || o.h2hSummary || '',
      newsCtx?.injuries?.[0] ? `Injury:${newsCtx.injuries[0]}` : '',
      !newsCtx?.injuries?.[0] && newsCtx?.bullets?.[0] ? `News:${newsCtx.bullets[0]}` : '',
      p.modelRationale || '',
    ].filter(Boolean).join(' ; ')
    return `${i + 1}. ID:${p.id} | ${p.matchLabel} (${p.league}) | Pick: ${p.market} @${p.odds} | Rating:${formatPickProbabilityLabel(p)} | Facts:${facts || 'none'}`
  }).join('\n')

  const anonConstraints = [
    `Sports:${requestedSports.join(',')}`,
    `Window:${effectiveDuration === 'midnight' ? 'strict midnight 00:00-09:30 WAT' : effectiveDuration}`,
    `TargetOdds:${targetOdds ?? 'none'}`,
    `StrictMarket:${strictOnly ? (intent.exactMarketPhrase || wantedMarkets.join(',')) : 'none'}`,
    Array.isArray(intent.excludedMarkets) && intent.excludedMarkets.length > 0 ? `Excluded:${intent.excludedMarkets.join(',')}` : 'Excluded:none',
  ].join(' | ')

  const gem = await geminiImpl({
    prompt: `Constraints: ${anonConstraints}
You are a sharp, relaxed human sports buddy commenting on already-selected Odds Factory picks (Football, Basketball, and Ice Hockey).

Selected Ticket: ${selected.length} legs, Total Odds ${combinedOdds}x, All-Win Chance ${survivalLabel}:
${legSummary}

Provide:
1. "reply": 1–2 natural, conversational plain-text sentences (NO markdown asterisks, NO stiff template intro like "Here is your AI Analyst slip") reacting to what was built — mentioning the ${combinedOdds}x total odds, ${survivalLabel} all-win chance, and any constraint honored${strictOnly ? ' (strictly matched requested market only)' : ''}. Talk like a real person, never promise wins.
2. "reasons": Map of leg ID -> EXACTLY one complete sentence strictly under 20 words, specific to that selection, using ONLY verified Facts (return "" if Facts is "none"). Never use template headers ("Matchup Profile", "Goal Expectancy", "Unbeaten Cushion"), never mention "Opta" or "FotMob", never invent numbers or picks, and never say a draw covers unless the selection wins on a draw (DNB only refunds stake).

Return ONLY JSON: { "reply": "...", "reasons": { "id": "..." } }`,
    json: true,
    temperature: 0.35,
    maxOutputTokens: 2800,
    timeoutMs: 9500,
  })

  const formattedLegs = selected.map((p) => {
    const probPct = typeof p.probability === 'number' && Number.isFinite(p.probability) ? Math.round(p.probability * 100) : null
    const isRisky = (probPct !== null && probPct < 55) || p.odds >= 2.15 || Boolean(p.optaStats?.trapWarning)
    const gemReason = gem?.reasons?.[p.id]
    const d = p.optaStats?.matchDossier || null
    const h = d?.h2h || p.optaStats?.h2h || null
    const allowedNums = [
      p.odds,
      p.probability,
      p.rawModelProbability,
      p.marketProbability,
      p.optaStats?.homeRank,
      p.optaStats?.awayRank,
      p.optaStats?.homeXgPerGame,
      p.optaStats?.awayXgPerGame,
      p.optaStats?.homeXgaPerGame,
      p.optaStats?.awayXgaPerGame,
      p.optaStats?.projectedTotalXg,
      p.optaStats?.projectedCorners,
      d?.homeHomeGfPerGame,
      d?.homeHomeGaPerGame,
      d?.awayAwayGfPerGame,
      d?.awayAwayGaPerGame,
      h?.sampleSize,
      h?.last5HomeWins,
      h?.last5Draws,
      h?.last5AwayWins,
      h?.homeUnbeatenLast5,
      h?.awayUnbeatenLast5,
      h?.avgGoals,
    ].filter((v) => typeof v === 'number' && Number.isFinite(v))
    const cleanReason =
      sanitizePickExplanation(gemReason, p, allowedNums) ||
      sanitizePickExplanation(p.modelRationale || '', p) ||
      (usedDirectCustomOnly ? String(p.modelRationale || '').trim() : '')
    const probabilitySource = p.probabilitySource || (isUnmodelledMarket(p) ? 'market-based' : (p.rawModelProbability != null ? 'model' : 'not rated'))
    return {
      ...p,
      probability: typeof p.probability === 'number' && Number.isFinite(p.probability) ? p.probability : null,
      probabilitySource,
      ratingLabel: getPickRatingLabel({ ...p, probabilitySource }),
      isRisky,
      riskNote: isRisky ? 'Higher-variance selection — consider removing or swapping for lower odds.' : null,
      modelRationale: cleanReason,
    }
  })

  await logPicksToLedger(formattedLegs, 'chat-build').catch(() => {})
  const newsTaggedLegs = await attachShadowNewsTagsToPicks(formattedLegs, { fetchImpl }).catch(() => formattedLegs)
  const shadowReviewedLegs = await attachShadowReviewsToPicks(newsTaggedLegs, { maxLlmPicks: 4 }).catch(() => newsTaggedLegs)

  const targetReached =
    (!targetOdds || combinedOdds >= targetOdds * 0.85) &&
    (!targetLegs || formattedLegs.length >= targetLegs)
  const strictScopeLabel = intent.exactMarketPhrase || (wantedMarkets[0] !== 'ALL' ? wantedMarkets.join(', ') : '')
  const shortfallNote = !targetReached
    ? explainTargetShortfall({
        selectedCount: formattedLegs.length,
        targetLegs,
        targetOdds,
        achievedOdds: combinedOdds,
        requestedLabel: strictScopeLabel,
        balanceEnforced: !explicitMarketOverride,
      })
    : ''

  const clashCheck = detectSlipMarketClashes(formattedLegs)
  const slipMetrics = computeSlipMetrics(shadowReviewedLegs)
  const warningText = slipMetrics.warning || ''
  const clashNote = clashCheck.hasClashes
    ? ` Heads up: ${clashCheck.clashes.length} potential clash/duplicate leg(s) detected (${clashCheck.clashes[0].reason}).`
    : ''
  const bmLabel = activeBookmaker === 'football' ? 'Football.com' : 'SportyBet'
  const wantsBookingCode = intent.wantsBookingCode ?? (intent.autoBookRequested ? true : null)

  // Auto-book directly on Football.com / SportyBet ONLY when user asked to book (never when they said "no code")
  let autoBookingCode = null
  let autoBookingError = null
  let autoFailedLegIndices = []
  let autoSportybetUrl = null
  let autoFootballComUrl = null
  if (wantsBookingCode === true && shadowReviewedLegs.length > 0 && (!deps.fetchSlate || deps.bookHandler)) {
    try {
      const bookFn = deps.bookHandler || bookHandler
      const selections = buildBookingSelections(shadowReviewedLegs)
      if (selections.length > 0) {
        let booked = null
        await bookFn(
          { method: 'POST', headers: {}, body: { selections, bookmaker: activeBookmaker, device: 'web', source: 'betslip' } },
          { status() { return this }, setHeader() {}, json(d) { booked = d; return this } }
        )
        const code = booked?.shareCode || booked?.data?.shareCode || null
        if (code) {
          autoBookingCode = code
          autoSportybetUrl = booked?.sportybetUrl || `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(code)}`
          autoFootballComUrl = booked?.footballComUrl || `https://www.football.com/ng/?shareCode=${encodeURIComponent(code)}`
        } else if (booked?.error || booked?.message) {
          autoBookingError = booked.error || booked.message
          if (Array.isArray(booked?.failedLegIndices)) {
            autoFailedLegIndices = booked.failedLegIndices
          }
        }
      }
    } catch (bookErr) {
      autoBookingError = bookErr?.message || `Could not generate ${bmLabel} booking code automatically.`
    }
  }

  const bookingLead = autoBookingCode
    ? `Booked live on ${bmLabel} — your code is ${autoBookingCode}.`
    : ''
  const fallbackLead = `Put together ${formattedLegs.length} live ${bmLabel} ${isPunterSlip ? 'disciplined punter ' : ''}picks${exactPhrase ? ` (${intent.exactMarketPhrase || exactPhrase})` : ''} at @${combinedOdds.toFixed(2)}x${survivalLabel !== 'not rated' ? ` (around ${survivalLabel} chance all legs land together)` : ''}.`
  const naturalLead = shortfallNote
    ? applyAiResponseGuardrails('', shortfallNote)
    : applyAiResponseGuardrails(gem?.reply || '', fallbackLead)
  const leadMentionsNeg = /negative expected return/i.test(naturalLead)
  const baseReply = shortfallNote
    ? [shortfallNote, autoExtendedNote, bookingLead, clashNote.trim(), warningText].filter(Boolean).join(' ')
    : [
        autoExtendedNote,
        naturalLead,
        bookingLead,
        clashNote.trim(),
        leadMentionsNeg ? '' : warningText,
      ].filter(Boolean).join(' ')

  return {
    success: true,
    mode: 'build_ticket',
    bookmaker: activeBookmaker,
    wantsBookingCode,
    targetReached,
    reply: baseReply,
    slip: {
      title: `${bmLabel} · ${combinedOdds.toFixed(2)}x (${formattedLegs.length} Legs)`,
      bookmaker: activeBookmaker,
      combinedOdds,
      survivalProb,
      slipMetrics,
      clashes: clashCheck.clashes,
      ...(autoBookingCode ? { bookingCode: autoBookingCode, sportybetUrl: autoSportybetUrl, footballComUrl: autoFootballComUrl } : {}),
      ...(autoBookingError ? { bookingError: autoBookingError, failedLegIndices: autoFailedLegIndices } : {}),
      picks: shadowReviewedLegs,
    },
  }
}

async function runParseAndAuditSlip(userMessage, parsedLegsFromAi = [], bookmaker = 'sportybet', deps = {}) {
  const geminiImpl = deps.callGemini || callGemini
  const activeBookmaker = resolveBookmaker(bookmaker, userMessage)
  // Strictly sanitize extracted legs — never read a plain sentence as team names
  const aiLegs = sanitizeParsedLegs(parsedLegsFromAi)
  const items = aiLegs.length > 0 ? aiLegs : extractPastedSlipLegs(userMessage)
  if (items.length === 0) {
    return {
      success: true,
      mode: 'parse_slip',
      bookmaker: activeBookmaker,
      reply: 'I did not detect specific match names in that message. Paste fixtures like "Arsenal vs Chelsea Over 1.5" or ask for target odds and a market (for example, "20 odds any team 2up").',
      slip: null,
    }
  }

  const [directory, espnMatches] = await Promise.all([
    fetchLiveSportyEventsDirectory(activeBookmaker),
    getEspnMatchesWindow(3).catch(() => []),
  ])
  // Merge picksHandler directory so recently fetched events are always matched immediately
  try {
    let cachedSlate
    await picksHandler(
      { method: 'GET', query: { duration: '3days', bookmaker: activeBookmaker } },
      { status() { return this }, setHeader() {}, json(d) { cachedSlate = d } }
    )
    const dirIds = new Set(directory.map((d) => d.eventId))
    for (const p of (cachedSlate?.picks || [])) {
      if (!dirIds.has(p.eventId)) {
        dirIds.add(p.eventId)
        directory.push({
          eventId: p.eventId,
          homeTeam: p.homeTeam,
          awayTeam: p.awayTeam,
          league: p.league,
          sport: p.sport || 'football',
          markets: [],
        })
      }
    }
  } catch {}

  const resolvedPicks = []
  const unmatched = []

  for (let i = 0; i < items.slice(0, 15).length; i++) {
    const item = items[i]
    const hQ = item.homeTeam || ''
    const aQ = item.awayTeam || ''
    const mQ = item.wantedMarket || item.rawQuery || ''

    const matchedEv = directory.find((ev) => {
      if (hQ && aQ) {
        return (teamNameMatchesEvent(hQ, ev.homeTeam, ev.awayTeam) && teamNameMatchesEvent(aQ, ev.homeTeam, ev.awayTeam))
      }
      return teamNameMatchesEvent(hQ || aQ, ev.homeTeam, ev.awayTeam)
    })

    if (!matchedEv) {
      unmatched.push(`${hQ}${aQ ? ` vs ${aQ}` : ''} (${mQ || 'pick'})`)
      continue
    }

    // Fetch full bookmaker markets for this exact event (SportyBet / Football.com failover)
    let fullEvData = { markets: matchedEv.markets || [] }
    try {
      const fetchedEv = await fetchBookmakerEvent(matchedEv.eventId, activeBookmaker, fetch, 6000)
      if (fetchedEv?.markets) fullEvData = fetchedEv
    } catch {}

    const matchedLine = matchWantedMarketInEvent(mQ, fullEvData, matchedEv.homeTeam, matchedEv.awayTeam)
    if (!matchedLine) {
      unmatched.push(`${matchedEv.homeTeam} vs ${matchedEv.awayTeam} (could not find market "${mQ}")`)
      continue
    }

    const evSport = matchedEv.sport || 'football'
    let prob = null
    let edge = null
    let trapWarning = null
    let rationale = ''
    let optaStats = null
    let profile = null

    if (evSport === 'football') {
      profile = await buildFixtureOptaProfile(
        { homeTeam: matchedEv.homeTeam, awayTeam: matchedEv.awayTeam, leagueName: matchedEv.league },
        [],
        false,
        espnMatches
      ).catch(() => null)
      if (!profile) {
        profile = buildMarketDerivedFootballProfile({
          homeTeam: matchedEv.homeTeam,
          awayTeam: matchedEv.awayTeam,
          leagueName: matchedEv.league,
          eventObj: fullEvData,
        })
      }
    }

    if (profile && evSport === 'football') {
      const evalRes = evaluateMarketWithOpta(
        profile,
        matchedLine.marketId,
        matchedLine.marketName,
        matchedLine.outcomeDesc,
        matchedLine.specifier,
        matchedLine.odds,
        matchedEv.homeTeam,
        matchedEv.awayTeam
      )
      prob = evalRes.blendedProb
      edge = evalRes.edge
      trapWarning = evalRes.trapWarning
      rationale = buildOptaPunditRationale(
        profile,
        matchedLine.marketName,
        matchedLine.outcomeDesc,
        matchedEv.homeTeam,
        matchedEv.awayTeam,
        matchedEv.league,
        matchedLine.specifier,
        matchedLine.odds
      )
      optaStats = {
        homeRank: profile.homeRank,
        awayRank: profile.awayRank,
        homeXgPerGame: profile.homeXgPerGame,
        awayXgPerGame: profile.awayXgPerGame,
        projectedTotalXg: profile.projectedTotalXg,
        homeFormStr: profile.homeFormStr,
        awayFormStr: profile.awayFormStr,
        optaProb: evalRes.optaProb,
        rawOfiProb: evalRes.rawOfiProb ?? null,
        edge: evalRes.edge,
        trapWarning: evalRes.trapWarning,
      }
    } else {
      const fairImplied = matchedLine.odds > 1 ? Number(Math.min(0.95, Math.max(0.05, (1 / matchedLine.odds) * 0.95)).toFixed(6)) : null
      prob = fairImplied
      const mktPct = fairImplied != null ? Math.round(fairImplied * 100) : null
      const sportTag = evSport === 'basketball' ? 'Basketball' : evSport === 'ice_hockey' ? 'Ice Hockey' : 'SportyBet'
      rationale = mktPct != null
        ? `${sportTag} line @${matchedLine.odds.toFixed(2)} (~${mktPct}% implied, market-based; not model-rated).`
        : `${sportTag} line @${matchedLine.odds.toFixed(2)} (not rated).`
    }

    const fam = matchedLine.marketFamily || getSportyMarketFamily(matchedLine.marketId, matchedLine.marketName)
    const rawOfi = evSport === 'football' ? (optaStats?.rawOfiProb ?? null) : null
    const probabilitySource = rawOfi != null
      ? 'model'
      : (evSport !== 'football' || isUnmodelledMarket({ sport: evSport, marketFamily: fam, marketName: matchedLine.marketName, market: matchedLine.label, marketId: matchedLine.marketId }) || matchedLine.odds > 1 ? 'market-based' : 'not rated')
    const hasNumProb = typeof prob === 'number' && Number.isFinite(prob) && prob > 0
    const isRisky = Boolean(trapWarning) || (typeof edge === 'number' && edge < -0.04) || (hasNumProb && prob < 0.50) || (matchedLine.odds >= 2.25 && (!hasNumProb || prob < 0.56))
    resolvedPicks.push({
      id: `chat-${matchedEv.eventId}-${matchedLine.marketId}-${matchedLine.outcomeId}-${matchedLine.specifier || '0'}`,
      eventId: matchedEv.eventId,
      matchLabel: `${matchedEv.homeTeam} vs ${matchedEv.awayTeam}`,
      homeTeam: matchedEv.homeTeam,
      awayTeam: matchedEv.awayTeam,
      league: matchedEv.league,
      sport: evSport,
      kickoff: 'Upcoming',
      estimateStartTime: matchedEv.estimateStartTime || fullEvData.estimateStartTime || null,
      ofiVersion: profile?.ofiProfile?.version || null,
      rawModelProbability: rawOfi,
      marketProbability: matchedLine.odds > 1 ? Number((1 / matchedLine.odds).toFixed(6)) : null,
      probabilitySource,
      ratingLabel: getPickRatingLabel({ sport: evSport, rawModelProbability: rawOfi, probabilitySource, marketFamily: fam, marketId: matchedLine.marketId, probability: hasNumProb ? prob : null }),
      market: matchedLine.label,
      marketName: matchedLine.marketName,
      marketFamily: fam,
      marketId: matchedLine.marketId,
      outcomeId: matchedLine.outcomeId,
      specifier: matchedLine.specifier,
      odds: matchedLine.odds,
      probability: hasNumProb ? prob : null,
      edge: evSport === 'football' ? edge : null,
      ev: evSport === 'football' && hasNumProb && rawOfi != null ? Number((prob * matchedLine.odds - 1).toFixed(3)) : null,
      confidenceScore: hasNumProb ? Math.round(prob * 100) : null,
      confidenceTier: hasNumProb ? (prob >= 0.72 ? 1 : prob >= 0.55 ? 2 : 3) : 3,
      optaStats,
      isRisky,
      riskNote: isRisky ? 'High risk detected — consider removing this leg before booking.' : null,
      modelRationale: isRisky && !rationale.startsWith('⚠️') ? `⚠️ Risky (Suggest Remove): ${rationale}` : rationale,
    })
  }

  if (resolvedPicks.length === 0) {
    return {
      success: true,
      mode: 'parse_slip',
      reply: `I couldn't find live upcoming SportyBet fixtures matching: ${unmatched.join(', ')}. Double-check team names or confirm those matches haven't already kicked off.`,
      slip: null,
    }
  }

  const combinedOdds = Number(resolvedPicks.reduce((a, p) => a * p.odds, 1).toFixed(2))
  const survivalProb = computeSlipWinChancePct(resolvedPicks)
  const survivalLabel = formatSlipWinChanceLabel(survivalProb)
  const riskyCount = resolvedPicks.filter((p) => p.isRisky).length

  await logPicksToLedger(resolvedPicks, 'chat-parse').catch(() => {})
  const shadowReviewedPicks = await attachShadowReviewsToPicks(resolvedPicks, { maxLlmPicks: 4 }).catch(() => resolvedPicks)

  const clashCheck = detectSlipMarketClashes(shadowReviewedPicks)
  if (clashCheck.hasClashes) {
    for (const c of clashCheck.clashes) {
      if (c.severity === 'contradiction') {
        for (const idx of c.legIndices) {
          if (shadowReviewedPicks[idx]) {
            shadowReviewedPicks[idx] = {
              ...shadowReviewedPicks[idx],
              isRisky: true,
              clashWarning: c.reason,
              riskNote: `Market clash: ${c.reason}`,
            }
          }
        }
      }
    }
  }
  const effectiveRiskyCount = shadowReviewedPicks.filter((p) => p.isRisky).length
  const bmLabel = activeBookmaker === 'football' ? 'Football.com' : 'SportyBet'
  const slipMetrics = computeSlipMetrics(shadowReviewedPicks)
  const fallbackReply = `Matched and audited ${resolvedPicks.length} live ${bmLabel} game${resolvedPicks.length > 1 ? 's' : ''}${unmatched.length > 0 ? ` (${unmatched.length} unavailable: ${unmatched.join('; ')})` : ''} at @${combinedOdds.toFixed(2)}x (${survivalLabel} hit chance). ${slipMetrics.expectedReturnPerUnit !== null ? `Expected return: ${slipMetrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit.` : 'Expected return: not rated.'}${clashCheck.hasClashes ? ` Heads up: ${clashCheck.clashes.length} clash/duplicate detected (${clashCheck.clashes[0].reason}).` : ''}${slipMetrics.warning ? ` ${slipMetrics.warning}` : ''} ${effectiveRiskyCount > 0 ? `${effectiveRiskyCount} risky pick${effectiveRiskyCount > 1 ? 's' : ''} flagged before booking.` : 'No leg was flagged risky — ready when you want to book.'}`
  const reply = await generateNaturalReply(geminiImpl, {
    instruction: 'Briefly summarize the live audit result of the user-pasted slip in relaxed human English. Mention any clash, risky count, unmatched fixtures, and negative expected return warning if present.',
    factsJson: {
      bookmaker: bmLabel,
      matchedCount: resolvedPicks.length,
      unmatchedCount: unmatched.length,
      combinedOdds,
      winChance: survivalLabel,
      expectedReturnPerUnit: slipMetrics.expectedReturnPerUnit,
      warning: slipMetrics.warning || null,
      riskyCount: effectiveRiskyCount,
      clashes: clashCheck.clashes.map((c) => c.reason),
    },
    fallback: fallbackReply,
  })
  return {
    success: true,
    mode: 'parse_slip',
    bookmaker: activeBookmaker,
    reply,
    slip: {
      title: `Audited Custom Slip · ${combinedOdds.toFixed(2)}x`,
      bookmaker: activeBookmaker,
      combinedOdds,
      survivalProb,
      slipMetrics,
      clashes: clashCheck.clashes,
      picks: shadowReviewedPicks,
    },
  }
}

async function runEditSlip(intent, userMessage, currentPicks = [], deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const baseLegs = Array.isArray(currentPicks) ? currentPicks.filter(Boolean) : []
  if (baseLegs.length === 0) {
    if (intent.needsActiveSlip) {
      return {
        success: true,
        mode: 'edit_slip',
        editAction: intent.editAction || 'adjust_slip',
        reply: 'There is no active slip loaded to edit yet. Build a football slip or paste a SportyBet code first, then tell me which leg to remove, swap, or change.',
        slip: null,
      }
    }
    return runBuildTicket({ ...intent, mode: 'build_ticket' }, userMessage, deps)
  }

  const matchesTargetLeg = (leg, idx, total) => {
    if (intent.targetLegIndex === 'last') return idx === total - 1
    if (typeof intent.targetLegIndex === 'number' && intent.targetLegIndex >= 1) {
      return idx === intent.targetLegIndex - 1
    }
    if (intent.targetTeam) {
      const q = norm(intent.targetTeam)
      const label = norm(`${leg.homeTeam || ''} ${leg.awayTeam || ''} ${leg.matchLabel || ''}`)
      return Boolean(q) && (label.includes(q) || teamNameMatchesEvent(intent.targetTeam, leg.homeTeam, leg.awayTeam))
    }
    return false
  }

  let workingLegs = [...baseLegs]
  let swappedOutCount = 0

  // 1. Remove / keep-green / swap-out targeted leg(s)
  if (intent.keepGreenOnly) {
    workingLegs = baseLegs.filter((p) => !p.isRisky && p.status !== 'RISKY' && p.status !== 'NO_DATA')
    if (workingLegs.length === 0) {
      workingLegs = baseLegs.filter((p) => !p.isRisky)
    }
  } else if (intent.editAction === 'remove') {
    const hasSpecificTarget = intent.targetLegIndex !== null || Boolean(intent.targetTeam)
    if (hasSpecificTarget) {
      workingLegs = baseLegs.filter((leg, idx) => !matchesTargetLeg(leg, idx, baseLegs.length))
    } else if (
      (Array.isArray(intent.excludedMarkets) && intent.excludedMarkets.length > 0) ||
      (Array.isArray(intent.excludedBalanceGroups) && intent.excludedBalanceGroups.length > 0)
    ) {
      const exM = new Set((intent.excludedMarkets || []).map((m) => String(m).toLowerCase()))
      const exG = new Set((intent.excludedBalanceGroups || []).map((g) => String(g).toLowerCase()))
      workingLegs = baseLegs.filter((leg) => {
        const fam = String(leg?.marketFamily || '').toLowerCase()
        const mLow = `${leg?.marketName || ''} ${leg?.market || ''}`.toLowerCase()
        const grp = getBalanceGroup(leg)
        if (exG.has(grp)) return false
        if (exM.has(fam)) return false
        if (exM.has('handicap') && /\b(handicap|asian\s+handicap|hcp)\b/.test(mLow)) return false
        if (exM.has('clean_sheet') && mLow.includes('clean sheet')) return false
        return true
      })
    }
  } else if (intent.editAction === 'swap') {
    const hasSpecificTarget = intent.targetLegIndex !== null || Boolean(intent.targetTeam)
    if (hasSpecificTarget) {
      const kept = baseLegs.filter((leg, idx) => !matchesTargetLeg(leg, idx, baseLegs.length))
      swappedOutCount = baseLegs.length - kept.length
      workingLegs = kept
    } else {
      const kept = baseLegs.filter((p) => !p.isRisky && p.status !== 'RISKY')
      swappedOutCount = baseLegs.length - kept.length
      workingLegs = kept
    }
  }

  if (workingLegs.length === 0 && swappedOutCount === 0) {
    return {
      success: true,
      mode: 'edit_slip',
      editAction: intent.editAction || 'remove',
      reply: 'No legs remained after that removal. Want me to build a fresh football slip instead?',
      slip: null,
    }
  }

  // 1b. If swapping legs, fetch fresh non-duplicate replacement(s) in the SAME sport(s) & window!
  if (intent.editAction === 'swap' && swappedOutCount > 0) {
    const existingIds = new Set(baseLegs.map((l) => String(l.eventId || '')))
    const inferredSports = [...new Set(baseLegs.map((l) => String(l.sport || 'football').toLowerCase()).filter(Boolean))]
    const swapSports = inferredSports.length > 0 ? inferredSports : ['football']
    const swapSportKey = swapSports.length >= 3 ? 'all' : swapSports.length === 1 ? swapSports[0] : 'mixed'
    const nowMs = Date.now()
    const timedLegs = baseLegs.filter((l) => typeof l.estimateStartTime === 'number' && l.estimateStartTime > 0)
    const slipIsMidnight =
      (timedLegs.length > 0 && timedLegs.every((l) => isInMidnightWindow(l.estimateStartTime, nowMs))) ||
      (timedLegs.length === 0 && baseLegs.every((l) => /^0[0-9]:\d{2}\s*WAT$/i.test(String(l.kickoff || ''))))

    const replacementRes = await runBuildTicket(
      {
        mode: 'build_ticket',
        sport: swapSportKey,
        sports: swapSports,
        numGames: Math.max(2, swappedOutCount + 2),
        duration: slipIsMidnight ? 'midnight' : (intent.duration || 'today_tomorrow'),
        markets: Array.isArray(intent.markets) && intent.markets[0] !== 'ALL' ? intent.markets : ['ALL'],
        strictMarketIds: intent.strictMarketIds || [],
        strictMarketsOnly: Boolean(intent.exactMarketPhrase) || (Array.isArray(intent.markets) && intent.markets[0] !== 'ALL'),
        exactMarketPhrase: intent.exactMarketPhrase || '',
        leagueFilters: intent.leagueFilters || [],
        riskProfile: 'balanced',
      },
      userMessage,
      deps
    )
    const replacements = (replacementRes?.slip?.picks || [])
      .filter((p) => !existingIds.has(String(p.eventId || '')))
      .slice(0, swappedOutCount)
    workingLegs.push(...replacements)
  }

  // 2. If user specified a market/outcome (e.g. "home or away", "change leg 2 to over 1.5") and did NOT say keepSameMarket,
  // convert targeted leg (or all legs) strictly to that requested market via live SportyBet event lookup.
  const exactPhrase = String(intent.exactMarketPhrase || '').trim()
  const wantedMarkets = Array.isArray(intent.markets) && intent.markets.length > 0 ? intent.markets : ['ALL']
  const hasMarketChange =
    intent.editAction !== 'remove' &&
    intent.editAction !== 'swap' &&
    !intent.keepSameMarket &&
    (Boolean(exactPhrase) || wantedMarkets[0] !== 'ALL')

  if (hasMarketChange) {
    const hasSpecificTarget = intent.targetLegIndex !== null || Boolean(intent.targetTeam)
    const toPhraseMatch = String(userMessage || '').match(/\b(?:to|into)\s+(.+)$/i)
    const wantedDesc = exactPhrase || (toPhraseMatch ? toPhraseMatch[1].trim() : '') || wantedMarkets.join(' ')
    const converted = await Promise.all(
      workingLegs.map(async (leg, idx) => {
        if (hasSpecificTarget && !matchesTargetLeg(leg, idx, workingLegs.length)) return leg
        if (!leg.eventId) return hasSpecificTarget ? leg : null
        try {
          const evData = await fetchBookmakerEvent(leg.eventId, resolveBookmaker(intent.bookmaker || deps.bookmaker, userMessage), fetchImpl, 4500)
          if (!evData) return hasSpecificTarget ? leg : null
          const matchedLine = matchWantedMarketInEvent(wantedDesc, evData, leg.homeTeam, leg.awayTeam)
          if (!matchedLine) return hasSpecificTarget ? leg : null
          if (exactPhrase) {
            const lbl = matchedLine.label.toLowerCase()
            const ep = exactPhrase.toLowerCase()
            if (ep === 'home or away') {
              if (!lbl.includes('home or away') && !lbl.includes('home/away') && !/\b12\b/.test(lbl)) return hasSpecificTarget ? leg : null
            } else if (!lbl.includes(ep)) {
              return hasSpecificTarget ? leg : null
            }
          }
          const newFam = matchedLine.marketFamily || getSportyMarketFamily(matchedLine.marketId, matchedLine.marketName)
          const probEval = evaluateSelectionProbability({
            homeTeam: leg.homeTeam,
            awayTeam: leg.awayTeam,
            leagueKey: leg.league || 'GLOBAL',
            marketId: matchedLine.marketId,
            marketName: matchedLine.marketName,
            marketFamily: newFam,
            outcomeDesc: matchedLine.outcomeDesc,
            specifier: matchedLine.specifier,
            bookOdds: matchedLine.odds,
          })
          return {
            ...leg,
            market: matchedLine.label,
            marketName: matchedLine.marketName,
            marketFamily: newFam,
            marketId: matchedLine.marketId,
            outcomeId: matchedLine.outcomeId,
            specifier: matchedLine.specifier,
            odds: matchedLine.odds,
            probability: probEval.modelProbability,
            rawModelProbability: probEval.modelProbability,
            marketProbability: probEval.marketProbability,
            probabilitySource: probEval.ratingSource,
            ratingLabel: probEval.ratingLabel,
            ofiVersion: probEval.modelVersion,
            drawRefundProb: probEval.drawRefundProb,
            settlementRule: probEval.settlementRule,
            isRisky: false,
            modelRationale: `Updated to ${matchedLine.label} (@${matchedLine.odds.toFixed(2)}, ${probEval.ratingLabel}) as requested.`,
          }
        } catch {
          return hasSpecificTarget ? leg : null
        }
      })
    )
    const validConverted = converted.filter(Boolean)
    if (validConverted.length > 0) {
      workingLegs = validConverted
    }
  }

  let accOdds = workingLegs.reduce((a, p) => a * Number(p.odds || 1), 1)
  const targetOdds = intent.targetOdds ? Math.max(1.2, Math.min(10000, Number(intent.targetOdds))) : null

  // 3. If targetOdds is requested and current legs haven't reached 90% of target,
  // top up with additional fixtures strictly respecting the SAME market/outcome constraint.
  if (targetOdds && accOdds < targetOdds * 0.90) {
    const existingIds = new Set(workingLegs.map((l) => String(l.eventId || '')))
    const dominantPhrase =
      exactPhrase ||
      (intent.keepSameMarket && workingLegs.length > 0
        ? String(workingLegs[0].market || '').split(':').pop()?.trim() || ''
        : '')
    const topUpRes = await runBuildTicket(
      {
        mode: 'build_ticket',
        targetOdds: Number((targetOdds / Math.max(1, accOdds)).toFixed(2)),
        duration: 'today_tomorrow',
        markets: wantedMarkets[0] !== 'ALL' ? wantedMarkets : ['ALL'],
        strictMarketIds: intent.strictMarketIds || [],
        strictMarketsOnly: true,
        exactMarketPhrase: dominantPhrase,
        leagueFilters: intent.leagueFilters || [],
        riskProfile: 'balanced',
      },
      userMessage,
      deps
    )
    const extraPicks = (topUpRes?.slip?.picks || []).filter((p) => !existingIds.has(String(p.eventId || '')))
    for (const extra of extraPicks) {
      if (accOdds >= targetOdds * 0.94 || workingLegs.length >= 30) break
      workingLegs.push(extra)
      existingIds.add(String(extra.eventId || ''))
      accOdds *= Number(extra.odds || 1)
    }
  }

  const combinedOdds = Number(workingLegs.reduce((a, p) => a * Number(p.odds || 1), 1).toFixed(2))
  const survivalProb = computeSlipWinChancePct(workingLegs)
  const survivalLabel = formatSlipWinChanceLabel(survivalProb)

  await logPicksToLedger(workingLegs, 'chat-edit').catch(() => {})

  const clashCheck = detectSlipMarketClashes(workingLegs)
  const resolvedBm = resolveBookmaker(intent.bookmaker || deps.bookmaker, userMessage)
  const bmLabel = resolvedBm === 'football' ? 'Football.com' : 'SportyBet'
  const slipMetrics = computeSlipMetrics(workingLegs)
  const fallbackReply = `Edited your slip (${workingLegs.length} legs · @${combinedOdds.toFixed(2)}x · ${survivalLabel} hit chance · ${slipMetrics.expectedReturnPerUnit !== null ? `expected return ${slipMetrics.expectedReturnPerUnit.toFixed(2)}x per 1 unit` : 'expected return not rated'})${exactPhrase ? ` strictly using ${exactPhrase}` : ''}.${clashCheck.hasClashes ? ` Heads up: ${clashCheck.clashes.length} clash/duplicate detected (${clashCheck.clashes[0].reason}).` : ''}${slipMetrics.warning ? ` ${slipMetrics.warning}` : ''} Ready to book on ${bmLabel} whenever you say so.`
  const reply = await generateNaturalReply(deps.callGemini || callGemini, {
    instruction: 'Briefly confirm how the slip was edited in relaxed human English. Mention leg count, combined odds, win chance, expected return warning if present, any clashes, and the active bookmaker.',
    factsJson: {
      bookmaker: bmLabel,
      legCount: workingLegs.length,
      combinedOdds,
      winChance: survivalLabel,
      expectedReturnPerUnit: slipMetrics.expectedReturnPerUnit,
      warning: slipMetrics.warning || null,
      exactMarket: exactPhrase || null,
      clashes: clashCheck.clashes.map((c) => c.reason),
    },
    fallback: fallbackReply,
  })
  return {
    success: true,
    mode: 'edit_slip',
    bookmaker: resolvedBm,
    reply,
    slip: {
      title: `Edited Slip · ${combinedOdds.toFixed(2)}x`,
      bookmaker: resolvedBm,
      combinedOdds,
      survivalProb,
      slipMetrics,
      clashes: clashCheck.clashes,
      picks: workingLegs,
    },
  }
}

async function runScreenshotAudit(imageBase64, imageMimeType, captionText = '', deps = {}) {
  const parseImpl = deps.parseBetSlipScreenshot || parseBetSlipScreenshot
  const parsed = await parseImpl({
    imageBase64,
    mimeType: imageMimeType,
    caption: captionText,
    deps,
  })

  if (!parsed.success) {
    return {
      success: true,
      mode: 'screenshot_audit',
      reply: parsed.error || 'Could not read that screenshot. Please send a clearer crop or paste the booking code.',
      slip: null,
      screenshotMeta: { ok: false, bookmaker: null, bookingCode: null, extractedLegCount: 0 },
    }
  }

  const screenshotMeta = {
    ok: true,
    isBetSlip: parsed.isBetSlip,
    bookmaker: parsed.bookmaker,
    bookingCode: parsed.bookingCode,
    totalOdds: parsed.totalOdds,
    extractedLegCount: parsed.legs.length,
    summary: parsed.summary,
  }

  if (!parsed.isBetSlip && !parsed.bookingCode && parsed.legs.length === 0) {
    return {
      success: true,
      mode: 'screenshot_audit',
      reply: parsed.summary
        ? `I scanned your image: ${parsed.summary} Send a bet slip screenshot, a SportyBet/Football.com code, or ask for picks and I'll build or audit it.`
        : 'That image does not look like a readable bet slip. Send a clearer bet slip screenshot, a SportyBet/Football.com code, or tell me what odds you want.',
      slip: null,
      screenshotMeta,
    }
  }

  const bookmakerLow = String(parsed.bookmaker || '').toLowerCase()
  const isNativeBookmaker =
    bookmakerLow.includes('sporty') || bookmakerLow.includes('football.com') || bookmakerLow === 'unknown'

  // 1) If a SportyBet / Football.com booking code is visibly printed, load & audit it directly first
  if (parsed.bookingCode && isNativeBookmaker) {
    try {
      const loadFn = deps.loadHandler || loadHandler
      let loaded = null
      await loadFn(
        { method: 'GET', query: { code: parsed.bookingCode, bookmaker: bookmakerLow.includes('football') ? 'football' : 'sportybet' } },
        { status() { return this }, setHeader() {}, json(d) { loaded = d; return this } }
      )
      const legs = extractAuditedLegsFromShareData(loaded, 'ss-leg')
      if (legs.length > 0) {
        const evalFn = deps.evalLegsHandler || evalLegsHandler
        let evalData = null
        await evalFn(
          { method: 'POST', body: { legs, goal: { mode: 'balanced' } } },
          { status() { return this }, setHeader() {}, json(d) { evalData = d; return this } }
        )
        const evals = evalData?.evals || []
        const picks = legs.map((leg) => {
          const ev = evals.find((e) => e.legId === leg.id)
          const isRisky = Boolean(ev?.shouldDrop || ev?.status === 'RISKY')
          return {
            ...leg,
            probability: typeof ev?.trueProbability === 'number' ? ev.trueProbability : null,
            rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
            marketProbability: typeof ev?.marketProbability === 'number' ? ev.marketProbability : (leg.odds > 1 ? Number((1 / leg.odds).toFixed(6)) : null),
            probabilitySource: ev?.ofiVersion ? 'model' : 'market-based',
            ratingLabel: getPickRatingLabel({
              ...leg,
              rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
              ofiVersion: ev?.ofiVersion || null,
            }),
            isRisky,
            status: ev?.status || (isRisky ? 'RISKY' : 'SAFE'),
            closestSwap: ev?.closestSwap || null,
            modelRationale: ev?.reason || (isRisky ? 'Flagged higher risk by OFI audit.' : 'Passed live OFI audit.'),
          }
        })
        const clashCheck = detectSlipMarketClashes(picks)
        if (clashCheck.hasClashes) {
          for (const c of clashCheck.clashes) {
            if (c.severity === 'contradiction') {
              for (const idx of c.legIndices) {
                if (picks[idx]) {
                  picks[idx] = {
                    ...picks[idx],
                    isRisky: true,
                    status: 'RISKY',
                    clashWarning: c.reason,
                    riskNote: `Market clash: ${c.reason}`,
                  }
                }
              }
            }
          }
        }
        const combinedOdds = Number(picks.reduce((a, p) => a * Number(p.odds || 1), 1).toFixed(2))
        const slipMetrics = computeSlipMetrics(picks)
        const survivalProb = computeSlipWinChancePct(picks)
        const riskyCount = picks.filter((p) => p.isRisky).length
        const fallbackSs = `Identified ${parsed.bookmaker !== 'Unknown' ? `${parsed.bookmaker} ` : ''}code ${parsed.bookingCode} from your screenshot and audited ${picks.length} live legs (@${combinedOdds.toFixed(2)}x${clashCheck.hasClashes ? ` · ${clashCheck.clashes.length} clash/duplicate detected (${clashCheck.clashes[0].reason})` : ''}${riskyCount > 0 ? ` · ${riskyCount} risky leg(s) flagged` : ' · no leg flagged risky'}). Ready to swap or book on SportyBet & Football.com!`
        const rawReplySs = await generateNaturalReply(deps.callGemini || callGemini, {
          instruction: 'Briefly summarize the live audit of the booking code read from the user screenshot in relaxed plain English. Always include the exact booking code, leg count, combined odds, any clashes, and risky leg count.',
          factsJson: {
            code: parsed.bookingCode,
            bookmaker: parsed.bookmaker !== 'Unknown' ? parsed.bookmaker : 'SportyBet / Football.com',
            legCount: picks.length,
            combinedOdds,
            riskyCount,
            clashes: clashCheck.clashes.map((c) => c.reason),
          },
          fallback: fallbackSs,
        })
        const replySs = rawReplySs.includes(parsed.bookingCode) ? rawReplySs : `${parsed.bookingCode}: ${rawReplySs}`
        return {
          success: true,
          mode: 'screenshot_audit',
          reply: replySs,
          slip: {
            title: `Screenshot Audit · ${parsed.bookingCode} (${combinedOdds.toFixed(2)}x)`,
            combinedOdds,
            survivalProb,
            slipMetrics,
            clashes: clashCheck.clashes,
            picks,
          },
          screenshotMeta,
        }
      }
    } catch {
      // Fall back cleanly to resolving visibly printed legs
    }
  }

  // 2) Resolve visibly printed matches & markets live against SportyBet / Football.com
  if (parsed.legs.length > 0) {
    const resolveFn = deps.runParseAndAuditSlip || runParseAndAuditSlip
    const audited = await resolveFn(captionText || 'Screenshot bet slip', parsed.legs, deps.bookmaker || 'sportybet', deps)
    const matchedCount = audited?.slip?.picks?.length || 0
    const sourceTag = parsed.bookmaker && parsed.bookmaker !== 'Unknown' ? ` from your ${parsed.bookmaker} screenshot` : ' from your screenshot'
    const prefix = matchedCount > 0
      ? `Scanned ${parsed.legs.length} leg(s)${sourceTag}${parsed.bookingCode ? ` (code ${parsed.bookingCode})` : ''} and matched ${matchedCount} live on SportyBet / Football.com. `
      : `Read ${parsed.legs.length} leg(s)${sourceTag}, `
    return {
      ...audited,
      mode: 'screenshot_audit',
      reply: `${prefix}${audited?.reply || ''}`.trim(),
      screenshotMeta,
    }
  }

  return {
    success: true,
    mode: 'screenshot_audit',
    reply: parsed.bookingCode
      ? `Detected booking code ${parsed.bookingCode}${parsed.bookmaker !== 'Unknown' ? ` (${parsed.bookmaker})` : ''} in your screenshot, but it could not be loaded on SportyBet / Football.com (it may be expired or from another bookmaker without visible match lines).`
      : 'Could not read clear match names and selections from that screenshot. Try a closer crop showing the teams and picks.',
    slip: null,
    screenshotMeta,
  }
}

/**
 * Loads a SportyBet / Football.com booking code typed or pasted as text and audits each leg live.
 * Tries the named bookmaker first, then the other one when the bookmaker was not stated.
 */
async function runBookingCodeAudit(code, bookmakerHint = null, deps = {}) {
  const order = bookmakerHint === 'football' ? ['football', 'sportybet'] : ['sportybet', 'football']
  const tryOrder = bookmakerHint ? [bookmakerHint, ...order.filter((b) => b !== bookmakerHint)] : order
  const loadFn = deps.loadHandler || loadHandler
  let legs = []
  let usedBookmaker = null
  for (const bm of tryOrder) {
    try {
      let loaded = null
      await loadFn(
        { method: 'GET', query: { code, bookmaker: bm } },
        { status() { return this }, setHeader() {}, json(d) { loaded = d; return this } }
      )
      legs = extractAuditedLegsFromShareData(loaded, 'code-leg')
      if (legs.length > 0) { usedBookmaker = bm; break }
    } catch {
      // try next bookmaker
    }
  }
  const bmLabel = (b) => (b === 'football' ? 'Football.com' : 'SportyBet')
  if (legs.length === 0) {
    return {
      success: true,
      mode: 'code_audit',
      bookmaker: bookmakerHint || 'sportybet',
      wantsBookingCode: false,
      reply: `I tried to load ${code} on ${bookmakerHint ? bmLabel(bookmakerHint) : 'SportyBet and Football.com'} but nothing came back. The code may have expired, been typed wrong, or belong to another bookmaker. Please re-check it or send a screenshot of the slip.`,
      slip: null,
    }
  }
  const evalFn = deps.evalLegsHandler || evalLegsHandler
  let evalData = null
  try {
    await evalFn(
      { method: 'POST', body: { legs, goal: { mode: 'balanced' } } },
      { status() { return this }, setHeader() {}, json(d) { evalData = d; return this } }
    )
  } catch {
    evalData = null
  }
  const evals = evalData?.evals || []
  const picks = legs.map((leg) => {
    const ev = evals.find((e) => e.legId === leg.id)
    const isRisky = Boolean(ev?.shouldDrop || ev?.status === 'RISKY')
    return {
      ...leg,
      probability: typeof ev?.trueProbability === 'number' ? ev.trueProbability : null,
      rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
      marketProbability: typeof ev?.marketProbability === 'number' ? ev.marketProbability : (leg.odds > 1 ? Number((1 / leg.odds).toFixed(6)) : null),
      probabilitySource: ev?.ofiVersion ? 'model' : 'market-based',
      ratingLabel: getPickRatingLabel({
        ...leg,
        rawModelProbability: typeof ev?.rawModelProbability === 'number' ? ev.rawModelProbability : null,
        ofiVersion: ev?.ofiVersion || null,
      }),
      isRisky,
      status: ev?.status || (isRisky ? 'RISKY' : 'SAFE'),
      closestSwap: ev?.closestSwap || null,
      modelRationale: ev?.reason || (isRisky ? 'Flagged higher risk by OFI audit.' : 'Passed live OFI audit.'),
    }
  })
  const clashCheck = detectSlipMarketClashes(picks)
  if (clashCheck.hasClashes) {
    for (const c of clashCheck.clashes) {
      if (c.severity === 'contradiction') {
        for (const idx of c.legIndices) {
          if (picks[idx]) {
            picks[idx] = {
              ...picks[idx],
              isRisky: true,
              status: 'RISKY',
              clashWarning: c.reason,
              riskNote: `Market clash: ${c.reason}`,
            }
          }
        }
      }
    }
  }
  const combinedOdds = Number(picks.reduce((a, p) => a * Number(p.odds || 1), 1).toFixed(2))
  const riskyCount = picks.filter((p) => p.isRisky).length
  const fallbackAudit = `Loaded ${bmLabel(usedBookmaker)} code ${code}: ${picks.length} legs at ${combinedOdds.toFixed(2)}x.${clashCheck.hasClashes ? ` Heads up: ${clashCheck.clashes.length} clash/duplicate detected (${clashCheck.clashes[0].reason}).` : ''} ${riskyCount > 0 ? `${riskyCount} leg(s) flagged risky by the audit; tell me to drop or swap them.` : 'No leg was flagged risky by the audit (that is not a guarantee of winning).'}`
  const rawAuditReply = await generateNaturalReply(deps.callGemini || callGemini, {
    instruction: 'Briefly report the audit result for the loaded booking code in relaxed plain English. Always mention the exact code, bookmaker, leg count, combined odds, any market clashes, and risky leg count. Never promise wins.',
    factsJson: {
      code,
      bookmaker: bmLabel(usedBookmaker),
      legCount: picks.length,
      combinedOdds,
      riskyCount,
      clashes: clashCheck.clashes.map((c) => c.reason),
    },
    fallback: fallbackAudit,
  })
  const auditReply = rawAuditReply.includes(code) ? rawAuditReply : `${code}: ${rawAuditReply}`
  return {
    success: true,
    mode: 'code_audit',
    bookmaker: usedBookmaker,
    wantsBookingCode: false,
    reply: auditReply,
    slip: {
      title: `${bmLabel(usedBookmaker)} Code ${code} (${combinedOdds.toFixed(2)}x)`,
      combinedOdds,
      survivalProb: computeSlipWinChancePct(picks),
      slipMetrics: computeSlipMetrics(picks),
      clashes: clashCheck.clashes,
      picks,
    },
  }
}

export default async function handler(req, res, deps = {}) {
  const geminiImpl = deps.callGemini || callGemini
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const gwAuth = verifyGatewayRequest(req)
  if (!gwAuth.ok) {
    return res.status(401).json({ success: false, error: gwAuth.error })
  }

  let body = req.body || {}
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  const {
    message = '',
    history = [],
    currentPicks = [],
    imageBase64 = '',
    imageMimeType = 'image/jpeg',
    image = '',
    bookmaker = '',
  } = body
  const rawImage = String(imageBase64 || image || '').trim()
  const userText = String(message || '').trim()
  const activeBookmaker = resolveBookmaker(bookmaker, userText)
  const effectiveDeps = { ...deps, bookmaker: activeBookmaker }
  if (!userText && !rawImage) {
    return res.status(400).json({ success: false, error: 'Missing message or image' })
  }

  try {
    await loadAdaptiveMemory().catch(() => null)

    // 0. Multimodal Screenshot Identification & Live Audit
    if (rawImage) {
      const ssResult = await runScreenshotAudit(rawImage, imageMimeType, userText, effectiveDeps)
      return res.status(200).json({ bookmaker: activeBookmaker, ...ssResult })
    }

    // 0b. Booking code typed/pasted as text (SportyBet / Football.com)
    // Pure code -> load & audit directly. Combined "CODE instruction" -> load legs as active slip & route restText!
    let activeCurrentPicks = currentPicks
    let effectiveUserText = userText
    let effectiveBookmaker = activeBookmaker
    const parsedCode = parseBookingCodeAndInstruction(userText)
    if (parsedCode) {
      const codeResult = await runBookingCodeAudit(parsedCode.code, parsedCode.bookmaker, effectiveDeps)
      if (!parsedCode.restText || !codeResult.slip?.picks?.length) {
        return res.status(200).json(codeResult)
      }
      activeCurrentPicks = codeResult.slip.picks
      effectiveUserText = parsedCode.restText
      effectiveBookmaker = codeResult.bookmaker || activeBookmaker
    }

    const hasCurrentPicks = Array.isArray(activeCurrentPicks) && activeCurrentPicks.length > 0
    const heurIntent = parseBotIntent(effectiveUserText, { hasCurrentPicks })

    // 1. Explicit unsupported sport guard (tennis, cricket, UFC, virtuals, etc.)
    if (heurIntent.mode === 'unsupported_sport') {
      return res.status(200).json({
        success: true,
        mode: 'unsupported_sport',
        bookmaker: effectiveBookmaker,
        wantsBookingCode: false,
        sport: heurIntent.sport,
        reply: heurIntent.reply,
        slip: null,
      })
    }

    const sanitizedHistory = (Array.isArray(history) ? history : [])
      .slice(-6)
      .map((h) => `${h.role}: ${stripUserPii(String(h.text || '').slice(0, 260))}`)
      .join('\n')
    const sanitizedUserText = stripUserPii(effectiveUserText)
    const activeSlipSummary = hasCurrentPicks
      ? activeCurrentPicks
          .slice(0, 12)
          .map((p, idx) => `#${idx + 1} ${p.matchLabel || `${p.homeTeam || ''} vs ${p.awayTeam || ''}`}: ${p.market} @${p.odds}`)
          .join(' | ')
      : 'None'

    // 2. AI-FIRST Natural Language Command & Intent Interpreter (NEVER bypassed by rigid regex!)
    // Always let the LLM read the user's full message, conversation history, and active slip
    // so it understands exact instructions, booking-code preference, exact market requests,
    // and honestly refuses anything Odds Factory cannot fulfill.
    const aiIntent = await geminiImpl({
      prompt: `You are the primary natural-language brain and instruction interpreter for Odds Factory.
Your #1 job is OBEDIENCE AND HONESTY: understand EXACTLY what the human is asking for in plain, messy, casual, Nigerian/international English, follow-up replies, or complaints. NEVER force a generic slip if the user asked for something different or something we cannot do.

WHAT ODDS FACTORY CAN DO LIVE:
- Sports (3 ONLY): "football", "basketball" (NBA, NCAA, Euroleague, NBL, global), "ice_hockey" (NHL, KHL, IIHF, global).
- Bookmakers (2 ONLY): "sportybet" and "football" (Football.com). We CANNOT generate Bet9ja, 1xBet, BetKing, MSport, or Betway booking codes.
- Live Football Markets: 1X2, Double Chance, Draw No Bet, Early Payout (1UP/2UP/3UP, Any/Home/Away Team 1UP/2UP/3UP Yes or No — including dynamic Underdog/Favorite side selection), Over/Under Goals, GG/NG (BTTS), Team Totals, Handicaps/Asian Handicaps, Corners, Cards/Bookings, 1st/2nd Half markets, Clean Sheets, Win to Nil, Combos (AND / OR), Multigoals, Goals in a Row, Football.com GoalRush & EarlyGoals.
- Live Basketball Markets: Winner (incl. OT), Handicap/Spread (incl. OT), Over/Under Points (incl. OT), Home/Away Team Totals (full game & 1st half).
- Live Ice Hockey Markets: Winner (incl. OT & SO), 1X2 (Reg.), Double Chance (Reg.), Over/Under Goals, Team Totals, Handicap.
- WHAT WE CANNOT DO (MUST return mode:"cannot_fulfill"):
  - Any other sport (tennis, cricket, UFC/MMA, boxing, NFL, MLB, esports/virtuals, table tennis, horse racing).
  - Booking codes for unsupported bookmakers (Bet9ja, 1xBet, BetKing, MSport). NOTE: SportyBet and Football.com codes pasted as text are loaded and audited automatically BEFORE you see the message, so never refuse those.
  - Player prop markets we do not scan live (e.g. "Haaland to score a header", "LeBron 30+ points", "player shots/assists/tackles/cards"), 1-minute interval props, throw-ins, offsides, woodwork, or guaranteed/fixed/sure-win promises.

NIGERIAN & GLOBAL FOOTBALL / BETTING SLANG TO RECOGNIZE:
- "ov 1.5" / "2+ goals" / "at least 2 goals" -> Over 1.5 Goals; "ov 2.5" / "3+ goals" -> Over 2.5 Goals; "un 3.5" / "below 3.5" / "max 3 goals" -> Under 3.5 Goals.
- "fhg" / "1h ov 0.5" / "ht over 0.5" -> 1st Half Over 0.5 Goals; "shg" / "2h ov 0.5" -> 2nd Half Over 0.5 Goals.
- "weh" -> Win Either Half; "sbh" -> Score Both Halves; "draw refund" / "draw cancel" -> Draw No Bet (dnb).
- "no draw" / "12" / "anybody win" / "either team to win" -> Double Chance Home or Away (12).
- "no gg" / "one side score" -> BTTS No (NG).
- "hoops" / "baskets" -> "basketball"; "puck" -> "ice_hockey".
- "punter slip" / "disciplined slip" / "banker slip" / "steady slip" / "sure 2 odds" -> set isPunterSlip: true and riskProfile: "safe".
- "sleep game" / "goodnight odds" / "midnight slip" / "wake up to win" -> duration: "midnight".

CRITICAL INSTRUCTION RULES:
1. Classify the user's latest message into ONE of 5 modes:
   - "cannot_fulfill": The user asked for a sport, bookmaker code, or market/prop Odds Factory genuinely does NOT support live. Set "cannotFulfillReason" to a short, honest, friendly plain-text explanation of why we can't do that exact thing and what we CAN do instead. NEVER build a random substitute slip!
   - "qa": The user is chatting, thanking ("thanks", "nice"), quoting someone, sharing banter, venting about losses ("I haven't been winning lately"), asking what you have learned / are you training yourself / calibration / warehouse stats, asking why something happened, asking for advice/opinion, or reacting. NEVER build a slip or run a code audit when they are just talking, quoting, venting, or asking a question!
   - "edit_slip": The user wants to modify the Active Slip (remove a leg/team/risky picks, swap a game, change market on a leg or all legs). Only choose this if they actually want to edit a slip.
   - "parse_slip": ONLY if the user pasted specific real match names + selections to audit or book. Never put a normal sentence into homeTeam/awayTeam.
   - "build_ticket": The user is actively asking to generate/build/book picks or a slip right now (including follow-up corrections like "No, make it underdog team 2UP No on football.com").
2. KNOW WHEN THE USER WANTS A BOOKING CODE OR NOT ("wantsBookingCode"):
   - Set wantsBookingCode: true ONLY if they ask to book / get a code / generate a SportyBet or Football.com code (e.g. "book on football.com", "give me the code", "book 50 odds").
   - Set wantsBookingCode: false if they explicitly say NO code / don't book / just list the games / show picks first (e.g. "no code", "don't book yet", "just list the picks").
   - Set wantsBookingCode: null if they didn't specify either way.
3. DETECT BOOKMAKER ("bookmaker"):
   - "football" if they mention Football.com / football.com; "sportybet" if they mention SportyBet; else null.
4. DETECT SPORT(S) ("sports"):
   - Array from ["football","basketball","ice_hockey"]. Recognize NBA/NCAA/Euroleague teams (Lakers, Celtics, Warriors, etc.) as ["basketball"] and NHL teams (Oilers, Maple Leafs, Rangers, etc.) as ["ice_hockey"] even if the word basketball/hockey isn't typed!
5. STRICT MARKET OBEDIENCE:
   - Set strictMarketsOnly: true whenever the user asks for ONE specific market/option (e.g. "underdog team 2UP No", "only corners", "just over 2.5", "spreads only") so we NEVER sneak in other markets!
   - Set strictMarketsOnly: false when they ask for a mix, general odds ("100 odds basketball"), or list multiple markets with "and/or/etc/mix".

RETURN ONLY VALID JSON with applicable fields:
{
  "mode": "build_ticket" | "edit_slip" | "parse_slip" | "qa" | "cannot_fulfill",
  "cannotFulfillReason": string | null,
  "wantsBookingCode": true | false | null,
  "isPunterSlip": boolean,
  "bookmaker": "sportybet" | "football" | null,
  "sports": ["football" | "basketball" | "ice_hockey"],
  "targetOdds": number | null,
  "numGames": number | null,
  "duration": "today" | "today_tomorrow" | "midnight" | "weekend" | "3days" | "1week",
  "markets": ["ALL" | "match_result" | "early_payout" | "double_chance" | "goals" | "btts" | "dnb" | "handicap" | "corners" | "halves" | "team_goals" | "cards" | "shots" | "combos" | "specials"],
  "excludedMarkets": string[],
  "strictMarketIds": string[],
  "strictMarketsOnly": boolean,
  "exactMarketPhrase": string,
  "teamSideRule": "underdog" | "favorite" | "home" | "away" | "any" | null,
  "outcomePolarity": "yes" | "no" | null,
  "leagueFilters": string[],
  "teamFilters": string[],
  "top10Only": boolean,
  "riskProfile": "safe" | "balanced" | "booming",
  "editAction": "remove_leg" | "swap_leg" | "change_market" | "keep_safe" | "adjust_slip" | null,
  "targetLegIndex": number | null,
  "targetTeam": string | null,
  "keepGreenOnly": boolean,
  "legs": [{ "homeTeam": string, "awayTeam": string, "wantedMarket": string }]
}

Active Slip: ${activeSlipSummary}
Recent Conversation:
${sanitizedHistory || 'None'}

Latest User Message: "${sanitizedUserText.replace(/"/g, '\\"')}"`,
      json: true,
      temperature: 0.05,
      maxOutputTokens: 1200,
      timeoutMs: 8000,
    })

    const intent = mergeDeterministicAndAiIntent(heurIntent, aiIntent, effectiveUserText)
    const resolvedBookmaker = resolveBookmaker(intent.bookmaker || (parsedCode?.bookmaker || effectiveBookmaker), effectiveUserText)
    const resolvedDeps = { ...effectiveDeps, bookmaker: resolvedBookmaker }

    // Honest refusal when the user asked for something Odds Factory cannot actually fulfill
    if (intent.mode === 'cannot_fulfill') {
      const fallbackRefusal =
        'I cannot fulfill that exact request live on SportyBet / Football.com right now, so I will not substitute random picks you did not ask for. Tell me which Football, Basketball, or Ice Hockey market you want on SportyBet or Football.com instead.'
      return res.status(200).json({
        success: true,
        mode: 'cannot_fulfill',
        bookmaker: resolvedBookmaker,
        wantsBookingCode: false,
        reply: applyAiResponseGuardrails(intent.reason, fallbackRefusal),
        slip: null,
      })
    }

    // Carry over targetOdds / numGames from the most recent user message in history
    // when the user sends a follow-up market correction (e.g. "No, the option is underdog team 2UP No. Book on football.com")
    if (intent.mode === 'build_ticket' && !intent.targetOdds && !intent.numGames && Array.isArray(history) && history.length > 0) {
      const lastUserMsg = [...history].reverse().find((h) => h?.role === 'user' && h?.text)
      if (lastUserMsg?.text) {
        const prevOdds = parseTargetOddsFromText(lastUserMsg.text)
        const prevGamesM = String(lastUserMsg.text).toLowerCase().match(/(\d+)\s*(?:games|legs|matches|picks)\b/)
        if (prevOdds) intent.targetOdds = prevOdds
        if (prevGamesM) intent.numGames = parseInt(prevGamesM[1], 10)
      }
    }

    if (intent.mode === 'edit_slip') {
      const result = await runEditSlip({ ...intent, bookmaker: resolvedBookmaker }, effectiveUserText, activeCurrentPicks, resolvedDeps)
      return res.status(200).json({ bookmaker: resolvedBookmaker, wantsBookingCode: intent.wantsBookingCode ?? null, ...result })
    }

    if (intent.mode === 'parse_slip') {
      const result = await runParseAndAuditSlip(effectiveUserText, intent.legs, resolvedBookmaker, resolvedDeps)
      return res.status(200).json({ bookmaker: resolvedBookmaker, wantsBookingCode: intent.wantsBookingCode ?? null, ...result })
    }

    if (intent.mode === 'build_ticket') {
      const result = await runBuildTicket({ ...intent, bookmaker: resolvedBookmaker }, effectiveUserText, resolvedDeps)
      return res.status(200).json({ bookmaker: resolvedBookmaker, wantsBookingCode: intent.wantsBookingCode ?? null, ...result })
    }

    // Conversational QA grounded in active slip + full market rules catalog + real learning status (PII stripped)
    const contextPicks = Array.isArray(activeCurrentPicks) && activeCurrentPicks.length > 0
      ? activeCurrentPicks.slice(0, 15).map((p) => `- ${p.matchLabel}: ${p.market} @${p.odds} (${formatPickProbabilityLabel(p)}) — ${p.modelRationale || ''}`).join('\n')
      : 'No active slip attached.'
    const matchedRulesContext = formatMarketRulesContext(effectiveUserText, 4)
    const learningSummary = getLearningStatusSummary(getAdaptiveMemorySnapshot())
    const includeNewYearOnce = shouldIncludeNewYearGreeting({ history })
    const bmLabel = resolvedBookmaker === 'football' ? 'Football.com' : 'SportyBet'

    const qaAnswer = await geminiImpl({
      prompt: `You are Odds Factory — talk freely like a sharp, warm, honest human sports buddy who actually watches matches and chats naturally with people (not a stiff corporate bot).

${SYSTEM_GUARDRAILS_PROMPT}

WHAT ODDS FACTORY ACTUALLY COVERS (NEVER CONTRADICT):
- Sports (3): Football (full ML probability model + live form, head-to-head, goals, venue splits, injuries), Basketball (NBA, NCAA, Euroleague, NBL, global — winners, spreads, overs/unders, individual team totals, market-based), and Ice Hockey (NHL, IIHF, AHL, OHL, WHL, global — winners, 1X2, double chance, overs/unders, team totals, market-based).
- Active bookmaker for this user: ${bmLabel}. We directly support BOTH SportyBet and Football.com (live scraping, booking, and loading — and every generated booking code opens directly on both SportyBet and Football.com). If someone mentions Bet9ja/1xBet/BetKing/MSport, politely explain we book on SportyBet & Football.com, or invite them to drop a screenshot so we can read & rebuild it for them.
- Strict Midnight Overnight games: When asked for midnight / overnight / "till I wake up" games, we strictly filter 00:00–09:30 WAT overnight fixtures.
- Screenshot Identification: Users can drop a bet slip screenshot in Web Chat, Slip Audit, WhatsApp, or Telegram to scan, audit risk, and get a SportyBet / Football.com code.
- Market Rules Mastery: You know all SportyBet & Football.com football settlement rules (Early Payout 1UP/2UP/3UP, Any Team 2UP, Never Down, DrawSave, EarlyGoals 9:59/29:59/49:59 triggers, Home/Away No Bet, Goals in a Row, AND/OR Combos, Halves, Corners, Bookings yellow=1/10pts & red=2/25pts, Time Intervals, Player props, Overtime & Penalty Shootouts).
- Real Punter Slip Discipline: Explain honestly that a real disciplined punter slip keeps legs compact (2–5 correlated-free legs across strong leagues), avoids junk/trivia markets (Correct Score, Odd/Even, random draws), checks market clashes, and respects bankroll variance — sports betting always carries loss risk and nobody can guarantee wins.
- Unsupported sports: Tennis, Cricket, NFL, MLB, UFC, Virtuals, Esports aren't live yet — say so casually and offer Football, Basketball, or Ice Hockey instead.

VERIFIED SELF-LEARNING & CALIBRATION STATUS (quote ONLY these exact facts when asked what you have learned or how you retrain; never claim unreviewed self-modifying code or guaranteed wins):
${learningSummary}
${includeNewYearOnce ? '\nSEASONAL NOTE (ONE-TIME ONLY): Today is New Year 2027 and this is the very first message of the chat. You may weave in ONE brief, natural "Happy New Year!" greeting if it fits smoothly — keep it casual and never overdo it.' : '\nSEASONAL NOTE: Do NOT say Happy New Year again unless the user explicitly says it first.'}
${matchedRulesContext ? `\nVERIFIED SPORTYBET / FOOTBALL.COM SETTLEMENT RULES RELEVANT TO THIS QUESTION:\n${matchedRulesContext}\nExplain these rules in friendly, easy-to-understand human language.` : ''}

Active Slip Context:
${contextPicks}

Conversation History:
${(history || []).slice(-8).map((h) => `${h.role}: ${stripUserPii(h.text)}`).join('\n') || 'None yet.'}

Latest Message: ${sanitizedUserText}`,
      json: false,
      temperature: 0.72,
      maxOutputTokens: 1000,
      timeoutMs: 8500,
    })

    const fallbackQa = includeNewYearOnce
      ? 'Happy New Year! I’m right here — tell me what Football, Basketball, or Ice Hockey games you’re eyeing, ask how any SportyBet / Football.com market settles, or drop a code/screenshot and we’ll break it down.'
      : 'I’m here — tell me what Football, Basketball, or Ice Hockey slip you want to look at, ask how any market works, or drop a SportyBet / Football.com code or screenshot.'

    return res.status(200).json({
      success: true,
      mode: 'qa',
      bookmaker: activeBookmaker,
      reply: applyAiResponseGuardrails(qaAnswer, fallbackQa),
      slip: null,
    })
  } catch (err) {
    console.error('Chat API error:', err)
    return res.status(500).json({ success: false, error: err?.message || 'Chat engine error' })
  }
}
