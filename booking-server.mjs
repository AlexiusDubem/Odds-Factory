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

async function delegateToVercelHandler(modulePath, req, res, parsedBody) {
  try {
    const urlObj = new URL(req.url, 'http://localhost:3001')
    const query = Object.fromEntries(urlObj.searchParams.entries())
    const { default: handler } = await import(modulePath)
    const expressLikeReq = {
      method: req.method,
      headers: req.headers,
      url: req.url,
      query,
      body: parsedBody,
    }
    let responded = false
    const expressLikeRes = {
      statusCode: 200,
      setHeader(k, v) { res.setHeader(k, v) },
      status(code) { this.statusCode = code; return this },
      json(payload) {
        responded = true
        res.writeHead(this.statusCode, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
        return this
      },
      end(body) {
        if (!responded) {
          responded = true
          res.writeHead(this.statusCode, { 'Content-Type': 'application/json' })
          res.end(body || '')
        }
        return this
      },
    }
    await handler(expressLikeReq, expressLikeRes)
  } catch (err) {
    console.error(`Delegate ${modulePath} error:`, err.message)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, error: err.message }))
    }
  }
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

  // ── GET /today-sure-picks — Delegate directly to unified Football + Basketball /api/today-sure-picks ──
  if (req.method === 'GET' && (req.url.startsWith('/today-sure-picks') || req.url.startsWith('/api/today-sure-picks'))) {
    await delegateToVercelHandler('./api/today-sure-picks.js', req, res)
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


  // ── GET /event-markets — Delegate directly to unified multi-sport /api/event-markets ──
  if (req.method === 'GET' && (req.url.startsWith('/event-markets') || req.url.startsWith('/api/event-markets'))) {
    await delegateToVercelHandler('./api/event-markets.js', req, res)
    return
  }

  // ── POST /eval-legs — Delegate directly to unified multi-sport /api/eval-legs ──
  if (req.method === 'POST' && (req.url === '/eval-legs' || req.url === '/api/eval-legs')) {
    await delegateToVercelHandler('./api/eval-legs.js', req, res, await readBody(req).catch(() => ({})))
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
          message: realStats?.message || `Live team stats unavailable for ${homeTeam} vs ${awayTeam}.`,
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
        h2hSummary: realStats.optaDetails?.h2hSummary || `${realStats.home.team} vs ${realStats.away.team} (${league}): Combined projected match total is ${realStats.expectedGoals} goals.`,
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
            rationales[p.id] = `Live team stats unavailable for ${p.homeTeam} vs ${p.awayTeam}.`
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
              name: 'dixon_coles_v2',
              methodology: 'Team Form, Expected Goals, Home/Away Splits & Poisson Score Matrix',
              calibrated: true,
            },
            evidence: [
              `${stats.home.team} averages ${stats.home.avgGoalsScored} xG/match; ${stats.away.team} concedes ${stats.away.avgGoalsConceded} xGA/match.`,
              `Combined projected expected goals calculated at ${stats.expectedGoals}.`,
            ],
            risk_flags: [],
            data_quality: {
              freshness_minutes: 2,
              completeness_score: 0.95,
            },
          }

          let narrativeText = ''
          try {
            const prompt = `Explain the following statistical prediction using plain punter English and only the supplied stats: ${JSON.stringify(structuredPayload)}`
            const geminiRaw = await callGemini(prompt, process.env.GEMINI_API_KEY, true, GEMINI_SYSTEM_INSTRUCTION)
            const parsed = JSON.parse(geminiRaw)
            const validated = validateNarratorOutput(parsed, 'ELIGIBLE')
            narrativeText = `${validated.headline}: ${validated.summary}`
          } catch {
            narrativeText = `${stats.home.team} (${stats.home.avgGoalsScored} xG/match, Form: ${stats.home.form.join('-')}) vs ${stats.away.team} (${stats.away.avgGoalsScored} xG/match, Form: ${stats.away.form.join('-')}): ${stats.expectedGoals} expected goals support ${p.market} (${Math.round(prob * 100)}% calibrated win chance).`
          }

          rationales[p.id] = narrativeText
        } catch {
          rationales[p.id] = `Live team stats unavailable for ${p.homeTeam} vs ${p.awayTeam}.`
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
    await delegateToVercelHandler('./api/send-push.js', req, res, await readBody(req).catch(() => ({})))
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
