/**
 * Shared Gemini Translator & Intent Client for Odds Factory.
 *
 * Strictly scoped to:
 *   1) Translating OFI ML model JSON predictions + Firecrawl context into clear human explanations.
 *   2) Parsing natural-language chat instructions into strict structured filter JSON.
 *   Gemini NEVER invents picks, odds, or match probabilities.
 */

const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-flash-latest']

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

export async function callGemini({
  prompt,
  systemInstruction = '',
  json = true,
  temperature = 0.2,
  maxOutputTokens = 2200,
  timeoutMs = 10000,
  models = GEMINI_MODELS,
}) {
  const apiKey = process.env.GEMINI_API_KEY
  if (apiKey) {
    for (const model of models) {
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

        const resp = await fetch(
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
        // Try next Gemini model cleanly
      }
    }
  }

  return null
}
