/**
 * Vercel Serverless Function: POST /api/eval-legs
 *
 * Opta-Driven Slip Audit Engine.
 * Evaluates EVERY leg on a slip directly against live Opta xG, xGA, xPoints,
 * Last-5 exact form, H2H, corners, and injury alerts.
 * STRICT NO-FALLBACK RULE: If Opta has no live data for a match, clearly marks
 * `hasOptaData: false` and `status: "NO_DATA"` instead of guessing or fabricating numbers.
 */
import {
  enrichEventsWithOpta,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
} from './opta-engine.js'

function inferMarketDescriptor(marketText = '', marketId = '', specifier = '') {
  const m = String(marketText || '').toLowerCase()
  if (marketId) {
    return {
      mId: String(marketId),
      mDesc: marketText,
      oDesc: marketText.split('—').pop()?.split(':').pop()?.trim() || marketText,
      spec: specifier || '',
    }
  }
  // Parse from human market string when rawSelection is absent
  if (m.includes('1up')) return { mId: '60200', mDesc: '1X2 - 1UP', oDesc: m, spec: '' }
  if (m.includes('2up')) return { mId: '60100', mDesc: '1X2 - 2UP', oDesc: m, spec: '' }
  if (m.includes('double chance') || /\b1x\b|\bx2\b|\b12\b|home or draw|draw or away|home or away/.test(m)) {
    return { mId: '10', mDesc: 'Double Chance', oDesc: m, spec: '' }
  }
  if (m.includes('draw no bet') || m.includes('dnb')) {
    return { mId: '11', mDesc: 'Draw No Bet', oDesc: m, spec: '' }
  }
  if (m.includes('corner')) {
    const line = m.match(/(\d+(?:\.\d+)?)/)?.[1] || '8.5'
    return { mId: '166', mDesc: 'Corners - Over/Under', oDesc: `Over ${line}`, spec: `total=${line}` }
  }
  if (m.includes('btts') || m.includes('both teams') || /\bgg\b/.test(m)) {
    return { mId: '29', mDesc: 'GG/NG', oDesc: 'Yes', spec: '' }
  }
  if (m.includes('win either half')) {
    return { mId: '50', mDesc: 'Win Either Half', oDesc: 'Yes', spec: '' }
  }
  if (m.includes('multigoals')) {
    const rng = m.match(/(\d+-\d+)/)?.[1] || '2-4'
    return { mId: '548', mDesc: 'Multigoals', oDesc: rng, spec: '' }
  }
  if (m.includes('asian over 2') || m.includes('over 2.0')) {
    return { mId: '18', mDesc: 'Over/Under', oDesc: 'Over 2', spec: 'total=2' }
  }
  if (m.includes('asian over 3') || m.includes('over 3.0')) {
    return { mId: '18', mDesc: 'Over/Under', oDesc: 'Over 3', spec: 'total=3' }
  }
  if (m.includes('over')) {
    const line = m.match(/(\d+(?:\.\d+)?)/)?.[1] || '1.5'
    return { mId: '18', mDesc: 'Over/Under', oDesc: `Over ${line}`, spec: `total=${line}` }
  }
  return { mId: '1', mDesc: '1X2', oDesc: m, spec: '' }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { legs = [] } = req.body || {}
  if (!Array.isArray(legs) || legs.length === 0) {
    return res.status(200).json({ success: true, evals: [] })
  }

  try {
    const jobs = legs.map((l) => {
      const parts = (l.matchLabel || '').split(' vs ')
      return {
        eventId: l.id,
        homeTeam: l.homeTeam || parts[0]?.trim() || '',
        awayTeam: l.awayTeam || parts[1]?.trim() || '',
        leagueName: l.league || 'Football',
      }
    })

    // Scrape live Opta profiles for EVERY leg on the slip
    const optaMap = await enrichEventsWithOpta(jobs, 5, legs.length)

    const evals = legs.map((l) => {
      const opta = optaMap.get(l.id)
      const odds = parseFloat(l.odds) || 1.5
      const parts = (l.matchLabel || '').split(' vs ')
      const home = l.homeTeam || parts[0]?.trim() || 'Home'
      const away = l.awayTeam || parts[1]?.trim() || 'Away'

      // STRICT NO-FALLBACK: Tell the user honestly when Opta has no data for a match
      if (!opta) {
        return {
          legId: l.id,
          hasOptaData: false,
          status: 'NO_DATA',
          trueProbability: null,
          ev: null,
          edge: null,
          volatility: 0.5,
          shouldDrop: false,
          rationale: `No live Opta data available for ${home} vs ${away}. Use "Change Market" or verify team news before staking.`,
        }
      }

      const desc = inferMarketDescriptor(
        l.market,
        l.rawSelection?.marketId,
        l.rawSelection?.specifier
      )
      const optaEval = evaluateMarketWithOpta(
        opta,
        desc.mId,
        desc.mDesc,
        desc.oDesc,
        desc.spec,
        odds,
        home,
        away
      )

      const trueProb = optaEval.blendedProb
      const ev = Number((trueProb * odds - 1).toFixed(3))
      const edge = optaEval.edge
      const isTrap = Boolean(optaEval.trapWarning) || edge < -0.05 || optaEval.optaProb < 0.48
      const shouldDrop = isTrap || (odds > 2.25 && optaEval.optaProb < 0.50)

      // Suggest strongest safer Opta market if this leg is risky
      let suggestedAlternative = null
      if (shouldDrop || optaEval.optaProb < 0.65) {
        const alts = [
          { market: 'Over 1.5 Goals', prob: opta.probs.over1_5 },
          { market: `${home} or Draw (1X)`, prob: opta.probs.dc1X },
          { market: `Draw or ${away} (X2)`, prob: opta.probs.dcX2 },
          { market: `${home} (1UP Early Payout)`, prob: opta.probs.oneUpHome },
          { market: 'Corners Over 8.5', prob: opta.probs.cornersOver8_5 },
        ].sort((a, b) => b.prob - a.prob)
        if (alts[0] && alts[0].prob > optaEval.optaProb + 0.08) {
          suggestedAlternative = `${alts[0].market} (${Math.round(alts[0].prob * 100)}% Opta chance)`
        }
      }

      const optaProof = buildOptaPunditRationale(opta, desc.mDesc, desc.oDesc, home, away, l.league || '', desc.spec)
      let rationale = optaProof
      if (optaEval.trapWarning) {
        rationale = `Risk Alert: ${optaEval.trapWarning}. ${optaProof}${suggestedAlternative ? ` Consider changing to ${suggestedAlternative}.` : ''}`
      } else if (shouldDrop) {
        rationale = `Low Opta Backing (${Math.round(optaEval.optaProb * 100)}% win chance vs @${odds.toFixed(2)} price). ${optaProof}${suggestedAlternative ? ` Stronger option: ${suggestedAlternative}.` : ''}`
      }

      return {
        legId: l.id,
        hasOptaData: true,
        status: 'VERIFIED',
        trueProbability: Number(trueProb.toFixed(3)),
        ev,
        edge,
        volatility: optaEval.optaProb >= 0.72 ? 0.22 : optaEval.optaProb >= 0.58 ? 0.45 : 0.75,
        shouldDrop,
        suggestedAlternative,
        optaStats: {
          homeRank: opta.homeRank,
          awayRank: opta.awayRank,
          homeXgPerGame: opta.homeXgPerGame,
          awayXgPerGame: opta.awayXgPerGame,
          projectedTotalXg: opta.projectedTotalXg,
          projectedCorners: opta.projectedCorners,
          homeFormStr: opta.homeFormStr,
          awayFormStr: opta.awayFormStr,
          h2hSummary: opta.h2hSummary,
          optaInsights: opta.optaInsights,
          trapWarning: optaEval.trapWarning,
        },
        rationale,
      }
    })

    return res.status(200).json({ success: true, evals })
  } catch (err) {
    console.error('Audit Opta eval error:', err)
    return res.status(500).json({ success: false, error: err.message, evals: [] })
  }
}
