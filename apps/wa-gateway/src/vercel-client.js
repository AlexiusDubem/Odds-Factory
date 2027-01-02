/**
 * Authenticated HTTPS Client from Oracle/AWS Baileys Gateway -> Vercel OFI APIs
 * Signs every POST request with Bearer token + HMAC-SHA256 timestamp signature.
 */

import crypto from 'node:crypto'

const BASE_URL = (process.env.VERCEL_API_BASE || 'https://oddsfactorybetsai.vercel.app').replace(/\/+$/, '')
const GATEWAY_SECRET = String(process.env.WA_GATEWAY_SECRET || '').trim()

function buildSignedHeaders(rawBody = '') {
  const ts = String(Date.now())
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-WA-Gateway': 'baileys',
    'X-WA-Timestamp': ts,
  }

  if (GATEWAY_SECRET) {
    headers['Authorization'] = `Bearer ${GATEWAY_SECRET}`
    headers['X-WA-Signature'] = crypto
      .createHmac('sha256', GATEWAY_SECRET)
      .update(`${ts}.${rawBody}`)
      .digest('hex')
  }

  return headers
}

async function getJson(path, timeoutMs = 20000) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'GET',
    headers: { 'Accept': 'application/json', 'X-WA-Gateway': 'baileys' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(data?.error || `Vercel GET ${path} failed (${res.status})`)
  }
  return data
}

async function postJson(path, payload, timeoutMs = 35000) {
  const rawBody = JSON.stringify(payload || {})
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: buildSignedHeaders(rawBody),
    body: rawBody,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(data?.error || `Vercel POST ${path} failed (${res.status})`)
  }
  return data
}

export function fetchTodayPicks(duration = 'today') {
  return getJson(`/api/today-sure-picks?duration=${encodeURIComponent(duration)}`, 25000)
}

export function askVercelAnalyst(message, history = [], currentPicks = [], media = null) {
  return postJson(
    '/api/chat',
    {
      message,
      history,
      currentPicks,
      ...(media?.imageBase64 ? { imageBase64: media.imageBase64, imageMimeType: media.imageMimeType || 'image/jpeg' } : {}),
    },
    45000
  )
}

export function bookSelections(selections = [], bookmaker = 'sportybet') {
  return postJson('/api/book', { selections, bookmaker, device: 'web', source: 'betslip' }, 20000)
}

export function loadBookingCode(code, bookmaker = '') {
  const bm = String(bookmaker || '').trim()
  const qs = bm ? `code=${encodeURIComponent(code)}&bookmaker=${encodeURIComponent(bm)}` : `code=${encodeURIComponent(code)}`
  return getJson(`/api/load?${qs}`, 20000)
}

export function auditSlipLegs(legs = []) {
  return postJson('/api/eval-legs', { legs, goal: { mode: 'balanced' } }, 35000)
}
