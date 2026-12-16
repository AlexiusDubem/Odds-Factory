import crypto from 'node:crypto'

/**
 * Lazy Firebase Admin bootstrap for serverless runtimes.
 * Top-level `firebase-admin` imports crash some serverless isolates with
 * FUNCTION_INVOCATION_FAILED before the handler can return JSON.
 */

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
let cachedCerts = null
let cachedCertsExpiresAt = 0

function parseServiceAccountJson(raw) {
  if (!raw || typeof raw !== 'string') return null
  let text = raw.trim()
  if (!text) return null
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"'))
  ) {
    text = text.slice(1, -1)
  }
  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && parsed.project_id) return parsed
    } catch {
      return null
    }
    return null
  }
  return tryParse(text) || tryParse(text.replace(/\r?\n/g, '\\n'))
}

export function getAdminProjectId() {
  const sa = parseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT || '')
  return sa?.project_id || process.env.VITE_FIREBASE_PROJECT_ID || 'oddsfactory-betsai'
}

async function fetchGooglePublicCerts() {
  if (cachedCerts && Date.now() < cachedCertsExpiresAt) {
    return cachedCerts
  }
  const resp = await fetch(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(6000) })
  if (!resp.ok) throw new Error(`Failed loading Google public certs (HTTP ${resp.status})`)
  const certs = await resp.json()
  const cc = resp.headers.get('cache-control') || ''
  const maxAgeMatch = cc.match(/max-age=(\d+)/i)
  const ttlMs = maxAgeMatch ? Math.max(60, parseInt(maxAgeMatch[1], 10)) * 1000 : 300_000
  cachedCerts = certs
  cachedCertsExpiresAt = Date.now() + ttlMs
  return certs
}

function decodeBase64Url(str = '') {
  const pad = '='.repeat((4 - (str.length % 4)) % 4)
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

/**
 * Cryptographically verifies a Firebase Auth ID token using Google's x509 public keys
 * without importing `firebase-admin/auth` (which pulls in `jwks-rsa` -> ESM `jose`).
 */
export async function verifyFirebaseIdToken(idToken, projectId = getAdminProjectId()) {
  const parts = String(idToken || '').trim().split('.')
  if (parts.length !== 3) throw new Error('Malformed Firebase ID token.')

  const [headerB64, payloadB64, sigB64] = parts
  const header = JSON.parse(decodeBase64Url(headerB64).toString('utf8'))
  const payload = JSON.parse(decodeBase64Url(payloadB64).toString('utf8'))

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Invalid Firebase ID token algorithm or key ID.')
  }

  const certs = await fetchGooglePublicCerts()
  const certPem = certs[header.kid]
  if (!certPem) {
    throw new Error('Firebase ID token signing key not recognized.')
  }

  const verifier = crypto.createVerify('RSA-SHA256')
  verifier.update(`${headerB64}.${payloadB64}`)
  verifier.end()
  const isValidSig = verifier.verify(certPem, decodeBase64Url(sigB64))
  if (!isValidSig) {
    throw new Error('Invalid Firebase ID token signature.')
  }

  const nowSec = Math.floor(Date.now() / 1000)
  if (!payload.sub || typeof payload.sub !== 'string') throw new Error('Invalid token subject.')
  if (payload.aud !== projectId) throw new Error('Token audience mismatch.')
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('Token issuer mismatch.')
  if (Number(payload.exp || 0) <= nowSec) throw new Error('Firebase ID token expired.')
  if (Number(payload.iat || 0) > nowSec + 300) throw new Error('Firebase ID token issued in the future.')

  return payload
}

let appPromise = null

export async function loadAdminApp() {
  const serviceAccount = parseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT || '')
  if (!serviceAccount) {
    const err = new Error('FIREBASE_SERVICE_ACCOUNT is not configured in server environment variables.')
    err.code = 'MISSING_SERVICE_ACCOUNT'
    throw err
  }

  if (!appPromise) {
    appPromise = (async () => {
      const { getApps, initializeApp, cert } = await import('firebase-admin/app')
      const existing = getApps()
      if (existing.length > 0) return existing[0]
      return initializeApp({ credential: cert(serviceAccount) })
    })().catch((err) => {
      appPromise = null
      throw err
    })
  }
  return appPromise
}
