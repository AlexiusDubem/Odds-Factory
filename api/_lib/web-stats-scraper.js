/**
 * Node HTML, RSS & News Web Scraper (BeautifulSoup-equivalent for Serverless + Optional OFI Python Bridge).
 * Cloud-resilient multi-source scraper: combines Bing News RSS + BBC Sport Football RSS + ESPN Soccer News API
 * + DuckDuckGo HTML + Firecrawl + optional Python BeautifulSoup microservice so Vercel datacenter IPs stay unblocked.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import { researchFixtureContext } from './firecrawl-researcher.js'

const SCRAPE_CACHE = new Map()
const SCRAPE_TTL_MS = 30 * 60 * 1000 // 30 min cache

let bbcRssCache = { ts: 0, items: [] }

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
}

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseFormFromText(text = '', teamName = '') {
  const clean = String(text || '')
  if (teamName) {
    const escaped = teamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const teamNearRe = new RegExp(`${escaped}[^.]{0,80}\\b([WDL]{5}|[WDL](?:[-,\\s]+[WDL]){4})\\b`, 'i')
    const tm = clean.match(teamNearRe)
    if (tm) {
      const tokens = tm[1].toUpperCase().match(/[WDL]/g)
      if (tokens && tokens.length >= 4) return tokens.slice(0, 5)
    }
  }
  const m = clean.toUpperCase().match(/\b([WDL]{5})\b/)
  if (m) return m[1].split('')
  const spaced = clean.toUpperCase().match(/\b([WDL](?:[-,\s]+[WDL]){4})\b/)
  if (spaced) return spaced[1].match(/[WDL]/g) || []
  return []
}

function parseGoalHints(text = '') {
  const vals = []
  const re = /(\d\.\d{1,2})\s*(?:goals?|gf|ga|avg|per\s+game|per\s+match|xg)/gi
  let m
  while ((m = re.exec(text)) !== null) {
    const v = parseFloat(m[1])
    if (Number.isFinite(v) && v >= 0.4 && v <= 4.8) vals.push(v)
    if (vals.length >= 4) break
  }
  return vals
}

function extractBttsAndOverHints(text = '') {
  let over25Pct = null
  let bttsPct = null
  const oMatch = text.match(/(\d{2})%\s*(?:over\s*2\.5|\+\s*2\.5|matches\s+over)/i)
  if (oMatch) {
    const v = parseInt(oMatch[1], 10)
    if (v >= 15 && v <= 95) over25Pct = v / 100
  }
  const bMatch = text.match(/(\d{2})%\s*(?:btts|both\s+teams\s+to\s+score|gg)/i)
  if (bMatch) {
    const v = parseInt(bMatch[1], 10)
    if (v >= 15 && v <= 95) bttsPct = v / 100
  }
  return { over25Pct, bttsPct }
}

/**
 * Cloud-resilient RSS parser for Bing News (rarely CAPTCHA-gated on AWS/Vercel datacenter IPs).
 */
async function fetchBingNewsRss(query, timeoutMs = 2800) {
  try {
    const url = `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss`
    const res = await fetch(url, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return []
    const xml = await res.text()
    const hits = []
    const itemRe = /<item>([\s\S]*?)<\/item>/gi
    let m
    while ((m = itemRe.exec(xml)) !== null && hits.length < 5) {
      const block = m[1]
      const title = decodeHtmlEntities(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '')
      const desc = decodeHtmlEntities(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '')
      if (title || desc) hits.push({ title, snippet: desc })
    }
    return hits
  } catch {
    return []
  }
}

/**
 * Shared 15-minute cached BBC Sport Football RSS headlines for live UK/European injury/squad news.
 */
async function matchBbcFootballRss(homeTeam, awayTeam, timeoutMs = 2400) {
  try {
    if (Date.now() - bbcRssCache.ts > 15 * 60 * 1000) {
      const res = await fetch('https://feeds.bbci.co.uk/sport/football/rss.xml', {
        headers: { ...BROWSER_HEADERS, Accept: 'application/rss+xml, text/xml' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) {
        const xml = await res.text()
        const items = []
        const itemRe = /<item>([\s\S]*?)<\/item>/gi
        let m
        while ((m = itemRe.exec(xml)) !== null && items.length < 40) {
          const block = m[1]
          const title = decodeHtmlEntities(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '')
          const desc = decodeHtmlEntities(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '')
          if (title) items.push(`${title}: ${desc}`.trim())
        }
        bbcRssCache = { ts: Date.now(), items }
      }
    }
    const h = homeTeam.toLowerCase()
    const a = awayTeam.toLowerCase()
    return bbcRssCache.items
      .filter((txt) => txt.toLowerCase().includes(h) || txt.toLowerCase().includes(a))
      .slice(0, 3)
  } catch {
    return []
  }
}

async function fetchDuckDuckGoHtml(query, timeoutMs = 2800) {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
    const res = await fetch(url, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return []
    const html = await res.text()
    if (/anomaly\.js|captcha|are you a robot/i.test(html)) return []
    const hits = []

    const anchorRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi
    const snipRe = /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi

    const titles = []
    let am
    while ((am = anchorRe.exec(html)) !== null && titles.length < 6) {
      titles.push({ href: am[1], title: decodeHtmlEntities(am[2]) })
    }
    const snippets = []
    let sm
    while ((sm = snipRe.exec(html)) !== null && snippets.length < 6) {
      snippets.push(decodeHtmlEntities(sm[1]))
    }

    for (let i = 0; i < Math.max(titles.length, snippets.length); i++) {
      const title = titles[i]?.title || ''
      const snippet = snippets[i] || ''
      if (title || snippet) {
        hits.push({ title, snippet, url: titles[i]?.href || '' })
      }
    }
    return hits
  } catch {
    return []
  }
}

async function fetchOfiPythonScraper(homeTeam, awayTeam, league, timeoutMs = 2400) {
  const baseUrl = process.env.OFI_ML_URL || process.env.PYTHON_OFI_URL || ''
  if (!baseUrl) return null
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/scrape/match`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.OFI_API_KEY || 'ofi_dev_default_key',
      },
      body: JSON.stringify({ home_team: homeTeam, away_team: awayTeam, league }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/**
 * Multi-source cloud-resilient live pre-match scraper.
 */
export async function scrapePreMatchStatsFromWeb(homeTeam = '', awayTeam = '', league = '', options = {}) {
  const h = String(homeTeam || '').trim()
  const a = String(awayTeam || '').trim()
  if (!h || !a) return { hasScrapedData: false, bullets: [], homeForm: [], awayForm: [] }

  const cacheKey = `${h.toLowerCase()}::${a.toLowerCase()}::${String(league || '').toLowerCase()}`
  const cached = SCRAPE_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.ts < SCRAPE_TTL_MS) {
    return cached.data
  }

  const timeoutMs = Number(options.timeoutMs) || 3200

  // 1. Run RSS + HTML + optional Python BeautifulSoup in parallel with tight timeout budgets
  const [pyData, bingHits, bbcHits, ddgHits] = await Promise.all([
    fetchOfiPythonScraper(h, a, league, Math.min(timeoutMs, 2200)),
    fetchBingNewsRss(`"${h}" "${a}" football preview form injury`, timeoutMs),
    matchBbcFootballRss(h, a, Math.min(timeoutMs, 2200)),
    fetchDuckDuckGoHtml(`"${h}" vs "${a}" football prediction form stats`, timeoutMs),
  ])

  let bullets = []
  if (pyData?.bullets?.length) {
    bullets.push(...pyData.bullets)
  }
  for (const hit of [...bingHits, ...ddgHits]) {
    const line = [hit.title, hit.snippet].filter(Boolean).join(': ')
    if (line.length >= 22 && !bullets.includes(line)) bullets.push(line)
    if (bullets.length >= 6) break
  }
  for (const b of bbcHits) {
    if (b.length >= 20 && !bullets.includes(b)) bullets.push(b)
  }

  // 2. If RSS/HTML sources returned thin coverage and Firecrawl is configured, enrich via Firecrawl
  if (bullets.length < 2 && options.allowFirecrawl !== false) {
    const fc = await researchFixtureContext(h, a, league, { timeoutMs: 3200 }).catch(() => null)
    if (fc?.bullets?.length) {
      for (const b of fc.bullets) {
        if (!bullets.includes(b)) bullets.push(b)
      }
    }
  }

  const combinedText = bullets.join(' | ')
  const homeForm =
    parseFormFromText(combinedText, h).length >= 4
      ? parseFormFromText(combinedText, h)
      : pyData?.formTokens?.length >= 4
      ? pyData.formTokens
      : []
  const awayForm = parseFormFromText(combinedText, a)
  const goalHints = pyData?.goalAvgHints?.length ? pyData.goalAvgHints : parseGoalHints(combinedText)
  const { over25Pct, bttsPct } = extractBttsAndOverHints(combinedText)
  const injuries =
    pyData?.injuries?.length
      ? pyData.injuries
      : bullets.filter((b) => /\b(injur|ruled out|suspend|doubt|miss|absent)\b/i.test(b)).slice(0, 3)

  const avgGoalPerTeam =
    goalHints.length >= 2
      ? Number(((goalHints[0] + goalHints[1]) / 2).toFixed(2))
      : goalHints.length === 1
      ? Number(goalHints[0].toFixed(2))
      : null

  const payload = {
    hasScrapedData: bullets.length > 0 || homeForm.length >= 4 || goalHints.length > 0,
    source: pyData?.hasScrapedData
      ? 'BEAUTIFULSOUP_HTML_SCRAPER'
      : bingHits.length > 0 || bbcHits.length > 0
      ? 'RSS_WEB_SCRAPER'
      : 'WEB_HTML_SCRAPER',
    homeForm,
    awayForm,
    avgGoalPerTeam,
    over25Pct,
    bttsPct,
    injuries,
    bullets: bullets.slice(0, 5),
  }

  SCRAPE_CACHE.set(cacheKey, { ts: Date.now(), data: payload })
  return payload
}
