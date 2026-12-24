import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}
import { verifyGatewayRequest } from './_lib/wa-auth.js'

export function validateSelections(selections) {
  const invalid = selections.filter(
    (s) => !s.eventId || !s.marketId || !s.outcomeId
  );
  return {
    isValid: invalid.length === 0,
    invalidCount: invalid.length,
  };
}

async function postShare(selections, device, source, regionCode = 'ng') {
  try {
    const response = await fetch(`https://www.sportybet.com/api/${regionCode}/orders/share`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Origin': 'https://www.sportybet.com',
        'Referer': `https://www.sportybet.com/${regionCode}/`,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ selections, device, source }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    if (!text || !text.trim().startsWith('{')) {
      return { ok: false, status: response.status, data: null };
    }
    return { ok: true, status: response.status, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const gwAuth = verifyGatewayRequest(req);
  if (!gwAuth.ok) return res.status(401).json({ success: false, error: gwAuth.error });
  
  let body = req.body || {};
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }

  const rawSelections = body.selections || body.outcomes || [];
  const { device = 'web', source = 'betslip' } = body;
  if (!rawSelections || !Array.isArray(rawSelections) || rawSelections.length === 0) {
    return res.status(400).json({ error: 'No valid selections provided' });
  }

  const selections = rawSelections.map(s => {
    const item = {
      eventId: s?.eventId != null ? String(s.eventId).trim() : '',
      marketId: s?.marketId != null ? String(s.marketId).trim() : '',
      outcomeId: s?.outcomeId != null ? String(s.outcomeId).trim() : '',
    };
    const spec = s?.specifier != null ? String(s.specifier).trim() : '';
    if (spec && spec !== 'undefined' && spec !== 'null') {
      item.specifier = spec;
    }
    return item;
  });

  const validation = validateSelections(selections);
  if (!validation.isValid) {
    return res.status(400).json({
      error: `Invalid selections payload: ${validation.invalidCount} item(s) missing marketId/outcomeId/eventId.`
    });
  }

  try {
    let posted = await postShare(selections, device, source, 'ng');
    if (!posted.data || posted.data?.bizCode === 19411) {
      await new Promise((r) => setTimeout(r, posted.data?.bizCode === 19411 ? 450 : 250));
      posted = await postShare(selections, device, source, 'ng');
    }
    const data = posted.data;
    if (!data) {
      return res.status(200).json({
        success: false,
        error: 'Failed to fetch from SportyBet: empty or invalid response',
        message: 'Failed to fetch from SportyBet: empty or invalid response',
      });
    }
    const shareCode = data?.data?.shareCode || data?.shareCode;
    const shareURL = data?.data?.shareURL || (shareCode ? `https://www.sportybet.com/ng/?shareCode=${shareCode}` : null);

    if (shareCode) {
      return res.status(200).json({
        success: true,
        shareCode,
        shareURL,
        raw: data
      });
    }

    const errorMsg = data?.bizCode
      ? `SportyBet error (${data.bizCode}): ${data?.message || data?.msg || 'Rejected selections'}`
      : (data?.message || data?.msg || 'SportyBet could not book these selections');
    return res.status(200).json({
      success: false,
      error: errorMsg,
      message: errorMsg,
      raw: data
    });
  } catch (error) {
    console.error('Book error:', error);
    return res.status(200).json({ error: 'Failed to fetch from SportyBet: ' + (error?.message || 'Network error'), success: false });
  }
}
