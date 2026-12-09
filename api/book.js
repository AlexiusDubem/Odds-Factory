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
  const response = await fetch(`https://www.sportybet.com/api/${regionCode}/orders/share`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Origin': 'https://www.sportybet.com',
      'Referer': `https://www.sportybet.com/${regionCode}/`
    },
    body: JSON.stringify({ selections, device, source }),
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  if (!text || !text.trim().startsWith('{')) {
    return { ok: false, status: response.status, data: null };
  }
  return { ok: true, status: response.status, data: JSON.parse(text) };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  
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
      eventId: String(s.eventId),
      marketId: String(s.marketId),
      outcomeId: String(s.outcomeId),
    };
    if (s.specifier && String(s.specifier).trim() !== '') {
      item.specifier = String(s.specifier).trim();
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
    if (!posted.data) {
      await new Promise((r) => setTimeout(r, 250));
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

    const errorMsg = data?.message || data?.msg || data?.bizCode ? `SportyBet error (${data?.bizCode}): ${data?.message || 'Rejected selections'}` : 'SportyBet could not book these selections';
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
