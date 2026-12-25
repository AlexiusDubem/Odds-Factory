/**
 * Vercel Serverless Function: GET /api/load or POST /api/load
 * Loads SportyBet booking code data directly from the SportyBet API.
 */

import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

async function fetchShareCode(code, regionCode = 'ng') {
  try {
    const response = await fetch(`https://www.sportybet.com/api/${regionCode}/orders/share/${code}`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Origin': 'https://www.sportybet.com',
        'Referer': `https://www.sportybet.com/${regionCode}/`,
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

export default async function handler(req, res) {
  let body = req.body || {}
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  let code = ''
  if (req.method === 'GET') {
    code = req.query?.code || ''
  } else if (req.method === 'POST') {
    code = body?.code || req.query?.code || ''
  } else {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  code = String(code).trim().toUpperCase()
  if (!code) {
    return res.status(400).json({ error: 'No booking code provided' })
  }

  try {
    let data = await fetchShareCode(code, 'ng')
    if (!hasValidShareData(data)) {
      await new Promise((r) => setTimeout(r, data?.bizCode === 19411 ? 400 : 250))
      const retryNg = await fetchShareCode(code, 'ng')
      if (hasValidShareData(retryNg) || !data) data = retryNg
    }
    if (!hasValidShareData(data)) {
      const ghData = await fetchShareCode(code, 'gh')
      if (hasValidShareData(ghData) || !data) data = ghData
    }
    if (!hasValidShareData(data)) {
      const keData = await fetchShareCode(code, 'ke')
      if (hasValidShareData(keData) || !data) data = keData
    }
    if (!data) {
      return res.status(200).json({
        error: 'Failed to fetch booking code from SportyBet. Check your connection or verify the code.',
        bizCode: 19000,
      })
    }
    return res.status(200).json(data)
  } catch (error) {
    console.error('SportyBet share code load error:', error)
    return res.status(200).json({
      error: 'Failed to fetch booking code from SportyBet. Check your connection or verify the code.',
      bizCode: 19000,
    })
  }
}
