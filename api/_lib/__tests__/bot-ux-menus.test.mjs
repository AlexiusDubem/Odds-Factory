import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  SITE_URL,
  WEB_ROUTES,
  buildMainMenuText,
  buildOpenWebAppMessage,
  buildSmootherExperienceMessage,
  buildTelegramMainKeyboard,
  buildTelegramMenuHtml,
  getDetailedTaskLink,
  isUserFrustrated,
  resolveMatchingWebLink,
} from '../bot-ux.js'
import { handleIncomingWhatsAppText } from '../../../apps/wa-gateway/src/leo-menu.js'
import { routeLeoMessage } from '../whatsapp-cloud.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

test('5-option menu matches exact spec on WhatsApp gateway, WhatsApp Cloud, and Telegram', async () => {
  const expectedMenu = [
    'Welcome to Odds Factory, Alex 👋',
    'Your Football, Basketball & Ice Hockey slip assistant.',
    '',
    "1. Today's Picks",
    '2. Build a Slip',
    '3. Daily Rollover',
    '4. Check or Edit a Code',
    '5. Open the Web App',
    '',
    'Reply with a number, or just type your request.',
  ].join('\n')

  assert.equal(buildMainMenuText('Alex'), expectedMenu)

  // WhatsApp Gateway: hi / menu / 0 all return exact 5-option menu
  const jid = '2348099990001@s.whatsapp.net'
  assert.equal(await handleIncomingWhatsAppText(jid, 'hi', 'Alex'), expectedMenu)
  assert.equal(await handleIncomingWhatsAppText(jid, 'menu', 'Alex'), expectedMenu)
  assert.equal(await handleIncomingWhatsAppText(jid, '0', 'Alex'), expectedMenu)

  // WhatsApp Cloud: hi / menu / 0 all return exact 5-option menu
  assert.equal(await routeLeoMessage('wa-user-1', 'menu', 'Alex'), expectedMenu)
  assert.equal(await routeLeoMessage('wa-user-1', '0', 'Alex'), expectedMenu)

  // Option 5 opens web app links on both WhatsApp surfaces
  const opt5Gw = await handleIncomingWhatsAppText(jid, '5', 'Alex')
  assert.equal(opt5Gw, buildOpenWebAppMessage())
  assert.match(opt5Gw, /https:\/\/oddsfactorybetsai\.vercel\.app\/build/)
  assert.match(opt5Gw, /https:\/\/oddsfactorybetsai\.vercel\.app\/rollover/)
  assert.match(opt5Gw, /https:\/\/oddsfactorybetsai\.vercel\.app\/audit/)
  assert.match(opt5Gw, /https:\/\/oddsfactorybetsai\.vercel\.app\/history/)

  const opt5Cloud = await routeLeoMessage('wa-user-1', '5', 'Alex')
  assert.equal(opt5Cloud, buildOpenWebAppMessage())

  // Telegram HTML menu & inline keyboard buttons
  const tgHtml = buildTelegramMenuHtml('Alex')
  assert.match(tgHtml, /Welcome to Odds Factory, Alex 👋/)
  assert.match(tgHtml, /1\. Today's Picks/)
  assert.match(tgHtml, /2\. Build a Slip/)
  assert.match(tgHtml, /3\. Daily Rollover/)
  assert.match(tgHtml, /4\. Check or Edit a Code/)
  assert.match(tgHtml, /5\. Open the Web App/)

  const kb = buildTelegramMainKeyboard()
  const buttonTexts = kb.inline_keyboard.flat().map((b) => b.text)
  assert.deepEqual(buttonTexts, [
    "1. Today's Picks",
    '2. Build a Slip',
    '3. Daily Rollover',
    '4. Check or Edit a Code',
    '5. Open the Web App',
  ])
})

test('deep links attach ONLY for rollover & detailed tasks, never on ordinary replies', () => {
  assert.equal(SITE_URL, 'https://oddsfactorybetsai.vercel.app')
  assert.equal(WEB_ROUTES.build, 'https://oddsfactorybetsai.vercel.app/build')
  assert.equal(WEB_ROUTES.rollover, 'https://oddsfactorybetsai.vercel.app/rollover')
  assert.equal(WEB_ROUTES.audit, 'https://oddsfactorybetsai.vercel.app/audit')
  assert.equal(WEB_ROUTES.history, 'https://oddsfactorybetsai.vercel.app/history')

  // Detailed tasks get their matching link
  assert.equal(getDetailedTaskLink('how do I track my rollover plan?')?.url, WEB_ROUTES.rollover)
  assert.equal(getDetailedTaskLink('show my slip history')?.url, WEB_ROUTES.history)
  assert.equal(getDetailedTaskLink('I want to use market filters and league filters')?.url, WEB_ROUTES.build)
  assert.equal(getDetailedTaskLink('I need to edit a long slip')?.url, WEB_ROUTES.audit)

  // Ordinary replies do NOT attach a link
  assert.equal(getDetailedTaskLink('5 odds over 1.5 today'), null)
  assert.equal(getDetailedTaskLink('remove leg 2'), null)
})

test('frustration detection and 2 consecutive failures trigger apology + smoother-experience link while still offering chat help', async () => {
  assert.equal(isUserFrustrated("this bot isn't working, so annoying"), true)
  assert.equal(isUserFrustrated('Give me 5 odds over 1.5 today'), false)

  const frustMsg = buildSmootherExperienceMessage('rollover not working', 'rollover')
  assert.match(frustMsg, /Sorry about the trouble/i)
  assert.match(frustMsg, /For a smoother experience, continue here: https:\/\/oddsfactorybetsai\.vercel\.app\/rollover/)
  assert.match(frustMsg, /still right here in chat/i)

  assert.equal(resolveMatchingWebLink('my saved slips history'), WEB_ROUTES.history)
  assert.equal(resolveMatchingWebLink('check my code failed'), WEB_ROUTES.audit)

  // End-to-end WhatsApp gateway test: frustration triggers immediately
  const jid = '2348099990002@s.whatsapp.net'
  const frustReply = await handleIncomingWhatsAppText(jid, 'this is not working and broken', 'Sam')
  assert.match(frustReply, /For a smoother experience, continue here:/i)
  assert.match(frustReply, /still right here in chat/i)

  // End-to-end WhatsApp gateway test: 2 consecutive failed requests trigger fallback on the 2nd failure
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/api/chat')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            success: true,
            mode: 'build_ticket',
            targetReached: false,
            reply: 'No qualifying matches found for that filter.',
            slip: null,
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return {} } }
  }
  try {
    const jid2 = '2348099990003@s.whatsapp.net'
    const fail1 = await handleIncomingWhatsAppText(jid2, '20 odds cards only', 'Sam')
    assert.doesNotMatch(fail1, /For a smoother experience/i, '1st failure should NOT trigger smoother-experience fallback yet')

    const fail2 = await handleIncomingWhatsAppText(jid2, '20 odds cards only', 'Sam')
    assert.match(fail2, /Sorry about the trouble/i)
    assert.match(fail2, /For a smoother experience, continue here: https:\/\/oddsfactorybetsai\.vercel\.app\/build/)
    assert.match(fail2, /still right here in chat/i)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('web routes /build, /rollover, /audit, /history are configured in App.tsx and vercel.json SPA rewrite', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/App.tsx'), 'utf8')
  for (const route of ['/build', '/rollover', '/audit', '/history']) {
    assert.ok(appSrc.includes(`path="${route}"`), `Missing route ${route} in src/App.tsx`)
  }
  assert.ok(appSrc.includes('odds_factory_post_login_route'), 'Post-login deep-link preservation missing in src/App.tsx')

  const vercelJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'vercel.json'), 'utf8'))
  const hasSpaRewrite = (vercelJson.rewrites || []).some(
    (r) => r.destination === '/index.html' && String(r.source || '').includes('(?!api/)')
  )
  assert.equal(hasSpaRewrite, true, 'vercel.json must rewrite non-API routes to /index.html')
})
