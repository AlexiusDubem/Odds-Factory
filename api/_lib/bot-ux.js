/**
 * Shared Bot Menu, Deep-Link Routing, and Frustration / Failure Fallback Helpers
 * Used across WhatsApp Gateway (Baileys), WhatsApp Cloud API, and Telegram Bot.
 */

export const SITE_URL = (process.env.URL || process.env.VERCEL_API_BASE || 'https://oddsfactorybetsai.vercel.app').replace(/\/+$/, '')

export const WEB_ROUTES = {
  home: SITE_URL,
  build: `${SITE_URL}/build`,
  rollover: `${SITE_URL}/rollover`,
  audit: `${SITE_URL}/audit`,
  history: `${SITE_URL}/history`,
}

export function buildMainMenuText(name = '') {
  const cleanName = String(name || '').trim()
  const greeting = cleanName ? `Welcome to Odds Factory, ${cleanName} 👋` : 'Welcome to Odds Factory 👋'
  return [
    greeting,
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
}

export function buildTelegramMenuHtml(name = '') {
  const cleanName = String(name || '')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  const greeting = cleanName ? `Welcome to Odds Factory, ${cleanName} 👋` : 'Welcome to Odds Factory 👋'
  return [
    `<b>${greeting}</b>`,
    'Your Football, Basketball &amp; Ice Hockey slip assistant.',
    '',
    "1. Today's Picks",
    '2. Build a Slip',
    '3. Daily Rollover',
    '4. Check or Edit a Code',
    '5. Open the Web App',
    '',
    'Reply with a number, tap a button, or just type your request.',
  ].join('\n')
}

export function buildTelegramMainKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "1. Today's Picks", callback_data: 'cmd:picks:today' },
        { text: '2. Build a Slip', callback_data: 'ask:custom' },
      ],
      [
        { text: '3. Daily Rollover', callback_data: 'ask:rollover' },
        { text: '4. Check or Edit a Code', callback_data: 'ask:audit' },
      ],
      [
        { text: '5. Open the Web App', url: WEB_ROUTES.build },
      ],
    ],
  }
}

export function buildOpenWebAppMessage() {
  return [
    'Open Odds Factory on the web:',
    `• Build a Slip: ${WEB_ROUTES.build}`,
    `• Daily Rollover: ${WEB_ROUTES.rollover}`,
    `• Check or Edit a Code: ${WEB_ROUTES.audit}`,
    `• Slip History: ${WEB_ROUTES.history}`,
    '',
    'Reply 0 or "menu" anytime to return to the menu.',
  ].join('\n')
}

const FRUSTRATION_RE =
  /\b(not\s+working|doesn'?t\s+work|does\s+not\s+work|broken|useless|annoying|frustrat(?:ed|ing)|waste\s+of\s+time|terrible|stupid\s+bot|dumb\s+bot|not\s+listening|wrong\s+again|still\s+wrong|wtf|tired\s+of\s+this|nothing\s+works|can'?t\s+even|doesn'?t\s+understand|stop\s+giving\s+me)\b/i

const ACTIONABLE_BETTING_RE =
  /\b(\d+(?:\.\d+)?\s*(?:k\s*)?(?:odds?|x|games?|legs?|matches?)|football\.?com|sporty(?:bet)?|basketball|nba|ncaa|euroleague|hockey|nhl|over\s+\d|under\s+\d|2up|1up|3up|1x2|double\s+chance|corner|card|btts|gg\/?ng|handicap|spread|book\s+(?:on|it|me)|give\s+me|build\s+me|swap\s+leg|remove\s+leg)\b/i

export function isUserFrustrated(text = '') {
  const s = String(text || '')
  if (!FRUSTRATION_RE.test(s)) return false
  // If the user is also giving a concrete instruction/correction, let the AI handle it directly!
  if (ACTIONABLE_BETTING_RE.test(s)) return false
  return true
}

/**
 * Picks the best matching web route for a given user request or context hint.
 */
export function resolveMatchingWebLink(text = '', contextHint = '') {
  const combined = `${String(text || '')} ${String(contextHint || '')}`.toLowerCase()
  if (/\b(rollover|day\s*\d|tracker|tracking|bankroll|streak)\b/.test(combined)) {
    return WEB_ROUTES.rollover
  }
  if (/\b(history|past\s+slips?|saved\s+slips?|previous\s+slips?|settled|results?\s+history)\b/.test(combined)) {
    return WEB_ROUTES.history
  }
  if (/\b(audit|code|check\s+(?:my\s+)?code|edit\s+(?:my\s+)?(?:slip|code)|long\s+slip|swap|remove\s+leg)\b/.test(combined)) {
    return WEB_ROUTES.audit
  }
  return WEB_ROUTES.build
}

/**
 * Returns a contextual web link ONLY when the user asks for a detailed task
 * (rollover tracking, long slip editing, filters, or history).
 * Returns null for ordinary replies so we don't attach a link to every reply.
 */
export function getDetailedTaskLink(text = '') {
  const lower = String(text || '').toLowerCase()
  if (/\b(rollover\s+track|track\s+(?:my\s+)?rollover|rollover\s+plan|daily\s+rollover)\b/.test(lower)) {
    return { label: 'Track your rollover here', url: WEB_ROUTES.rollover }
  }
  if (/\b(history|past\s+slips?|saved\s+slips?|my\s+slips|previous\s+slips?)\b/.test(lower)) {
    return { label: 'View your slip history here', url: WEB_ROUTES.history }
  }
  if (/\b(filter|filters|market\s+filter|league\s+filter|risk\s+filter)\b/.test(lower)) {
    return { label: 'Use the full market & league filters here', url: WEB_ROUTES.build }
  }
  if (/\b(edit\s+(?:a\s+|my\s+)?long\s+slip|long\s+slip|edit\s+(?:my\s+)?code|full\s+slip\s+editor)\b/.test(lower)) {
    return { label: 'Edit or audit your full slip here', url: WEB_ROUTES.audit }
  }
  return null
}

/**
 * Apologises briefly and offers the matching web link after 2 failed requests
 * or when the user sounds frustrated, while still offering to help in chat.
 */
export function buildSmootherExperienceMessage(text = '', contextHint = '') {
  const link = resolveMatchingWebLink(text, contextHint)
  return `Sorry about the trouble. For a smoother experience, continue here: ${link}\n\nI'm still right here in chat if you'd like to try again — or reply 0 for the menu.`
}
