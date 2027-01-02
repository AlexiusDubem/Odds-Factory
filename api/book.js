import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}
import { verifyGatewayRequest } from './_lib/wa-auth.js'
import { detectSlipMarketClashes } from './_lib/slip-quality.js'

export function validateSelections(selections) {
  const invalid = selections.filter(
    (s) => !s.eventId || !s.marketId || !s.outcomeId
  );
  return {
    isValid: invalid.length === 0,
    invalidCount: invalid.length,
  };
}

export const BOOKMAKER_HOSTS = {
  sportybet: 'https://www.sportybet.com',
  football: 'https://www.football.com',
}

export function buildDualBookmakerUrls(shareCode) {
  if (!shareCode) return { sportybetUrl: null, footballComUrl: null }
  const enc = encodeURIComponent(String(shareCode).trim())
  return {
    sportybetUrl: `https://www.sportybet.com/ng/?shareCode=${enc}`,
    footballComUrl: `https://www.football.com/ng/?shareCode=${enc}`,
  }
}

async function postShare(selections, device, source, regionCode = 'ng', bookmaker = 'sportybet') {
  const origin = BOOKMAKER_HOSTS[bookmaker] || BOOKMAKER_HOSTS.sportybet
  try {
    const response = await fetch(`${origin}/api/${regionCode}/orders/share`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Origin': origin,
        'Referer': `${origin}/${regionCode}/`,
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
  postShareFn = postShare,
  bookmaker = 'sportybet'
) {
  const failedLegIndices = []
  const failedLegs = []
  const probeLimit = Math.min(selections.length, 25)
  const CONCURRENCY = 5
  const bmLabel = bookmaker === 'football' ? 'Football.com' : 'SportyBet'

  for (let start = 0; start < probeLimit; start += CONCURRENCY) {
    const slice = selections.slice(start, Math.min(probeLimit, start + CONCURRENCY))
    const results = await Promise.all(
      slice.map(async (sel, offset) => {
        const idx = start + offset
        const res = await postShareFn([sel], device, source, regionCode, bookmaker)
        const d = res?.data
        const code = d?.data?.shareCode || d?.shareCode
        if (code) return { idx, ok: true }
        const reason = d?.bizCode
          ? `${bmLabel} (${d.bizCode}): ${d?.message || d?.msg || 'Selection unavailable or suspended'}`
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

const STARTED_STATUS_RE = /\b(?:live|in[_\s-]?play|started|finished|ended|closed|settled|ft|ht|1h|2h|h1|h2|et|aet|pen)\b/i

function parseStartTimeMs(val) {
  if (val == null || val === '') return null
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val
  }
  const s = String(val).trim()
  if (/^\d+$/.test(s)) {
    const n = Number(s)
    if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n
  }
  const parsed = Date.parse(s)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Checks selections for duplicate matches (same eventId) and already-started/live games
 * BEFORE calling SportyBet. Never removes or modifies any leg automatically.
 */
export function checkSelectionsBeforeBooking(
  selections = [],
  { nowMs = Date.now(), liveStatusMap = null } = {}
) {
  const startedLegIndices = []
  const duplicateLegIndices = []
  const duplicateEventIds = []
  const seenEventIds = new Set()

  for (let i = 0; i < selections.length; i++) {
    const sel = selections[i] || {}
    const evId = String(sel.eventId || '').trim()
    if (evId) {
      if (seenEventIds.has(evId)) {
        duplicateLegIndices.push(i)
        if (!duplicateEventIds.includes(evId)) duplicateEventIds.push(evId)
      } else {
        seenEventIds.add(evId)
      }
    }

    const startMs = parseStartTimeMs(sel.estimateStartTime ?? sel.kickoffTime ?? null)
    const statusStr = String(sel.matchStatus ?? sel.status ?? (evId && liveStatusMap?.get?.(evId)) ?? '').trim()
    const isStartedByTime = startMs !== null && startMs <= nowMs
    const isStartedByStatus = Boolean(statusStr && STARTED_STATUS_RE.test(statusStr))
    if (isStartedByTime || isStartedByStatus) {
      startedLegIndices.push(i)
    }
  }

  const clashCheck = detectSlipMarketClashes(selections)
  const clashLegIndices = []
  const clashReasons = []
  for (const cl of clashCheck.clashes) {
    if (cl.severity === 'contradiction') {
      for (const idx of cl.legIndices) {
        if (!clashLegIndices.includes(idx)) clashLegIndices.push(idx)
      }
      clashReasons.push(cl.reason)
    }
  }

  const blockedLegIndices = [...new Set([...startedLegIndices, ...duplicateLegIndices, ...clashLegIndices])].sort((a, b) => a - b)
  const parts = []
  if (startedLegIndices.length > 0) {
    parts.push(
      `Started/live match detected on leg(s) ${startedLegIndices.map((i) => `#${i + 1}`).join(', ')}`
    )
  }
  if (duplicateLegIndices.length > 0) {
    parts.push(
      `Duplicate fixture detected on leg(s) ${duplicateLegIndices.map((i) => `#${i + 1}`).join(', ')}`
    )
  }
  if (clashReasons.length > 0) {
    parts.push(`Clashing markets detected: ${clashReasons[0]}`)
  }
  const ok = blockedLegIndices.length === 0
  const reason = ok
    ? ''
    : `${parts.join('; ')}. No leg was dropped automatically — confirm if you want to remove or swap them.`

  return {
    ok,
    startedLegIndices,
    duplicateLegIndices,
    duplicateEventIds,
    clashLegIndices,
    clashes: clashCheck.clashes,
    blockedLegIndices,
    reason,
  }
}

export default async function handler(req, res, deps = {}) {
  const postShareFn = deps.postShare || postShare
  const nowMs = deps.nowMs ?? Date.now()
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

  const enrichedSelections = rawSelections.map(s => {
    const item = {
      eventId: s?.eventId != null ? String(s.eventId).trim() : '',
      marketId: s?.marketId != null ? String(s.marketId).trim() : '',
      outcomeId: s?.outcomeId != null ? String(s.outcomeId).trim() : '',
      estimateStartTime: s?.estimateStartTime ?? s?.kickoffTime ?? null,
      matchStatus: s?.matchStatus ?? s?.status ?? null,
    };
    const spec = s?.specifier != null ? String(s.specifier).trim() : '';
    if (spec && spec !== 'undefined' && spec !== 'null') {
      item.specifier = spec;
    }
    return item;
  });

  const selections = enrichedSelections.map(({ estimateStartTime: _t, matchStatus: _st, ...clean }) => clean);

  const validation = validateSelections(selections);
  if (!validation.isValid) {
    return res.status(400).json({
      error: `Invalid selections payload: ${validation.invalidCount} item(s) missing marketId/outcomeId/eventId.`
    });
  }

  // Pre-book guard: block started/live matches and duplicate fixtures and ask permission — never drop silently
  const preCheck = checkSelectionsBeforeBooking(enrichedSelections, {
    nowMs,
    liveStatusMap: deps.liveStatusMap || null,
  });
  if (!preCheck.ok) {
    const failedLegs = preCheck.blockedLegIndices.map((idx) => {
      const sel = selections[idx]
      const reasons = []
      if (preCheck.startedLegIndices.includes(idx)) reasons.push('Match already started or live')
      if (preCheck.duplicateLegIndices.includes(idx)) reasons.push('Duplicate match on slip')
      return {
        index: idx,
        ...sel,
        reason: reasons.join(' · '),
      }
    });
    return res.status(200).json({
      success: false,
      requiresConfirmation: true,
      startedLegIndices: preCheck.startedLegIndices,
      duplicateLegIndices: preCheck.duplicateLegIndices,
      failedLegIndices: preCheck.blockedLegIndices,
      failedLegs,
      validCount: selections.length - preCheck.blockedLegIndices.length,
      totalCount: selections.length,
      error: preCheck.reason,
      message: preCheck.reason,
    });
  }

  try {
    const preferredBookmaker = String(body.bookmaker || 'sportybet').toLowerCase() === 'football' ? 'football' : 'sportybet';
    const fallbackBookmaker = preferredBookmaker === 'football' ? 'sportybet' : 'football';
    let posted = await postShareFn(selections, device, source, 'ng', preferredBookmaker);
    if (!posted.data || posted.data?.bizCode === 19411) {
      await new Promise((r) => setTimeout(r, posted.data?.bizCode === 19411 ? 450 : 250));
      posted = await postShareFn(selections, device, source, 'ng', fallbackBookmaker);
    }
    const data = posted.data;
    if (!data) {
      return res.status(200).json({
        success: false,
        error: 'Failed to reach SportyBet / Football.com: empty or invalid response',
        message: 'Failed to reach SportyBet / Football.com: empty or invalid response',
      });
    }
    const shareCode = data?.data?.shareCode || data?.shareCode;
    const { sportybetUrl, footballComUrl } = buildDualBookmakerUrls(shareCode);
    const shareURL = preferredBookmaker === 'football'
      ? (footballComUrl || data?.data?.shareURL || null)
      : (sportybetUrl || data?.data?.shareURL || null);

    if (shareCode) {
      return res.status(200).json({
        success: true,
        shareCode,
        shareURL,
        sportybetUrl,
        footballComUrl,
        bookmakers: ['sportybet', 'football.com'],
        raw: data
      });
    }

    const bmLabel = preferredBookmaker === 'football' ? 'Football.com' : 'SportyBet';
    const errorMsg = data?.bizCode
      ? `${bmLabel} error (${data.bizCode}): ${data?.message || data?.msg || 'Rejected selections'}`
      : (data?.message || data?.msg || `${bmLabel} could not book these selections`);

    // Identify which exact leg(s) failed — NEVER drop a leg silently or book a partial slip without user confirmation
    let diagnosis = { failedLegIndices: [], failedLegs: [], validCount: selections.length, totalCount: selections.length };
    if (selections.length > 1) {
      diagnosis = await diagnoseFailedLegs(selections, device, source, 'ng', postShareFn, preferredBookmaker);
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
