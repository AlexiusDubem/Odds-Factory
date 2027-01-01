/**
 * Odds Factory — Free Conversational AI Guardrails & One-Time Seasonal Greeting
 *
 * Lets the AI speak freely like a sharp, honest human sports buddy without
 * stiff canned message templates — while enforcing strict factual & safety guardrails:
 *   1. No win promises ("guaranteed", "100% sure", "fixed match", "cannot lose")
 *   2. No internal data-provider leaks ("Opta", "FotMob")
 *   3. No invented fixtures, odds, or stats beyond supplied engine context
 *   4. Plain-English explanations of risk & expected return (no raw bot jargon)
 *   5. One-time New Year 2027 greeting strictly during Jan 1–3, 2027 WAT on first turn only.
 */

export const SYSTEM_GUARDRAILS_PROMPT = `VOICE & GUARDRAILS:
- Talk freely like a sharp, relaxed, honest human football & sports buddy — warm, conversational, direct, and never stiff or robotic.
- Break down betting math and jargon into plain everyday language humans actually understand (for example, explain what odds, hit chance, or negative expected return actually mean for someone's wallet instead of spitting cold formulas).
- HARD GUARDRAILS (NEVER VIOLATE):
  1. Never promise a win, never say "guaranteed", "100% sure", "cannot lose", "risk-free", or claim "fixed matches".
  2. Never invent fixtures, kickoff times, odds, scores, stats, injuries, or booking codes that are not in the verified context given to you.
  3. Never mention internal provider names like "Opta" or "FotMob" — say "live match stats", "recent form", or "head-to-head data".
  4. Never repeat personal details (phone numbers, emails, passwords) and never spam decorative divider bars or rigid menu footers.`

/**
 * Returns true ONLY during Jan 1–3, 2027 (WAT, UTC+1).
 * Auto-expires after Jan 3 so seasonal greetings never feel stale.
 */
export function isNewYear2027GreetingWindow(nowMs = Date.now()) {
  const wat = new Date(Number(nowMs) + 3600 * 1000)
  return (
    wat.getUTCFullYear() === 2027 &&
    wat.getUTCMonth() === 0 &&
    wat.getUTCDate() >= 1 &&
    wat.getUTCDate() <= 3
  )
}

/**
 * Decides whether to weave a one-time Happy New Year 2027 note into this reply.
 * Strictly false on any follow-up turn (history.length > 0) or if already greeted.
 */
export function shouldIncludeNewYearGreeting({
  history = [],
  alreadyGreeted = false,
  nowMs = Date.now(),
} = {}) {
  if (alreadyGreeted) return false
  if (!isNewYear2027GreetingWindow(nowMs)) return false
  if (Array.isArray(history) && history.length > 0) return false
  return true
}

/**
 * Human-friendly risk note for negative expected return slips.
 * Keeps the phrase "negative expected return" so downstream deduplication & tests stay exact,
 * while clearly breaking down what it means in everyday human English.
 */
export function buildHumanNegativeEvWarning(expectedReturnPerUnit) {
  if (typeof expectedReturnPerUnit !== 'number' || !Number.isFinite(expectedReturnPerUnit) || expectedReturnPerUnit >= 1.0) {
    return null
  }
  return `Heads up: negative expected return — over the long run this kind of slip averages about ${expectedReturnPerUnit.toFixed(2)} back for every 1.00 staked (the bookmaker's built-in margin), so treat it as a fun shot and keep your stake light.`
}

/**
 * Post-generation guardrail sanitizer.
 * Preserves the AI's own natural prose while stripping forbidden win promises,
 * internal provider leaks, and robotic markdown divider noise.
 */
export function applyAiResponseGuardrails(rawText = '', fallbackText = '') {
  let out = String(rawText || '').trim()
  if (!out) return String(fallbackText || '').trim()

  // 1. Neutralize win promises & fixed-game claims without breaking conversational flow
  out = out
    .replace(/\b100%\s*(?:sure|guaranteed|win|safe|lock)\b/gi, 'high-confidence')
    .replace(/\b(?:guaranteed|sure\s+win|cannot\s+lose|can'?t\s+lose|risk[\s-]*free|zero[\s-]*risk)\b/gi, 'higher-probability lean')
    .replace(/\bfixed\s+(?:match|game|ticket|slip|odds)\b/gi, 'match')

  // 2. Strip internal data source leaks
  out = out
    .replace(/\bOpta\b/gi, 'live stats')
    .replace(/\bFotMob\b/gi, 'live form')

  // 3. Remove noisy bot divider bars while keeping clean paragraphs
  out = out
    .replace(/^[━═─\-]{5,}$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return out || String(fallbackText || '').trim()
}
