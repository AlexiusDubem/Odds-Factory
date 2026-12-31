/**
 * Odds Factory Intelligence (OFI) — Runtime Inference Bridge
 *
 * Executes trained calibrated OFI logistic-regression weights (`ofi_model_weights.json`,
 * exported from Python `ofi_ml.train`) directly inside Node serverless endpoints in <1ms.
 *
 * Feature parity guarantee (Items 1 & 3):
 * - Uses the EXACT same 18-feature definition as `ofi_ml/features.py`
 *   (`build_feature_vector_from_profiles`): identical rolling goals, Bayesian shrinkage
 *   `n_roll / (n_roll + 4)`, expected goals, and clamped rest days.
 * - NEVER mixes live xG or odds-derived xG into OFI features.
 * - Optionally reads weekly-refreshed team/league profiles from `ofi_live_profiles.json`
 *   without touching trained model weights.
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const OFI_MODULE_DIR =
  typeof import.meta?.url === 'string' && import.meta.url
    ? path.dirname(fileURLToPath(import.meta.url))
    : process.cwd()

const WEIGHTS_CANDIDATES = [
  path.join(OFI_MODULE_DIR, 'ofi_model_weights.json'),
  path.join(process.cwd(), 'api', '_lib', 'ofi_model_weights.json'),
]

const LIVE_PROFILES_CANDIDATES = [
  path.join(OFI_MODULE_DIR, 'ofi_live_profiles.json'),
  path.join(process.cwd(), 'api', '_lib', 'ofi_live_profiles.json'),
]

let cachedWeights = null
let cachedLiveProfiles = null

export function loadOfiWeights() {
  if (cachedWeights) return cachedWeights
  try {
    const weightsPath = WEIGHTS_CANDIDATES.find((p) => fs.existsSync(p))
    if (weightsPath) {
      cachedWeights = JSON.parse(fs.readFileSync(weightsPath, 'utf8'))
      return cachedWeights
    }
  } catch (err) {
    console.warn('[OFI Runtime] Failed loading model weights JSON:', err?.message)
  }
  return null
}

export function loadOfiLiveProfiles() {
  if (cachedLiveProfiles) return cachedLiveProfiles
  try {
    const profilesPath = LIVE_PROFILES_CANDIDATES.find((p) => fs.existsSync(p))
    if (profilesPath) {
      cachedLiveProfiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'))
      return cachedLiveProfiles
    }
  } catch (err) {
    console.warn('[OFI Runtime] Failed loading live profiles JSON:', err?.message)
  }
  return null
}

export function normalizeTeamKey(name = '') {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function lookupClubProfile(clubs = {}, teamName = '') {
  if (!clubs || !teamName) return null
  const key = normalizeTeamKey(teamName)
  if (clubs[key]) return clubs[key]

  const compact = key.replace(/\s+/g, '')
  if (compact.length < 4) return null

  const tokens = key.split(' ').filter((w) => w.length >= 4 && !['fc', 'united', 'city', 'club', 'real', 'athletic'].includes(w))
  let best = null
  let bestScore = 0
  for (const [ck, prof] of Object.entries(clubs)) {
    const ckCompact = ck.replace(/\s+/g, '')
    if (ckCompact === compact) return prof
    if (ckCompact.length >= 5 && (ckCompact.includes(compact) || compact.includes(ckCompact))) {
      return prof
    }
    if (tokens.length > 0) {
      let hits = 0
      for (const t of tokens) {
        if (ck.includes(t)) hits++
      }
      if (hits > bestScore && hits >= tokens.length) {
        bestScore = hits
        best = prof
      }
    }
  }
  return best
}

/**
 * Exact mirror of `ofi_ml.features.compute_rest_days`.
 */
export function computeRestDays(lastDate = '', matchDate = '') {
  const d1Str = String(lastDate || '').slice(0, 10)
  const d2Str = String(matchDate || '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d1Str) || !/^\d{4}-\d{2}-\d{2}$/.test(d2Str)) {
    return 7.0
  }
  const t1 = Date.parse(`${d1Str}T00:00:00Z`)
  const t2 = Date.parse(`${d2Str}T00:00:00Z`)
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 7.0
  const days = Math.trunc((t2 - t1) / 86400000)
  return Math.max(2, Math.min(14, days))
}

/**
 * Exact mirror of `ofi_ml.features.compute_matches_in_window`.
 */
export function computeMatchesInWindow(recentDates = [], matchDate = '', windowDays = 14) {
  const d2Str = String(matchDate || '').slice(0, 10)
  if (!Array.isArray(recentDates) || recentDates.length === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(d2Str)) {
    return 0.0
  }
  const target = Date.parse(`${d2Str}T00:00:00Z`)
  if (!Number.isFinite(target)) return 0.0
  let count = 0
  for (const raw of recentDates) {
    const s = String(raw || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) continue
    const dt = Date.parse(`${s}T00:00:00Z`)
    if (!Number.isFinite(dt)) continue
    const delta = Math.trunc((target - dt) / 86400000)
    if (delta >= 1 && delta <= windowDays) count += 1
  }
  return Math.min(6, count)
}

/**
 * Exact mirror of `ofi_ml.features.extract_fatigue_vector`.
 */
export function extractFatigueVector(hc = null, ac = null, matchDate = '') {
  const h = hc || {}
  const a = ac || {}
  const homeRestDays = computeRestDays(h.last_date, matchDate)
  const awayRestDays = computeRestDays(a.last_date, matchDate)
  const restDiff = Math.max(-6.0, Math.min(6.0, homeRestDays - awayRestDays))
  const homeMatches14d = computeMatchesInWindow(h.recent_dates, matchDate, 14)
  const awayMatches14d = computeMatchesInWindow(a.recent_dates, matchDate, 14)
  const matches14dDiff = Math.max(-5.0, Math.min(5.0, homeMatches14d - awayMatches14d))
  return {
    homeRestDays,
    awayRestDays,
    restDiff,
    homeMatches14d,
    awayMatches14d,
    matches14dDiff,
  }
}

/**
 * Exact mirror of `ofi_ml.features.build_feature_vector_from_profiles`.
 */
export function buildFeatureVectorFromProfiles(hc = null, ac = null, lgGoals = 2.62, matchDate = '', homeEloAdv = 55.0) {
  const h = hc || {}
  const a = ac || {}

  const hElo = h.elo != null ? Number(h.elo) : 1500.0
  const aElo = a.elo != null ? Number(a.elo) : 1500.0
  const eloDiff = (hElo + homeEloAdv - aElo) / 400.0
  const eloSum = (hElo + aElo - 3000.0) / 400.0

  const lg = lgGoals != null && Number.isFinite(Number(lgGoals)) ? Number(lgGoals) : 2.62
  const halfLg = lg / 2.0

  const hN = h.n_roll != null ? Number(h.n_roll) : Math.min(12, Number(h.n || 0))
  const aN = a.n_roll != null ? Number(a.n_roll) : Math.min(12, Number(a.n || 0))
  const hW = hN > 0 ? hN / (hN + 4.0) : 0.0
  const aW = aN > 0 ? aN / (aN + 4.0) : 0.0

  const hGfRaw = h.gf != null ? Number(h.gf) : halfLg * 1.08
  const hGaRaw = h.ga != null ? Number(h.ga) : halfLg * 0.92
  const aGfRaw = a.gf != null ? Number(a.gf) : halfLg * 0.94
  const aGaRaw = a.ga != null ? Number(a.ga) : halfLg * 1.06

  const hGf = hW * hGfRaw + (1.0 - hW) * (halfLg * 1.08)
  const hGa = hW * hGaRaw + (1.0 - hW) * (halfLg * 0.92)
  const aGf = aW * aGfRaw + (1.0 - aW) * (halfLg * 0.94)
  const aGa = aW * aGaRaw + (1.0 - aW) * (halfLg * 1.06)

  const expH = Math.max(0.35, Math.min(3.8, ((hGf * aGa) / Math.max(0.75, halfLg)) * (1.05 + 0.14 * eloDiff)))
  const expA = Math.max(0.30, Math.min(3.5, ((aGf * hGa) / Math.max(0.75, halfLg)) * (0.95 - 0.14 * eloDiff)))

  const hBtts = h.btts != null ? Number(h.btts) : 0.50
  const aBtts = a.btts != null ? Number(a.btts) : 0.50
  const hO15 = h.o15 != null ? Number(h.o15) : 0.72
  const aO15 = a.o15 != null ? Number(a.o15) : 0.72
  const hPts = h.pts != null ? Number(h.pts) : 1.45
  const aPts = a.pts != null ? Number(a.pts) : 1.25

  const fatigue = extractFatigueVector(hc, ac, matchDate)
  const hRest = fatigue.homeRestDays
  const aRest = fatigue.awayRestDays
  const restDiff = fatigue.restDiff

  const hVenueElo = h.elo_home != null ? Number(h.elo_home) : hElo
  const aVenueElo = a.elo_away != null ? Number(a.elo_away) : aElo
  const venueEloDiff = (hVenueElo + homeEloAdv - aVenueElo) / 400.0

  const hGdElo = h.elo_gd != null ? Number(h.elo_gd) : hElo
  const aGdElo = a.elo_gd != null ? Number(a.elo_gd) : aElo
  const gdEloDiff = (hGdElo + homeEloAdv - aGdElo) / 400.0

  const vec = [
    eloDiff,
    eloSum,
    hGf,
    hGa,
    aGf,
    aGa,
    expH,
    expA,
    expH + expA,
    expH - expA,
    hBtts,
    aBtts,
    hO15,
    aO15,
    hPts,
    aPts,
    lg,
    restDiff,
    venueEloDiff,
    gdEloDiff,
  ]

  return {
    vec,
    meta: {
      homeElo: hElo,
      awayElo: aElo,
      expHomeGoals: expH,
      expAwayGoals: expA,
      homeCorners: h.crn != null ? Number(h.crn) : 5.1,
      awayCorners: a.crn != null ? Number(a.crn) : 4.5,
      homeCards: h.crd != null ? Number(h.crd) : 2.0,
      awayCards: a.crd != null ? Number(a.crd) : 2.1,
      homeRestDays: hRest,
      awayRestDays: aRest,
      restDiff,
      homeMatches14d: fatigue.homeMatches14d,
      awayMatches14d: fatigue.awayMatches14d,
      matches14dDiff: fatigue.matches14dDiff,
    },
  }
}

function sigmoid(z) {
  if (z >= 35) return 0.999999
  if (z <= -35) return 0.000001
  return 1 / (1 + Math.exp(-z))
}

function softmax(logits = []) {
  const maxL = Math.max(...logits)
  const exps = logits.map((v) => Math.exp(v - maxL))
  const sum = exps.reduce((a, b) => a + b, 0) || 1
  return exps.map((e) => e / sum)
}

function dot(a = [], b = []) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += (a[i] || 0) * (b[i] || 0)
  return s
}

function clipProb(p) {
  return Math.max(1e-6, Math.min(1 - 1e-6, p))
}

/**
 * Predict fixture probabilities strictly from trained OFI weights & pre-match club profiles.
 * Never uses live xG or odds-derived xG.
 */
export function predictFixtureWithOFI(homeTeam = '', awayTeam = '', leagueKey = '', options = null) {
  const opts = options && typeof options === 'object' ? options : {}
  const weights = opts.weights || loadOfiWeights()
  if (!weights || !weights.scaler || !weights.models) return null

  const liveProfiles = opts.liveProfiles !== undefined
    ? opts.liveProfiles
    : (opts.weights ? null : loadOfiLiveProfiles())

  const clubs = liveProfiles?.clubs || weights.clubs || {}
  const leagues = liveProfiles?.leagues || weights.leagues || {}

  const hc = lookupClubProfile(clubs, homeTeam)
  const ac = lookupClubProfile(clubs, awayTeam)

  const lk = String(leagueKey || 'GLOBAL').trim()
  const lgGoals = leagues?.[lk]?.avg_goals ?? 2.62
  const homeEloAdv = weights.home_elo_adv != null ? Number(weights.home_elo_adv) : 55.0

  // Match kickoff date (YYYY-MM-DD) for exact rest_diff calculation
  let matchDate = ''
  if (typeof options === 'string') {
    matchDate = options.slice(0, 10)
  } else if (opts.matchDate) {
    matchDate = String(opts.matchDate).slice(0, 10)
  } else if (opts.estimateStartTime) {
    const dt = new Date(Number(opts.estimateStartTime))
    if (!Number.isNaN(dt.getTime())) matchDate = dt.toISOString().slice(0, 10)
  }

  const { vec, meta } = buildFeatureVectorFromProfiles(hc, ac, lgGoals, matchDate, homeEloAdv)

  const mean = weights.scaler.mean || []
  const scale = weights.scaler.scale || []
  const nFeatures = mean.length || vec.length
  const vecUsed = vec.slice(0, nFeatures)
  const scaled = vecUsed.map((v, i) => (v - (mean[i] || 0)) / (scale[i] || 1))

  const m1x2 = weights.models.res_1x2
  const logits1x2 = m1x2.weights.map((row, idx) => dot(row, scaled) + (m1x2.bias[idx] || 0))
  const raw1x2 = softmax(logits1x2).map(clipProb)
  const sum1x2 = raw1x2[0] + raw1x2[1] + raw1x2[2] || 1
  const [pH, pD, pA] = raw1x2.map((p) => p / sum1x2)

  const runBin = (key) => {
    const head = weights.models[key]
    if (!head || !Array.isArray(head.weights)) return null
    return Number(clipProb(sigmoid(dot(head.weights, scaled) + (head.bias || 0))).toFixed(6))
  }

  const runMulti3 = (key) => {
    const head = weights.models[key]
    if (!head || !Array.isArray(head.weights) || head.weights.length !== 3) return null
    const logits = head.weights.map((row, idx) => dot(row, scaled) + (head.bias?.[idx] || 0))
    const raw = softmax(logits).map(clipProb)
    const s = raw[0] + raw[1] + raw[2] || 1
    return raw.map((p) => Number((p / s).toFixed(6)))
  }

  const ht1x2 = runMulti3('ht_1x2')
  const homeO05 = runBin('home_o05')
  const awayO05 = runBin('away_o05')
  const ahHomeM15 = runBin('ah_home_m15')
  const ahAwayM15 = runBin('ah_away_m15')

  return {
    version: weights.version || 'ofi-v1',
    modelType: weights.model_type || 'logistic_only',
    metrics: weights.metrics || null,
    homeElo: meta.homeElo,
    awayElo: meta.awayElo,
    knownHome: Boolean(hc),
    knownAway: Boolean(ac),
    knownClubsMatched: Boolean(hc && ac),
    knownAnyClub: Boolean(hc || ac),
    expectedHomeGoals: Number(meta.expHomeGoals.toFixed(2)),
    expectedAwayGoals: Number(meta.expAwayGoals.toFixed(2)),
    expectedTotalGoals: Number((meta.expHomeGoals + meta.expAwayGoals).toFixed(2)),
    projectedCorners: Number((meta.homeCorners + meta.awayCorners).toFixed(1)),
    projectedCards: Number((meta.homeCards + meta.awayCards).toFixed(1)),
    fatigue: {
      homeRestDays: meta.homeRestDays,
      awayRestDays: meta.awayRestDays,
      restDiff: meta.restDiff,
      homeMatches14d: meta.homeMatches14d,
      awayMatches14d: meta.awayMatches14d,
      matches14dDiff: meta.matches14dDiff,
    },
    features: vecUsed,
    probs: {
      homeWin: Number(pH.toFixed(6)),
      draw: Number(pD.toFixed(6)),
      awayWin: Number(pA.toFixed(6)),
      dnbHome: Number(((pH + pA) > 0 ? pH / (pH + pA) : 0.5).toFixed(6)),
      dnbAway: Number(((pH + pA) > 0 ? pA / (pH + pA) : 0.5).toFixed(6)),
      dnbDrawRefund: Number(pD.toFixed(6)),
      dc1X: Number((pH + pD).toFixed(6)),
      dcX2: Number((pD + pA).toFixed(6)),
      dc12: Number((pH + pA).toFixed(6)),
      over05: runBin('o05'),
      over15: runBin('o15'),
      over25: runBin('o25'),
      over35: runBin('o35'),
      bttsYes: runBin('btts'),
      htOver05: runBin('ht_o05'),
      htOver15: runBin('ht_o15'),
      htHomeWin: ht1x2 ? ht1x2[0] : null,
      htDraw: ht1x2 ? ht1x2[1] : null,
      htAwayWin: ht1x2 ? ht1x2[2] : null,
      htDC1X: ht1x2 ? Number(Math.min(0.99, ht1x2[0] + ht1x2[1]).toFixed(6)) : null,
      htDCX2: ht1x2 ? Number(Math.min(0.99, ht1x2[1] + ht1x2[2]).toFixed(6)) : null,
      htDC12: ht1x2 ? Number(Math.min(0.99, ht1x2[0] + ht1x2[2]).toFixed(6)) : null,
      homeOver05: homeO05,
      homeOver15: runBin('home_o15'),
      awayOver05: awayO05,
      awayOver15: runBin('away_o15'),
      homeCleanSheet: awayO05 != null ? Number(Math.max(0.01, 1 - awayO05).toFixed(6)) : null,
      awayCleanSheet: homeO05 != null ? Number(Math.max(0.01, 1 - homeO05).toFixed(6)) : null,
      ahHomeMinus15: ahHomeM15,
      ahAwayPlus15: ahHomeM15 != null ? Number(Math.max(0.01, 1 - ahHomeM15).toFixed(6)) : null,
      ahAwayMinus15: ahAwayM15,
      ahHomePlus15: ahAwayM15 != null ? Number(Math.max(0.01, 1 - ahAwayM15).toFixed(6)) : null,
      homeWinToNil: runBin('home_wtn'),
      awayWinToNil: runBin('away_wtn'),
      homeAndOver15: runBin('home_and_o15'),
      awayAndOver15: runBin('away_and_o15'),
      dc1XAndOver15: runBin('dc_1x_and_o15'),
      dcX2AndOver15: runBin('dc_x2_and_o15'),
    },
  }
}

export async function getRemoteOfiStatus() {
  const weights = loadOfiWeights()
  const liveProfiles = loadOfiLiveProfiles()
  const clubsSource = liveProfiles?.clubs || weights?.clubs || {}
  const base = {
    localModelLoaded: Boolean(weights),
    version: weights?.version || null,
    modelType: weights?.model_type || 'logistic_only',
    metrics: weights?.metrics || null,
    clubsIndexed: Object.keys(clubsSource).length,
    liveProfilesUpdatedAt: liveProfiles?.updated_at || null,
    remoteServerConnected: false,
  }

  const mlUrl = process.env.OFI_ML_URL
  if (!mlUrl) return base

  try {
    const resp = await fetch(`${mlUrl.replace(/\/$/, '')}/v1/health`, {
      signal: AbortSignal.timeout(2500),
    })
    if (resp.ok) {
      const json = await resp.json()
      return { ...base, remoteServerConnected: true, remoteHealth: json }
    }
  } catch {
    // fallback cleanly to local trained weights
  }
  return base
}
