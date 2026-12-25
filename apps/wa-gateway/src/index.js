/**
 * Odds Factory — Lightweight Baileys WhatsApp Gateway
 *
 * Ban-safety & reliability features:
 * - Strictly request-driven (never sends unsolicited broadcasts)
 * - Ignores group chats, status broadcasts, and self-messages
 * - Serial reply queue with randomized 1.5s–3.0s human typing + send delay
 * - Per-user rate limiting (max 12 requests/min)
 * - Auth state persisted OUTSIDE the git repo (`WA_AUTH_DIR`)
 * - Exponential backoff reconnects & local /health HTTP probe for PM2/CI
 */

import 'dotenv/config'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { Boom } from '@hapi/boom'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import { handleIncomingWhatsAppText } from './leo-menu.js'

const PORT = Number(process.env.PORT || 3010)
const WA_BOT_NUMBER = String(process.env.WA_BOT_NUMBER || '2348120067869').replace(/\D/g, '')
const WA_USE_PAIRING_CODE = String(process.env.WA_USE_PAIRING_CODE || 'true').toLowerCase() === 'true'
const WA_AUTH_DIR = path.resolve(process.env.WA_AUTH_DIR || (process.platform === 'win32' ? '../wa-auth' : '/home/ubuntu/wa-auth'))

const logger = pino({ level: process.env.LOG_LEVEL || 'info' })

let isConnected = false
let reconnectAttempt = 0
let pairingRequested = false

// Per-user rate limiting (12 requests per 60s)
const rateBuckets = new Map()
function isRateLimited(jid) {
  const now = Date.now()
  const recent = (rateBuckets.get(jid) || []).filter((ts) => now - ts < 60_000)
  if (recent.length >= 12) return true
  recent.push(now)
  rateBuckets.set(jid, recent)
  return false
}

// Serialized reply queue with safe 1.5s - 3.0s human typing delay
let sendChain = Promise.resolve()
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
function randomDelayMs() {
  return 1500 + Math.floor(Math.random() * 1500) // 1.5s - 3.0s
}

function enqueueSafeReply(sock, jid, text) {
  sendChain = sendChain
    .then(async () => {
      if (!text) return
      try {
        await sock.sendPresenceUpdate('composing', jid)
        await sleep(randomDelayMs())
        await sock.sendPresenceUpdate('paused', jid)
        await sock.sendMessage(jid, { text })
      } catch (err) {
        logger.warn({ err: err?.message || err, jid }, 'Failed sending WhatsApp reply')
      }
    })
    .catch(() => {})
  return sendChain
}

function extractMessageText(msg) {
  const m = msg?.message
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ''
  ).trim()
}

async function startGateway() {
  fs.mkdirSync(WA_AUTH_DIR, { recursive: true })
  const { state, saveCreds } = await useMultiFileAuthState(WA_AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
    },
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: !WA_USE_PAIRING_CODE,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  })

  sock.ev.on('creds.update', saveCreds)

  // Request Pairing Code once if not yet registered
  if (WA_USE_PAIRING_CODE && !sock.authState.creds.registered && !pairingRequested && WA_BOT_NUMBER) {
    pairingRequested = true
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(WA_BOT_NUMBER)
        logger.info({ phone: WA_BOT_NUMBER, pairingCode: code }, 'WhatsApp Pairing Code generated — enter this in WhatsApp -> Linked Devices -> Link with phone number')
        console.log(`\n========================================`)
        console.log(`WHATSAPP PAIRING CODE FOR ${WA_BOT_NUMBER}: ${code}`)
        console.log(`========================================\n`)
      } catch (err) {
        pairingRequested = false
        logger.error({ err: err?.message || err }, 'Failed requesting WhatsApp pairing code')
      }
    }, 3000)
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr && !WA_USE_PAIRING_CODE) {
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      isConnected = true
      reconnectAttempt = 0
      logger.info({ botNumber: WA_BOT_NUMBER, authDir: WA_AUTH_DIR }, 'WhatsApp Baileys Gateway connected')
    } else if (connection === 'close') {
      isConnected = false
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode
      const loggedOut = statusCode === DisconnectReason.loggedOut
      logger.warn({ statusCode, loggedOut }, 'WhatsApp connection closed')

      if (loggedOut) {
        if (!state.creds.registered) {
          logger.warn('Unregistered session received 401 — clearing WA_AUTH_DIR for a clean re-link.')
          try {
            fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true })
          } catch {}
        } else {
          logger.error('Session logged out. Clear WA_AUTH_DIR and re-link your device.')
        }
        return
      }

      const backoffMs = Math.min(60_000, 2000 * Math.pow(2, reconnectAttempt))
      reconnectAttempt += 1
      logger.info({ backoffMs, attempt: reconnectAttempt }, 'Reconnecting WhatsApp gateway...')
      setTimeout(() => {
        startGateway().catch((err) => logger.error({ err: err?.message }, 'Reconnect failed'))
      }, backoffMs)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return

    for (const msg of messages) {
      const jid = msg?.key?.remoteJid || ''
      if (!jid || msg.key.fromMe) continue
      if (jid === 'status@broadcast' || jid.endsWith('@g.us')) continue

      const text = extractMessageText(msg)
      if (!text) continue

      if (isRateLimited(jid)) {
        await enqueueSafeReply(sock, jid, '⏳ Too many requests. Please wait a moment and try again.')
        continue
      }

      try {
        const reply = await handleIncomingWhatsAppText(jid, text, msg.pushName || '')
        if (reply) {
          await enqueueSafeReply(sock, jid, reply)
        }
      } catch (err) {
        logger.error({ err: err?.message || err, jid }, 'Error handling WhatsApp message')
        await enqueueSafeReply(sock, jid, '⚠️ Temporary error reaching Odds Factory engine. Reply *0* for Menu.')
      }
    }
  })
}

// Local health endpoint (127.0.0.1 only) for PM2 and GitHub Actions verification
const healthServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      service: 'odds-factory-wa-gateway',
      whatsappConnected: isConnected,
      uptimeSec: Math.round(process.uptime()),
    }))
    return
  }
  res.writeHead(404)
  res.end('Not found')
})

healthServer.listen(PORT, '127.0.0.1', () => {
  logger.info({ port: PORT }, 'WA Gateway health probe listening on 127.0.0.1')
})

startGateway().catch((err) => {
  logger.error({ err: err?.message || err }, 'Fatal gateway startup error')
  process.exit(1)
})
