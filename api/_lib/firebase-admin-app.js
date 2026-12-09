/**
 * Lazy Firebase Admin bootstrap for Vercel.
 * Top-level `firebase-admin` imports crash some serverless isolates with
 * FUNCTION_INVOCATION_FAILED before the handler can return JSON.
 */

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
