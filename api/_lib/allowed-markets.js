/**
 * Odds Factory — Strict Allowed Markets Policy (Backend Single Source of Truth)
 *
 * Across the ENTIRE Odds Factory, ONLY these markets are permitted — nothing more or less:
 *   1. 1X2                 (marketId: 1)
 *   2. Over/Unders         (marketId: 18)
 *   3. Corners             (marketId: 166)
 *   4. 1X2 1UP & 1X2 2UP   (marketId: 60200, 60100)
 *   5. Double Chance       (marketId: 10)
 *   6. 1H 1X2              (marketId: 60)
 */

export const ALLOWED_SPORTYBET_MARKET_IDS = [1, 10, 18, 60, 166, 60100, 60200]

export const ALLOWED_SPORTYBET_MARKET_ID_SET = new Set(
  ALLOWED_SPORTYBET_MARKET_IDS.map((id) => String(id))
)

export const ALLOWED_MARKET_FAMILY_LABELS = {
  match_result: {
    label: '1X2',
    desc: 'Full-Time Match Result (Home / Draw / Away)',
  },
  early_payout: {
    label: '1X2 1UP & 2UP',
    desc: '1X2 Early Payout when a team leads by 1 or 2 goals',
  },
  double_chance: {
    label: 'Double Chance',
    desc: '1X (Home or Draw), X2 (Away or Draw), 12 (Home or Away)',
  },
  goals: {
    label: 'Over/Unders',
    desc: 'Full-Match Total Goals Over / Under',
  },
  corners: {
    label: 'Corners',
    desc: 'Full-Match Total Corners Over / Under',
  },
  halves: {
    label: '1H 1X2',
    desc: '1st Half Match Result (Home / Draw / Away)',
  },
}

/**
 * Returns true ONLY if the SportyBet market ID is strictly allowed.
 */
export function isAllowedSportyMarketId(marketId) {
  if (marketId === undefined || marketId === null || marketId === '') return false
  return ALLOWED_SPORTYBET_MARKET_ID_SET.has(String(marketId).trim())
}
