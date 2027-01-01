/**
 * Shared Bookmaker Preference (SportyBet | Football.com) + New Year 2027 Date Gate
 * Keeps frontend selection 100% synced across Header, Model Picks, AI Chat, Rollover, and Slip Audit.
 */

export type BookmakerId = 'sportybet' | 'football'

const STORAGE_KEY = 'odds_factory_bookmaker_pref'
const CHANGE_EVENT = 'odds-factory-bookmaker-changed'

export function normalizeBookmaker(raw?: string | null): BookmakerId {
  return /^football/i.test(String(raw || '').trim()) ? 'football' : 'sportybet'
}

export function getBookmakerPreference(): BookmakerId {
  try {
    return normalizeBookmaker(localStorage.getItem(STORAGE_KEY))
  } catch {
    return 'sportybet'
  }
}

export function setBookmakerPreference(next: BookmakerId): void {
  const clean = normalizeBookmaker(next)
  try {
    localStorage.setItem(STORAGE_KEY, clean)
  } catch {}
  try {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: clean }))
  } catch {}
}

export function subscribeBookmakerPreference(cb: (bm: BookmakerId) => void): () => void {
  const onEvent = (e: Event) => {
    const val = (e as CustomEvent<BookmakerId>)?.detail
    cb(normalizeBookmaker(val || getBookmakerPreference()))
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) cb(normalizeBookmaker(e.newValue))
  }
  window.addEventListener(CHANGE_EVENT, onEvent)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CHANGE_EVENT, onEvent)
    window.removeEventListener('storage', onStorage)
  }
}

export function getBookmakerLabel(bm: BookmakerId): string {
  return bm === 'football' ? 'Football.com' : 'SportyBet'
}

export function getBookmakerShareUrl(bm: BookmakerId, shareCode: string): string {
  const enc = encodeURIComponent(String(shareCode || '').trim())
  return bm === 'football'
    ? `https://www.football.com/ng/?shareCode=${enc}`
    : `https://www.sportybet.com/ng/?shareCode=${enc}`
}

/**
 * Subtle seasonal New Year 2027 banner window (Jan 1–7, 2027 WAT).
 * Auto-retires automatically after Jan 7 so the UI stays fresh year-round.
 */
export function isNewYear2027WebWindow(nowMs = Date.now()): boolean {
  const wat = new Date(nowMs + 3600 * 1000)
  return wat.getUTCFullYear() === 2027 && wat.getUTCMonth() === 0 && wat.getUTCDate() >= 1 && wat.getUTCDate() <= 7
}
