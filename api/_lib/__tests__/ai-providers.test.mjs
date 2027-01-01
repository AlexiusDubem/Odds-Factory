import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AI_PROVIDER_SPECS,
  hasConfiguredAiProvider,
  stripUserPii,
  callAiProvider,
} from '../gemini-client.js'
import chatHandler from '../../chat.js'

test('AI_PROVIDER_SPECS documents free-tier limits/terms and hasConfiguredAiProvider checks all keys', () => {
  for (const id of ['gemini', 'groq', 'openrouter', 'cerebras', 'mistral']) {
    assert.ok(AI_PROVIDER_SPECS[id].freeTierLimits)
    assert.ok(AI_PROVIDER_SPECS[id].dataTerms)
  }
  assert.equal(hasConfiguredAiProvider({}), false)
  assert.equal(hasConfiguredAiProvider({ GROQ_API_KEY: 'g' }), true)
  assert.equal(hasConfiguredAiProvider({ OPENROUTER_API_KEY: 'o' }), true)
  assert.equal(hasConfiguredAiProvider({ CEREBRAS_API_KEY: 'c' }), true)
})

test('stripUserPii removes emails, phone numbers, @handles, JIDs, and long chat IDs', () => {
  const dirty = 'Hi call me at +234 803 123 4567 or alex.doe@gmail.com, tg @alex_bets, wa 2348031234567@s.whatsapp.net id 9988776655, 10 odds today'
  const clean = stripUserPii(dirty)
  assert.doesNotMatch(clean, /gmail\.com/)
  assert.doesNotMatch(clean, /803\s*123/)
  assert.doesNotMatch(clean, /@alex_bets/)
  assert.doesNotMatch(clean, /s\.whatsapp\.net/)
  assert.doesNotMatch(clean, /9988776655/)
  assert.match(clean, /10 odds today/)
})

test('callAiProvider fails over Gemini -> Groq -> OpenRouter (:free) -> Cerebras -> null', async () => {
  const env = {
    GEMINI_API_KEY: 'fake-gem',
    GROQ_API_KEY: 'fake-groq',
    OPENROUTER_API_KEY: 'fake-or',
    CEREBRAS_API_KEY: 'fake-cer',
  }

  // 1. Gemini 429 -> Groq succeeds
  const calls1 = []
  const res1 = await callAiProvider({
    prompt: 'test',
    json: true,
    deps: {
      env,
      fetchImpl: async (url) => {
        calls1.push(String(url))
        if (String(url).includes('generativelanguage.googleapis.com')) {
          return new Response('rate limit', { status: 429 })
        }
        if (String(url).includes('api.groq.com')) {
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"provider":"groq"}' } }] }), { status: 200 })
        }
        return new Response('err', { status: 500 })
      },
    },
  })
  assert.deepEqual(res1, { provider: 'groq' })
  assert.ok(calls1.some((u) => u.includes('api.groq.com')))

  // 2. Gemini 500 + Groq 429 -> OpenRouter (:free only) succeeds
  let orBody = null
  const res2 = await callAiProvider({
    prompt: 'test',
    json: true,
    deps: {
      env,
      fetchImpl: async (url, init) => {
        if (String(url).includes('generativelanguage.googleapis.com')) return new Response('err', { status: 500 })
        if (String(url).includes('api.groq.com')) return new Response('rate limit', { status: 429 })
        if (String(url).includes('openrouter.ai')) {
          orBody = JSON.parse(init.body)
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"provider":"openrouter"}' } }] }), { status: 200 })
        }
        return new Response('err', { status: 500 })
      },
    },
  })
  assert.deepEqual(res2, { provider: 'openrouter' })
  assert.equal(orBody.model, 'openrouter/free')

  // 3. Gemini + Groq + OpenRouter fail -> Cerebras succeeds
  const res3 = await callAiProvider({
    prompt: 'test',
    json: true,
    deps: {
      env,
      fetchImpl: async (url) => {
        if (String(url).includes('api.cerebras.ai')) {
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"provider":"cerebras"}' } }] }), { status: 200 })
        }
        return new Response('err', { status: 429 })
      },
    },
  })
  assert.deepEqual(res3, { provider: 'cerebras' })

  // 4. All fail -> returns null cleanly
  const res4 = await callAiProvider({
    prompt: 'test',
    json: true,
    deps: {
      env,
      fetchImpl: async () => new Response('down', { status: 503 }),
    },
  })
  assert.equal(res4, null)
})

test('chat build_ticket prompt excludes raw user text/PII and rejects ungrounded AI explanations', async () => {
  const capturedPrompts = []
  const picks = [
    {
      id: 'p1', eventId: 'e1', matchLabel: 'Arsenal vs Chelsea', homeTeam: 'Arsenal', awayTeam: 'Chelsea',
      league: 'Premier League', kickoff: 'Today 18:00', market: 'Over 1.5', marketName: 'Over/Under',
      marketFamily: 'goals', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: 1.55,
      probability: 0.72, rawModelProbability: 0.72, probabilitySource: 'model',
      modelRationale: 'Arsenal and Chelsea project 2.9 combined goals.',
      optaStats: { homeXgPerGame: 1.8, awayXgPerGame: 1.1, projectedTotalXg: 2.9, homeRank: 2, awayRank: 6, homeFormStr: 'W-W-D-W-L', awayFormStr: 'W-D-L-W-W' },
    },
    {
      id: 'p2', eventId: 'e2', matchLabel: 'Liverpool vs Everton', homeTeam: 'Liverpool', awayTeam: 'Everton',
      league: 'Premier League', kickoff: 'Today 20:00', market: 'Double Chance: 1X', marketName: 'Double Chance',
      marketFamily: 'double_chance', marketId: '10', outcomeId: '9', specifier: '', odds: 1.50,
      probability: 0.76, rawModelProbability: 0.76, probabilitySource: 'model',
      modelRationale: 'Liverpool concedes 0.8 per game against Everton.',
      optaStats: { homeXgPerGame: 2.1, awayXgPerGame: 0.9, homeXgaPerGame: 0.8, awayXgaPerGame: 1.4, homeRank: 1, awayRank: 12, homeFormStr: 'W-W-W-D-W', awayFormStr: 'L-D-L-W-L' },
    },
  ]

  let payload = null
  const res = { status() { return this }, setHeader() {}, json(d) { payload = d; return this } }
  const secretPhrase = 'john.smith@example.com +2348099988877 my private note'
  await chatHandler(
    { method: 'POST', headers: {}, body: { message: `2.2 odds today ${secretPhrase}` } },
    res,
    {
      fetchSlate: async () => picks,
      callGemini: async (opts) => {
        capturedPrompts.push(opts.prompt)
        return {
          reply: 'Built a 2-leg slip at 2.33x.',
          reasons: {
            // Ungrounded invented 99% stat + win promise -> MUST be rejected in favor of grounded rationale!
            p1: 'Guaranteed 99% win because Arsenal won 12 straight games.',
            // Valid grounded <20-word sentence -> kept!
            p2: 'Liverpool allows 0.8 goals per game against Everton.',
          },
        }
      },
    }
  )

  assert.ok(capturedPrompts.length >= 1)
  for (const p of capturedPrompts) {
    // PII is stripped from EVERY prompt, including the intent interpreter.
    assert.doesNotMatch(p, /john\.smith@example\.com/)
    assert.doesNotMatch(p, /2348099988877/)
    assert.doesNotMatch(p, /User asked:/)
    // Only the intent interpreter (which must read the PII-stripped request) may see free text.
    if (!/primary natural-language brain/.test(p)) assert.doesNotMatch(p, /my private note/)
  }

  const p1Out = payload.slip.picks.find((x) => x.id === 'p1')
  const p2Out = payload.slip.picks.find((x) => x.id === 'p2')
  assert.doesNotMatch(p1Out.modelRationale, /99%|Guaranteed|12 straight/i)
  assert.equal(p2Out.modelRationale, 'Liverpool allows 0.8 goals per game against Everton.')
})
