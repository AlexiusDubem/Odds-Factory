/**
 * Vercel Serverless Function: POST /api/eval-legs
 *
 * Multi-Sport Slip Audit Engine:
 * - Football: Evaluated against live team xG, GF/GA splits, form, H2H, corners, and injuries.
 * - Basketball: Evaluated against live NBA/WNBA/NCAAB scoring & net efficiency or SportyBet spread/total lines.
 * - All Other Sports (Tennis, Hockey, Cricket, Esports, Table Tennis, etc.): Evaluated via
 *   vig-free odds structure, upset risk/volatility check, and sport-specific market audit.
 */
import {
  enrichEventsWithOpta,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
} from './_lib/opta-engine.js'
import { evaluateBasketballOutcome } from './_lib/basketball-engine.js'
import { callGemini } from './_lib/gemini-client.js'
import { verifyRolloverLegsResults } from './_lib/rollover-settlement.js'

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
  if (m.includes('winner') || m.includes('moneyline') || m.includes('incl. overtime') || m.includes('ot')) {
    return { mId: '219', mDesc: 'Winner (incl. overtime)', oDesc: marketText.split(':').pop()?.trim() || m, spec: '' }
  }
  if (m.includes('handicap') || m.includes('spread')) {
    return { mId: '223', mDesc: 'Handicap', oDesc: marketText.split(':').pop()?.trim() || m, spec: specifier || '' }
  }
  if (m.includes('asian over 2') || m.includes('over 2.0')) {
    return { mId: '18', mDesc: 'Over/Under', oDesc: 'Over 2', spec: 'total=2' }
  }
  if (m.includes('asian over 3') || m.includes('over 3.0')) {
    return { mId: '18', mDesc: 'Over/Under', oDesc: 'Over 3', spec: 'total=3' }
  }
  if (/\bover\b/.test(m) && !m.includes('overtime')) {
    const line = m.match(/(\d+(?:\.\d+)?)/)?.[1] || '1.5'
    return { mId: '18', mDesc: 'Over/Under', oDesc: `Over ${line}`, spec: `total=${line}` }
  }
  return { mId: '1', mDesc: '1X2', oDesc: m, spec: '' }
}

function auditOtherSportLeg(leg, home, away, odds, sportName) {
  const impliedProb = odds > 1 ? 1 / odds : 0.5
  const fairImplied = Math.max(0.08, Math.min(0.95, impliedProb * 0.945))
  const trueProb = Number(fairImplied.toFixed(3))
  const ev = Number((trueProb * odds - 1).toFixed(3))
  const mLower = (leg.market || '').toLowerCase()
  const sLower = sportName.toLowerCase()

  const isUnder = mLower.includes('under')
  const isVolatileProp =
    mLower.includes('correct score') ||
    mLower.includes('exact') ||
    mLower.includes('odd/even') ||
    mLower.includes('1st set') ||
    mLower.includes('set 1') ||
    mLower.includes('draw')

  const isRisky = odds >= 2.35 || isVolatileProp || fairImplied < 0.44
  const volatility = fairImplied >= 0.72 ? 0.22 : fairImplied >= 0.55 ? 0.44 : 0.76
  const sportTitle = sportName.charAt(0).toUpperCase() + sportName.slice(1)

  let trapWarning = null
  if (odds >= 2.75) {
    trapWarning = `Longshot price (@${odds.toFixed(2)}, ${Math.round(fairImplied * 100)}% implied chance) — one upset breaks the slip.`
  } else if (isVolatileProp) {
    trapWarning = `${sportTitle} high-variance prop (${leg.market}) — volatile in accumulators.`
  } else if (isUnder && sLower.includes('tennis')) {
    trapWarning = 'Under total games in Tennis is sensitive to tiebreaks or 3-set swings.'
  }

  let rationale = `${sportTitle} Odds & Risk Check: ${home} vs ${away} (${leg.market} @${odds.toFixed(2)}) carries ~${Math.round(fairImplied * 100)}% fair market win probability.`
  if (trapWarning) {
    rationale = `${trapWarning} ${rationale} Use "Change Market" to inspect safer spreads or handicaps.`
  } else if (fairImplied >= 0.65) {
    rationale += ' Strong market favorite pricing with lower implied variance.'
  } else {
    rationale += ' Balanced odds range — keep ticket leg count moderate.'
  }

  return {
    legId: leg.id,
    hasOptaData: true,
    sportAudited: sportTitle,
    status: isRisky ? 'RISKY' : 'VERIFIED',
    trueProbability: trueProb,
    ev,
    edge: Number((trueProb - impliedProb).toFixed(4)),
    volatility,
    shouldDrop: isRisky && (odds >= 2.50 || isVolatileProp),
    suggestedAlternative: isRisky ? 'Consider safer Handicap/Spread or Moneyline via Change Market' : null,
    optaStats: null,
    rationale,
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const { legs = [], mode, issuedDate } = req.body || {}
  if (!Array.isArray(legs) || legs.length === 0) {
    return res.status(200).json({ success: true, evals: [] })
  }

  if (mode === 'rollover_check') {
    try {
      const check = await verifyRolloverLegsResults(legs, issuedDate || null)
      return res.status(200).json({ success: true, ...check })
    } catch (err) {
      return res.status(500).json({ success: false, error: err?.message || 'Rollover settlement check failed' })
    }
  }

  try {
    // Only route football legs into the FotMob/Opta football engine
    const footballJobs = legs
      .filter((l) => String(l.sport || 'football').toLowerCase().includes('football') || String(l.sport || 'football').toLowerCase().includes('soccer'))
      .map((l) => {
        const parts = (l.matchLabel || '').split(' vs ')
        return {
          eventId: l.id,
          homeTeam: l.homeTeam || parts[0]?.trim() || '',
          awayTeam: l.awayTeam || parts[1]?.trim() || '',
          leagueName: l.league || 'Football',
        }
      })

    const optaMap = footballJobs.length > 0 ? await enrichEventsWithOpta(footballJobs, 5, footballJobs.length) : new Map()

    const evals = legs.map((l) => {
      const odds = parseFloat(l.odds) || 1.5
      const parts = (l.matchLabel || '').split(' vs ')
      const home = l.homeTeam || parts[0]?.trim() || 'Home'
      const away = l.awayTeam || parts[1]?.trim() || 'Away'
      const sportLower = String(l.sport || 'football').toLowerCase()
      const isFootball = sportLower.includes('football') || sportLower.includes('soccer')
      const isBasketball = sportLower.includes('basketball')

      if (isBasketball) {
        const desc = inferMarketDescriptor(l.market, l.rawSelection?.marketId || l.marketId, l.rawSelection?.specifier || l.specifier)
        const bEval = evaluateBasketballOutcome(
          desc.mId,
          desc.mDesc,
          desc.spec,
          l.rawSelection?.outcomeId || l.outcomeId || '1',
          desc.oDesc,
          odds,
          null,
          null,
          home,
          away,
          l.league || 'Basketball'
        )
        const trueProb = bEval.calibratedProb
        const ev = Number((trueProb * odds - 1).toFixed(3))
        const isRisky = odds >= 2.35 || trueProb < 0.48
        return {
          legId: l.id,
          hasOptaData: true,
          sportAudited: 'Basketball',
          status: isRisky ? 'RISKY' : 'VERIFIED',
          trueProbability: Number(trueProb.toFixed(3)),
          ev,
          edge: bEval.edge,
          volatility: trueProb >= 0.70 ? 0.25 : trueProb >= 0.55 ? 0.45 : 0.72,
          shouldDrop: odds >= 2.50 || trueProb < 0.45,
          suggestedAlternative: isRisky ? 'Use Change Market for cushioned Point Spread (+4.5/+6.5) or Moneyline' : null,
          optaStats: null,
          rationale: bEval.rationale,
        }
      }

      if (!isFootball) {
        return auditOtherSportLeg(l, home, away, odds, sportLower)
      }

      const opta = optaMap.get(l.id)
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
          rationale: `Live team stats are not available for ${home} vs ${away} yet — check Change Market or verify lineups before staking.`,
        }
      }

      const desc = inferMarketDescriptor(
        l.market,
        l.rawSelection?.marketId || l.marketId,
        l.rawSelection?.specifier || l.specifier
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
      const isTrap = Boolean(optaEval.trapWarning) || optaEval.underdogBlocked || edge < -0.05 || trueProb < 0.48
      const shouldDrop = isTrap || (odds > 2.25 && trueProb < 0.50)

      let suggestedAlternative = null
      if (shouldDrop || trueProb < 0.65) {
        const alts = [
          { market: 'Over 1.5 Goals', prob: opta.probs.over1_5 },
          { market: `${home} or Draw (1X)`, prob: opta.probs.dc1X },
          { market: `Draw or ${away} (X2)`, prob: opta.probs.dcX2 },
          { market: `${home} (1UP Early Payout)`, prob: opta.probs.oneUpHome },
          { market: 'Corners Over 8.5', prob: opta.probs.cornersOver8_5 },
        ].sort((a, b) => b.prob - a.prob)
        if (alts[0] && alts[0].prob > trueProb + 0.08) {
          suggestedAlternative = `${alts[0].market} (${Math.round(alts[0].prob * 100)}% win chance)`
        }
      }

      const proof = buildOptaPunditRationale(opta, desc.mDesc, desc.oDesc, home, away, l.league || '', desc.spec, odds)
      let rationale = proof
      if (optaEval.trapWarning) {
        rationale = `⚠️ Suggest REMOVE — Risk Alert: ${optaEval.trapWarning} ${proof}${suggestedAlternative ? ` Consider swapping to ${suggestedAlternative}.` : ''}`
      } else if (shouldDrop) {
        rationale = `⚠️ Suggest REMOVE — Low Hit Chance (${Math.round(trueProb * 100)}% vs @${odds.toFixed(2)}). ${proof}${suggestedAlternative ? ` Safer option: ${suggestedAlternative}.` : ''}`
      }

      return {
        legId: l.id,
        hasOptaData: true,
        sportAudited: 'Football',
        status: shouldDrop ? 'RISKY' : 'VERIFIED',
        trueProbability: Number(trueProb.toFixed(3)),
        ev,
        edge,
        volatility: trueProb >= 0.72 ? 0.22 : trueProb >= 0.58 ? 0.45 : 0.75,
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

    // Polish human-readable audit rationales using Gemini Pro + live scraped stats
    const auditable = evals.filter((e) => e.status !== 'NO_DATA')
    if (auditable.length > 0 && process.env.GEMINI_API_KEY) {
      const legSummary = auditable.map((evItem) => {
        const legObj = legs.find((x) => x.id === evItem.legId) || {}
        return `ID:${evItem.legId} | ${legObj.matchLabel || ''} | Market:${legObj.market || ''} @${legObj.odds || ''} | Status:${evItem.status} | ShouldRemove:${evItem.shouldDrop} | WinProb:${Math.round((evItem.trueProbability || 0.5) * 100)}% | Alt:${evItem.suggestedAlternative || 'None'} | BaseFacts:${evItem.rationale}`
      }).join('\n')

      const polished = await callGemini({
        prompt: `Write clear, everyday human explanations for each audited leg below. Never mention "Opta". Never invent numbers not in BaseFacts. If ShouldRemove is true, begin with "⚠️ Suggest REMOVE: " and explain why it threatens the ticket and mention Alt if provided.\n\n${legSummary}\n\nReturn ONLY JSON mapping each leg ID to a crisp 1-2 sentence explanation.`,
        json: true,
        temperature: 0.25,
        maxOutputTokens: 2400,
        timeoutMs: 6500,
      })
      if (polished && typeof polished === 'object') {
        for (const evItem of evals) {
          const text = polished[evItem.legId]
          if (typeof text === 'string' && text.trim().length > 15 && !/opta/i.test(text)) {
            evItem.rationale = text.trim()
          }
        }
      }
    }

    return res.status(200).json({ success: true, evals })
  } catch (err) {
    console.error('Multi-sport audit eval error:', err)
    return res.status(500).json({ success: false, error: err.message, evals: [] })
  }
}
