export function validateSelections(selections) {
  const invalid = selections.filter(
    (s) => !s.eventId || !s.marketId || !s.outcomeId
  );
  return {
    isValid: invalid.length === 0,
    invalidCount: invalid.length,
  };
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
    const response = await fetch('https://www.sportybet.com/api/ng/orders/share', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        'Origin': 'https://www.sportybet.com',
        'Referer': 'https://www.sportybet.com/ng/'
      },
      body: JSON.stringify({ selections, device, source })
    });

    const data = await response.json();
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
    return res.status(response.status >= 200 && response.status < 300 ? 200 : response.status || 400).json({
      success: false,
      error: errorMsg,
      message: errorMsg,
      raw: data
    });
  } catch (error) {
    console.error('Book error:', error);
    return res.status(500).json({ error: 'Failed to fetch from SportyBet: ' + (error?.message || 'Network error') });
  }
}
