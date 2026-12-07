import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { collection, query, getDocs, orderBy, limit } from 'firebase/firestore'
import { auth, db } from '../config/firebase'
import type { Slip } from '../types'
import type { DailySurePick } from '../data/sportybetCompetitions'
import { CompactBanner, MetricTile, UiIcon } from './ui/PremiumPrimitives'

interface Props {
  onLoadSlip?: (slip: Slip) => void
}

export const DashboardPanel = ({ }: Props) => {
  const navigate = useNavigate()
  const [slips, setSlips] = useState<Slip[]>([])
  const [livePicks, setLivePicks] = useState<DailySurePick[]>([])
  const [loading, setLoading] = useState(true)
  const [feedError, setFeedError] = useState<string | null>(null)
  const [optaTelemetry, setOptaTelemetry] = useState<{ fixtures: number; skipped: number }>({ fixtures: 0, skipped: 0 })
  const [feedFetchedAt, setFeedFetchedAt] = useState<string | null>(null)

  const fetchDashboardData = useCallback(async () => {
    setLoading(true)
    setFeedError(null)

    // 1. Fetch user's saved slips
    if (auth.currentUser) {
      try {
        const slipsRef = collection(db, 'users', auth.currentUser.uid, 'slips')
        const snap = await getDocs(query(slipsRef, orderBy('createdAt', 'desc'), limit(10)))
        const fetchedSlips: Slip[] = []
        snap.forEach((doc) => {
          fetchedSlips.push({ id: doc.id, ...doc.data() } as Slip)
        })
        setSlips(fetchedSlips)
      } catch (err) {
        console.warn('Dashboard slips fetch error:', err)
      }
    }

    // 2. Fetch live Opta-verified SportyBet sure picks (STRICT NO-FALLBACK)
    try {
      const endpoints = [
        '/api/local/today-sure-picks?duration=today',
        '/api/today-sure-picks?duration=today',
        'http://localhost:3001/today-sure-picks?duration=today',
      ]
      for (const url of endpoints) {
        const res = await fetch(url).catch(() => null)
        if (res && res.ok) {
          const data = await res.json()
          if (data.success && Array.isArray(data.picks)) {
            setLivePicks(data.picks.slice(0, 5))
            setOptaTelemetry({
              fixtures: data.optaVerifiedFixtures || 0,
              skipped: data.skippedNoDataFixtures || 0,
            })
            if (data.fetchedAt) setFeedFetchedAt(data.fetchedAt)
            if (data.picks.length === 0) {
              setFeedError('No qualified upcoming matches are available right now.')
            }
            setLoading(false)
            return
          }
        }
      }
      setLivePicks([])
      setFeedError('Could not connect to live SportyBet & stats feed. Click Retry to sync.')
    } catch {
      setLivePicks([])
      setFeedError('Unable to reach live match analysis feed.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchDashboardData()
  }, [fetchDashboardData])

  const avgHealth =
    slips.length > 0
      ? (slips.reduce((acc, s) => acc + (s.survivalProbability || 0), 0) / slips.length).toFixed(1)
      : null

  const totalSavedSlips = slips.length

  // Derive real slip metrics for right-hand benchmark card
  const allSavedLegs = slips.flatMap((s) => s.legs || [])
  const optaBackedLegs = allSavedLegs.filter((l) => l.hasOptaData).length
  const avgLegsPerSlip = slips.length > 0 ? (allSavedLegs.length / slips.length).toFixed(1) : '—'

  // Conic gradient degree for the health meter
  const healthNumber = avgHealth !== null ? parseFloat(avgHealth) : 0
  const deg = Math.round((healthNumber / 100) * 360)

  // Format the feed timestamp for the live badge
  const feedLabel = feedFetchedAt
    ? `Synced ${new Date(feedFetchedAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' })} · ${optaTelemetry.fixtures} matches`
    : 'LIVE FOOTBALL & BASKETBALL FEED'

  return (
    <div className="space-y-4 pb-16 animate-in fade-in duration-200">
      <CompactBanner
        eyebrow={
          <>
            <span className="w-1.5 h-1.5 rounded-full bg-[#dfff46] animate-pulse" />
            <span>{feedLabel}</span>
          </>
        }
        title="Smart analytics. Cleaner slips."
        subtitle="Calibrated Football & Basketball selections + multi-sport code auditing."
        actions={
          <>
            <Link
              to="/builder"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-extrabold text-xs shadow-xs"
            >
              <UiIcon name="picks" size={14} />
              <span>Model Picks</span>
            </Link>
            <Link
              to="/rollover"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-xs border border-white/15"
            >
              <UiIcon name="rollover" size={14} />
              <span>Rollover</span>
            </Link>
            <Link
              to="/audit"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-transparent hover:bg-white/10 text-white font-bold text-xs border border-[#62816d]"
            >
              <UiIcon name="audit" size={14} />
              <span>Audit</span>
            </Link>
          </>
        }
      />

      {/* ── 3 Compact KPI Tiles ───────────────────────────────────────────── */}
      <section className="grid grid-cols-3 gap-2.5 sm:gap-3.5">
        <MetricTile
          label="Avg Hit Rate"
          value={avgHealth !== null ? `${avgHealth}%` : '—'}
        />
        <MetricTile
          label="Avg Edge"
          tone="emerald"
          value={
            slips.length > 0
              ? (() => {
                  const positiveEV = allSavedLegs.filter(l => l.ev && l.ev > 0)
                  if (positiveEV.length === 0) return '—'
                  const avg = positiveEV.reduce((a, l) => a + (l.ev || 0), 0) / positiveEV.length
                  return `+${(avg * 100).toFixed(1)}%`
                })()
              : '—'
          }
        />
        <MetricTile label="Saved Slips" value={totalSavedSlips} />
      </section>

      {/* ── Content Grid: Today's Top Picks + Slip Check ─────────── */}
      <section className="grid grid-cols-1 lg:grid-cols-[1.45fr_0.9fr] gap-4">
        {/* Left Column: Today's Top Verified Picks */}
        <div className="space-y-2.5">
          <div className="flex items-baseline justify-between">
            <h3 className="text-sm font-extrabold tracking-tight text-[#16201c] m-0">
              Top Model Selections
            </h3>
            <Link
              to="/builder"
              className="font-mono text-[10px] font-bold text-[#688177] hover:text-[#16201c]"
            >
              BUILD TICKET →
            </Link>
          </div>

          <div className="bg-white border border-[#e5e9e5] rounded-2xl overflow-hidden shadow-2xs divide-y divide-[#e5e9e5]">
            {loading ? (
              <div className="p-6 text-center text-xs font-mono text-[#71807a] flex items-center justify-center gap-2">
                <UiIcon name="refresh" size={14} className="animate-spin text-[#183b2d]" />
                <span>Syncing Football &amp; Basketball markets…</span>
              </div>
            ) : feedError || livePicks.length === 0 ? (
              <div className="p-6 text-center space-y-2.5">
                <div className="w-9 h-9 rounded-full bg-amber-50 text-amber-600 flex items-center justify-center mx-auto border border-amber-200">
                  <UiIcon name="warning" size={16} />
                </div>
                <p className="text-xs text-[#52615b] max-w-sm mx-auto">
                  {feedError || 'No qualifying matches right now.'}
                </p>
                <button
                  onClick={fetchDashboardData}
                  className="chip font-bold text-xs cursor-pointer"
                >
                  <UiIcon name="refresh" size={12} /> Retry
                </button>
              </div>
            ) : (
              livePicks.map((pick) => {
                const prob = pick.probability || 0.75
                const impliedProb = 1 / pick.odds
                const edge = prob - impliedProb
                const isSafeBanker = prob >= 0.78

                return (
                  <article
                    key={pick.id}
                    onClick={() => navigate('/builder')}
                    className="p-4 sm:p-5 hover:bg-[#fbfcf9] transition-colors cursor-pointer grid grid-cols-[1fr_auto] gap-3.5 items-center"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="font-mono text-[10px] uppercase text-[#85918b]">
                        {pick.sport === 'basketball' ? 'Basketball' : (pick.country || 'Football')} · {pick.league || 'League'} · {pick.kickoff || 'Today'}
                      </div>
                      <div className="font-extrabold text-[14px] tracking-[-0.25px] text-[#16201c] truncate">
                        {pick.homeTeam} <span className="text-[#a2aca6] font-normal text-xs">vs</span> {pick.awayTeam}
                      </div>
                      <div className="text-[11px] text-[#71807a]">
                        Pick: <strong className="text-[#16201c] font-semibold">{pick.market}</strong>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap font-mono text-[10px] text-[#52615b] pt-0.5">
                        <span className="bg-[#f0f4f1] px-1.5 py-0.5 rounded">
                          Win Chance: <b>{Math.round(prob * 100)}%</b>
                        </span>
                        <span className="bg-[#f0f4f1] px-1.5 py-0.5 rounded">
                          Bookie Odds Say: <b>{Math.round(impliedProb * 100)}%</b>
                        </span>
                        <span className="bg-[#e9f7e4] text-[#15966a] px-1.5 py-0.5 rounded font-bold">
                          Edge: {edge >= 0 ? `+${(edge * 100).toFixed(1)}%` : `${(edge * 100).toFixed(1)}%`}
                        </span>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <b className="font-mono text-lg font-bold text-[#16201c] block">
                        @{pick.odds.toFixed(2)}
                      </b>
                      <span
                        className={`inline-block font-mono text-[9px] font-semibold px-2 py-0.5 rounded-[5px] mt-1 ${
                          isSafeBanker
                            ? 'bg-[#e9f7e4] text-[#287252]'
                            : 'bg-[#f0f4f1] text-[#3d5248]'
                        }`}
                      >
                        {isSafeBanker ? 'HIGH PROBABILITY' : 'VALUE PLAY'}
                      </span>
                    </div>
                  </article>
                )
              })
            )}

            <div className="p-3 bg-[#f7f8f4] text-[10px] text-[#71807a] leading-relaxed">
              <strong className="text-[#16201c]">Copy-Trade Disclaimer:</strong> Analytical estimates combine live standings, form, and market-implied pricing{optaTelemetry.skipped > 0 ? ` (${optaTelemetry.skipped} unverified matches were excluded)` : ''}. No outcome is guaranteed; copying any model selection is strictly voluntary and at your own risk.
            </div>
          </div>
        </div>

        {/* Right Column: Slip Health Benchmark Card */}
        <div className="space-y-3.5">
          <div className="flex items-baseline justify-between">
            <h3 className="text-base font-extrabold tracking-[-0.5px] text-[#16201c] m-0">
              Your slip summary
            </h3>
            <Link
              to="/audit"
              className="font-mono text-[10px] font-medium text-[#688177] hover:text-[#16201c] transition-colors"
            >
              AUDIT A CODE →
            </Link>
          </div>

          <div className="bg-white border border-[#e5e9e5] rounded-[14px] p-5 sm:p-6 shadow-[0_1px_4px_rgba(0,0,0,0.02)] space-y-4">
            <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#8a9690]">
              Saved ticket check
            </div>

            {/* Circular Meter Ring */}
            <div className="relative my-4 flex justify-center items-center">
              <div 
                className="w-[116px] h-[116px] rounded-full grid place-items-center relative"
                style={{
                  background: `conic-gradient(#dfff46 0 ${deg}deg, #e9eee9 ${deg}deg 360deg)`
                }}
              >
                <div className="absolute w-[94px] h-[94px] rounded-full bg-white"></div>
                <div className="absolute inset-0 flex flex-col justify-center items-center text-center">
                  <span className="text-2xl font-extrabold tracking-[-1px] text-[#16201c] leading-none">
                    {avgHealth !== null ? `${Math.round(healthNumber)}%` : '—'}
                  </span>
                  <small className="font-mono text-[9px] text-[#71807a] uppercase tracking-normal mt-0.5">
                    {avgHealth !== null ? 'AVG WIN CHANCE' : 'NO SLIPS YET'}
                  </small>
                </div>
              </div>
            </div>

            {/* Real Computed Metrics */}
            <div className="divide-y divide-[#e5e9e5] pt-1 text-xs">
              <div className="flex justify-between items-center py-2.5">
                <span className="text-[#52615b]">Average games per slip</span>
                <b className="font-mono text-[11px] text-[#16201c] font-bold">{avgLegsPerSlip}</b>
              </div>
              <div className="flex justify-between items-center py-2.5">
                <span className="text-[#52615b]">Data-checked games</span>
                <b className="font-mono text-[11px] text-[#15966a] font-bold">
                  {allSavedLegs.length > 0 ? `${optaBackedLegs}/${allSavedLegs.length}` : '—'}
                </b>
              </div>
              <div className="flex justify-between items-center py-2.5">
                <span className="text-[#52615b]">Audit sport coverage</span>
                <b className="font-mono text-[11px] text-[#15966a] font-bold">ALL SPORTS</b>
              </div>
            </div>

            <Link
              to="/audit"
              className="w-full mt-2 inline-flex items-center justify-center py-2.5 rounded-xl bg-[#16201c] hover:bg-black text-white font-extrabold text-xs transition-colors cursor-pointer text-center"
            >
              Audit Booking Code →
            </Link>
          </div>
        </div>
      </section>
    </div>
  )
}
