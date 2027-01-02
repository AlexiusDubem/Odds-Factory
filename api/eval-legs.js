/**
 * Vercel Serverless Function: POST /api/eval-legs
 *
 * Pure Football Slip Audit & Continuous Learning Engine:
 * - Evaluates every leg strictly with OFI trained ML weights + Dixon-Coles + FotMob/ESPN live stats + Firecrawl news.
 * - Returns the closest high-reliability swap (`closestSwap`) for every weak/risky leg so 1-click & Aggressive Auto-Swap work seamlessly.
 * - Handles Rollover settlement checks & computes OFI continuous-learning error classifications.
 */
import dns from 'node:dns'
try { dns.setDefaultResultOrder('ipv4first') } catch {}

import {
  enrichEventsWithOpta,
  evaluateMarketWithOpta,
  buildOptaPunditRationale,
} from './_lib/opta-engine.js'
import { predictFixtureWithOFI } from './_lib/ofi-runtime.js'
import { scrapePreMatchStatsFromWeb } from './_lib/web-stats-scraper.js'
import { batchAnalyzeWithOFIAndScraper } from './_lib/ofi-unified-intel.js'
import { callGemini } from './_lib/gemini-client.js'
import { verifyRolloverLegsResults } from './_lib/rollover-settlement.js'
import { verifyGatewayRequest } from './_lib/wa-auth.js'
import { logPicksToLedger } from './_lib/prediction-ledger.js'
import { generateShadowLlmReview } from './_lib/shadow-llm-review.js'
import { sanitizePickExplanation } from './_lib/explanation-guard.js'
import { detectSlipMarketClashes } from './_lib/slip-quality.js'
import { recordLiveSettlementBatch } from './_lib/self-learning.js'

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
  if (m.includes('1h 1x2') || m.includes('1st half 1x2') || m.includes('half-time 1x2') || m.includes('first half 1x2')) {
    return { mId: '60', mDesc: '1st Half - 1X2', oDesc: m, spec: '' }
  }
  if (m.includes('1up')) return { mId: '60200', mDesc: '1X2 - 1UP', oDesc: m, spec: '' }
  if (m.includes('2up')) return { mId: '60100', mDesc: '1X2 - 2UP', oDesc: m, spec: '' }
  if (m.includes('double chance') || /\b1x\b|\bx2\b|\b12\b|home or draw|draw or away|home or away/.test(m)) {
    return { mId: '10', mDesc: 'Double Chance', oDesc: m, spec: '' }
  }
  if (m.includes('corner')) {
    const line = m.match(/(\d+(?:\.\d+)?)/)?.[1] || '8.5'
    const side = m.includes('under') ? 'Under' : 'Over'
    return { mId: '166', mDesc: 'Corners - Over/Under', oDesc: `${side} ${line}`, spec: `total=${line}` }
  }
  if (/\b(over|under)\b/.test(m)) {
    const line = m.match(/(\d+(?:\.\d+)?)/)?.[1] || '1.5'
    const side = m.includes('under') ? 'Under' : 'Over'
    return { mId: '18', mDesc: 'Over/Under', oDesc: `${side} ${line}`, spec: `total=${line}` }
  }
  return { mId: '1', mDesc: '1X2', oDesc: m, spec: '' }
}

function buildClosestSafeSwap(opta, home, away, currentMarket, currentProb) {
  if (!opta?.probs) return null
  const p = opta.probs
  const curLow = String(currentMarket || '').toLowerCase()

  const pool = [
    {
      market: 'Over 1.5 Goals',
      marketId: '18',
      outcomeId: '12',
      specifier: 'total=1.5',
      prob: p.over1_5,
      estOdds: Number(Math.max(1.14, Math.min(1.68, 0.945 / Math.max(0.45, p.over1_5))).toFixed(2)),
    },
    {
      market: `${home} or Draw (1X)`,
      marketId: '10',
      outcomeId: '9',
      specifier: '',
      prob: p.dc1X,
      estOdds: Number(Math.max(1.12, Math.min(1.75, 0.945 / Math.max(0.45, p.dc1X))).toFixed(2)),
    },
    {
      market: `Draw or ${away} (X2)`,
      marketId: '10',
      outcomeId: '11',
      specifier: '',
      prob: p.dcX2,
      estOdds: Number(Math.max(1.12, Math.min(1.75, 0.945 / Math.max(0.45, p.dcX2))).toFixed(2)),
    },
    {
      market: `${home} (1UP Early Payout)`,
      marketId: '60200',
      outcomeId: '1',
      specifier: '',
      prob: p.oneUpHome,
      estOdds: Number(Math.max(1.15, Math.min(1.85, 0.945 / Math.max(0.45, p.oneUpHome))).toFixed(2)),
    },
    {
      market: `${away} (1UP Early Payout)`,
      marketId: '60200',
      outcomeId: '3',
      specifier: '',
      prob: p.oneUpAway,
      estOdds: Number(Math.max(1.15, Math.min(1.85, 0.945 / Math.max(0.45, p.oneUpAway))).toFixed(2)),
    },
  ]

  const best = pool
    .filter((c) => !curLow.includes(c.market.toLowerCase()) && c.prob >= Math.max(0.66, currentProb + 0.08))
    .sort((a, b) => b.prob - a.prob)[0]

  if (!best) return null
  return {
    market: best.market,
    marketId: best.marketId,
    outcomeId: best.outcomeId,
    specifier: best.specifier,
    probability: Number(best.prob.toFixed(3)),
    odds: best.estOdds,
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const gwAuth = verifyGatewayRequest(req)
  if (!gwAuth.ok) {
    return res.status(401).json({ success: false, error: gwAuth.error })
  }

  let body = req.body || {}
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  const { legs = [], mode, issuedDate } = body
  if (!Array.isArray(legs) || legs.length === 0) {
    return res.status(200).json({ success: true, evals: [] })
  }

  if (mode === 'rollover_check') {
    try {
      const check = await verifyRolloverLegsResults(legs, issuedDate || null)

      // Compute OFI continuous-learning error classification for settled legs
      const learningLogs = (check.results || [])
        .filter((r) => r.status === 'won' || r.status === 'lost')
        .map((r) => {
          const orig = legs.find((l) => l.id === r.legId) || {}
          const prob = Number(orig.probability || 0.7)
          const odds = Number(r.odds || orig.odds || 1.4)
          const implied = odds > 1 ? 1 / odds : 0.5
          let errorCategory = 'calibrated_hit'
          if (r.status === 'lost') {
            if (prob - implied >= 0.14) errorCategory = 'calibration_overconfidence'
            else if (prob >= 0.72) errorCategory = 'variance_or_context_shock'
            else errorCategory = 'feature_drift'
          }
          return {
            predictionId: r.legId,
            eventId: r.eventId,
            matchLabel: r.matchLabel,
            market: r.market,
            odds,
            predictedProb: prob,
            actualOutcome: r.status === 'won' ? 1 : 0,
            scoreText: r.scoreText,
            errorCategory,
          }
        })

      // Persist continuous-learning settlement logs to Firestore (always active on Vercel)
      if (learningLogs.length > 0) {
        try {
          const { loadAdminApp } = await import('./_lib/firebase-admin-app.js')
          const { getFirestore, FieldValue } = await import('firebase-admin/firestore')
          const app = await loadAdminApp()
          const db = getFirestore(app)
          const batch = db.batch()
          for (const ll of learningLogs.slice(0, 40)) {
            const ref = db.collection('ofi_learning_logs').doc()
            batch.set(ref, {
              ...ll,
              createdAt: FieldValue.serverTimestamp(),
            })
          }
          await batch.commit()
          await recordLiveSettlementBatch(
            db,
            learningLogs.map((ll) => {
              const orig = legs.find((l) => l.id === ll.predictionId) || {}
              return {
                ...ll,
                sport: orig.sport || 'football',
                marketFamily: orig.marketFamily || null,
                league: orig.league || '',
                settledAt: new Date().toISOString(),
              }
            })
          ).catch(() => {})
        } catch {
          // Non-fatal if Firebase Admin is not configured in local dev
        }
      }

      // Forward to optional external Python OFI FastAPI continuous-learning endpoint if configured
      if (learningLogs.length > 0 && process.env.OFI_ML_URL) {
        fetch(`${process.env.OFI_ML_URL.replace(/\/$/, '')}/v1/learn/settle`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': (process.env.OFI_API_KEYS || 'ofi_dev_default_key').split(',')[0].trim(),
          },
          body: JSON.stringify({
            items: learningLogs.map((ll) => ({
              prediction_id: ll.predictionId,
              fixture_id: ll.eventId,
              match_date: new Date().toISOString().slice(0, 10),
              home_team: ll.matchLabel.split(' vs ')[0] || ll.matchLabel,
              away_team: ll.matchLabel.split(' vs ')[1] || '',
              market: ll.market,
              odds: ll.odds,
              predicted_prob: ll.predictedProb,
              actual_outcome: ll.actualOutcome,
            })),
            trigger_retrain: false,
          }),
          signal: AbortSignal.timeout(2500),
        }).catch(() => {})
      }

      return res.status(200).json({ success: true, ...check, learningLogs })
    } catch (err) {
      return res.status(500).json({ success: false, error: err?.message || 'Rollover settlement check failed' })
    }
  }

  try {
    const detectLegSport = (l) => {
      const explicit = String(l?.sport || '').toLowerCase().trim()
      if (explicit === 'basketball' || explicit === 'ice_hockey' || explicit === 'football') return explicit
      const mId = String(l?.rawSelection?.marketId || l?.marketId || '')
      if (['219', '223', '225', '227', '228'].includes(mId)) return 'basketball'
      if (mId === '406') return 'ice_hockey'
      const txt = `${l?.league || ''} ${l?.market || ''} ${l?.marketName || ''}`.toLowerCase()
      if (/\b(nba|ncaab|euroleague|nbl|kbl|basketball|points\s*\(incl\.?\s*ot\))\b/.test(txt)) return 'basketball'
      if (/\b(nhl|khl|ahl|ohl|whl|iihf|ice\s+hockey|hockey|incl\.?\s*ot\s*&\s*so)\b/.test(txt)) return 'ice_hockey'
      return 'football'
    }

    const legSportMap = new Map()
    for (const l of legs) {
      legSportMap.set(l.id, detectLegSport(l))
    }

    const footballJobs = legs
      .filter((l) => legSportMap.get(l.id) === 'football')
      .map((l) => {
        const parts = (l.matchLabel || '').split(' vs ')
        return {
          eventId: l.id,
          homeTeam: l.homeTeam || parts[0]?.trim() || '',
          awayTeam: l.awayTeam || parts[1]?.trim() || '',
          leagueName: l.league || 'Football',
        }
      })

    const [optaMap, newsMap] = await Promise.all([
      footballJobs.length > 0 ? enrichEventsWithOpta(footballJobs, 5, footballJobs.length) : new Map(),
      footballJobs.length > 0 ? batchAnalyzeWithOFIAndScraper(footballJobs, { maxFixtures: Math.min(12, footballJobs.length), timeoutMs: 2600 }).catch(() => new Map()) : new Map(),
    ])

    // Before returning NO_DATA on missing table legs, enrich via OFI historical club priors + HTML Web Scraper
    const missingJobs = footballJobs.filter((j) => !optaMap.get(j.eventId))
    const webScrapeMap = new Map()
    if (missingJobs.length > 0) {
      await Promise.all(
        missingJobs.slice(0, 8).map(async (j) => {
          const [webCtx, ofiPred] = await Promise.all([
            scrapePreMatchStatsFromWeb(j.homeTeam, j.awayTeam, j.leagueName, { timeoutMs: 2800 }),
            Promise.resolve(predictFixtureWithOFI(j.homeTeam, j.awayTeam, j.leagueName)),
          ])
          if (webCtx?.hasScrapedData || ofiPred?.knownClubsMatched) {
            webScrapeMap.set(j.eventId, webCtx)
            const expH = ofiPred?.expectedHomeGoals ?? (webCtx?.avgGoalPerTeam || 1.35)
            const expA = ofiPred?.expectedAwayGoals ?? (webCtx?.avgGoalPerTeam || 1.15)
            const p = ofiPred?.probs || {}
            optaMap.set(j.eventId, {
              source: webCtx?.hasScrapedData ? `${webCtx.source}_PLUS_OFI` : 'OFI_HISTORICAL_CLUB_MODEL',
              ofiProfile: ofiPred,
              homeRank: null,
              awayRank: null,
              homeXgPerGame: Number(expH.toFixed(2)),
              awayXgPerGame: Number(expA.toFixed(2)),
              homeXgaPerGame: Number(expA.toFixed(2)),
              awayXgaPerGame: Number(expH.toFixed(2)),
              projectedTotalXg: Number((expH + expA).toFixed(2)),
              projectedCorners: ofiPred?.projectedCorners ?? 9.4,
              homeFormStr: webCtx?.homeForm?.join('-') || 'N/A',
              awayFormStr: webCtx?.awayForm?.join('-') || 'N/A',
              h2hSummary: webCtx?.bullets?.[0] || null,
              optaInsights: webCtx?.bullets || [],
              flags: {
                homeOverperf: false,
                awayOverperf: false,
                lowScoringGrind: (expH + expA) < 2.05,
              },
              probs: {
                homeWin: p.homeWin ?? 0.42,
                draw: p.draw ?? 0.27,
                awayWin: p.awayWin ?? 0.31,
                dc1X: p.dc1X ?? 0.69,
                dcX2: p.dcX2 ?? 0.58,
                dc12: p.dc12 ?? 0.73,
                oneUpHome: Math.min(0.84, (p.homeWin ?? 0.42) + 0.16),
                oneUpAway: Math.min(0.80, (p.awayWin ?? 0.31) + 0.16),
                twoUpHome: Math.min(0.75, (p.homeWin ?? 0.42) + 0.04),
                twoUpAway: Math.min(0.70, (p.awayWin ?? 0.31) + 0.04),
                over0_5: 0.91,
                over1_5: p.over15 ?? 0.72,
                over2_5: p.over25 ?? 0.48,
                over3_5: p.over35 ?? 0.27,
                asianOver2_0: p.over15 ? Math.max(0.45, p.over15 - 0.10) : 0.60,
                bttsYes: p.bttsYes ?? 0.50,
                bttsNo: 1 - (p.bttsYes ?? 0.50),
                homeOver05: 0.76,
                awayOver05: 0.68,
                homeOver15: 0.42,
                awayOver15: 0.32,
                cornersOver8_5: 0.58,
                cornersOver9_5: 0.46,
              },
            })
          }
        })
      )
    }

    const evals = legs.map((l) => {
      const odds = parseFloat(l.odds) || 1.5
      const parts = (l.matchLabel || '').split(' vs ')
      const home = l.homeTeam || parts[0]?.trim() || 'Home'
      const away = l.awayTeam || parts[1]?.trim() || 'Away'
      const legSport = legSportMap.get(l.id) || 'football'

      if (legSport === 'basketball' || legSport === 'ice_hockey') {
        const sportLabel = legSport === 'basketball' ? 'Basketball' : 'Ice Hockey'
        const impliedProb = typeof l.marketProbability === 'number' && Number.isFinite(l.marketProbability)
          ? l.marketProbability
          : (odds > 1 ? Number(Math.min(0.95, Math.max(0.05, (1 / odds) * 0.95)).toFixed(3)) : null)
        const impliedPct = impliedProb !== null ? Math.round(impliedProb * 100) : null
        const isHighVariance = odds >= 2.35 || (impliedProb !== null && impliedProb < 0.42)
        return {
          legId: l.id,
          hasOptaData: false,
          sportAudited: sportLabel,
          status: isHighVariance ? 'RISKY' : 'VERIFIED',
          trueProbability: impliedProb,
          rawModelProbability: null,
          marketProbability: impliedProb,
          probabilitySource: 'market-based',
          ratingLabel: 'market-based',
          ofiVersion: null,
          ev: null,
          edge: null,
          volatility: odds >= 2.35 ? 0.72 : odds >= 1.75 ? 0.48 : 0.28,
          shouldDrop: isHighVariance,
          suggestedAlternative: null,
          closestSwap: null,
          rationale: impliedPct !== null
            ? `${sportLabel} market-based line (${l.market || 'selection'} @${odds.toFixed(2)}, ~${impliedPct}% implied; no ML rating).`
            : `${sportLabel} market-based line (${l.market || 'selection'} @${odds.toFixed(2)}; no ML rating).`,
        }
      }

      const opta = optaMap.get(l.id)
      const webCtx = webScrapeMap.get(l.id) || null
      const newsCtx = newsMap.get(l.id) || newsMap.get(`${home} vs ${away}`) || webCtx

      if (!opta) {
        return {
          legId: l.id,
          hasOptaData: false,
          sportAudited: 'Football',
          status: 'NO_DATA',
          trueProbability: null,
          ev: null,
          edge: null,
          volatility: 0.5,
          shouldDrop: false,
          closestSwap: null,
          rationale: `Insufficient live match & web preview stats for ${home} vs ${away} yet — verify lineups before staking.`,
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
      const isTrap = Boolean(optaEval.trapWarning) || optaEval.underdogBlocked || edge < -0.025 || trueProb < 0.54
      const shouldDrop = isTrap || (odds > 2.20 && trueProb < 0.52)

      const closestSwap = (shouldDrop || trueProb < 0.64)
        ? buildClosestSafeSwap(opta, home, away, l.market, trueProb)
        : null

      const suggestedAlternative = closestSwap
        ? `${closestSwap.market} (~${Math.round(closestSwap.probability * 100)}% win chance · @${closestSwap.odds.toFixed(2)})`
        : null

      const proof = buildOptaPunditRationale(opta, desc.mDesc, desc.oDesc, home, away, l.league || '', desc.spec, odds, desc.mId)
      const pickMeta = { marketId: desc.mId, marketName: desc.mDesc, outcomeDesc: desc.oDesc, specifier: desc.spec }
      const rationale = sanitizePickExplanation(proof, pickMeta)

      return {
        legId: l.id,
        hasOptaData: true,
        sportAudited: 'Football',
        status: shouldDrop ? 'RISKY' : 'VERIFIED',
        trueProbability: Number(trueProb.toFixed(3)),
        rawModelProbability: optaEval.rawOfiProb ?? null,
        marketProbability: Number((1 / odds).toFixed(6)),
        ofiVersion: opta.ofiProfile?.version || null,
        ev,
        edge,
        volatility: trueProb >= 0.72 ? 0.22 : trueProb >= 0.58 ? 0.45 : 0.75,
        shouldDrop,
        suggestedAlternative,
        closestSwap,
        optaStats: {
          homeRank: opta.homeRank,
          awayRank: opta.awayRank,
          homePts: opta.homePts ?? null,
          awayPts: opta.awayPts ?? null,
          rankGap: opta.matchDossier?.rankGap ?? null,
          homeXgPerGame: opta.homeXgPerGame,
          awayXgPerGame: opta.awayXgPerGame,
          homeXgaPerGame: opta.homeXgaPerGame,
          awayXgaPerGame: opta.awayXgaPerGame,
          projectedTotalXg: opta.projectedTotalXg,
          projectedCorners: opta.projectedCorners,
          homeFormStr: opta.homeFormStr,
          awayFormStr: opta.awayFormStr,
          homeVenueFormStr: opta.matchDossier?.homeVenueFormStr ?? null,
          awayVenueFormStr: opta.matchDossier?.awayVenueFormStr ?? null,
          moreLeakySide: opta.matchDossier?.moreLeakySide ?? null,
          h2hSummary: opta.h2hSummary,
          h2h: opta.h2h ?? null,
          matchDossier: opta.matchDossier ?? null,
          contextTags: opta.matchDossier?.contextTags || [],
          optaInsights: opta.optaInsights,
          trapWarning: optaEval.trapWarning,
          liveNews: newsCtx?.bullets || [],
        },
        rationale,
      }
    })

    // AI translates OFI audit records into single concise human sentences (no user data, no invented stats)
    const auditable = evals.filter((e) => e.status !== 'NO_DATA')
    if (auditable.length > 0) {
      const legSummary = auditable.map((evItem) => {
        const legObj = legs.find((x) => x.id === evItem.legId) || {}
        const o = evItem.optaStats || {}
        const d = o.matchDossier || {}
        const facts = [
          o.homeRank && o.awayRank ? `Table #${o.homeRank} vs #${o.awayRank}` : '',
          o.homeFormStr && o.homeFormStr !== 'N/A' ? `L5 ${o.homeFormStr} vs ${o.awayFormStr || '—'}` : '',
          d.homeVenueFormStr ? `Home venue ${d.homeVenueFormStr}` : '',
          d.awayVenueFormStr ? `Away road ${d.awayVenueFormStr}` : '',
          d.moreLeakySide && d.moreLeakySide !== 'even' ? `Concedes more: ${d.moreLeakySide}` : '',
          o.h2hSummary || '',
          o.homeXgPerGame != null && o.awayXgPerGame != null ? `GF/GA ${o.homeXgPerGame}/${o.homeXgaPerGame ?? '—'} vs ${o.awayXgPerGame}/${o.awayXgaPerGame ?? '—'}` : '',
          o.liveNews?.[0] ? `News: ${o.liveNews[0]}` : '',
        ].filter(Boolean).join('; ')
        return `ID:${evItem.legId} | ${legObj.matchLabel || ''} | Market:${legObj.market || ''} @${legObj.odds || ''} | Facts:${facts || 'none'}`
      }).join('\n')

      const polished = await callGemini({
        prompt: `Write EXACTLY one complete human football-pundit sentence strictly under 20 words for each pick, using ONLY verified Facts. If Facts is "none", return "". Never use template headers ("Matchup Profile", "Goal Expectancy", "Unbeaten Cushion"), never mention "Opta" or "FotMob", never promise wins, and never say a draw covers unless it wins on a draw (DNB refunds stake).\n\n${legSummary}\n\nReturn ONLY JSON mapping each leg ID to its sentence.`,
        json: true,
        temperature: 0.25,
        maxOutputTokens: 2000,
        timeoutMs: 6000,
      })
      if (polished && typeof polished === 'object') {
        for (const evItem of evals) {
          const legObj = legs.find((x) => x.id === evItem.legId) || {}
          const o = evItem.optaStats || {}
          const d = o.matchDossier || {}
          const h = d.h2h || o.h2h || null
          const allowedNums = [
            Number(legObj.odds), evItem.trueProbability, evItem.rawModelProbability,
            o.homeRank, o.awayRank, o.homeXgPerGame, o.awayXgPerGame, o.homeXgaPerGame, o.awayXgaPerGame,
            o.projectedTotalXg, o.projectedCorners, d.homeHomeGfPerGame, d.homeHomeGaPerGame,
            d.awayAwayGfPerGame, d.awayAwayGaPerGame, h?.sampleSize, h?.last5HomeWins,
            h?.last5Draws, h?.last5AwayWins, h?.homeUnbeatenLast5, h?.awayUnbeatenLast5, h?.avgGoals,
          ].filter((v) => typeof v === 'number' && Number.isFinite(v))
          const cleaned = sanitizePickExplanation(polished[evItem.legId], legObj, allowedNums)
          if (cleaned) evItem.rationale = cleaned
        }
      }
    }

    // Persist evaluated pre-kickoff slip legs that carry a kickoff timestamp
    const ledgerCandidates = evals
      .map((evItem) => {
        const legObj = legs.find((x) => x.id === evItem.legId)
        if (!legObj) return null
        return {
          eventId: legObj.eventId || legObj.rawSelection?.eventId || '',
          homeTeam: legObj.homeTeam || String(legObj.matchLabel || '').split(' vs ')[0]?.trim() || '',
          awayTeam: legObj.awayTeam || String(legObj.matchLabel || '').split(' vs ')[1]?.trim() || '',
          league: legObj.league || '',
          marketId: legObj.marketId || legObj.rawSelection?.marketId || null,
          outcomeId: legObj.outcomeId || legObj.rawSelection?.outcomeId || null,
          specifier: legObj.specifier || legObj.rawSelection?.specifier || '',
          marketName: legObj.marketName || legObj.market || '',
          market: legObj.market || '',
          odds: parseFloat(legObj.odds) || 0,
          probability: typeof evItem.trueProbability === 'number' ? evItem.trueProbability : null,
          rawModelProbability: evItem.rawModelProbability ?? null,
          marketProbability: evItem.marketProbability ?? null,
          ofiVersion: evItem.ofiVersion || null,
          estimateStartTime: legObj.estimateStartTime || legObj.kickoffAt || null,
        }
      })
      .filter((x) => x && x.eventId && x.estimateStartTime && x.odds > 1)
    if (ledgerCandidates.length > 0) {
      await logPicksToLedger(ledgerCandidates, 'eval-legs').catch(() => {})
    }

    // Shadow-mode LLM review (strictly observational: never alters status, shouldDrop, probabilities, or swaps)
    await Promise.all(
      evals.map(async (evItem, idx) => {
        const legObj = legs.find((x) => x.id === evItem.legId) || {}
        evItem.shadowReview = await generateShadowLlmReview(
          {
            ...legObj,
            odds: parseFloat(legObj.odds) || null,
            rawModelProbability: evItem.rawModelProbability ?? null,
            marketProbability: evItem.marketProbability ?? null,
            probability: evItem.trueProbability ?? null,
            optaStats: evItem.optaStats || null,
          },
          { useLlm: idx < 4 }
        ).catch(() => null)
      })
    )

    // Detect duplicate-fixture & direct market contradictions across the slip
    const slipClashes = detectSlipMarketClashes(legs)
    if (slipClashes.hasClashes) {
      for (const cl of slipClashes.clashes) {
        if (cl.severity !== 'contradiction') continue
        for (const idx of cl.legIndices) {
          const targetLeg = legs[idx]
          const evItem = targetLeg ? evals.find((e) => e.legId === targetLeg.id) : null
          if (evItem) {
            evItem.status = 'RISKY'
            evItem.shouldDrop = true
            evItem.clashWarning = cl.reason
            evItem.rationale = `${cl.reason}${evItem.rationale ? ` ${evItem.rationale}` : ''}`.trim()
          }
        }
      }
    }

    return res.status(200).json({ success: true, evals, clashes: slipClashes.clashes })
  } catch (err) {
    console.error('OFI football audit eval error:', err)
    return res.status(500).json({ success: false, error: err.message, evals: [] })
  }
}
