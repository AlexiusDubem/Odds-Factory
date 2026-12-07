/**
 * Odds Factory — Live Firecrawl Pre-Match Context Researcher
 *
 * Fetches real-time injury, suspension, lineup, and managerial news via Firecrawl
 * (`process.env.FIRECRAWL_API_KEY`), extracts factual pre-match signals, and
 * caches results in memory so free credits are conserved cleanly.
 */

const researchCache = new Map()
const RESEARCH_TTL_MS = 60 * 60 * 1000 // 60 minutes per fixture

const INJURY_REGEX = /\b(injur(?:y|ed|ies)|ruled out|suspended|suspension|doubtful|sidelined|miss(?:es|ing)|knock|hamstring|ankle|knee|red card|ban)\b/i
const TACTICAL_REGEX = /\b(lineup|starting xi|formation|manager|coach|tactic(?:s|al)?|rotation|rested|benched|sack(?:ed)?|appointed)\b/i

function extractDomain(url = '') {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return 'web'
  }
}

export async function researchFixtureContext(homeTeam = '', awayTeam = '', league = '', options = {}) {
  const { timeoutMs = 4500, force = false } = options
  const apiKey = process.env.FIRECRAWL_API_KEY
  const h = String(homeTeam || '').trim()
  const a = String(awayTeam || '').trim()

  if (!apiKey || !h || !a) {
    return {
      available: false,
      source: 'none',
      bullets: [],
      injuries: [],
      tacticalUpdates: [],
      hasImpactSignal: false,
    }
  }

  const cacheKey = `${h.toLowerCase()}::${a.toLowerCase()}`
  const cached = researchCache.get(cacheKey)
  if (!force && cached && Date.now() - cached.ts < RESEARCH_TTL_MS) {
    return cached.data
  }

  try {
    const query = `"${h}" vs "${a}" injury lineup team news ${league ? league.replace(/[^\w\s]/g, ' ') : ''}`.trim()
    const resp = await fetch('https://api.firecrawl.dev/v1/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        query,
        limit: 3,
        lang: 'en',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!resp.ok) {
      return {
        available: false,
        source: 'firecrawl_http_error',
        bullets: [],
        injuries: [],
        tacticalUpdates: [],
        hasImpactSignal: false,
      }
    }

    const json = await resp.json()
    const items = Array.isArray(json?.data) ? json.data : []

    const injuries = []
    const tacticalUpdates = []
    const bullets = []
    const seenTexts = new Set()

    for (const item of items) {
      const title = String(item?.title || '').trim()
      const desc = String(item?.description || item?.markdown || '').replace(/\s+/g, ' ').trim()
      const domain = extractDomain(item?.url || '')
      const combined = `${title}. ${desc}`.trim()
      if (!combined) continue

      // Split into short sentences and keep relevant factual fragments mentioning team/injury/tactics
      const sentences = combined.split(/(?<=[.!?])\s+/)
      for (const s of sentences) {
        const clean = s.trim()
        if (clean.length < 25 || clean.length > 220) continue
        const normKey = clean.toLowerCase().slice(0, 60)
        if (seenTexts.has(normKey)) continue

        if (INJURY_REGEX.test(clean) && injuries.length < 3) {
          seenTexts.add(normKey)
          injuries.push(`${clean} (${domain})`)
          if (bullets.length < 3) bullets.push(`${clean} [${domain}]`)
        } else if (TACTICAL_REGEX.test(clean) && tacticalUpdates.length < 2) {
          seenTexts.add(normKey)
          tacticalUpdates.push(`${clean} (${domain})`)
          if (bullets.length < 3) bullets.push(`${clean} [${domain}]`)
        }
      }

      if (bullets.length === 0 && desc.length >= 30) {
        bullets.push(`${title || desc.slice(0, 120)} [${domain}]`)
      }
    }

    const data = {
      available: bullets.length > 0 || injuries.length > 0 || tacticalUpdates.length > 0,
      source: 'firecrawl',
      bullets: bullets.slice(0, 3),
      injuries,
      tacticalUpdates,
      hasImpactSignal: injuries.length > 0 || tacticalUpdates.length > 0,
      fetchedAt: new Date().toISOString(),
    }

    researchCache.set(cacheKey, { ts: Date.now(), data })
    return data
  } catch {
    return {
      available: false,
      source: 'firecrawl_timeout',
      bullets: [],
      injuries: [],
      tacticalUpdates: [],
      hasImpactSignal: false,
    }
  }
}

export async function batchResearchFixtures(fixtures = [], maxFixtures = 6) {
  const apiKey = process.env.FIRECRAWL_API_KEY
  const map = new Map()
  if (!apiKey || !Array.isArray(fixtures) || fixtures.length === 0) return map

  const targets = fixtures.slice(0, maxFixtures)
  await Promise.all(
    targets.map(async (f) => {
      const ctx = await researchFixtureContext(f.homeTeam, f.awayTeam, f.league || '', { timeoutMs: 3800 })
      if (ctx?.available) {
        map.set(f.eventId || `${f.homeTeam} vs ${f.awayTeam}`, ctx)
      }
    })
  )
  return map
}
