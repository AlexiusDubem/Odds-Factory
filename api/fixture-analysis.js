/**
 * Vercel Serverless Function: POST /api/fixture-analysis
 *
 * Proprietary OFI (Odds Factory Intelligence) Fixture Analyst:
 * - Evaluates every market using trained OFI ML weights + Dixon-Coles Poisson + live stats + Firecrawl news.
 * - Gemini's ONLY role is optionally translating OFI's structured JSON output into crisp human reasoning.
 */

import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { analyzeWithOFIAndScraper } from './_lib/ofi-unified-intel.js'
import { callGemini } from './_lib/gemini-client.js'
import { isAllowedSportyMarketId } from './_lib/allowed-markets.js'

function marketFamilyMatch(marketName = '', selection = '', allowed = ['ALL'], marketId = null) {
  if (marketId !== null && marketId !== undefined && !isAllowedSportyMarketId(marketId)) return false
  const text = `${marketName} ${selection}`.toLowerCase()
  // Hard reject disallowed market types even when no marketId is supplied
  if (/(btts|both teams|\bgg\b|\bng\b|draw no bet|\bdnb\b|handicap|multigoal|clean sheet|card|booking|shot|ht\/ft|win either half|win to nil|odd\/even|2nd half|\b2h\b|dc 1up|1h double chance|1h over|1h under|1h corner|team corner|team over|team under)/.test(text)) {
    return false
  }
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.includes('ALL')) return true
  return allowed.some((f) => {
    const k = String(f || '').toLowerCase()
    if (k === 'match_result') return /1x2/.test(text) && !/1h|1st half|first half|1up|2up/.test(text)
    if (k === 'double_chance') return /double chance|1x|x2|12/.test(text)
    if (k === 'goals') return /over|under/.test(text) && !/corner|1h|1st half/.test(text)
    if (k === 'corners') return /corner/.test(text)
    if (k === 'halves') return /1h 1x2|1st half.*1x2|first half.*1x2|half-time 1x2/.test(text)
    if (k === 'early_payout') return /1up|2up/.test(text)
    return false
  })
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const { fixture = {}, allowedMarketFamilies = ['ALL'], availableMarkets = [], stats = {} } = req.body || {}
    const homeTeam = fixture.homeTeam || fixture.home || ''
    const awayTeam = fixture.awayTeam || fixture.away || ''
    const league = fixture.league || fixture.leagueName || 'Football'

    const unifiedIntel = await analyzeWithOFIAndScraper(homeTeam, awayTeam, league, { timeoutMs: 3000, stats })
    const ofi = unifiedIntel.ofi
    const newsCtx = unifiedIntel

    const candidates = []
    for (const m of availableMarkets) {
      const odds = Number(m.odds || m.decimalOdds) || 0
      if (odds <= 1.05 || odds > 3.5) continue
      const mName = m.marketName || m.market || ''
      const sel = m.selection || m.outcome || ''
      if (!marketFamilyMatch(mName, sel, allowedMarketFamilies, m.marketId)) continue

      const text = `${mName} ${sel}`.toLowerCase()
      const implied = 1 / odds
      let ofiProb = Number(m.probability) || implied * 0.945

      if (ofi?.probs) {
        if (/1x2|straight win/.test(text)) {
          if (text.includes(homeTeam.toLowerCase()) || /\bhome\b|\b1\b/.test(sel.toLowerCase())) ofiProb = ofi.probs.homeWin
          else if (text.includes(awayTeam.toLowerCase()) || /\baway\b|\b2\b/.test(sel.toLowerCase())) ofiProb = ofi.probs.awayWin
          else if (/draw|x/.test(sel.toLowerCase())) ofiProb = ofi.probs.draw
        } else if (/1x|home or draw/.test(text)) {
          ofiProb = ofi.probs.dc1X
        } else if (/x2|draw or away/.test(text)) {
          ofiProb = ofi.probs.dcX2
        } else if (/over 1\.5/.test(text) && !/corner|card/.test(text)) {
          ofiProb = ofi.probs.over15 ?? ofiProb
        } else if (/over 2\.5/.test(text) && !/corner|card/.test(text)) {
          ofiProb = ofi.probs.over25 ?? ofiProb
        } else if (/over 0\.5/.test(text) && !/corner|card/.test(text)) {
          ofiProb = ofi.probs.over05 ?? ofiProb
        } else if (/btts|both teams|gg/.test(text) && !/no/.test(text)) {
          ofiProb = ofi.probs.bttsYes ?? ofiProb
        }
      }

      const blended = Math.max(0.10, Math.min(0.95, 0.55 * implied * 0.945 + 0.45 * ofiProb))
      const edge = blended - implied * 0.945
      candidates.push({
        marketName: mName,
        selection: sel,
        odds,
        prob: Number(blended.toFixed(4)),
        edge: Number(edge.toFixed(4)),
        score: blended + Math.max(-0.04, edge * 1.4),
      })
    }

    candidates.sort((a, b) => b.score - a.score)
    const best = candidates[0]

    if (!best || best.prob < 0.54 || best.edge < -0.045) {
      return res.status(200).json({
        success: true,
        source: 'ofi_engine',
        analysis: {
          fixtureId: String(fixture.id || fixture.eventId || ''),
          fixture: `${homeTeam} vs ${awayTeam}`,
          status: 'NO_QUALIFYING_SELECTION',
          allowedMarketFamilies,
          chosenMarket: null,
          alternativesConsidered: candidates.slice(0, 2).map((c) => ({
            market: c.marketName,
            selection: c.selection,
            reasonNotChosen: `OFI probability (${Math.round(c.prob * 100)}%) below strict qualification floor.`,
          })),
          evidence: [
            ofi ? `OFI Expected Goals: ${ofi.expectedHomeGoals}–${ofi.expectedAwayGoals}` : 'OFI Baseline Evaluation',
            ...(newsCtx?.bullets || []),
          ],
          riskFlags: ['No market clears minimum OFI evidence & edge floor'],
          dataAgeMinutes: 1,
          reason: 'No available market clears OFI probability & value floors cleanly.',
        },
      })
    }

    const structuredOFI = {
      fixtureId: String(fixture.id || fixture.eventId || ''),
      fixture: `${homeTeam} vs ${awayTeam}`,
      status: 'QUALIFIED',
      allowedMarketFamilies,
      chosenMarket: {
        canonicalMarket: best.selection,
        sportyBetMarketName: best.marketName,
        selection: best.selection,
        decimalOdds: best.odds,
        marketFamily: allowedMarketFamilies[0] || 'ALL',
        modelProbability: best.prob,
        confidence: best.prob >= 0.72 ? 'HIGH' : best.prob >= 0.58 ? 'MODERATE' : 'LOW',
      },
      alternativesConsidered: candidates.slice(1, 3).map((c) => ({
        market: c.marketName,
        selection: c.selection,
        reasonNotChosen: `Lower OFI probability/value (${Math.round(c.prob * 100)}% vs ${Math.round(best.prob * 100)}%).`,
      })),
      evidence: [
        ofi ? `OFI Elo: ${homeTeam} ${ofi.homeElo} vs ${awayTeam} ${ofi.awayElo} · xG ${ofi.expectedHomeGoals}–${ofi.expectedAwayGoals}` : `Probability ${Math.round(best.prob * 100)}% @${best.odds.toFixed(2)}`,
        ...(newsCtx?.bullets || []),
      ],
      riskFlags: newsCtx?.injuries?.length ? [`News watch: ${newsCtx.injuries[0]}`] : [],
      dataAgeMinutes: 1,
      reason: `OFI assigns ${Math.round(best.prob * 100)}% win chance to ${best.selection} @${best.odds.toFixed(2)} (edge ${best.edge >= 0 ? '+' : ''}${(best.edge * 100).toFixed(1)}%).${newsCtx?.bullets?.[0] ? ` Context: ${newsCtx.bullets[0]}` : ''}`,
    }

    // Optional Gemini JSON-to-Human Translator (ONLY translates OFI output, never changes selection/probs)
    const translated = await callGemini({
      prompt: `Translate this OFI ML JSON into a crisp 2-sentence punter explanation referencing ONLY numbers and facts inside it (never mention Opta or FotMob):\n${JSON.stringify({ fixture: structuredOFI.fixture, chosenMarket: structuredOFI.chosenMarket, evidence: structuredOFI.evidence, riskFlags: structuredOFI.riskFlags })}\nReturn JSON: {"reason": "..."}`,
      json: true,
      temperature: 0.2,
      maxOutputTokens: 320,
      timeoutMs: 4500,
    })

    if (translated?.reason && typeof translated.reason === 'string' && !/opta|fotmob/i.test(translated.reason)) {
      structuredOFI.reason = translated.reason.trim()
    }

    return res.status(200).json({ success: true, analysis: structuredOFI, source: 'ofi_ml' })
  } catch (err) {
    console.error('Error in fixture analysis:', err)
    return res.status(500).json({ error: err.message || 'OFI fixture analysis error' })
  }
}
