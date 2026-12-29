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

export async function diagnoseFailedLegs(
  selections,
  device = 'web',
  source = 'betslip',
  regionCode = 'ng',
  postShareFn = postShare
) {
  const failedLegIndices = []
  const failedLegs = []
  const probeLimit = Math.min(selections.length, 25)
  const CONCURRENCY = 5

  for (let start = 0; start < probeLimit; start += CONCURRENCY) {
    const slice = selections.slice(start, Math.min(probeLimit, start + CONCURRENCY))
    const results = await Promise.all(
      slice.map(async (sel, offset) => {
        const idx = start + offset
        const res = await postShareFn([sel], device, source, regionCode)
        const d = res?.data
        const code = d?.data?.shareCode || d?.shareCode
        if (code) return { idx, ok: true }
        const reason = d?.bizCode
          ? `SportyBet (${d.bizCode}): ${d?.message || d?.msg || 'Selection unavailable or suspended'}`
          : (d?.message || d?.msg || 'Selection unavailable or suspended')
        return { idx, ok: false, sel, reason }
      })
    )
    for (const r of results) {
      if (!r.ok) {
        failedLegIndices.push(r.idx)
        failedLegs.push({
          index: r.idx,
          eventId: r.sel.eventId,
          marketId: r.sel.marketId,
          outcomeId: r.sel.outcomeId,
          ...(r.sel.specifier ? { specifier: r.sel.specifier } : {}),
          reason: r.reason,
        })
      }
    }
  }

  return {
    failedLegIndices,
    failedLegs,
    validCount: selections.length - failedLegIndices.length,
    totalCount: selections.length,
  }
}

export default async function handler(req, res, deps = {}) {
  const postShareFn = deps.postShare || postShare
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
    let posted = await postShareFn(selections, device, source, 'ng');
    if (!posted.data || posted.data?.bizCode === 19411) {
      await new Promise((r) => setTimeout(r, posted.data?.bizCode === 19411 ? 450 : 250));
      posted = await postShareFn(selections, device, source, 'ng');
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

    // Identify which exact leg(s) failed — NEVER drop a leg silently or book a partial slip without user confirmation
    let diagnosis = { failedLegIndices: [], failedLegs: [], validCount: selections.length, totalCount: selections.length };
    if (selections.length > 1) {
      diagnosis = await diagnoseFailedLegs(selections, device, source, 'ng', postShareFn);
    } else if (selections.length === 1) {
      diagnosis = {
        failedLegIndices: [0],
        failedLegs: [{ index: 0, ...selections[0], reason: errorMsg }],
        validCount: 0,
        totalCount: 1,
      };
    }

    return res.status(200).json({
      success: false,
      error: errorMsg,
      message: errorMsg,
      failedLegIndices: diagnosis.failedLegIndices,
      failedLegs: diagnosis.failedLegs,
      validCount: diagnosis.validCount,
      totalCount: diagnosis.totalCount,
      raw: data
    });
  } catch (error) {
    console.error('Book error:', error);
    return res.status(200).json({ error: 'Failed to fetch from SportyBet: ' + (error?.message || 'Network error'), success: false });
  }
}
