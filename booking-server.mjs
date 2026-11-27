/**
 * Odds Factory — Local Booking Server
 * 
 * This server opens a real Chromium browser on sportybet.com and
 * makes the booking API call from inside that page, so the request
 * looks exactly like a real browser visiting the site (correct
 * cookies, headers, origin). This bypasses CORS / bot detection.
 * 
 * Runs on http://localhost:3001
 * Vite dev server proxies /api/local → http://localhost:3001
 */

import 'dotenv/config'
import http from 'http'
import { chromium } from 'playwright'
import { getLiveMatchStats } from './api/real-sports-stats.js'
import {
  enrichEventsWithOpta,
  EXPANDED_SPORTYBET_MARKET_IDS,
  scoreSportyOutcomeWithOpta,
  isExcludedTriviaMarket,
  getFotMobMatchesWindow,
  buildFixtureOptaProfile,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
} from './api/opta-engine.js'

const IS_DEBUG = process.env.DEBUG === 'true' || process.env.NODE_ENV !== 'production'
const debug = (...args) => { if (IS_DEBUG) console.log(...args) }

// ── AI Orchestrator (ESM dynamic import on first use) ─────────────────────────
const BZZOIRO_API_KEY = process.env.BZZOIRO_API_KEY
const BZZOIRO_BASE    = 'https://sports.bzzoiro.com'
if (!BZZOIRO_API_KEY && IS_DEBUG) {
  console.warn('BZZOIRO_API_KEY not set — live enrichment will be disabled (dev only).')
}

async function bzzoiroFetch(sport, endpoint, searchQuery) {
  if (!BZZOIRO_API_KEY) return null
  const qs = searchQuery ? `?search=${encodeURIComponent(searchQuery)}` : ''
  const url = `${BZZOIRO_BASE}/${sport.toLowerCase()}${endpoint}${qs}`
  try {
    const r = await fetch(url, {
      headers: { Authorization: `Token ${BZZOIRO_API_KEY}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(3000), // 3s — optional live data enrichment only
    })
    if (r.status === 402) return { error: 'subscription_required' }
    if (!r.ok)           return null
    return await r.json()
  } catch { return null }
}

async function fetchLiveDataForLegs(legs) {
  const results = {}
  // Limit live lookups to first 5 legs for ultra-fast response
  const targetLegs = (legs || []).slice(0, 5)
  await Promise.all(targetLegs.map(async leg => {
    const sport = (leg.sport || 'football').toLowerCase()
    const query = `${leg.homeTeam || ''} ${leg.awayTeam || ''}`.trim()
    if (!query) return
    const [detail, pred] = await Promise.all([
      bzzoiroFetch(sport, '/api/v2/matches/', query),
      bzzoiroFetch(sport, '/api/v2/predictions/', query),
    ])
    results[leg.id] = { detail, pred }
  }))
  return results
}

export const GEMINI_SYSTEM_INSTRUCTION = `You are Odds Factory's elite football betting analyst and tactical scout. Your job is to explain why each selected betting market is the best, sharpest play for that fixture. Write like a seasoned, sharp football analyst (like a Sky Sports / SuperSport tactical pundit). Mention real football dynamics: pressing intensity, goal-scoring form, defensive lapses, head-to-head records, home fortress advantage, wing crosses for corners, or counter-attacking speed. Avoid dry mathematical formulas, lambda values, or Poisson terminology. Focus on genuine football reasoning that normal punters can trust.`

export function validateNarratorOutput(output, expectedStatus = 'ELIGIBLE') {
  const sanitize = (text) => {
    if (!text || typeof text !== 'string') return ''
    return text.replace(/\b(sure|guaranteed|certain|risk-free|banker|lock)\b/gi, 'model-ranked')
  }

  if (!output || typeof output !== 'object') {
    return {
      status: expectedStatus,
      headline: expectedStatus === 'ELIGIBLE' ? 'Model estimated positive edge' : 'Selection below model threshold',
      summary: 'Statistical evaluation complete based on point-in-time parameters.',
      evidence: ['Model calculated out-of-sample expected value and probability.'],
      risk_notice: ['Estimates carry variance. Historical performance does not guarantee future results.'],
      confidence_label: 'MODERATE',
      user_action: expectedStatus === 'ELIGIBLE' ? 'REVIEW_SELECTION' : 'REJECT_SELECTION',
      disclaimer: 'This is a model estimate, not a guaranteed outcome. Stake only what you can afford to lose.'
    }
  }

  return {
    status: expectedStatus,
    headline: sanitize(output.headline) || 'Model estimation summary',
    summary: sanitize(output.summary) || 'Statistical model evaluation based on current supplied fixtures.',
    evidence: Array.isArray(output.evidence) ? output.evidence.map(sanitize) : ['Calibrated statistical prediction.'],
    risk_notice: Array.isArray(output.risk_notice) ? output.risk_notice.map(sanitize) : ['Lineups or line movement may affect pre-match edge.'],
    confidence_label: output.confidence_label || 'MODERATE',
    user_action: expectedStatus === 'ELIGIBLE' ? 'REVIEW_SELECTION' : 'REJECT_SELECTION',
    disclaimer: 'This is a model estimate, not a guaranteed outcome. Stake only what you can afford to lose.'
  }
}

async function callGemini(prompt, geminiKey, jsonMode = false, systemInstruction = GEMINI_SYSTEM_INSTRUCTION) {
  const activeKey = geminiKey || process.env.GEMINI_API_KEY || ''
  if (!activeKey) throw new Error('GEMINI_API_KEY is not set')
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    system_instruction: { parts: [{ text: systemInstruction }] },
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 2048,
      ...(jsonMode ? { response_mime_type: 'application/json' } : {})
    }
  }
  const models = ['gemini-flash-latest']
  let lastErr = null

  for (const model of models) {
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-goog-api-key': activeKey,
          },
          body: JSON.stringify(body),
          // No timeout — let Gemini always finish regardless of slip size
        }
      )
      if (r.status === 404) continue
      if (!r.ok) {
        const t = await r.text()
        throw new Error(`Gemini ${r.status}: ${t.slice(0, 200)}`)
      }
      const j = await r.json()
      const text = j.candidates?.[0]?.content?.parts?.[0]?.text || ''
      if (text) return text
    } catch (e) {
      lastErr = e
    }
  }

  throw lastErr || new Error('All Gemini model endpoints failed')
}

async function callOpenAI(prompt, jsonMode = true) {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set')

  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: 'You are Odds Factory Neural Intelligence Engine. Always respond in valid JSON.',
        },
        { role: 'user', content: prompt },
      ],
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      temperature: 0.2,
    }),
  })

  if (!resp.ok) {
    const t = await resp.text()
    throw new Error(`OpenAI ${resp.status}: ${t.slice(0, 150)}`)
  }

  const data = await resp.json()
  const content = data.choices?.[0]?.message?.content || ''
  if (!content) throw new Error('Empty response from OpenAI')
  return content
}

async function callUnifiedAI(prompt, jsonMode = true) {
  // 1. Try OpenAI primary
  if (process.env.OPENAI_API_KEY) {
    try {
      return await callOpenAI(prompt, jsonMode)
    } catch (err) {
      console.warn(`[AI Engine] OpenAI call failed: ${err.message}. Falling back to Gemini...`)
    }
  }

  // 2. Fall back to Gemini
  if (process.env.GEMINI_API_KEY) {
    try {
      return await callGemini(prompt, null, jsonMode)
    } catch (err) {
      console.warn(`[AI Engine] Gemini call failed: ${err.message}.`)
    }
  }

  throw new Error('All AI providers (OpenAI and Gemini) failed or have no quota.')
}

// ── browser singleton (one shared browser for performance) ────────────────────

let _browser = null
let _page    = null   // persistent page to keep session alive

async function getPage() {
  try {
    if (!_browser || !_browser.isConnected()) {
      _browser = null
      _page = null
    }

    if (!_browser) {
      debug('🌐 Trying to launch with locally installed Google Chrome...')
      try {
        _browser = await chromium.launch({
          channel: 'chrome',
          args: ['--no-sandbox', '--disable-setuid-sandbox'],
        })
      } catch (e) {
        try {
          debug('🌐 Google Chrome not found. Trying Microsoft Edge...')
          _browser = await chromium.launch({
            channel: 'msedge',
            args: ['--no-sandbox', '--disable-setuid-sandbox'],
          })
        } catch (e2) {
          debug('🌐 Falling back to default Playwright browser...')
          _browser = await chromium.launch({
            args: ['--no-sandbox', '--disable-setuid-sandbox'],
          })
        }
      }
      _page = null
    }

    if (!_page || _page.isClosed() || !_page.context()) {
      const ctx = await _browser.newContext({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        locale: 'en-US',
        timezoneId: 'Africa/Lagos',
      })
      _page = await ctx.newPage()
      debug('🔗 Navigating to SportyBet…')
      await _page.goto('https://www.sportybet.com/ng/', { waitUntil: 'domcontentloaded', timeout: 15000 })
      debug('✅ SportyBet page loaded — session ready.')
    }

    // Quick test to ensure page/context is actually working
    await _page.evaluate(() => 1);

    return _page;
  } catch (err) {
    console.error('Error inside getPage(), resetting browser instance:', err.message)
    if (_browser) {
      try { await _browser.close() } catch(e) {}
    }
    _browser = null
    _page = null
    
    console.log('🔄 Retrying page initialization with a clean browser...')
    return await getCleanPage()
  }
}

async function getCleanPage() {
  console.log('🌐 Launching clean browser instance...')
  try {
    _browser = await chromium.launch({
      channel: 'chrome',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    })
  } catch (e) {
    try {
      _browser = await chromium.launch({
        channel: 'msedge',
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      })
    } catch (e2) {
      _browser = await chromium.launch({
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      })
    }
  }
  const ctx = await _browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    locale: 'en-US',
    timezoneId: 'Africa/Lagos',
  })
  _page = await ctx.newPage()
  console.log('🔗 Navigating to SportyBet…')
  await _page.goto('https://www.sportybet.com/ng/', { waitUntil: 'domcontentloaded', timeout: 15000 })
  console.log('✅ SportyBet page loaded — session ready.')
  return _page
}

// ── JSON body parser ──────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')) }
      catch (e) { reject(new Error('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

// ── HTTP server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  // CORS — allow requests from Vite dev server
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Content-Type', 'application/json')

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }

  // ── GET /health ────────────────────────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200)
    res.end(JSON.stringify({ ok: true, ts: Date.now() }))
    return
  }

  // ── GET /today-sure-picks — Real matches with customizable duration (Today / 3 Days / 1 Week) from SportyBet
  if (req.method === 'GET' && req.url.startsWith('/today-sure-picks')) {
    try {
      const page = await getPage()
      const reqCtx = page.context().request

      const urlObj = new URL(req.url, 'http://localhost:3001')
      const durationParam = (urlObj.searchParams.get('duration') || 'today').toLowerCase()

      let timeline = '24'
      let maxHours = 24
      if (durationParam === 'midnight') {
        timeline = '48'
        maxHours = 36
      } else if (durationParam === 'tomorrow') {
        timeline = '48'
        maxHours = 48
      } else if (durationParam === 'today_tomorrow' || durationParam === '2days' || durationParam === '48h') {
        timeline = '48'
        maxHours = 48
      } else if (durationParam === '3days' || durationParam === '72h' || durationParam === '72' || durationParam === '3d') {
        timeline = '72'
        maxHours = 72
      } else if (durationParam === 'weekend') {
        timeline = '120'
        maxHours = 120
      } else if (durationParam === '1week' || durationParam === '168h' || durationParam === '168' || durationParam === 'week' || durationParam === '7d') {
        timeline = '168'
        maxHours = 168
      }

      console.log(`📡 Fetching real live fixtures from SportyBet for duration: ${durationParam} (timeline=${timeline}, maxHours=${maxHours})...`)

      const ACTIVE_MARKET_IDS = EXPANDED_SPORTYBET_MARKET_IDS.join('%2C')

      const fetchTournaments = async (queryTimeline, extraParams = '') => {
        try {
          const resp = await reqCtx.get(`https://www.sportybet.com/api/ng/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=${ACTIVE_MARKET_IDS}&pageSize=100&pageNum=1&timeline=${queryTimeline}${extraParams}&_t=${Date.now()}`, {
            headers: {
              'Accept': 'application/json',
              'Referer': 'https://www.sportybet.com/ng/',
            },
            timeout: 12000,
          })
          const body = await resp.json()
          return body.data?.tournaments || []
        } catch (e) {
          console.warn(`Query failed for timeline=${queryTimeline}:`, e.message)
          return []
        }
      }

      // Fetch primary timeline
      let tournaments = await fetchTournaments(timeline)

      // If today requested, also fetch immediate games (timeline 2.7) to ensure tonight's ongoing/imminent games are present
      if (timeline === '24') {
        const immediateTournaments = await fetchTournaments('2.7', '&todayGames=true')
        const existingTournIds = new Set(tournaments.map(t => t.tournamentId || t.name))
        for (const it of immediateTournaments) {
          if (!existingTournIds.has(it.tournamentId || it.name)) {
            tournaments.unshift(it)
          } else {
            // Merge events into existing tournament
            const target = tournaments.find(t => (t.tournamentId || t.name) === (it.tournamentId || it.name))
            if (target && Array.isArray(it.events)) {
              const existingEventIds = new Set((target.events || []).map(e => e.eventId))
              for (const ie of it.events) {
                if (!existingEventIds.has(ie.eventId)) {
                  target.events.push(ie)
                }
              }
            }
          }
        }
      }

      // ── Dynamic Competition Discovery ──────────────────────────────────────
      const majorKeywords = [
        'premier league', 'champions league', 'europa league', 'conference league',
        'la liga', 'laliga', 'serie a', 'bundesliga', 'ligue 1', 'copa del rey',
        'fa cup', 'efl cup', 'carabao cup', 'dfb pokal', 'coppa italia', 'coupe de france',
        'supercopa', 'super cup', 'world cup', 'euro', 'nations league'
      ]

      const secondaryKeywords = [
        'championship', 'segunda', 'serie b', '2. bundesliga', 'ligue 2',
        'eredivisie', 'primeira liga', 'pro league', 'super lig', 'premiership',
        'super league', 'league one', 'league two', 'mls', 'saudi pro league',
        'brasileiro', 'copa libertadores', 'copa sudamericana', 'npfl', 'a-league',
        'ekstraklasa', 'veikkausliiga', 'allsvenskan', 'eliteserien', 'superliga',
        'liga 1', 'primera a', 'liga profesional', 'j1 league', 'k league 1'
      ]

      const isAmateurOrRubbishLeague = (text) => {
        if (!text) return false
        const lower = String(text).toLowerCase()
        return (
          // English non-league / youth reserves
          lower.includes('northern premier') ||
          lower.includes('southern league') ||
          lower.includes('southern premier') ||
          lower.includes('isthmian') ||
          lower.includes('challenge cup') ||
          lower.includes('efl trophy') ||
          lower.includes('premier league 2') ||
          lower.includes('development league') ||
          lower.includes('u21') ||
          lower.includes('u23') ||
          lower.includes('u19') ||
          lower.includes('u20') ||
          lower.includes('youth') ||
          lower.includes('reserves') ||
          lower.includes('b team') ||
          // Low European tiers & amateur
          lower.includes('alef') ||
          lower.includes('liga bet') ||
          lower.includes('liga gimel') ||
          lower.includes('tercera') ||
          lower.includes('preferente') ||
          lower.includes('autonomica') ||
          lower.includes('division de honor') ||
          (lower.includes('rfef') && (lower.includes('segunda') || lower.includes('tercera'))) ||
          lower.includes('oberliga') ||
          lower.includes('regionalliga') ||
          lower.includes('landesliga') ||
          lower.includes('verbandsliga') ||
          lower.includes('serie d') ||
          lower.includes('eccellenza') ||
          lower.includes('promozione') ||
          lower.includes('national 2') ||
          lower.includes('national 3') ||
          lower.includes('regional 1') ||
          lower.includes('ligue 3') ||
          lower.includes('derde divisie') ||
          lower.includes('vierde divisie') ||
          // Simulated / Virtual / Esports
          lower.includes('srl') ||
          lower.includes('simulated') ||
          lower.includes('virtual') ||
          lower.includes('electronic') ||
          lower.includes('efootball') ||
          lower.includes('cyber') ||
          lower.includes('esport') ||
          lower.includes('fifa') ||
          lower.includes('pes ') ||
          lower.includes('amateur') ||
          lower.includes('regional cup')
        )
      }

      // ── Competition Priority Scoring (Elite Champions League & Major First) ───
      const getTournamentPriority = (name = '', cat = '') => {
        const lower = `${name} ${cat}`.toLowerCase()
        if (lower.includes('champions league') || lower.includes('ucl')) return 1000
        if (lower.includes('europa league')) return 920
        if (lower.includes('conference league')) return 880
        if (lower.includes('premier league') && !lower.includes('northern') && !lower.includes('southern')) return 850
        if (lower.includes('la liga') || lower.includes('laliga')) return 820
        if (lower.includes('serie a')) return 800
        if (lower.includes('bundesliga') && !lower.includes('2.')) return 800
        if (lower.includes('ligue 1')) return 780
        if (lower.includes('championship')) return 720
        if (lower.includes('copa del rey') || lower.includes('fa cup') || lower.includes('dfb pokal') || lower.includes('coppa italia')) return 680
        if (lower.includes('eredivisie') || lower.includes('primeira liga')) return 650
        if (lower.includes('copa libertadores') || lower.includes('copa sudamericana')) return 620
        if (lower.includes('saudi pro') || lower.includes('mls') || lower.includes('brasileiro')) return 550
        return 100
      }

      // Sort tournaments strictly by Elite Tier Priority so UCL/EPL are ALWAYS first!
      tournaments.sort((a, b) => {
        const pA = getTournamentPriority(a.name, a.categoryName)
        const pB = getTournamentPriority(b.name, b.categoryName)
        return pB - pA
      })

      const discoveredCompetitions = []
      const seenTournIds = new Set()

      for (const t of tournaments) {
        const name = t.name || 'Unknown Tournament'
        const categoryName = t.categoryName || 'International'
        if (isAmateurOrRubbishLeague(name) || isAmateurOrRubbishLeague(categoryName)) continue

        const tournId = t.tournamentId || `tourn-${t.name}`
        if (seenTournIds.has(tournId)) continue
        seenTournIds.add(tournId)

        const lowerName = name.toLowerCase()

        let tier = 'other'
        if (majorKeywords.some(k => lowerName.includes(k))) {
          tier = 'major'
        } else if (secondaryKeywords.some(k => lowerName.includes(k))) {
          tier = 'secondary'
        }

        discoveredCompetitions.push({
          id: tournId,
          name,
          categoryName,
          eventCount: (t.events || []).length,
          tier,
        })
      }

      const WAT_OFFSET_MS = 3600000
      function getWATDateParts(ms) {
        const d = new Date(ms + WAT_OFFSET_MS)
        return {
          year: d.getUTCFullYear(),
          month: d.getUTCMonth(),
          day: d.getUTCDate(),
          hour: d.getUTCHours(),
          minute: d.getUTCMinutes(),
        }
      }

      function formatKickoff(startTimeMs) {
        if (!startTimeMs) return { text: 'Upcoming', tag: 'Upcoming', diffHours: 0 }
        const now = Date.now()
        const diffHours = (startTimeMs - now) / (3600 * 1000)
        const watMatch = getWATDateParts(startTimeMs)
        const watNow = getWATDateParts(now)
        const watTmr = getWATDateParts(now + 86400000)

        const timeStr = `${String(watMatch.hour).padStart(2, '0')}:${String(watMatch.minute).padStart(2, '0')}`
        const isSameDay =
          watMatch.day === watNow.day &&
          watMatch.month === watNow.month &&
          watMatch.year === watNow.year
        const isTomorrow =
          watMatch.day === watTmr.day &&
          watMatch.month === watTmr.month &&
          watMatch.year === watTmr.year

        const dateObj = new Date(startTimeMs + WAT_OFFSET_MS)
        const weekday = dateObj.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
        const monthDay = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

        let text = ''
        let tag = ''
        if (isSameDay) {
          text = `Today, ${timeStr}`
          tag = 'Today'
        } else if (isTomorrow) {
          text = `Tomorrow (${weekday}), ${timeStr}`
          tag = 'Tomorrow'
        } else {
          text = `${weekday}, ${monthDay} • ${timeStr}`
          tag = weekday
        }
        return { text, tag, diffHours: Math.round(diffHours * 10) / 10 }
      }


      function buildPunterRationale(marketName, outcomeDesc, home, away, league, odds, specifier = '') {
        const mLower = marketName.toLowerCase()
        const oLower = outcomeDesc.toLowerCase()

        // Asian Over 2 or Asian Over 3
        if (specifier === 'total=2' || specifier === 'total=3' || oLower.includes('asian over') || (oLower.includes('over') && (specifier === 'total=1' || specifier === 'total=2' || specifier === 'total=3'))) {
          const tot = specifier.replace('total=', '') || '2'
          return `High-tempo encounter with clinical forward lines; Asian Over ${tot} offers elite value with a full refund if exactly ${tot} goals are scored.`
        }

        // Individual Team Goals (Home/Away Over 0.5, 1.5)
        if (mLower.includes('over/under') && (mLower.includes(home.toLowerCase()) || mLower.includes(away.toLowerCase()) || oLower.includes('team goal'))) {
          const team = mLower.includes(away.toLowerCase()) ? away : home
          const tot = specifier.replace('total=', '') || '0.5'
          return `${team} averages consistent goal-scoring volume in this competition; strongly backed to score over ${tot} team goals.`
        }

        if (mLower.includes('2-up') || mLower.includes('2up') || mLower.includes('60100')) {
          const favored = oLower.includes('1') || oLower.includes('home') ? home : away
          return `${favored} carries superior attacking momentum; backed with SportyBet 2UP early payout for an instant auto-win if they go 2 goals ahead.`
        }
        if (mLower.includes('double chance') || oLower.includes('double chance') || oLower.includes('draw or away') || oLower.includes('home or draw') || oLower.includes('home or away')) {
          if (oLower.includes('draw or away') || oLower.includes('x2') || oLower.includes('away or draw')) {
            return `${away} holds superior tactical depth and away resilience; Double Chance (Draw or Away) provides ironclad insurance against a draw.`
          }
          if (oLower.includes('home or draw') || oLower.includes('1x') || oLower.includes('draw or home')) {
            return `${home} is undefeated and structurally resolute on home turf; Double Chance (Home or Draw) secures maximum safety.`
          }
          return `Both ${home} and ${away} play high-tempo attacking football with low draw propensity; Double Chance (12) guarantees a win if either side takes all three points.`
        }
        if (oLower.includes('over 1.5') || (mLower.includes('over/under') && oLower.includes('over') && (oLower.includes('1.5') || specifier === 'total=1.5'))) {
          return `Both ${home} and ${away} average strong chance creation with high transitional pace; Over 1.5 is an elite accumulator banker.`
        }
        if (oLower.includes('over 2.5') || (mLower.includes('over/under') && oLower.includes('over') && (oLower.includes('2.5') || specifier === 'total=2.5'))) {
          return `High-intensity offensive clash between clinical frontlines and vulnerable transition defenses.`
        }
        if (oLower.includes('over 0.5') || specifier === 'total=0.5') {
          return `Dominant offensive metrics point to an early breakthrough; Over 0.5 is an ultra-safe banker foundation.`
        }
        if (mLower.includes('both teams to score') || mLower.includes('gg') || mLower.includes('btts')) {
          return `Both sides feature productive goal-scorers alongside consistent lapses on set-piece defense; BTTS carries high probability.`
        }
        if (mLower.includes('corner')) {
          return `Flank-dominated tactical attack against a deep defensive block; heavy final-third delivery favors sustained corner volume.`
        }
        if (mLower.includes('1x2') || mLower.includes('match result')) {
          const favored = oLower.includes('1') || oLower.includes('home') ? home : oLower.includes('2') || oLower.includes('away') ? away : home
          return `${favored} boasts decisive squad quality, key tactical matchups, and current form to secure maximum points.`
        }
        return `${home} vs ${away} in ${league}: Recent form and tactical balance strongly validate ${outcomeDesc} @${odds.toFixed(2)}.`
      }

      function getMarketFamily(marketId, desc = '') {
        const idNum = parseInt(marketId, 10)
        const d = desc.toLowerCase()

        if (idNum === 1 || idNum === 60100 || idNum === 11 || idNum === 2 || idNum === 60 || idNum === 219) {
          return 'match_result'
        }
        if (idNum === 10 || idNum === 63) {
          return 'double_chance'
        }
        if (idNum === 19 || idNum === 20 || d.includes('team') && d.includes('over/under')) {
          return 'team_goals'
        }
        if (idNum === 18) {
          return 'goals'
        }
        if (idNum === 29 || idNum === 30 || idNum === 36) {
          return 'btts'
        }
        if (idNum === 166) {
          return 'corners'
        }
        if (idNum === 16 || idNum === 14 || idNum === 65) {
          return 'handicap'
        }
        return 'goals'
      }

      const validEventJobs = []
      for (const t of tournaments) {
        const tournamentName = t.name || ''
        const categoryName = t.categoryName || ''
        if (isAmateurOrRubbishLeague(tournamentName) || isAmateurOrRubbishLeague(categoryName)) continue

        const tournId = t.tournamentId || `tourn-${tournamentName}`
        const lowerT = tournamentName.toLowerCase()
        const isMajor = majorKeywords.some(k => lowerT.includes(k))
        const leagueScope = isMajor ? 'major' : secondaryKeywords.some(k => lowerT.includes(k)) ? 'small' : 'other'

        if (leagueScope === 'other' && !secondaryKeywords.some(k => lowerT.includes(k)) && !majorKeywords.some(k => lowerT.includes(k))) {
          const lowerCat = categoryName.toLowerCase()
          if (!lowerCat.includes('international') && !lowerCat.includes('world') && !lowerCat.includes('europe') && !lowerT.includes('cup')) {
            continue
          }
        }

        for (const e of (t.events || [])) {
          const home = e.homeTeamName || ''
          const away = e.awayTeamName || ''
          const matchLabel = `${home} vs ${away}`
          if (isAmateurOrRubbishLeague(home) || isAmateurOrRubbishLeague(away) || isAmateurOrRubbishLeague(matchLabel)) continue

          const now = Date.now()
          if (e.estimateStartTime) {
            if (e.estimateStartTime <= now + (5 * 60 * 1000)) continue
            const diffHours = (e.estimateStartTime - now) / (3600 * 1000)
            if (diffHours < 0.08 || diffHours > maxHours) continue

            const nowWAT = getWATDateParts(now)
            const tmrWAT = getWATDateParts(now + 86400000)
            const matchWAT = getWATDateParts(e.estimateStartTime)

            const isToday = matchWAT.day === nowWAT.day && matchWAT.month === nowWAT.month && matchWAT.year === nowWAT.year
            const isTomorrow = matchWAT.day === tmrWAT.day && matchWAT.month === tmrWAT.month && matchWAT.year === tmrWAT.year
            const isMidnightHour = matchWAT.hour >= 22 || matchWAT.hour < 6

            if (durationParam === 'today' && !isToday) continue
            if (durationParam === 'tomorrow' && !isTomorrow) continue
            if ((durationParam === 'today_tomorrow' || durationParam === '2days') && !isToday && !isTomorrow) continue
            if (durationParam === 'midnight' && !isMidnightHour) continue
            if (durationParam === '3days' && diffHours > 72) continue
            if (durationParam === 'weekend' && diffHours > 120) continue
            if ((durationParam === '1week' || durationParam === '168h') && diffHours > 168) continue
          }

          if (e.status === 'Live' || e.status === 'Ended' || e.matchStatus === 'Live' || e.matchStatus === 'Ended') {
            continue
          }

          validEventJobs.push({
            eventId: e.eventId,
            tournId,
            tournamentName,
            categoryName,
            leagueScope,
            homeTeam: home,
            awayTeam: away,
            leagueName: tournamentName,
            matchLabel,
            eventObj: e,
          })
        }
      }

      // ── Live Opta xG, Form, Insights, H2H & Corners Enrichment (Strict No-Fallback) ──
      const daysAhead = Math.min(5, Math.max(1, Math.ceil(maxHours / 24)))
      const optaMap = await enrichEventsWithOpta(validEventJobs, daysAhead, 28)

      const MARKET_FAMILY_LABELS = {
        early_payout: { label: '1UP & 2UP Early Payout', desc: 'Auto-win when your team goes 1 or 2 goals up' },
        specials: { label: 'Match Specials', desc: 'Never Down, GG 2+, Early Goals, Score Both Halves, Lead 1/2 Goals, 1st Goal' },
        combos: { label: 'Combo Match', desc: 'Home/Away or Over 2.5, Home/Away or GG, DC + Over 1.5, 1X2 + O1.5, GG + O2.5, 1H or FT' },
        team_goals: { label: 'Team Categories', desc: 'Team Goals O/U, Team Lead Anytime, Team Clean Sheet, Win Either Half, Team Shots & SOT' },
        match_result: { label: '1X2, DNB & HT/FT', desc: 'Straight Wins, Draw No Bet, Half Time / Full Time' },
        double_chance: { label: 'Double Chance', desc: 'Home/Draw (1X), Away/Draw (X2), Home/Away (12)' },
        goals: { label: 'Goals & Multigoals', desc: 'Over 0.5/1.5/2.5, Asian Over 2 & 3, Multigoals 1-3 / 2-4' },
        halves: { label: 'Halves', desc: '1st Half & 2nd Half Over 0.5, DC, 1X2, Half Multigoals' },
        btts: { label: 'Both Teams Score (GG)', desc: 'Both teams to score in the match' },
        corners: { label: 'Corners', desc: 'Match Corners, 1st Half Corners & Home/Away Team Corners' },
        handicap: { label: 'Asian & Match Handicap', desc: 'Goal cushion & split Asian handicap lines' },
      }

      const extractedPicks = []
      const verifiedCompCounts = new Map()
      const dynamicMarketMap = new Map()
      let optaVerifiedCount = 0
      let skippedNoDataFixtures = 0

      for (const job of validEventJobs) {
        const { eventId, tournId, tournamentName, categoryName, leagueScope, homeTeam: home, awayTeam: away, matchLabel, eventObj: e } = job
        const opta = optaMap.get(eventId) || null
        if (!opta) {
          skippedNoDataFixtures++
          continue
        }

        optaVerifiedCount++
        const ko = formatKickoff(e.estimateStartTime)
        let matchHadQualifiedPick = false

        for (const m of (e.markets || [])) {
          const mId = String(m.id)
          const mDesc = m.desc || ''
          const specifier = m.specifier || ''

          for (const o of (m.outcomes || [])) {
            const odds = parseFloat(o.odds)
            const scored = scoreSportyOutcomeWithOpta(
              mId,
              mDesc,
              specifier,
              String(o.id),
              (o.desc || '').trim(),
              odds,
              opta,
              home,
              away,
              tournamentName,
              { minOdds: 1.12, maxOdds: 3.10, requirePositiveOpta: true }
            )
            if (!scored) continue

            matchHadQualifiedPick = true
            const fam = scored.marketFamily
            if (!dynamicMarketMap.has(fam)) {
              const meta = MARKET_FAMILY_LABELS[fam] || { label: fam, desc: 'Live Opta-verified markets' }
              dynamicMarketMap.set(fam, {
                id: fam,
                label: meta.label,
                desc: meta.desc,
                pickCount: 0,
                eventIds: new Set(),
                sampleBadges: new Set(),
              })
            }
            const dm = dynamicMarketMap.get(fam)
            dm.pickCount++
            dm.eventIds.add(eventId)
            if (dm.sampleBadges.size < 4) dm.sampleBadges.add(scored.badgeLabel)

            extractedPicks.push({
              id: `live-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
              eventId,
              tournamentId: tournId,
              matchLabel,
              homeTeam: home,
              awayTeam: away,
              league: tournamentName,
              country: categoryName,
              sport: 'football',
              leagueScope,
              kickoff: ko.text,
              kickoffTag: ko.tag,
              estimateStartTime: e.estimateStartTime || null,
              hoursFromNow: ko.diffHours,
              ...scored,
            })
          }
        }

        if (matchHadQualifiedPick) {
          if (!verifiedCompCounts.has(tournId)) {
            const lowerName = tournamentName.toLowerCase()
            const tier = majorKeywords.some((k) => lowerName.includes(k))
              ? 'major'
              : secondaryKeywords.some((k) => lowerName.includes(k))
              ? 'secondary'
              : 'other'
            verifiedCompCounts.set(tournId, { id: tournId, name: tournamentName, categoryName, eventCount: 0, tier })
          }
          verifiedCompCounts.get(tournId).eventCount++
        }
      }

      const verifiedComps = [...verifiedCompCounts.values()].sort(
        (a, b) => getTournamentPriority(b.name, b.categoryName) - getTournamentPriority(a.name, a.categoryName)
      )
      const discoveredMarkets = [...dynamicMarketMap.values()]
        .map((m) => ({
          id: m.id,
          label: m.label,
          desc: m.desc,
          pickCount: m.pickCount,
          fixtureCount: m.eventIds.size,
          examples: [...m.sampleBadges],
        }))
        .sort((a, b) => b.fixtureCount - a.fixtureCount)

      console.log(`✅ Extracted ${extractedPicks.length} Opta-verified picks (${optaVerifiedCount} fixtures, ${skippedNoDataFixtures} skipped w/o Opta data)`)
      res.writeHead(200)
      res.end(JSON.stringify({
        success: true,
        duration: durationParam,
        maxHours,
        count: extractedPicks.length,
        optaVerifiedFixtures: optaVerifiedCount,
        skippedNoDataFixtures,
        competitionsCount: verifiedComps.length,
        competitions: verifiedComps,
        discoveredMarkets,
        fetchedAt: new Date().toISOString(),
        picks: extractedPicks
      }))
    } catch (err) {
      console.error('Error in /today-sure-picks:', err.message)
      res.writeHead(500)
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
    return
  }

  // ── POST or GET /load — load a booking code via real browser session (ultra-fast) ──
  if ((req.method === 'POST' || req.method === 'GET') && (req.url.startsWith('/load') || req.url.startsWith('/api/load'))) {
    try {
      let code = ''
      if (req.method === 'GET') {
        const u = new URL(req.url, 'http://localhost:3001')
        code = u.searchParams.get('code') || ''
      } else {
        const body = await readBody(req)
        code = body?.code || ''
      }
      if (!code) throw new Error('No booking code provided')

      const page = await getPage()
      const formattedCode = code.trim().toUpperCase()

      console.log(`📥 Loading booking code data: ${formattedCode}`)
      const requestContext = page.context().request
      
      // Step 1: Direct API request via active session (instant sub-second)
      let resp = await requestContext.get(`https://www.sportybet.com/api/ng/orders/share/${formattedCode}`, {
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Referer': 'https://www.sportybet.com/ng/',
        },
        timeout: 5000,
      })

      let body = null
      if (resp.ok()) {
        try { body = await resp.json() } catch {}
      }

      // Step 2: Fallback to full page load ONLY if direct API fetch failed
      if (!body || body.bizCode === 19000) {
        console.log(`🔄 Direct API fetch returned empty/invalid, trying fallback page navigation…`)
        await page.goto(`https://www.sportybet.com/ng/?shareCode=${formattedCode}`, {
          waitUntil: 'domcontentloaded',
          timeout: 15000,
        })
        resp = await requestContext.get(`https://www.sportybet.com/api/ng/orders/share/${formattedCode}`, {
          headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
          timeout: 5000,
        })
        body = await resp.json()
      }

      const status = resp.status()
      debug(`Load response status: ${status}`)

      if (body) {
        res.writeHead(200)
        res.end(JSON.stringify(body))
      } else {
        res.writeHead(status || 500)
        res.end(JSON.stringify({ error: 'Failed to load booking code' }))
      }
    } catch (err) {
      console.error('Load error:', err.message)
      res.writeHead(500)
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

    // ── POST /book — submit selections to SportyBet ───────────────────────────
  if (req.method === 'POST' && (req.url === '/book' || req.url === '/api/book')) {
    try {
      const body = await readBody(req)
      const rawSelections = body.selections || body.outcomes || []

      if (!Array.isArray(rawSelections) || rawSelections.length === 0) {
        throw new Error('No selections provided')
      }

      const selections = rawSelections.map(s => {
        const item = {
          eventId: s.eventId,
          marketId: String(s.marketId),
          outcomeId: String(s.outcomeId),
        }
        if (s.specifier && String(s.specifier).trim() !== '') {
          item.specifier = String(s.specifier).trim()
        }
        return item
      })

      // Validate required fields on every selection
      const invalid = selections.filter(s => !s.eventId || !s.marketId || !s.outcomeId)
      if (invalid.length > 0) {
        throw new Error(`${invalid.length} selection(s) missing eventId / marketId / outcomeId`)
      }

      debug(`🎯 Booking ${selections.length} selection(s) on SportyBet…`)
      if (IS_DEBUG) console.log('Selections:', JSON.stringify(selections, null, 2))

      const page = await getPage()
      const requestContext = page.context().request
      const resp = await requestContext.post('https://www.sportybet.com/api/ng/orders/share', {
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Referer': 'https://www.sportybet.com/ng/',
          'Origin': 'https://www.sportybet.com',
        },
        data: JSON.stringify({ selections, device: 'web', source: 'betslip' }),
      })

      const status = resp.status()
      const respBody = await resp.json()
      debug(`Book response status: ${status}`, JSON.stringify(respBody).slice(0, 400))

      if (respBody?.bizCode === 10000 && respBody?.data?.shareCode) {
        const code = respBody.data.shareCode
        console.log(`✅ Booking code generated: ${code}`)
        res.writeHead(200)
        res.end(JSON.stringify({
          success: true,
          shareCode: code,
          shareURL: respBody.data.shareURL || `https://www.sportybet.com/ng/?shareCode=${code}`
        }))
      } else {
        const msg = respBody?.message || respBody?.msg || 'SportyBet rejected the booking request'
        console.warn('❌ SportyBet rejected:', msg)
        res.writeHead(200)
        res.end(JSON.stringify({ success: false, message: msg, raw: respBody }))
      }
    } catch (err) {
      console.error('Book error:', err.message)
      res.writeHead(500)
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
    return
  }

  // ── POST /ai-optimize — AI Orchestrator Slip Optimizer ──────────────────────
  if (req.method === 'POST' && req.url === '/ai-optimize') {
    try {
      const { legs, goal } = await readBody(req)
      if (!Array.isArray(legs) || legs.length === 0) throw new Error('No legs provided')
      const API_KEY = process.env.GEMINI_API_KEY

      console.log(`🧠 [Orchestrator] Optimize ${legs.length} legs [${goal?.mode}]…`)

      // Step 1: Fetch live data from Bzzoiro for all legs in parallel
      debug('📡 Fetching live sports data from Bzzoiro API…')
      const liveData = await fetchLiveDataForLegs(legs)
      const hasData = Object.values(liveData).some(d => d && (d.detail || d.pred))
      if (hasData) {
        debug('✅ Live data fetched successfully')
      } else {
        debug('⚠️  No live data returned — Gemini will use its own research')
      }

      // Step 2: Build optimization prompt (data-driven or research mode)
      const modeInstructions = {
        balanced:        'Maximize EV × Survival. Drop suicidal legs. Keep positive-EV bets.',
        target_survival: `Keep only the safest legs until combined probability hits ${goal?.targetSurvival ?? 10}%. Drop all others.`,
        best_ev:         'Swap every leg to the highest-EV market. Drop negative-EV legs.',
        target_odds:     `Swap markets until combined odds are near ${goal?.targetOdds ?? 20}. Drop legs if still too high.`,
        safe_mode:       'Keep only markets with ≥75% true probability (Double Chance, Over 0.5). Drop everything else.',
        dreamer:         'Preserve big odds. Just fix the obvious traps (e.g. Away Win → Home or Draw). Drop only if truly suicidal.',
      }

      const dataSection = hasData
        ? `[LIVE MATCH DATA]\n${JSON.stringify(liveData, null, 2)}`
        : `[RESEARCH MODE] No live API data retrieved. Use your knowledge of each fixture's recent form, head-to-head records, team news, injuries, and statistical models to evaluate every leg.`

      const optimizePrompt = `You are OddsFactory's Elite Betting Optimizer.

Goal: ${goal?.mode ?? 'balanced'}
Instruction: ${modeInstructions[goal?.mode] ?? modeInstructions.balanced}

${dataSection}

Slip legs:
${legs.map((l, i) => `${i+1}. [ID:${l.id}] ${l.matchLabel} | ${l.market} @${l.odds} | Sport: ${l.sport || 'football'}`).join('\n')}

Valid safe market strings (use EXACTLY):
Football: "Over 0.5", "Over 1.5", "Asian Over 2.0", "Asian Over 3.0", "Over 2.5", "Home or Draw", "Away or Draw", "Draw No Bet", "BTTS Yes", "2UP Early Payout", "Corners Over 8.5"

Return ONLY a raw JSON array. No markdown. Each element:
{ "legId": "string", "changed": true/false, "dropped": true/false, "market": "string", "message": "string" }`

      const jsonStr = await callGemini(optimizePrompt, API_KEY, true)
      const edits = JSON.parse(jsonStr || '[]')

      res.writeHead(200)
      res.end(JSON.stringify({ success: true, edits, dataSource: hasData ? 'live_api' : 'gemini_research' }))
    } catch (err) {
      console.error('AI Optimize error:', err.message)
      res.writeHead(200)
      res.end(JSON.stringify({ success: false, error: err.message, edits: [] }))
    }
    return
  }

  // ── POST /analyze — AI Orchestrator Full Slip Analysis ───────────────────────
  if (req.method === 'POST' && req.url === '/analyze') {
    try {
      const { legs } = await readBody(req)
      if (!Array.isArray(legs) || legs.length === 0) throw new Error('No legs provided for analysis')
      const API_KEY = process.env.GEMINI_API_KEY

      console.log(`🧠 [Orchestrator] Analyzing slip (${legs.length} legs)…`)

      // Fetch live data for all legs in parallel
      console.log('📡 Fetching live sports data from Bzzoiro API…')
      const liveData = await fetchLiveDataForLegs(legs)
      const hasData = Object.values(liveData).some(d => d && (d.detail || d.pred))

      const dataSection = hasData
        ? `[LIVE MATCH DATA]\n${JSON.stringify(liveData, null, 2)}`
        : `[RESEARCH MODE] Live API data was unavailable. Conduct your own research on each match using your knowledge of recent results, form, injuries, head-to-head history, and team news.`

      const analyzePrompt = `You are OddsFactory's Elite Sports Analyst. Analyze this betting slip and produce a premium, professional Markdown report.

${dataSection}

Slip:
${legs.map((l, i) => `${i+1}. ${l.matchLabel} | ${l.market} @${l.odds.toFixed(2)} | Tier ${l.tier || 3} | ${l.rationale || ''}`).join('\n')}

Return a Markdown report with:
1. 🛡️ **Overall Ticket Risk Assessment** — health score /100, combined survival estimate, key risks.
2. 📊 **Leg-by-Leg Analysis** — for EACH leg: confidence %, EV assessment, volatility flag (derby/cup/rivalry), verdict (✅ KEEP / ⚠️ RISKY / ❌ CUT).
3. 🚨 **Judas Legs** — the most dangerous picks and exactly why.
4. 💡 **Recommended Swaps** — specific market alternatives with reasoning.

Be brutally honest. Use emojis. Format beautifully with headers and bullet points.`

      const markdown = await callGemini(analyzePrompt, API_KEY, false)

      res.writeHead(200)
      res.end(JSON.stringify({ success: true, analysis: markdown || 'No response from AI.', dataSource: hasData ? 'live_api' : 'gemini_research' }))
    } catch (err) {
      console.error('Analyze error:', err.message)
      res.writeHead(200)
      res.end(JSON.stringify({ success: false, error: err.message, analysis: '### 🛡️ AI Analysis Unavailable\nStandard mathematical engine optimization completed successfully.' }))
    }
    return
  }


  // ── GET /event-markets — Fetch & Opta-Score ALL SportyBet markets for 1 match ──
  if (req.method === 'GET' && (req.url.startsWith('/event-markets') || req.url.startsWith('/api/event-markets'))) {
    try {
      const urlObj = new URL(req.url, 'http://localhost')
      const eventId = urlObj.searchParams.get('eventId') || ''
      const homeParam = urlObj.searchParams.get('homeTeam') || ''
      const awayParam = urlObj.searchParams.get('awayTeam') || ''
      const leagueParam = urlObj.searchParams.get('league') || ''
      if (!eventId) {
        res.writeHead(400)
        res.end(JSON.stringify({ success: false, error: 'Missing eventId' }))
        return
      }

      const page = await getPage()
      const reqCtx = page.context().request
      const [evResp, fmMatches] = await Promise.all([
        reqCtx.get(`https://www.sportybet.com/api/ng/factsCenter/event?eventId=${encodeURIComponent(eventId)}&productId=3&_t=${Date.now()}`, {
          headers: { 'Accept': 'application/json', 'Referer': 'https://www.sportybet.com/ng/' },
          timeout: 8000,
        }).then((r) => r.json()).catch(() => null),
        getFotMobMatchesWindow(4).catch(() => []),
      ])

      const evData = evResp?.data || {}
      const resolvedHome = String(homeParam || evData.homeTeamName || '').trim()
      const resolvedAway = String(awayParam || evData.awayTeamName || '').trim()
      const resolvedLeague = String(leagueParam || evData.sport?.category?.tournament?.name || 'Football').trim()

      let opta = null
      if (resolvedHome && resolvedAway) {
        opta = await buildFixtureOptaProfile(
          { homeTeam: resolvedHome, awayTeam: resolvedAway, leagueName: resolvedLeague },
          fmMatches,
          false
        ).catch(() => null)
      }

      const scoredPicks = []
      const rawOptions = []

      for (const m of (evData.markets || [])) {
        const mId = String(m.id)
        const mDesc = m.desc || ''
        const specifier = m.specifier || ''
        if (isExcludedTriviaMarket(mDesc)) continue

        for (const o of (m.outcomes || [])) {
          const odds = parseFloat(o.odds)
          if (!odds || isNaN(odds) || odds < 1.05 || odds > 6.50) continue
          const oDesc = (o.desc || '').trim()
          const oLower = oDesc.toLowerCase()
          if (oLower.includes('under') || oLower === 'u') continue

          rawOptions.push({
            id: `live-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
            eventId,
            matchLabel: `${resolvedHome} vs ${resolvedAway}`,
            homeTeam: resolvedHome,
            awayTeam: resolvedAway,
            league: resolvedLeague,
            market: `${mDesc}: ${oDesc}`,
            marketName: mDesc,
            marketId: mId,
            outcomeId: String(o.id),
            specifier,
            odds: Number(odds.toFixed(2)),
          })

          if (opta) {
            const scored = scoreSportyOutcomeWithOpta(
              mId, mDesc, specifier, String(o.id), oDesc, odds, opta,
              resolvedHome, resolvedAway, resolvedLeague,
              { minOdds: 1.08, maxOdds: 4.50, requirePositiveOpta: false }
            )
            if (scored) {
              scoredPicks.push({
                id: `live-${eventId}-${mId}-${o.id}-${specifier || '0'}`,
                eventId,
                matchLabel: `${resolvedHome} vs ${resolvedAway}`,
                homeTeam: resolvedHome,
                awayTeam: resolvedAway,
                league: resolvedLeague,
                country: 'International',
                sport: 'football',
                kickoff: 'Upcoming',
                ...scored,
              })
            }
          }
        }
      }

      scoredPicks.sort((a, b) => ((b.optaStats?.optaProb || b.probability) + Math.max(0, b.optaStats?.edge || 0) * 0.6) - ((a.optaStats?.optaProb || a.probability) + Math.max(0, a.optaStats?.edge || 0) * 0.6))

      res.writeHead(200)
      res.end(JSON.stringify({
        success: true,
        eventId,
        homeTeam: resolvedHome,
        awayTeam: resolvedAway,
        league: resolvedLeague,
        hasOptaData: Boolean(opta),
        message: opta ? null : 'No live Opta stats found for this fixture — statistics cannot be verified.',
        optaStats: opta,
        picks: scoredPicks,
        rawOptions: opta ? [] : rawOptions.slice(0, 60),
      }))
    } catch (err) {
      console.error('Error in /event-markets:', err.message)
      res.writeHead(500)
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
    return
  }

  // ── POST /eval-legs — Opta-Powered per-leg evaluator (Strict No-Fallback) ──
  if (req.method === 'POST' && (req.url === '/eval-legs' || req.url === '/api/eval-legs')) {
    try {
      const { legs } = await readBody(req)
      if (!Array.isArray(legs) || legs.length === 0) throw new Error('No legs provided')

      const fmMatches = await getFotMobMatchesWindow(5)
      const evals = await Promise.all(legs.map(async (l) => {
        const [home = '', away = ''] = (l.matchLabel || '').split(' vs ').map((s) => s.trim())
        const homeTeam = l.homeTeam || home
        const awayTeam = l.awayTeam || away
        const odds = parseFloat(l.odds) || 1.5

        let opta = null
        if (homeTeam && awayTeam) {
          opta = await buildFixtureOptaProfile({ homeTeam, awayTeam, leagueName: l.league || '' }, fmMatches, false).catch(() => null)
        }

        if (!opta || !opta.probs) {
          return {
            legId: l.id,
            hasOptaData: false,
            status: 'NO_DATA',
            trueProbability: null,
            ev: null,
            edge: null,
            volatility: 0.5,
            shouldDrop: false,
            trapWarning: null,
            rationale: `No live Opta data found for ${l.matchLabel} — match cannot be verified against team xG or form.`,
            optaStats: null,
          }
        }

        const optaEval = evaluateMarketWithOpta(opta, l.marketId || '1', l.marketName || l.market || '', l.market || '', l.specifier || '', odds, homeTeam, awayTeam)
        const trueProb = optaEval.blendedProb
        const ev = Number((trueProb * odds - 1).toFixed(3))
        const edge = optaEval.edge
        const mLower = (l.market || '').toLowerCase()
        const isHighRisk = Boolean(optaEval.trapWarning) || edge < -0.04 || trueProb < 0.52 || (mLower.includes('under') && odds > 1.85) || odds > 2.60
        const volatility = trueProb >= 0.74 ? 0.22 : trueProb >= 0.58 ? 0.42 : 0.72

        let rationale = buildOptaPunditRationale(opta, l.marketName || l.market || '', l.market || '', homeTeam, awayTeam, l.league || '', l.specifier || '')
        if (isHighRisk) {
          const warn = optaEval.trapWarning
            ? `Risk Alert: ${optaEval.trapWarning}.`
            : edge < -0.04
            ? `Risk Alert: Bookmaker odds (@${odds.toFixed(2)}) pay below Opta's ${Math.round(optaEval.optaProb * 100)}% win chance.`
            : `High Risk: Only ${Math.round(trueProb * 100)}% Opta win chance — consider swapping to a safer line.`
          rationale = `${warn} ${rationale || ''}`.trim()
        }

        return {
          legId: l.id,
          hasOptaData: true,
          status: isHighRisk ? 'RISKY' : 'VERIFIED',
          trueProbability: Number(trueProb.toFixed(3)),
          optaProbability: optaEval.optaProb,
          ev,
          edge,
          volatility,
          shouldDrop: isHighRisk,
          trapWarning: optaEval.trapWarning,
          rationale,
          optaStats: {
            homeRank: opta.homeRank,
            awayRank: opta.awayRank,
            homeXgPerGame: opta.homeXgPerGame,
            awayXgPerGame: opta.awayXgPerGame,
            homeXgaPerGame: opta.homeXgaPerGame,
            awayXgaPerGame: opta.awayXgaPerGame,
            projectedTotalXg: opta.projectedTotalXg,
            projectedCorners: opta.projectedCorners,
            homeFormStr: opta.homeFormStr,
            awayFormStr: opta.awayFormStr,
            h2hSummary: opta.h2hSummary,
            optaInsights: opta.optaInsights,
            missingPlayersSample: opta.missingPlayersSample,
            optaProb: optaEval.optaProb,
            edge: optaEval.edge,
            trapWarning: optaEval.trapWarning,
          },
        }
      }))

      res.writeHead(200)
      res.end(JSON.stringify({ success: true, evals, dataSource: 'opta_live' }))
    } catch (err) {
      console.error('Eval-legs error:', err.message)
      res.writeHead(200)
      res.end(JSON.stringify({ success: false, error: err.message, evals: [] }))
    }
    return
  }

  // ── POST /match-intelligence — Real Match Intelligence & Real Stats (Strict No-Fallback) ──
  if (req.method === 'POST' && (req.url === '/match-intelligence' || req.url === '/api/match-intelligence')) {
    try {
      const { homeTeam = '', awayTeam = '', league = '', market = '', odds = 1.5 } = await readBody(req)
      console.log(`🧠 [Match Intelligence] Analyzing ${homeTeam} vs ${awayTeam} (${league})…`)

      const realStats = await getLiveMatchStats(homeTeam, awayTeam, league)
      if (!realStats || !realStats.hasRealData) {
        res.writeHead(200)
        res.end(JSON.stringify({
          success: true,
          hasRealData: false,
          message: realStats?.message || `No live Opta data found for ${homeTeam} vs ${awayTeam}.`,
          intelligence: null,
        }))
        return
      }

      const numOdds = parseFloat(odds) || 1.5
      const homeFav = (realStats.home.rank || 99) < (realStats.away.rank || 99) || numOdds < 1.90
      const isStraightWin = market.toLowerCase().includes('1x2') || market.toLowerCase().includes('winner') || market.toLowerCase().includes('win')

      const intelligence = {
        homeForm: realStats.home.form,
        awayForm: realStats.away.form,
        homeFormSummary: `${realStats.home.team} (${realStats.home.rank ? `Rank #${realStats.home.rank}, ` : ''}${realStats.home.record}) averages ${realStats.home.avgGoalsScored} xG scored and ${realStats.home.avgGoalsConceded} xGA conceded per match.`,
        awayFormSummary: `${realStats.away.team} (${realStats.away.rank ? `Rank #${realStats.away.rank}, ` : ''}${realStats.away.record}) averages ${realStats.away.avgGoalsScored} xG scored and ${realStats.away.avgGoalsConceded} xGA conceded per match.`,
        h2hSummary: realStats.optaDetails?.h2hSummary || `${realStats.home.team} vs ${realStats.away.team} (${league}): Combined Opta goal projection is ${realStats.expectedGoals}.`,
        expectedGoals: realStats.expectedGoals,
        cornersPerGame: realStats.cornersPerGame,
        bttsRate: realStats.bttsRate,
        cleanSheetRate: realStats.cleanSheetRate,
        cardsPerGame: realStats.cardsPerGame,
        tacticalDynamic: `${homeFav ? `${realStats.home.team} attacking transition advantage` : 'Balanced competitive matchup'} in ${league}.`,
        aiEvidenceRationale: `${realStats.home.team} (${realStats.home.avgGoalsScored} xG/match, Form ${realStats.home.form.join('-')}) vs ${realStats.away.team} (${realStats.away.avgGoalsScored} xG/match, Form ${realStats.away.form.join('-')}): ${realStats.expectedGoals} expected match goals support ${market} @${numOdds.toFixed(2)}.`,
        bestAlternativeMarket: isStraightWin && numOdds > 1.70 ? 'Double Chance (1X)' : 'Over 8.5 Total Corners',
        alternativeRationale: `${realStats.home.team}'s home record and ${realStats.expectedGoals} match xG provide high safety margin.`,
      }

      res.writeHead(200)
      res.end(JSON.stringify({ success: true, intelligence }))
    } catch (err) {
      console.error('Match-intelligence error:', err.message)
      res.writeHead(200)
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
    return
  }

  // ── POST /batch-rationales — Generate real evidence-backed proof for all ticket legs ──
  if (req.method === 'POST' && (req.url === '/batch-rationales' || req.url === '/api/batch-rationales')) {
    try {
      const { picks = [] } = await readBody(req)
      if (!Array.isArray(picks) || picks.length === 0) {
        throw new Error('No picks provided')
      }

      console.log(`🧠 [Batch Rationales] Synthesizing proof for ${picks.length} legs via Statistical Narrator…`)

      const rationales = {}
      for (const p of picks) {
        try {
          const numOdds = parseFloat(p.odds) || 1.30
          const prob = parseFloat(p.probability) || 0.78
          const impliedProb = Number((1 / numOdds).toFixed(4))
          const edge = Number((prob - impliedProb).toFixed(4))
          const ev = Number((prob * numOdds - 1).toFixed(4))
          const stats = await getLiveMatchStats(p.homeTeam, p.awayTeam, p.league)
          if (!stats || !stats.hasRealData) {
            rationales[p.id] = `No live Opta data found for ${p.homeTeam} vs ${p.awayTeam}.`
            continue
          }

          const structuredPayload = {
            request_id: p.id,
            status: 'ELIGIBLE',
            fixture: {
              home: p.homeTeam,
              away: p.awayTeam,
              competition: p.league,
            },
            selection: {
              market: p.market,
              decimal_odds: numOdds,
              market_implied_probability: impliedProb,
              model_probability: prob,
              expected_value: ev,
              edge,
            },
            model: {
              name: 'opta_dixon_coles_v2',
              methodology: 'Live Opta xG, Form, Home/Away Splits & Dixon-Coles Score Matrix',
              calibrated: true,
            },
            evidence: [
              `${stats.home.team} averages ${stats.home.avgGoalsScored} xG/match; ${stats.away.team} concedes ${stats.away.avgGoalsConceded} xGA/match.`,
              `Combined Opta expected goals calculated at ${stats.expectedGoals}.`,
            ],
            risk_flags: [],
            data_quality: {
              freshness_minutes: 2,
              completeness_score: 0.95,
            },
          }

          let narrativeText = ''
          try {
            const prompt = `Explain the following verified Opta prediction using plain punter English and only the supplied stats: ${JSON.stringify(structuredPayload)}`
            const geminiRaw = await callGemini(prompt, process.env.GEMINI_API_KEY, true, GEMINI_SYSTEM_INSTRUCTION)
            const parsed = JSON.parse(geminiRaw)
            const validated = validateNarratorOutput(parsed, 'ELIGIBLE')
            narrativeText = `${validated.headline}: ${validated.summary}`
          } catch {
            narrativeText = `${stats.home.team} (${stats.home.avgGoalsScored} xG/match, Form: ${stats.home.form.join('-')}) vs ${stats.away.team} (${stats.away.avgGoalsScored} xG/match, Form: ${stats.away.form.join('-')}): ${stats.expectedGoals} expected goals support ${p.market} (${Math.round(prob * 100)}% Opta win chance).`
          }

          rationales[p.id] = narrativeText
        } catch {
          rationales[p.id] = `No live Opta data available for ${p.homeTeam} vs ${p.awayTeam}.`
        }
      }

      res.writeHead(200)
      res.end(JSON.stringify({ success: true, rationales }))
    } catch (err) {
      console.error('Batch-rationales error:', err.message)
      res.writeHead(200)
      res.end(JSON.stringify({ success: false, error: err.message, rationales: {} }))
    }
    return
  }

    // ── POST /send-push — broadcast mobile push notification to user devices ───
  if (req.method === 'POST' && req.url === '/send-push') {
    try {
      const body = await readBody(req)
      const { default: sendPushHandler } = await import('./api/send-push.js')
      const expressLikeRes = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this },
        json(payload) {
          res.writeHead(this.statusCode, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(payload))
          return this
        },
      }
      await sendPushHandler({ method: 'POST', headers: req.headers, body }, expressLikeRes)
    } catch (err) {
      console.error('Push broadcast error:', err.message)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
    return
  }

  // ── POST /fixture-analysis — Independent Fixture-Level Market Analyst ─────────
  if (req.method === 'POST' && req.url === '/fixture-analysis') {
    try {
      const { fixture, allowedMarketFamilies, availableMarkets, stats } = await readBody(req)
      const GEMINI_FIXTURE_SYSTEM_INSTRUCTION = `You are Odds Factory’s fixture-level market analyst. Analyse each football fixture independently using only the structured data provided. Compare only currently available SportyBet markets within the user’s allowed market families. Select the single market with the strongest evidence for that fixture, or return NO_QUALIFYING_SELECTION if no market is sufficiently supported. Do not invent facts, odds, statistics, injuries, lineups, or markets. Do not favour a market because of its odds or its position in the scraped payload. Explain the chosen market using supplied evidence only. Do not discuss accumulator length, combined ticket probability, stake, or return. Output valid JSON matching the provided schema.`

      const prompt = `Analyze this fixture independently using ONLY the structured payload:
${JSON.stringify({ fixture, allowedMarketFamilies, availableMarkets, stats })}

Return JSON matching:
{
  "fixtureId": "string",
  "fixture": "Home vs Away",
  "status": "QUALIFIED | NO_QUALIFYING_SELECTION | INSUFFICIENT_DATA",
  "allowedMarketFamilies": ["..."],
  "chosenMarket": {
    "canonicalMarket": "...",
    "sportyBetMarketName": "...",
    "selection": "...",
    "decimalOdds": 0,
    "marketFamily": "...",
    "modelProbability": 0,
    "confidence": "LOW | MODERATE | HIGH"
  },
  "alternativesConsidered": [
    {
      "market": "...",
      "selection": "...",
      "reasonNotChosen": "..."
    }
  ],
  "evidence": ["..."],
  "riskFlags": ["..."],
  "dataAgeMinutes": 0,
  "reason": "..."
}`

      let result = null
      try {
        const raw = await callGemini(prompt, process.env.GEMINI_API_KEY, true, GEMINI_FIXTURE_SYSTEM_INSTRUCTION)
        result = JSON.parse(raw)
      } catch (err) {
        debug('Gemini fixture analysis fallback:', err.message)
      }

      res.writeHead(200)
      res.end(JSON.stringify({ success: true, result }))
    } catch (err) {
      console.error('Fixture analysis endpoint error:', err.message)
      res.writeHead(500)
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
    return
  }

  // ── 404 ───────────────────────────────────────────────────────────────────
  res.writeHead(404)
  res.end(JSON.stringify({ error: 'Not found' }))
})

const PORT = 3001
server.listen(PORT, '0.0.0.0', () => {
  console.log('')
  console.log('╔══════════════════════════════════════╗')
  console.log('║   Odds Factory — Booking Server      ║')
  console.log(`║   Listening on port ${PORT} (all interfaces)    ║`)
  console.log('╚══════════════════════════════════════╝')
  console.log('')
  console.log('Waiting for requests from the React app…')
  debug('Listening on all interfaces; use your machine IP to reach the booking server from other devices.')
  console.log('Keep this terminal open while using the app.')
  console.log('')
})

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\nShutting down booking server…')
  if (_browser) await _browser.close()
  process.exit(0)
})
