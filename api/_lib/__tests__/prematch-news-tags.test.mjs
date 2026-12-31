import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachShadowNewsTagsToPicks,
  extractPreMatchNewsTagsForFixture,
  parseRssItems,
  FREE_PUBLIC_RSS_FEEDS,
  COMMERCIAL_NEWS_OPTIONS,
} from '../prematch-news-tags.js'

const MOCK_BBC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>BBC Sport - Football</title>
    <item>
      <title><![CDATA[Arsenal star Bukayo Saka ruled out with hamstring injury ahead of Chelsea clash]]></title>
      <description><![CDATA[Mikel Arteta confirms Saka will miss Sunday's game after a scan.]]></description>
      <link>https://www.bbc.co.uk/sport/football/articles/test1</link>
      <pubDate>Thu, 31 Dec 2026 09:00:00 GMT</pubDate>
    </item>
    <item>
      <title><![CDATA[Chelsea midfielder suspended after red card ban]]></title>
      <description><![CDATA[Chelsea will be without their midfielder for the trip to Arsenal.]]></description>
      <link>https://www.bbc.co.uk/sport/football/articles/test2</link>
      <pubDate>Thu, 31 Dec 2026 11:00:00 GMT</pubDate>
    </item>
    <item>
      <title><![CDATA[POST-KICKOFF LEAK: Arsenal suffer new injury in 60th minute against Chelsea]]></title>
      <description><![CDATA[Published after kickoff — must NEVER be included!]]></description>
      <link>https://www.bbc.co.uk/sport/football/articles/test3</link>
      <pubDate>Thu, 31 Dec 2026 16:05:00 GMT</pubDate>
    </item>
    <item>
      <title><![CDATA[Man Utd appoint interim manager after boss sacked]]></title>
      <description><![CDATA[Manchester United part ways with head coach before Liverpool trip.]]></description>
      <link>https://www.bbc.co.uk/sport/football/articles/test4</link>
      <pubDate>Thu, 31 Dec 2026 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`

test('parseRssItems parses CDATA titles, descriptions, links, and pubDate timestamps cleanly', () => {
  const items = parseRssItems(MOCK_BBC_XML, 'BBC Sport Football RSS')
  assert.equal(items.length, 4)
  assert.match(items[0].title, /Bukayo Saka ruled out/i)
  assert.equal(items[0].source, 'BBC Sport Football RSS')
  assert.ok(Number.isFinite(items[0].publishedAtMs))
  assert.ok(FREE_PUBLIC_RSS_FEEDS.length >= 2)
  assert.ok(COMMERCIAL_NEWS_OPTIONS.length >= 3)
})

test('extractPreMatchNewsTagsForFixture strictly rejects post-kickoff articles and tags pre-kickoff news accurately', () => {
  const headlines = parseRssItems(MOCK_BBC_XML, 'BBC Sport Football RSS')
  const kickoffMs = Date.parse('2026-12-31T15:00:00Z') // 15:00 GMT

  const tags = extractPreMatchNewsTagsForFixture(
    { homeTeam: 'Arsenal', awayTeam: 'Chelsea', kickoffMs },
    headlines
  )

  // Post-kickoff item (16:05 GMT) MUST be excluded!
  assert.ok(tags.every((t) => !/POST-KICKOFF LEAK/i.test(t.headline)), 'post-kickoff article must never leak')
  assert.ok(tags.every((t) => Date.parse(t.publishedAt) < kickoffMs), 'every tag must be strictly before kickoff')
  assert.ok(tags.every((t) => t.shadowOnly === true))

  const tagNames = tags.map((t) => t.tag)
  assert.ok(tagNames.includes('injury_doubt'), 'detects injury_doubt')
  assert.ok(tagNames.includes('suspension'), 'detects suspension')

  // Alias matching ("Man Utd" -> "Manchester United")
  const utdTags = extractPreMatchNewsTagsForFixture(
    { homeTeam: 'Manchester United', awayTeam: 'Liverpool', kickoffMs },
    headlines
  )
  assert.ok(utdTags.some((t) => t.tag === 'manager_change'), 'matches Man Utd alias to Manchester United')
})

test('attachShadowNewsTagsToPicks runs in strict shadow mode without changing any pick field or order', async () => {
  const kickoffMs = Date.parse('2026-12-31T15:00:00Z')
  const picks = [
    {
      id: 'n1',
      eventId: 'sr:match:n1',
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      matchLabel: 'Arsenal vs Chelsea',
      market: 'Over 1.5 Goals',
      odds: 1.32,
      probability: 0.77,
      estimateStartTime: kickoffMs,
    },
    {
      id: 'n2',
      eventId: 'sr:match:n2',
      homeTeam: 'Manchester United',
      awayTeam: 'Liverpool',
      matchLabel: 'Manchester United vs Liverpool',
      market: 'BTTS: Yes',
      odds: 1.62,
      probability: 0.59,
      estimateStartTime: kickoffMs,
    },
  ]
  const snapshotBefore = structuredClone(picks)

  const tagged = await attachShadowNewsTagsToPicks(picks, {
    bypassCache: true,
    fetchImpl: async () => new Response(MOCK_BBC_XML, { status: 200, headers: { 'content-type': 'application/xml' } }),
  })

  assert.deepEqual(picks, snapshotBefore)
  assert.equal(tagged.length, snapshotBefore.length)
  for (let i = 0; i < snapshotBefore.length; i++) {
    const { shadowNewsTags, ...rest } = tagged[i]
    assert.deepEqual(rest, snapshotBefore[i])
    assert.ok(Array.isArray(shadowNewsTags))
    assert.ok(shadowNewsTags.length >= 1)
  }
})
