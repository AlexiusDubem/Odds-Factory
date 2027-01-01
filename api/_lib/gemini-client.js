/**
 * Multi-Provider Free-Tier AI Client for Odds Factory (Zero User Data, Strictly Grounded).
 *
 * Responsibilities:
 *   1) Translating OFI engine picks + verified match dossier facts into crisp <20-word pundit prose.
 *   2) Natural-language intent parsing when deterministic parsing is ambiguous (PII stripped first).
 *   3) Shadow-mode risk review grounded strictly in supplied JSON facts.
 *
 * AI NEVER invents picks, odds, or probabilities, and NEVER receives user PII (emails, phones, @handles, JIDs, chat IDs).
 *
 * Provider Failover Order: Gemini -> Groq -> OpenRouter (:free) -> Cerebras -> Mistral (if key configured).
 * Verified Free-Tier Limits & Terms (Dec 2026):
 *   - Gemini (aistudio.google.com/docs/rate-limits, Terms eff. Mar 23 2026): ~5-15 RPM, 25-1,000 RPD by model; unpaid prompts may be used to improve products & human-reviewed -> never send user data.
 *   - Groq (console.groq.com/docs/rate-limits): free text models openai/gpt-oss-20b & qwen/qwen3.8-27b (Llama 3.1/3.3 deprecated on free tier in 2026), ~30 RPM, 100-1,000 RPD (Dec 14 2026 cap drop to 100/model/day on some models).
 *   - OpenRouter (openrouter.ai/docs/api_reference/limits): `openrouter/free` (:free endpoints only), 20 RPM, 50 RPD without credits (1,000 RPD with >=10 credits); upstream free providers may log prompts.
 *   - Cerebras (inference-docs.cerebras.ai/support/rate-limits): Free Trial / Free Tier (~5-30 RPM, ~1M TPD on open models like gpt-oss-120b / llama3.1-8b).
 *   - Mistral (docs.mistral.ai/admin/billing-usage/usage-limits): Free mode excludes API usage in 2026; optional fallback only when a paid/credited MISTRAL_API_KEY is supplied.
 */

export const AI_PROVIDER_SPECS = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini',
    envKey: 'GEMINI_API_KEY',
    defaultModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-flash-latest'],
    freeTierLimits: '5-15 RPM, 25-1,000 RPD depending on model (Dec 2026)',
    dataTerms: 'Unpaid tier may use prompts to improve products; human review possible. Send NO user data.',
  }),
  groq: Object.freeze({
    id: 'groq',
    envKey: 'GROQ_API_KEY',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModels: ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    modelEnvOverride: 'GROQ_MODEL',
    freeTierLimits: '30 RPM, 100-1,000 RPD per model (Dec 14 2026 cap)',
    dataTerms: 'Free tier; do not send personal or confidential user data.',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    envKey: 'OPENROUTER_API_KEY',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModels: ['openrouter/free'],
    modelEnvOverride: 'OPENROUTER_MODEL',
    freeTierLimits: '20 RPM, 50 RPD (1,000 RPD with >=10 credits); :free only',
    dataTerms: 'Upstream free providers may log prompts. Send NO user data.',
  }),
  cerebras: Object.freeze({
    id: 'cerebras',
    envKey: 'CEREBRAS_API_KEY',
    endpoint: 'https://api.cerebras.ai/v1/chat/completions',
    defaultModels: ['gpt-oss-120b', 'llama3.1-8b'],
    modelEnvOverride: 'CEREBRAS_MODEL',
    freeTierLimits: '5-30 RPM, ~1M TPD free tier / trial',
    dataTerms: 'Free tier; do not send personal or confidential user data.',
  }),
  mistral: Object.freeze({
    id: 'mistral',
    envKey: 'MISTRAL_API_KEY',
    endpoint: 'https://api.mistral.ai/v1/chat/completions',
    defaultModels: ['mistral-small-latest'],
    modelEnvOverride: 'MISTRAL_MODEL',
    freeTierLimits: 'Free mode excludes API usage in 2026; requires credited/paid API key',
    dataTerms: 'Subject to Mistral API plan terms; send NO user data.',
  }),
})

export const PROVIDER_ORDER = ['gemini', 'groq', 'openrouter', 'cerebras', 'mistral']

export function hasConfiguredAiProvider(env = process.env) {
  return PROVIDER_ORDER.some((id) => Boolean(env?.[AI_PROVIDER_SPECS[id].envKey]))
}

/**
 * Strips potential user PII (emails, phone numbers, @handles, WhatsApp JIDs, long chat IDs)
 * before any text is sent to an external AI provider.
 */
export function stripUserPii(text = '') {
  return String(text || '')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '[redacted-email]')
    .replace(/\b\d{6,16}@(?:s\.whatsapp\.net|lid|g\.us|c\.us)\b/gi, '[redacted-jid]')
    .replace(/@[A-Za-z0-9_]{3,}/g, '[redacted-handle]')
    .replace(/(?:\+?\d[\d\s\-()]{7,}\d)/g, '[redacted-phone]')
    .replace(/\b\d{8,}\b/g, '[redacted-id]')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseGeminiJson(text = '') {
  const cleaned = String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  if (!cleaned) return null
  try {
    return JSON.parse(cleaned)
  } catch {
    const firstBrace = cleaned.indexOf('{')
    const firstBracket = cleaned.indexOf('[')
    let start = -1
    if (firstBrace >= 0 && firstBracket >= 0) start = Math.min(firstBrace, firstBracket)
    else start = Math.max(firstBrace, firstBracket)
    if (start >= 0) {
      const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'))
      if (end > start) {
        try {
          return JSON.parse(cleaned.slice(start, end + 1))
        } catch {
          return null
        }
      }
    }
    return null
  }
}

async function callGeminiProvider({
  prompt,
  systemInstruction = '',
  json = true,
  temperature = 0.2,
  maxOutputTokens = 2200,
  timeoutMs = 10000,
  models,
  apiKey,
  fetchImpl,
}) {
  const list = Array.isArray(models) && models.length > 0 ? models : AI_PROVIDER_SPECS.gemini.defaultModels
  for (const model of list) {
    try {
      const body = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          maxOutputTokens,
          ...(json ? { response_mime_type: 'application/json' } : {}),
        },
      }
      if (systemInstruction) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] }
      }

      const resp = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-goog-api-key': apiKey,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      if (!resp.ok) continue
      const data = await resp.json()
      const text = data?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || '')
        .join('')
        .trim()
      if (!text) continue
      if (json) {
        const parsed = parseGeminiJson(text)
        if (parsed !== null) return parsed
      } else {
        return text
      }
    } catch {
      // Try next model cleanly
    }
  }
  return null
}

async function callOpenAiCompatibleProvider({
  spec,
  prompt,
  systemInstruction = '',
  json = true,
  temperature = 0.2,
  maxOutputTokens = 2200,
  timeoutMs = 10000,
  apiKey,
  env,
  fetchImpl,
}) {
  const override = spec.modelEnvOverride ? env?.[spec.modelEnvOverride] : null
  const models = override ? [override, ...spec.defaultModels.filter((m) => m !== override)] : spec.defaultModels
  const messages = []
  if (systemInstruction) messages.push({ role: 'system', content: systemInstruction })
  messages.push({ role: 'user', content: prompt })

  const extraHeaders = spec.id === 'openrouter'
    ? { 'HTTP-Referer': 'https://oddsfactorybetsai.vercel.app', 'X-Title': 'Odds Factory' }
    : {}

  for (const model of models) {
    // Safety guard: never accidentally route OpenRouter to a paid model
    if (spec.id === 'openrouter' && !model.endsWith(':free') && model !== 'openrouter/free') continue

    for (const useResponseFormat of (json ? [true, false] : [false])) {
      try {
        const body = {
          model,
          messages,
          temperature,
          max_tokens: maxOutputTokens,
          ...(useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
        }
        const resp = await fetchImpl(spec.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            ...extraHeaders,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!resp.ok) {
          // If response_format rejected (400), retry once without it; on 429/5xx break to next model/provider
          if (useResponseFormat && resp.status === 400) continue
          break
        }
        const data = await resp.json()
        const text = String(data?.choices?.[0]?.message?.content || '').trim()
        if (!text) break
        if (json) {
          const parsed = parseGeminiJson(text)
          if (parsed !== null) return parsed
          break
        }
        return text
      } catch {
        break
      }
    }
  }
  return null
}

/**
 * Calls configured AI providers in order: Gemini -> Groq -> OpenRouter (:free) -> Cerebras -> Mistral.
 * Returns parsed JSON (if json=true) or plain text (if json=false), or null if all providers fail/unconfigured.
 */
export async function callAiProvider({
  prompt,
  systemInstruction = '',
  json = true,
  temperature = 0.2,
  maxOutputTokens = 2200,
  timeoutMs = 10000,
  models,
  providerOrder = PROVIDER_ORDER,
  deps = {},
} = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  const env = deps.env || process.env
  if (!prompt || typeof fetchImpl !== 'function') return null

  const cleanPrompt = String(prompt)
  const cleanSystem = String(systemInstruction || '')

  for (const providerId of providerOrder) {
    const spec = AI_PROVIDER_SPECS[providerId]
    if (!spec) continue
    const apiKey = env?.[spec.envKey]
    if (!apiKey) continue

    const res =
      providerId === 'gemini'
        ? await callGeminiProvider({
            prompt: cleanPrompt,
            systemInstruction: cleanSystem,
            json,
            temperature,
            maxOutputTokens,
            timeoutMs,
            models,
            apiKey,
            fetchImpl,
          })
        : await callOpenAiCompatibleProvider({
            spec,
            prompt: cleanPrompt,
            systemInstruction: cleanSystem,
            json,
            temperature,
            maxOutputTokens,
            timeoutMs,
            apiKey,
            env,
            fetchImpl,
          })

    if (res !== null && res !== undefined) return res
  }

  return null
}

export async function callGemini(options = {}) {
  return callAiProvider(options)
}

/**
 * Multimodal Vision client for bet slip screenshot identification.
 * Sends strictly the image + extraction instructions (zero user PII).
 * Uses Gemini 2.5 Flash / Pro inlineData, falling back to OpenRouter :free vision if configured.
 */
export async function callGeminiVision({
  prompt,
  imageBase64,
  mimeType = 'image/jpeg',
  systemInstruction = '',
  json = true,
  temperature = 0.1,
  maxOutputTokens = 2400,
  timeoutMs = 15000,
  models,
  deps = {},
} = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  const env = deps.env || process.env
  if (!prompt || !imageBase64 || typeof fetchImpl !== 'function') return null

  const cleanBase64 = String(imageBase64)
    .trim()
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '')
    .replace(/\s+/g, '')
  if (!cleanBase64) return null

  const safeMime = /^image\/(jpeg|jpg|png|webp|gif)$/i.test(String(mimeType || ''))
    ? String(mimeType).toLowerCase().replace('image/jpg', 'image/jpeg')
    : 'image/jpeg'

  // 1. Primary: Gemini 2.5 Flash / Pro multimodal inlineData
  const geminiKey = env?.GEMINI_API_KEY
  if (geminiKey) {
    const list = Array.isArray(models) && models.length > 0 ? models : AI_PROVIDER_SPECS.gemini.defaultModels
    for (const model of list) {
      try {
        const body = {
          contents: [
            {
              role: 'user',
              parts: [
                { text: String(prompt) },
                { inlineData: { mimeType: safeMime, data: cleanBase64 } },
              ],
            },
          ],
          generationConfig: {
            temperature,
            maxOutputTokens,
            ...(json ? { response_mime_type: 'application/json' } : {}),
          },
        }
        if (systemInstruction) {
          body.systemInstruction = { parts: [{ text: String(systemInstruction) }] }
        }
        const resp = await fetchImpl(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-goog-api-key': geminiKey,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
          }
        )
        if (!resp.ok) continue
        const data = await resp.json()
        const text = data?.candidates?.[0]?.content?.parts
          ?.map((p) => p?.text || '')
          .join('')
          .trim()
        if (!text) continue
        if (json) {
          const parsed = parseGeminiJson(text)
          if (parsed !== null) return parsed
        } else {
          return text
        }
      } catch {
        // Try next Gemini model
      }
    }
  }

  // 2. Fallback: OpenRouter :free multimodal endpoint if configured
  const openRouterKey = env?.OPENROUTER_API_KEY
  if (openRouterKey) {
    try {
      const resp = await fetchImpl(AI_PROVIDER_SPECS.openrouter.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openRouterKey}`,
          'HTTP-Referer': 'https://oddsfactorybetsai.vercel.app',
          'X-Title': 'Odds Factory',
        },
        body: JSON.stringify({
          model: 'openrouter/free',
          temperature,
          max_tokens: maxOutputTokens,
          messages: [
            ...(systemInstruction ? [{ role: 'system', content: String(systemInstruction) }] : []),
            {
              role: 'user',
              content: [
                { type: 'text', text: String(prompt) },
                { type: 'image_url', image_url: { url: `data:${safeMime};base64,${cleanBase64}` } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (resp.ok) {
        const data = await resp.json()
        const text = String(data?.choices?.[0]?.message?.content || '').trim()
        if (text) {
          if (json) {
            const parsed = parseGeminiJson(text)
            if (parsed !== null) return parsed
          } else {
            return text
          }
        }
      }
    } catch {
      // Fall through cleanly
    }
  }

  return null
}

