/**
 * Odds Factory — Lightweight Baileys WhatsApp Gateway
 *
 * Ban-safety & reliability features:
 * - Strictly request-driven (never sends unsolicited broadcasts)
 * - Replies in DMs and in group chats ONLY when explicitly tagged (@bot)
 * - Serial reply queue with randomized 1.5s–3.0s human typing + send delay
 * - Per-user rate limiting (max 12 requests/min)
 * - Auth state persisted OUTSIDE the git repo (`WA_AUTH_DIR`)
 * - Keepalive + WebSocket watchdog + guarded exponential backoff reconnects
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
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import { handleIncomingWhatsAppText, handleIncomingWhatsAppImage } from './leo-menu.js'

const PORT = Number(process.env.PORT || 3010)
const WA_BOT_NUMBER = String(process.env.WA_BOT_NUMBER || '2349045814444').replace(/\D/g, '')
const WA_USE_PAIRING_CODE = String(process.env.WA_USE_PAIRING_CODE || 'true').toLowerCase() === 'true'
const WA_AUTH_DIR = path.resolve(process.env.WA_AUTH_DIR || (process.platform === 'win32' ? '../wa-auth' : '/home/ubuntu/wa-auth'))

const logger = pino({ level: process.env.LOG_LEVEL || 'info' })

let activeSock = null
let isConnected = false
let isConnecting = false
let reconnectAttempt = 0
let reconnectTimer = null
let pairingRequested = false
let lastOpenAt = 0
let disconnectedSince = Date.now()

// Per-user rate limiting (12 requests per 60s)
const rateBuckets = new Map()
function isRateLimited(rateKey) {
  const now = Date.now()
  const recent = (rateBuckets.get(rateKey) || []).filter((ts) => now - ts < 60_000)
  if (recent.length >= 12) return true
  recent.push(now)
  rateBuckets.set(rateKey, recent)
  return false
}

// Human-like incoming message debounce (3s) so multi-part messages
// (e.g. dropping a code, then immediately sending "edit to 200 odds home or away")
// are combined into a single context-aware turn.
const DEBOUNCE_MS = 3000
const pendingIncomingBuffers = new Map()
function isInstantCommand(text = '') {
  const t = String(text || '').trim().toLowerCase()
  return /^[0-6bcksn]$/.test(t) || /^(hi+|hello+|hey+|menu|start|help|leo)$/.test(t)
}

// Serialized reply queue with safe 1.5s - 3.0s human typing delay
let sendChain = Promise.resolve()
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
function randomDelayMs() {
  return 1500 + Math.floor(Math.random() * 1500) // 1.5s - 3.0s
}

function enqueueSafeReply(sock, jid, text, options = {}) {
  sendChain = sendChain
    .then(async () => {
      if (!text) return
      const payload = { text }
      if (Array.isArray(options.mentions) && options.mentions.length > 0) {
        payload.mentions = options.mentions
      }
      const sendOpts = options.quoted ? { quoted: options.quoted } : undefined

      const trySend = async (targetSock) => {
        try {
          await targetSock.sendPresenceUpdate('composing', jid)
          await sleep(randomDelayMs())
          await targetSock.sendPresenceUpdate('paused', jid)
        } catch {
          // Presence update is best-effort; still send the actual message
        }
        await targetSock.sendMessage(jid, payload, sendOpts)
      }

      try {
        await trySend(activeSock || sock)
        logger.info({ jid, len: text.length }, 'WhatsApp reply sent')
      } catch (err) {
        logger.warn({ err: err?.message || err, jid }, 'Initial WhatsApp send failed; waiting briefly to retry on active socket')
        // Wait up to 8s if a 500/515 reconnect is in progress, then retry once
        const deadline = Date.now() + 8000
        while (!isConnected && Date.now() < deadline) {
          await sleep(500)
        }
        if (activeSock && isConnected) {
          try {
            await activeSock.sendMessage(jid, payload, sendOpts)
            logger.info({ jid, len: text.length }, 'WhatsApp reply sent on retry')
            return
          } catch (retryErr) {
            logger.warn({ err: retryErr?.message || retryErr, jid }, 'Retry sending WhatsApp reply also failed')
          }
        }
      }
    })
    .catch(() => {})
  return sendChain
}

function getContextInfo(msg) {
  const m = msg?.message
  if (!m) return null
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    null
  )
}

function extractMessageText(msg) {
  const m = msg?.message
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ''
  ).trim()
}

function normalizeBareId(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '')
}

function getBotIdentifiers(sock) {
  const ids = new Set()
  if (WA_BOT_NUMBER) ids.add(WA_BOT_NUMBER)
  const userId = normalizeBareId(sock?.user?.id)
  if (userId) ids.add(userId)
  const userLid = normalizeBareId(sock?.user?.lid)
  if (userLid) ids.add(userLid)
  return ids
}

function isBotTaggedInGroup(msg, text, sock) {
  const botIds = getBotIdentifiers(sock)
  const ctx = getContextInfo(msg)
  const mentioned = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : []

  for (const mJid of mentioned) {
    const bare = normalizeBareId(mJid)
    if (bare && botIds.has(bare)) {
      return { tagged: true, botIds }
    }
  }

  // Fallback: literal @number or @oddsfactory mention in text
  for (const id of botIds) {
    if (id && new RegExp(`@${id}\\b`, 'i').test(text)) {
      return { tagged: true, botIds }
    }
  }
  if (/@odds\s*factory\b/i.test(text)) {
    return { tagged: true, botIds }
  }

  return { tagged: false, botIds }
}

function stripBotMentions(text, botIds) {
  let cleaned = String(text || '')
  for (const id of botIds) {
    if (!id) continue
    cleaned = cleaned.replace(new RegExp(`@${id}\\b[,:;\\s]*`, 'gi'), ' ')
  }
  cleaned = cleaned.replace(/@odds\s*factory\b[,:;\s]*/gi, ' ')
  return cleaned.replace(/\s+/g, ' ').trim()
}

function scheduleReconnect(reason, delayMs) {
  if (reconnectTimer) return
  const waitMs = typeof delayMs === 'number'
    ? delayMs
    : Math.min(30_000, 2000 * Math.pow(2, reconnectAttempt))
  reconnectAttempt += 1
  logger.info({ reason, waitMs, attempt: reconnectAttempt }, 'Scheduling WhatsApp gateway reconnect...')
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    startGateway().catch((err) => {
      logger.error({ err: err?.message || err }, 'Reconnect failed')
      scheduleReconnect('retry_after_error', 5000)
    })
  }, waitMs)
}

async function startGateway() {
  if (isConnecting) return
  isConnecting = true

  try {
    if (activeSock) {
      try {
        activeSock.ev.removeAllListeners()
        activeSock.end(undefined)
      } catch {}
      activeSock = null
    }

    fs.mkdirSync(WA_AUTH_DIR, { recursive: true })
    const { state, saveCreds } = await useMultiFileAuthState(WA_AUTH_DIR)
    const { version } = await fetchLatestBaileysVersion()

    const sock = makeWASocket({
      version,
      logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' }),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'warn' })),
      },
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 25_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      retryRequestDelayMs: 2000,
    })

    activeSock = sock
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
      if (sock !== activeSock) return
      const { connection, lastDisconnect, qr } = update

      if (qr && !WA_USE_PAIRING_CODE) {
        qrcode.generate(qr, { small: true })
      }

      if (connection === 'open') {
        isConnected = true
        isConnecting = false
        reconnectAttempt = 0
        lastOpenAt = Date.now()
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        logger.info({
          botNumber: WA_BOT_NUMBER,
          userId: sock.user?.id || null,
          userLid: sock.user?.lid || null,
          authDir: WA_AUTH_DIR,
        }, 'WhatsApp Baileys Gateway connected')
      } else if (connection === 'close') {
        isConnected = false
        isConnecting = false
        disconnectedSince = Date.now()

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

        if (statusCode === DisconnectReason.restartRequired) {
          scheduleReconnect('restart_required', 1000)
          return
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          scheduleReconnect('connection_replaced', 15_000)
          return
        }

        scheduleReconnect(`close_${statusCode || 'unknown'}`)
      }
    })

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (!Array.isArray(messages)) return

      for (const msg of messages) {
        const rawJid = msg?.key?.remoteJid || ''
        const altJid = msg?.key?.remoteJidAlt || ''
        const rawText = extractMessageText(msg)
        logger.info({
          type,
          jid: rawJid,
          altJid: altJid || null,
          fromMe: Boolean(msg?.key?.fromMe),
          participant: msg?.key?.participant || null,
          hasText: Boolean(rawText),
        }, 'WA messages.upsert')

        if (type !== 'notify') continue
        if (!rawJid || msg.key.fromMe) continue
        if (rawJid === 'status@broadcast') continue

        const isGroup = rawJid.endsWith('@g.us')
        // Prefer @s.whatsapp.net phone JID over @lid for DM replies when available (avoids missing tctoken 463)
        const jid = !isGroup && rawJid.endsWith('@lid') && altJid.endsWith('@s.whatsapp.net')
          ? altJid
          : rawJid
        const innerMsg =
          msg?.message?.ephemeralMessage?.message ||
          msg?.message?.viewOnceMessage?.message ||
          msg?.message?.viewOnceMessageV2?.message ||
          msg?.message ||
          null
        const imageMsg = innerMsg?.imageMessage || null

        if (!rawText && !imageMsg && !isGroup) continue

        let text = rawText
        const senderJid = isGroup ? (msg.key.participant || jid) : jid

        if (isGroup) {
          const { tagged, botIds } = isBotTaggedInGroup(msg, rawText, sock)
          if (!tagged) continue
          text = stripBotMentions(rawText, botIds)
          // If the user only tagged the bot with no extra words (and no image), treat as "hi" (show menu)
          if (!text && !imageMsg) text = 'hi'
        }

        if (!text && !imageMsg) continue

        if (isRateLimited(senderJid)) {
          await enqueueSafeReply(
            sock,
            jid,
            '⏳ Too many requests. Please wait a moment and try again.',
            isGroup ? { quoted: msg, mentions: [senderJid] } : undefined
          )
          continue
        }

        const sessionKey = isGroup ? `${jid}::${senderJid}` : jid

        // Incoming bet slip screenshot -> download media buffer and send straight to Vision Audit
        if (imageMsg) {
          try {
            const buffer = await downloadMediaMessage(
              msg,
              'buffer',
              {},
              { logger, reuploadRequest: sock.updateMediaMessage }
            )
            if (!buffer || buffer.length === 0) {
              await enqueueSafeReply(
                sock,
                jid,
                '⚠️ Could not download that image. Please resend the screenshot.',
                isGroup ? { quoted: msg, mentions: [senderJid] } : undefined
              )
              continue
            }
            if (buffer.length > 5.5 * 1024 * 1024) {
              await enqueueSafeReply(
                sock,
                jid,
                '⚠️ That screenshot is over 5.5 MB. Please crop or resend a smaller screenshot.',
                isGroup ? { quoted: msg, mentions: [senderJid] } : undefined
              )
              continue
            }
            const reply = await handleIncomingWhatsAppImage(sessionKey, {
              imageBase64: buffer.toString('base64'),
              imageMimeType: imageMsg.mimetype || 'image/jpeg',
              caption: text,
            })
            if (reply) {
              await enqueueSafeReply(
                sock,
                jid,
                reply,
                isGroup ? { quoted: msg, mentions: [senderJid] } : undefined
              )
            }
          } catch (err) {
            logger.error({ err: err?.message || err, jid, senderJid }, 'Error handling WhatsApp image screenshot')
            await enqueueSafeReply(
              sock,
              jid,
              '⚠️ Temporary error scanning that screenshot. Try again or paste the booking code.',
              isGroup ? { quoted: msg, mentions: [senderJid] } : undefined
            )
          }
          continue
        }

        const processBufferedMessage = async (combinedText, lastMsg) => {
          try {
            const reply = await handleIncomingWhatsAppText(sessionKey, combinedText, lastMsg.pushName || '')
            if (reply) {
              await enqueueSafeReply(
                sock,
                jid,
                reply,
                isGroup ? { quoted: lastMsg, mentions: [senderJid] } : undefined
              )
            }
          } catch (err) {
            logger.error({ err: err?.message || err, jid, senderJid }, 'Error handling WhatsApp message')
            await enqueueSafeReply(
              sock,
              jid,
              '⚠️ Temporary error reaching Odds Factory engine. Reply *0* for Menu.',
              isGroup ? { quoted: lastMsg, mentions: [senderJid] } : undefined
            )
          }
        }

        if (isInstantCommand(text) && !pendingIncomingBuffers.has(sessionKey)) {
          await processBufferedMessage(text, msg)
          continue
        }

        const existingBuf = pendingIncomingBuffers.get(sessionKey)
        if (existingBuf?.timer) clearTimeout(existingBuf.timer)
        const texts = existingBuf ? [...existingBuf.texts, text] : [text]
        const timer = setTimeout(() => {
          pendingIncomingBuffers.delete(sessionKey)
          processBufferedMessage(texts.join('\n'), msg).catch(() => {})
        }, DEBOUNCE_MS)
        pendingIncomingBuffers.set(sessionKey, { texts, timer, lastMsg: msg })
      }
    })
  } finally {
    isConnecting = false
  }
}

// Watchdog: detect silent WebSocket stalls and force clean reconnect
setInterval(() => {
  const wsState = activeSock?.ws?.readyState
  if (isConnected && typeof wsState === 'number' && wsState !== 1) {
    logger.warn({ wsState }, 'Watchdog detected non-open WebSocket while marked connected; reconnecting...')
    isConnected = false
    disconnectedSince = Date.now()
    scheduleReconnect('watchdog_ws_closed', 2000)
    return
  }
  if (!isConnected && !isConnecting && !reconnectTimer && Date.now() - disconnectedSince > 90_000) {
    logger.warn('Watchdog detected idle disconnected state >90s; triggering reconnect...')
    scheduleReconnect('watchdog_idle', 1000)
  }
}, 60_000)

process.on('unhandledRejection', (err) => {
  logger.error({ err: err?.message || err }, 'Unhandled promise rejection in WA gateway')
})

process.on('uncaughtException', (err) => {
  logger.error({ err: err?.message || err }, 'Uncaught exception in WA gateway')
})

function gracefulShutdown(signal) {
  logger.info({ signal }, 'Shutting down WA gateway cleanly...')
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  try {
    activeSock?.end(undefined)
  } catch {}
  healthServer.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'))
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))

// Local health endpoint (127.0.0.1 only) for PM2 and GitHub Actions verification
const healthServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      service: 'odds-factory-wa-gateway',
      whatsappConnected: isConnected,
      lastOpenAt: lastOpenAt ? new Date(lastOpenAt).toISOString() : null,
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
