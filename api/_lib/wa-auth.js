/**
 * Odds Factory — Gateway Authentication Helper (HMAC-SHA256 + Bearer)
 *
 * Verifies signed requests from the WhatsApp Baileys gateway (`apps/wa-gateway`)
 * without breaking normal browser requests from the Odds Factory web app.
 */

import crypto from 'node:crypto'

const MAX_SKEW_MS = 5 * 60 * 1000 // 5 minutes replay window

/**
 * Verifies `Authorization: Bearer <WA_GATEWAY_SECRET>` and `X-WA-Signature`
 * when `X-WA-Gateway: baileys` header is present.
 * Returns `{ ok: true, isGateway: boolean }`.
 */
export function verifyGatewayRequest(req) {
  const isGateway = String(req.headers?.['x-wa-gateway'] || '').toLowerCase() === 'baileys'
  if (!isGateway) {
    return { ok: true, isGateway: false }
  }

  const secret = String(process.env.WA_GATEWAY_SECRET || '').trim()
  if (!secret) {
    // Allow if secret not yet configured on Vercel, but flag it
    return { ok: true, isGateway: true, unconfiguredSecret: true }
  }

  const authHeader = String(req.headers?.authorization || '')
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
  if (!bearer || bearer.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(bearer), Buffer.from(secret))) {
    return { ok: false, isGateway: true, error: 'Invalid gateway bearer token' }
  }

  const tsRaw = String(req.headers?.['x-wa-timestamp'] || '').trim()
  const sig = String(req.headers?.['x-wa-signature'] || '').trim()
  const ts = Number(tsRaw)

  if (!tsRaw || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_SKEW_MS) {
    return { ok: false, isGateway: true, error: 'Expired or missing gateway timestamp' }
  }

  const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${tsRaw}.${rawBody}`)
    .digest('hex')

  if (!sig || sig.length !== expectedSig.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
    return { ok: false, isGateway: true, error: 'Invalid gateway HMAC signature' }
  }

  return { ok: true, isGateway: true }
}
