import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { validateScreenshotInput, parseBetSlipScreenshot } from '../screenshot-parser.js'
import { callGeminiVision } from '../gemini-client.js'
import chatHandler from '../../chat.js'

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this },
    setHeader() {},
    json(d) { this.body = d; return this },
  }
}

test('validateScreenshotInput validates mime types, data URIs, and 6 MB size limit', () => {
  const okDataUri = validateScreenshotInput({ imageBase64: `data:image/png;base64,${TINY_PNG_B64}` })
  assert.equal(okDataUri.ok, true)
  assert.equal(okDataUri.mimeType, 'image/png')
  assert.equal(okDataUri.cleanBase64, TINY_PNG_B64)

  const badMime = validateScreenshotInput({ imageBase64: TINY_PNG_B64, mimeType: 'application/pdf' })
  assert.equal(badMime.ok, false)
  assert.match(badMime.error, /Unsupported image format/i)

  const tooBig = validateScreenshotInput({ imageBase64: 'A'.repeat(9_000_000), mimeType: 'image/jpeg' })
  assert.equal(tooBig.ok, false)
  assert.match(tooBig.error, /too large/i)

  const empty = validateScreenshotInput({ imageBase64: '' })
  assert.equal(empty.ok, false)
})

test('parseBetSlipScreenshot extracts booking code, bookmaker, and legs strictly from vision output and strips PII from caption', async () => {
  let capturedPrompt = ''
  const mockVision = async ({ prompt }) => {
    capturedPrompt = prompt
    return {
      isBetSlip: true,
      bookmaker: 'Football.com',
      bookingCode: 'uwf-249',
      totalOdds: 3.12,
      summary: 'Football.com 2-leg slip with Any Team 2UP.',
      legs: [
        { homeTeam: 'Leeds United', awayTeam: 'Everton', wantedMarket: 'Any Team 2UP', odds: 1.54, sport: 'football' },
        { homeTeam: 'Arsenal', awayTeam: 'Chelsea', wantedMarket: 'Over 1.5', odds: 1.25, sport: 'football' },
      ],
    }
  }

  const parsed = await parseBetSlipScreenshot({
    imageBase64: TINY_PNG_B64,
    mimeType: 'image/png',
    caption: 'Check my slip email test@example.com phone +2348012345678',
    deps: { callGeminiVision: mockVision },
  })

  assert.equal(parsed.success, true)
  assert.equal(parsed.bookmaker, 'Football.com')
  assert.equal(parsed.bookingCode, 'UWF249')
  assert.equal(parsed.legs.length, 2)
  assert.equal(parsed.legs[0].wantedMarket, 'Any Team 2UP')
  assert.ok(!capturedPrompt.includes('test@example.com'))
  assert.ok(!capturedPrompt.includes('2348012345678'))
})

test('callGeminiVision sends inlineData to Gemini and fails over to OpenRouter :free on error', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) })
    if (url.includes('generativelanguage.googleapis.com')) {
      return { ok: false, status: 429, json: async () => ({}) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ isBetSlip: true, bookmaker: 'SportyBet', bookingCode: 'X60VQ9', legs: [] }) } }],
      }),
    }
  }

  const result = await callGeminiVision({
    prompt: 'Extract slip JSON',
    imageBase64: TINY_PNG_B64,
    mimeType: 'image/png',
    models: ['gemini-2.5-flash'],
    deps: {
      fetchImpl,
      env: { GEMINI_API_KEY: 'test-gemini-key', OPENROUTER_API_KEY: 'test-or-key' },
    },
  })

  assert.equal(result.bookingCode, 'X60VQ9')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].body.contents[0].parts[1].inlineData.data === TINY_PNG_B64)
  assert.equal(calls[1].body.model, 'openrouter/free')
})

test('api/chat identifies native Football.com screenshot code, loads it, and returns audited slip', async () => {
  const res = createMockRes()
  await chatHandler(
    {
      method: 'POST',
      body: {
        message: 'Check this screenshot',
        imageBase64: TINY_PNG_B64,
        imageMimeType: 'image/png',
      },
    },
    res,
    {
      parseBetSlipScreenshot: async () => ({
        success: true,
        isBetSlip: true,
        bookmaker: 'Football.com',
        bookingCode: 'UWF249',
        totalOdds: 1.54,
        summary: 'Football.com code UWF249',
        legs: [],
      }),
      loadHandler: async (_req, r) => {
        r.json({
          bizCode: 10000,
          data: {
            outcomes: [
              {
                eventId: 'sr:match:72221566',
                homeTeamName: 'Leeds United',
                awayTeamName: 'Everton',
                sport: { id: 'sr:sport:1', name: 'Football', category: { tournament: { name: 'Premier League' } } },
                estimateStartTime: Date.now() + 3600_000,
                markets: [{ id: '60301', desc: 'Any Team 2UP', outcomes: [{ id: '74', desc: 'Yes', odds: '1.54' }] }],
              },
            ],
          },
        })
      },
      evalLegsHandler: async (_req, r) => {
        r.json({
          evals: [
            {
              legId: 'ss-leg-0',
              status: 'SAFE',
              shouldDrop: false,
              trueProbability: 0.61,
              marketProbability: 0.649,
              ofiVersion: null,
              reason: 'Market-based Any Team 2UP selection.',
            },
          ],
        })
      },
    }
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.success, true)
  assert.equal(res.body.mode, 'screenshot_audit')
  assert.equal(res.body.screenshotMeta.bookingCode, 'UWF249')
  assert.equal(res.body.slip.picks.length, 1)
  assert.match(res.body.reply, /UWF249/)
  assert.match(res.body.reply, /Football\.com/)
})

test('api/chat resolves non-native bookmaker (Bet9ja) screenshot legs live onto SportyBet / Football.com', async () => {
  const res = createMockRes()
  await chatHandler(
    {
      method: 'POST',
      body: {
        message: '',
        imageBase64: TINY_PNG_B64,
        imageMimeType: 'image/png',
      },
    },
    res,
    {
      parseBetSlipScreenshot: async () => ({
        success: true,
        isBetSlip: true,
        bookmaker: 'Bet9ja',
        bookingCode: 'B9JA12',
        totalOdds: 2.1,
        summary: 'Bet9ja 1-leg slip',
        legs: [{ homeTeam: 'Arsenal', awayTeam: 'Chelsea', wantedMarket: 'Over 1.5', odds: 1.25, sport: 'football' }],
      }),
      runParseAndAuditSlip: async () => ({
        success: true,
        mode: 'parse_slip',
        reply: 'Audited 1 leg.',
        slip: {
          title: 'Audited Slip',
          combinedOdds: 1.25,
          survivalProb: 78,
          picks: [{ id: 'p1', matchLabel: 'Arsenal vs Chelsea', market: 'Over 1.5 Goals', odds: 1.25, probability: 0.78 }],
        },
      }),
    }
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.mode, 'screenshot_audit')
  assert.equal(res.body.screenshotMeta.bookmaker, 'Bet9ja')
  assert.equal(res.body.slip.picks.length, 1)
  assert.match(res.body.reply, /Bet9ja screenshot/i)
})

test('Vercel serverless function count stays unchanged (<= 9, safely within Hobby 12-function limit)', () => {
  const apiDir = path.resolve(process.cwd(), 'api')
  const countFunctions = (dir) => {
    let count = 0
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('_')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) count += countFunctions(full)
      else if (/\.(js|mjs|ts)$/.test(entry.name)) count++
    }
    return count
  }
  const fnCount = countFunctions(apiDir)
  assert.ok(fnCount <= 9, `Expected <= 9 Vercel functions (0 new functions added), found ${fnCount}`)
})
