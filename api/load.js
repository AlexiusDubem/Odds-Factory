/**
 * Vercel Serverless Function: GET /api/load or POST /api/load
 * Loads SportyBet & Football.com booking code data directly with automatic failover.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

const SHARE_HOSTS = {
  sportybet: 'https://www.sportybet.com',
  football: 'https://www.football.com',
}

async function fetchShareCode(code, regionCode = 'ng', bookmaker = 'sportybet') {
  const origin = SHARE_HOSTS[bookmaker] || SHARE_HOSTS.sportybet
  try {
    const response = await fetch(`${origin}/api/${regionCode}/orders/share/${encodeURIComponent(code)}`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Origin': origin,
        'Referer': `${origin}/${regionCode}/`,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
      },
      signal: AbortSignal.timeout(8000),
    })
    const text = await response.text()
    if (!text || !text.trim().startsWith('{')) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

function hasValidShareData(d) {
  return Boolean(
    d &&
      d.bizCode === 10000 &&
      (d.data?.outcomes?.length || d.data?.ticket?.selections?.length || d.outcomes?.length)
  )
}

export default async function handler(req, res, deps = {}) {
  const fetchShare = deps.fetchShareCodeImpl || fetchShareCode
  let body = req.body || {}
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  let rawCode = ''
  let bookmakerParam = ''
  if (req.method === 'GET') {
    rawCode = req.query?.code || ''
    bookmakerParam = req.query?.bookmaker || ''
  } else if (req.method === 'POST') {
    rawCode = body?.code || req.query?.code || ''
    bookmakerParam = body?.bookmaker || req.query?.bookmaker || ''
  } else {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const rawStr = String(rawCode || '').trim()
  const isFootballUrl = /football\.com/i.test(rawStr)
  const urlCode = rawStr.match(/shareCode=([A-Za-z0-9]{4,12})/i)?.[1]
  const code = (urlCode || rawStr).trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!code) {
    return res.status(400).json({ error: 'No booking code provided' })
  }

  const primaryHost = isFootballUrl || String(bookmakerParam).toLowerCase() === 'football' ? 'football' : 'sportybet'
  const secondaryHost = primaryHost === 'football' ? 'sportybet' : 'football'

  try {
    let data = await fetchShare(code, 'ng', primaryHost)
    if (!hasValidShareData(data)) {
      const altData = await fetchShare(code, 'ng', secondaryHost)
      if (hasValidShareData(altData) || !data) data = altData
    }
    if (!hasValidShareData(data)) {
      await new Promise((r) => setTimeout(r, data?.bizCode === 19411 ? 400 : 250))
      const retryNg = await fetchShare(code, 'ng', primaryHost)
      if (hasValidShareData(retryNg) || !data) data = retryNg
    }
    if (!hasValidShareData(data)) {
      const ghData = await fetchShare(code, 'gh', primaryHost)
      if (hasValidShareData(ghData) || !data) data = ghData
    }
    if (!hasValidShareData(data)) {
      const keData = await fetchShare(code, 'ke', primaryHost)
      if (hasValidShareData(keData) || !data) data = keData
    }
    if (!data) {
      return res.status(200).json({
        error: 'Failed to fetch booking code from SportyBet / Football.com. Check your connection or verify the code.',
        bizCode: 19000,
      })
    }
    return res.status(200).json(data)
  } catch (error) {
    console.error('Share code load error:', error)
    return res.status(200).json({
      error: 'Failed to fetch booking code from SportyBet / Football.com. Check your connection or verify the code.',
      bizCode: 19000,
    })
  }
}
