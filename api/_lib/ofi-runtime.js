/**
 * Odds Factory Intelligence (OFI) — Runtime Inference Bridge
 *
 * Executes trained calibrated OFI weights (`ofi_model_weights.json`, exported from Python
 * `ofi_ml.train`) directly inside Node serverless endpoints in <1ms, and optionally
 * queries a live Python FastAPI OFI server when `process.env.OFI_ML_URL` is configured.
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

let cachedWeights = null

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

function normalizeTeamKey(name = '') {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function lookupClubProfile(clubs = {}, teamName = '') {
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

export function predictFixtureWithOFI(homeTeam = '', awayTeam = '', leagueKey = '', liveOpta = null) {
  const weights = loadOfiWeights()
  if (!weights || !weights.scaler || !weights.models) return null

  const clubs = weights.clubs || {}
  const hc = lookupClubProfile(clubs, homeTeam)
  const ac = lookupClubProfile(clubs, awayTeam)

  const hElo = hc?.elo ?? 1500
  const aElo = ac?.elo ?? 1500
  const eloDiff = (hElo + 55 - aElo) / 400
  const eloSum = (hElo + aElo - 3000) / 400

  const lgGoals =
    weights.leagues?.[leagueKey]?.avg_goals ??
    liveOpta?.leagueAvgGoals ??
    2.62
  const halfLg = lgGoals / 2

  // Blend trained historical team profile with live season stats if available
  const hGf = liveOpta?.homeXgPerGame != null && hc?.gf != null
    ? 0.58 * liveOpta.homeXgPerGame + 0.42 * hc.gf
    : (liveOpta?.homeXgPerGame ?? hc?.gf ?? halfLg * 1.08)
  const hGa = liveOpta?.homeXgaPerGame != null && hc?.ga != null
    ? 0.58 * liveOpta.homeXgaPerGame + 0.42 * hc.ga
    : (liveOpta?.homeXgaPerGame ?? hc?.ga ?? halfLg * 0.92)
  const aGf = liveOpta?.awayXgPerGame != null && ac?.gf != null
    ? 0.58 * liveOpta.awayXgPerGame + 0.42 * ac.gf
    : (liveOpta?.awayXgPerGame ?? ac?.gf ?? halfLg * 0.94)
  const aGa = liveOpta?.awayXgaPerGame != null && ac?.ga != null
    ? 0.58 * liveOpta.awayXgaPerGame + 0.42 * ac.ga
    : (liveOpta?.awayXgaPerGame ?? ac?.ga ?? halfLg * 1.06)

  const expH = Math.max(0.35, Math.min(3.8, ((hGf * aGa) / Math.max(0.75, halfLg)) * (1.05 + 0.14 * eloDiff)))
  const expA = Math.max(0.30, Math.min(3.5, ((aGf * hGa) / Math.max(0.75, halfLg)) * (0.95 - 0.14 * eloDiff)))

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
    hc?.btts ?? 0.5,
    ac?.btts ?? 0.5,
    hc?.o15 ?? 0.72,
    ac?.o15 ?? 0.72,
    hc?.pts ?? 1.45,
    ac?.pts ?? 1.25,
    lgGoals,
    0.0,
  ]

  const mean = weights.scaler.mean || []
  const scale = weights.scaler.scale || []
  const scaled = vec.map((v, i) => (v - (mean[i] || 0)) / (scale[i] || 1))

  const m1x2 = weights.models.res_1x2
  const logits1x2 = m1x2.weights.map((row, idx) => dot(row, scaled) + (m1x2.bias[idx] || 0))
  const [pH, pD, pA] = softmax(logits1x2)

  const runBin = (key) => {
    const head = weights.models[key]
    if (!head) return null
    return sigmoid(dot(head.weights, scaled) + (head.bias || 0))
  }

  return {
    version: weights.version || 'ofi-v1',
    metrics: weights.metrics || null,
    homeElo: hElo,
    awayElo: aElo,
    knownHome: Boolean(hc),
    knownAway: Boolean(ac),
    knownClubsMatched: Boolean(hc && ac),
    knownAnyClub: Boolean(hc || ac),
    expectedHomeGoals: Number(expH.toFixed(2)),
    expectedAwayGoals: Number(expA.toFixed(2)),
    expectedTotalGoals: Number((expH + expA).toFixed(2)),
    projectedCorners: Number(((hc?.crn ?? 5.0) + (ac?.crn ?? 4.6)).toFixed(1)),
    projectedCards: Number(((hc?.crd ?? 2.0) + (ac?.crd ?? 2.1)).toFixed(1)),
    probs: {
      homeWin: Number(pH.toFixed(4)),
      draw: Number(pD.toFixed(4)),
      awayWin: Number(pA.toFixed(4)),
      dc1X: Number((pH + pD).toFixed(4)),
      dcX2: Number((pD + pA).toFixed(4)),
      dc12: Number((pH + pA).toFixed(4)),
      over05: runBin('o05'),
      over15: runBin('o15'),
      over25: runBin('o25'),
      over35: runBin('o35'),
      bttsYes: runBin('btts'),
      htOver05: runBin('ht_o05'),
    },
  }
}

export async function getRemoteOfiStatus() {
  const weights = loadOfiWeights()
  const base = {
    localModelLoaded: Boolean(weights),
    version: weights?.version || null,
    metrics: weights?.metrics || null,
    clubsIndexed: weights?.clubs ? Object.keys(weights.clubs).length : 0,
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
