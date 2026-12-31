/**
 * Pre-Match Football News Tagger — Shadow Mode Only (Strictly Pre-Kickoff).
 *
 * Uses free public editorial RSS feeds (BBC Sport Football RSS + Sky Sports Football RSS)
 * to tag fixtures with structured pre-match context signals in shadow mode ONLY.
 *
 * Legal / Licensing Note:
 * - BBC Sport RSS (`https://feeds.bbci.co.uk/sport/football/rss.xml`) and Sky Sports RSS
 *   (`https://www.skysports.com/rss/12040`) are free public RSS feeds intended for
 *   personal/non-commercial editorial aggregation. For licensed commercial redistribution
 *   at scale, switch `RSS_FEEDS` to a paid commercial news/injuries API (e.g. API-Football,
 *   Sportmonks, Guardian Commercial, or Stats Perform).
 *
 * Hard Guarantees:
 *   1. Shadow mode ONLY — NEVER adds, removes, reorders, or edits picks, odds, or probabilities.
 *   2. Strictly pre-kickoff — any article with missing pubDate or `publishedAtMs >= kickoffMs`
 *      is unconditionally rejected so zero post-kickoff information can leak in.
 *   3. Graceful failure — network errors or timeouts return empty tags without blocking responses.
 */

export const FREE_PUBLIC_RSS_FEEDS = [
  { id: 'bbc_sport', name: 'BBC Sport Football RSS', url: 'https://feeds.bbci.co.uk/sport/football/rss.xml' },
  { id: 'sky_sports', name: 'Sky Sports Football RSS', url: 'https://www.skysports.com/rss/12040' },
]

export const COMMERCIAL_NEWS_OPTIONS = [
  {
    provider: 'API-Football (api-sports.io / RapidAPI)',
    coverage: 'Structured pre-match injuries, suspensions, lineups, and predictions across 1,000+ leagues',
    pricing: 'Free tier (100 req/day non-commercial); Pro ~$19/mo (7,500 req/day); Ultra ~$39/mo (75,000 req/day)',
  },
  {
    provider: 'Sportmonks Football API',
    coverage: 'Official injuries, sidelined players, pre-match news, and expected lineups',
    pricing: 'European Plan ~€39/mo; Worldwide Plan ~€129/mo (commercial rights included)',
  },
  {
    provider: 'The Guardian Open Platform (Commercial)',
    coverage: 'Full editorial football articles & match previews with pubDate timestamps',
    pricing: 'Free developer tier (non-commercial, 500 req/day); Commercial license custom quote',
  },
  {
    provider: 'Stats Perform / Opta Sports',
    coverage: 'Licensed editorial previews, Opta facts, and official injury/lineup feeds',
    pricing: 'Enterprise contract (~$1,500+/mo)',
  },
]

const TEAM_ALIASES = {
  'manchester united': ['man utd', 'man united', 'manchester united'],
  'manchester city': ['man city', 'manchester city'],
  'tottenham hotspur': ['spurs', 'tottenham', 'tottenham hotspur'],
  'wolverhampton wanderers': ['wolves', 'wolverhampton'],
  'newcastle united': ['newcastle', 'newcastle utd', 'newcastle united'],
  'west ham united': ['west ham', 'west ham united'],
  'nottingham forest': ['nottm forest', 'nottingham forest', 'forest'],
  'brighton and hove albion': ['brighton', 'brighton and hove albion'],
  'crystal palace': ['crystal palace', 'palace'],
  'aston villa': ['aston villa', 'villa'],
  'atletico madrid': ['atletico madrid', 'atletico'],
  'paris saint germain': ['psg', 'paris saint germain', 'paris st germain'],
  'bayern munich': ['bayern munich', 'bayern'],
  'borussia dortmund': ['dortmund', 'borussia dortmund'],
  'inter milan': ['inter milan', 'inter'],
  'ac milan': ['ac milan', 'milan'],
}

const TAG_RULES = [
  {
    tag: 'injury_doubt',
    re: /\b(injur(?:y|ed|ies)|hamstring|groin|ankle|knee|acl|calf|thigh|ruled\s+out|sidelined|fitness\s+doubt|scan|surgery|knock|miss(?:es|ing)?\s+(?:clash|game|match|trip))\b/i,
  },
  {
    tag: 'suspension',
    re: /\b(suspend(?:ed|sion)|banned|red\s+card\s+ban|touchline\s+ban|yellow\s+card\s+accumulation|serves?\s+(?:a\s+)?ban)\b/i,
  },
  {
    tag: 'manager_change',
    re: /\b(sack(?:ed|ing)|dismissed|interim\s+(?:boss|manager)|new\s+(?:boss|manager|head\s+coach)|appointed\s+(?:as\s+)?(?:boss|manager|head\s+coach)|part(?:s|ed)?\s+ways\s+with)\b/i,
  },
  {
    tag: 'rotation_congestion',
    re: /\b(rotat(?:e|ed|ion)|rest(?:ed|ing)\s+(?:key|star|players?)|fixture\s+congestion|heavy\s+schedule|fatigu(?:e|ed))\b/i,
  },
  {
    tag: 'return_from_injury',
    re: /\b(returns?\s+from\s+injury|back\s+in\s+training|fit\s+again|injury\s+boost|cleared\s+to\s+play|available\s+again)\b/i,
  },
  {
    tag: 'transfer_distraction',
    re: /\b(transfer\s+(?:saga|bid|talks?|request)|bid\s+rejected|contract\s+standoff|future\s+in\s+doubt)\b/i,
  },
]

const FEED_CACHE_TTL_MS = 10 * 60 * 1000
let feedCache = { ts: 0, items: [] }

function decodeXmlEntities(str = '') {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseRssItems(xml = '', sourceName = 'RSS') {
  const items = []
  const matches = String(xml || '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)
  for (const m of matches) {
    const block = m[1]
    const readTag = (tag) => {
      const hit = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
      return hit ? decodeXmlEntities(hit[1]) : ''
    }
    const title = readTag('title')
    const description = readTag('description')
    const link = readTag('link')
    const pubDate = readTag('pubDate')
    const publishedAtMs = pubDate ? Date.parse(pubDate) : NaN
    if (!title || !Number.isFinite(publishedAtMs)) continue
    items.push({
      title,
      description,
      link,
      source: sourceName,
      publishedAt: new Date(publishedAtMs).toISOString(),
      publishedAtMs,
    })
  }
  return items
}

function normTeam(name = '') {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(fc|afc|cf|sc|ac|as|ss|ud|cd|rcd)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function getTeamSearchTerms(teamName = '') {
  const base = normTeam(teamName)
  if (!base || base.length < 3) return []
  const terms = new Set([base])
  for (const [canon, aliases] of Object.entries(TEAM_ALIASES)) {
    if (base === canon || aliases.includes(base) || canon.includes(base)) {
      aliases.forEach((a) => terms.add(a))
      terms.add(canon)
    }
  }
  return [...terms].filter((t) => t.length >= 4)
}

function textMentionsTeam(textLower, teamName) {
  const terms = getTeamSearchTerms(teamName)
  for (const term of terms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(textLower)) {
      return true
    }
  }
  return false
}

export async function fetchPreMatchRssHeadlines({
  feeds = FREE_PUBLIC_RSS_FEEDS,
  fetchImpl = fetch,
  bypassCache = false,
  timeoutMs = 4500,
} = {}) {
  const now = Date.now()
  if (!bypassCache && feedCache.items.length > 0 && now - feedCache.ts < FEED_CACHE_TTL_MS) {
    return feedCache.items
  }

  const results = await Promise.all(
    feeds.map(async (feed) => {
      try {
        const resp = await fetchImpl(feed.url, {
          headers: { 'User-Agent': 'OddsFactoryShadowNews/1.0' },
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!resp?.ok) return []
        const xml = await resp.text()
        return parseRssItems(xml, feed.name)
      } catch {
        return []
      }
    })
  )

  const flat = results.flat()
  if (!bypassCache) {
    feedCache = { ts: now, items: flat }
  }
  return flat
}

/**
 * Extract strictly pre-kickoff shadow news tags for a single fixture.
 * Rejects any article published at or after `kickoffMs` (`publishedAtMs >= kickoffMs`).
 */
export function extractPreMatchNewsTagsForFixture(
  { homeTeam = '', awayTeam = '', kickoffMs = null } = {},
  headlines = [],
  { lookbackHours = 72 } = {}
) {
  const koMs = typeof kickoffMs === 'number' && Number.isFinite(kickoffMs)
    ? kickoffMs
    : kickoffMs
      ? Date.parse(String(kickoffMs))
      : NaN

  // Strict pre-kickoff rule: require a valid kickoff timestamp so post-kickoff articles can NEVER pass
  if (!Number.isFinite(koMs) || !Array.isArray(headlines) || headlines.length === 0) {
    return []
  }

  const minPubMs = koMs - lookbackHours * 3600 * 1000
  const tags = []
  const seen = new Set()

  for (const item of headlines) {
    const pubMs = Number(item?.publishedAtMs)
    if (!Number.isFinite(pubMs)) continue
    // HARD PRE-KICKOFF GUARD: reject anything published at or after kickoff
    if (pubMs >= koMs || pubMs < minPubMs) continue

    const combined = `${item.title || ''} ${item.description || ''}`
    const combinedLower = normTeam(combined)
    const mentionsHome = textMentionsTeam(combinedLower, homeTeam)
    const mentionsAway = textMentionsTeam(combinedLower, awayTeam)
    if (!mentionsHome && !mentionsAway) continue

    const teamSide = mentionsHome && mentionsAway ? 'both' : mentionsHome ? 'home' : 'away'
    for (const rule of TAG_RULES) {
      if (rule.re.test(combined)) {
        const dedupKey = `${rule.tag}|${teamSide}|${item.title}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        tags.push({
          tag: rule.tag,
          teamSide,
          headline: item.title,
          source: item.source,
          publishedAt: item.publishedAt,
          url: item.link || null,
          shadowOnly: true,
        })
      }
    }
  }

  return tags.slice(0, 6)
}

/**
 * Attach pre-match `shadowNewsTags` to picks in SHADOW MODE ONLY.
 * Never mutates, drops, reorders, or edits any pick, market, odds, or probability.
 */
export async function attachShadowNewsTagsToPicks(picks = [], options = {}) {
  if (!Array.isArray(picks) || picks.length === 0) return []
  const headlines = Array.isArray(options.headlines)
    ? options.headlines
    : await fetchPreMatchRssHeadlines(options).catch(() => [])

  return picks.map((pick) => {
    const ko = pick.estimateStartTime ?? pick.kickoffMs ?? pick.kickoffAt ?? null
    const homeTeam = pick.homeTeam || String(pick.matchLabel || '').split(' vs ')[0]?.trim() || ''
    const awayTeam = pick.awayTeam || String(pick.matchLabel || '').split(' vs ')[1]?.trim() || ''
    const shadowNewsTags = extractPreMatchNewsTagsForFixture(
      { homeTeam, awayTeam, kickoffMs: ko },
      headlines,
      options
    )
    return {
      ...pick,
      shadowNewsTags,
    }
  })
}
