/**
 * Bet Slip Screenshot Parser for Odds Factory (Web, WhatsApp Gateway, WhatsApp Cloud, Telegram).
 *
 * Strictly extracts ONLY what is visibly printed in an uploaded bet slip screenshot:
 * - bookmaker name (SportyBet, Football.com, Bet9ja, 1xBet, BetKing, MSport, etc.)
 * - visible booking / share code (if printed)
 * - visible total odds (if printed)
 * - visible matches + markets + odds (never invents missing legs or numbers)
 * - plain summary if the image is not a bet slip (e.g. stats table or fixture list)
 */

import { callGeminiVision, stripUserPii } from './gemini-client.js'

export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
])

export const MAX_IMAGE_BYTES = 6 * 1024 * 1024 // 6 MB

export function validateScreenshotInput({ imageBase64 = '', mimeType = '' } = {}) {
  const raw = String(imageBase64 || '').trim()
  if (!raw) {
    return { ok: false, error: 'No image data provided.' }
  }

  let detectedMime = String(mimeType || '').trim().toLowerCase()
  let cleanBase64 = raw
  const dataUriMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i)
  if (dataUriMatch) {
    if (!detectedMime) detectedMime = dataUriMatch[1].toLowerCase()
    cleanBase64 = dataUriMatch[2]
  }
  cleanBase64 = cleanBase64.replace(/\s+/g, '')

  if (!detectedMime) detectedMime = 'image/jpeg'
  if (detectedMime === 'image/jpg') detectedMime = 'image/jpeg'
  if (!ALLOWED_IMAGE_MIME_TYPES.has(detectedMime)) {
    return { ok: false, error: 'Unsupported image format. Please send a JPG, PNG, WEBP, or GIF screenshot.' }
  }

  if (cleanBase64.length < 32 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
    return { ok: false, error: 'Invalid base64 image payload.' }
  }

  const approxBytes = Math.floor((cleanBase64.length * 3) / 4)
  if (approxBytes > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'Screenshot is too large (max 6 MB). Please crop or compress it and resend.' }
  }

  return {
    ok: true,
    cleanBase64,
    mimeType: detectedMime,
    bytes: approxBytes,
    error: null,
  }
}

function normalizeBookingCode(raw) {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (cleaned.length < 4 || cleaned.length > 10) return null
  if (/^\d+$/.test(cleaned)) return null
  return cleaned
}

function normalizeSport(raw = '') {
  const s = String(raw || '').toLowerCase().trim()
  if (s.includes('basket') || s === 'nba' || s === 'ncaa') return 'basketball'
  if (s.includes('hockey') || s === 'nhl') return 'ice_hockey'
  if (s.includes('foot') || s.includes('soccer') || !s) return 'football'
  return 'other'
}

export async function parseBetSlipScreenshot({
  imageBase64,
  mimeType = 'image/jpeg',
  caption = '',
  deps = {},
} = {}) {
  const check = validateScreenshotInput({ imageBase64, mimeType })
  if (!check.ok) {
    return {
      success: false,
      error: check.error,
      isBetSlip: false,
      bookmaker: null,
      bookingCode: null,
      totalOdds: null,
      summary: '',
      legs: [],
    }
  }

  const visionImpl = deps.callGeminiVision || callGeminiVision
  const safeCaption = stripUserPii(String(caption || '').slice(0, 280))

  const prompt = `You are a sports bet slip OCR reader for Odds Factory.
Inspect this image carefully and extract ONLY what is visibly printed in the image.
STRICT RULES:
- NEVER invent, guess, or hallucinate teams, markets, odds, or booking codes that are not visibly readable in the pixels.
- If a field is unclear or missing, return null (or empty array).
- Expand common betting shorthands into clear market phrases when visibly shown:
  e.g. "1" -> "Home Win", "2" -> "Away Win", "X" -> "Draw", "1X" -> "Home or Draw", "X2" -> "Draw or Away", "12" -> "Home or Away", "GG" -> "BTTS Yes", "NG" -> "BTTS No", "O1.5" -> "Over 1.5", "O2.5" -> "Over 2.5", "Any Team 2UP" -> "Any Team 2UP".
- Keep team names clean as printed (e.g. "Arsenal", "Chelsea", "Los Angeles Lakers", "Boston Bruins").
${safeCaption ? `- User note attached to screenshot: "${safeCaption.replace(/"/g, '\\"')}"` : ''}

Return ONLY valid JSON with this exact schema:
{
  "isBetSlip": true,
  "bookmaker": "SportyBet" | "Football.com" | "Bet9ja" | "1xBet" | "BetKing" | "MSport" | "Betway" | "Unknown",
  "bookingCode": "string or null (only if visibly printed on the slip, e.g. UWF249)",
  "totalOdds": number or null,
  "summary": "1 concise plain sentence describing what is shown in the screenshot",
  "legs": [
    {
      "homeTeam": "Home team name",
      "awayTeam": "Away team name",
      "wantedMarket": "Exact selection/market shown (e.g. Over 2.5, Home Win, Any Team 2UP, BTTS Yes)",
      "odds": number or null,
      "sport": "football" | "basketball" | "ice_hockey" | "other"
    }
  ]
}`

  const raw = await visionImpl({
    prompt,
    imageBase64: check.cleanBase64,
    mimeType: check.mimeType,
    json: true,
    temperature: 0.05,
    maxOutputTokens: 2400,
    timeoutMs: 16000,
    deps,
  })

  if (!raw || typeof raw !== 'object') {
    return {
      success: false,
      error: 'Could not read that screenshot right now (vision model unavailable or image unreadable). Try a clearer crop or paste the booking code/matches.',
      isBetSlip: false,
      bookmaker: null,
      bookingCode: null,
      totalOdds: null,
      summary: '',
      legs: [],
    }
  }

  const bookmaker = raw.bookmaker && String(raw.bookmaker).trim() && String(raw.bookmaker).toLowerCase() !== 'null'
    ? String(raw.bookmaker).trim()
    : 'Unknown'
  const bookingCode = normalizeBookingCode(raw.bookingCode)
  const totalOddsNum = Number(raw.totalOdds)
  const totalOdds = Number.isFinite(totalOddsNum) && totalOddsNum > 1 ? Number(totalOddsNum.toFixed(2)) : null
  const summary = String(raw.summary || '').trim().slice(0, 260)

  const legs = Array.isArray(raw.legs)
    ? raw.legs
        .map((l) => {
          const homeTeam = String(l?.homeTeam || '').trim()
          const awayTeam = String(l?.awayTeam || '').trim()
          const wantedMarket = String(l?.wantedMarket || l?.market || '').trim() || '1X2'
          const oddsNum = Number(l?.odds)
          const odds = Number.isFinite(oddsNum) && oddsNum > 1 ? Number(oddsNum.toFixed(2)) : null
          const sport = normalizeSport(l?.sport)
          if (!homeTeam || !awayTeam) return null
          return { homeTeam, awayTeam, wantedMarket, odds, sport }
        })
        .filter(Boolean)
        .slice(0, 35)
    : []

  const isBetSlip = Boolean(raw.isBetSlip || bookingCode || legs.length > 0)

  return {
    success: true,
    error: null,
    isBetSlip,
    bookmaker,
    bookingCode,
    totalOdds,
    summary,
    legs,
  }
}
