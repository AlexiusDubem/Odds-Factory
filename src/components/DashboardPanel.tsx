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

    // 2. Fetch live OFI-verified picks from active bookmaker (SportyBet / Football.com)
    try {
      let activeBm = 'sportybet'
      try {
        activeBm = /^football/i.test(localStorage.getItem('odds_factory_bookmaker_pref') || '') ? 'football' : 'sportybet'
      } catch {}
      const qs = `duration=today&bookmaker=${encodeURIComponent(activeBm)}`
      const endpoints = import.meta.env.PROD
        ? [`/api/today-sure-picks?${qs}`]
        : [
            `/api/local/today-sure-picks?${qs}`,
            `/api/today-sure-picks?${qs}`,
            `http://localhost:3001/today-sure-picks?${qs}`,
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
    : 'LIVE OFI FOOTBALL FEED'

  return (
    <div className="space-y-4 pb-16 animate-in fade-in duration-200">
      <CompactBanner
        eyebrow={
          <>
            <span className="w-1.5 h-1.5 rounded-full bg-[#dfff46] animate-pulse" />
            <span>{feedLabel}</span>
          </>
        }
        title="Today's Board"
        actions={
          <Link
            to="/builder"
            className="h-9 px-4 rounded-[10px] bg-[#dfff46] hover:bg-[#d2f23a] text-[#0f1914] font-extrabold text-xs inline-flex items-center gap-1.5 no-underline transition-colors shadow-xs"
          >
            <UiIcon name="sparkle" size={14} />
            <span>Build Ticket</span>
          </Link>
        }
      />

      {/* ── Quick Action Workspace Strip ─────────────────────────────────── */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 sm:gap-3">
        {[
          { to: '/build', icon: 'picks' as const, title: 'Model Picks', desc: 'Build slips across all 14 football markets' },
          { to: '/rollover', icon: 'rollover' as const, title: 'Daily Rollover', desc: 'Compounding picks with direct SportyBet open' },
          { to: '/audit', icon: 'audit' as const, title: 'Audit Slip', desc: 'Check any code with OFI + live news scraper' },
        ].map((item) => (
          <Link
            key={item.to}
            to={item.to}
            className="group bg-white border border-[#dce2dc] hover:border-[#123326]/40 rounded-2xl p-3.5 flex items-center gap-3 no-underline transition-all shadow-[0_1px_2px_rgba(15,25,20,0.04)] hover:shadow-[0_4px_12px_rgba(15,25,20,0.07)]"
          >
            <div className="w-9 h-9 rounded-xl bg-[#e8f5ec] text-[#123326] group-hover:bg-[#123326] group-hover:text-[#dfff46] flex items-center justify-center shrink-0 transition-colors">
              <UiIcon name={item.icon} size={17} />
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-extrabold text-[#0f1914] leading-tight truncate">{item.title}</div>
              <div className="text-[11px] text-[#5d6e66] leading-snug truncate">{item.desc}</div>
            </div>
          </Link>
        ))}
      </section>

      {/* ── 3 Compact KPI Tiles ───────────────────────────────────────────── */}
      <section className="grid grid-cols-3 gap-2.5 sm:gap-3.5">
        <MetricTile
          label="Avg Est. Survival"
          value={avgHealth !== null ? `${avgHealth}%` : '—'}
        />
        <MetricTile
          label="Avg Model−Book Diff"
          tone="emerald"
          value={
            slips.length > 0 && allSavedLegs.length > 0
              ? (() => {
                  const rated = allSavedLegs.filter((l) => typeof l.probability === 'number' && l.odds > 1)
                  if (rated.length === 0) return '—'
                  const avg = rated.reduce((a, l) => {
                    const p = l.probability > 1 ? l.probability / 100 : l.probability
                    return a + (p - 1 / l.odds)
                  }, 0) / rated.length
                  return `${avg >= 0 ? '+' : ''}${(avg * 100).toFixed(1)}%`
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
                <span>Syncing OFI Football markets…</span>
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
                const prob = typeof pick.probability === 'number' && pick.probability > 0 ? pick.probability : null
                const impliedProb = pick.odds > 1 ? 1 / pick.odds : 0
                const edge = prob !== null ? prob - impliedProb : 0
                const isSafeBanker = prob !== null && prob >= 0.78

                return (
                  <article
                    key={pick.id}
                    onClick={() => navigate('/build')}
                    className="p-4 sm:p-5 hover:bg-[#fbfcf9] transition-colors cursor-pointer grid grid-cols-[1fr_auto] gap-3.5 items-center"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="font-mono text-[10px] uppercase text-[#85918b]">
                        {pick.country || 'Football'} · {pick.league || 'League'} · {pick.kickoff || 'Today'}
                      </div>
                      <div className="font-extrabold text-[14px] tracking-[-0.25px] text-[#16201c] truncate">
                        {pick.homeTeam} <span className="text-[#a2aca6] font-normal text-xs">vs</span> {pick.awayTeam}
                      </div>
                      <div className="text-[11px] text-[#71807a]">
                        Pick: <strong className="text-[#16201c] font-semibold">{pick.market}</strong>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap font-mono text-[10px] text-[#52615b] pt-0.5">
                        <span className="bg-[#f0f4f1] px-1.5 py-0.5 rounded">
                          Model Est.: <b>{prob !== null ? `${Math.round(prob * 100)}%` : 'not rated'}</b>
                        </span>
                        <span className="bg-[#f0f4f1] px-1.5 py-0.5 rounded">
                          Book Implied: <b>{impliedProb > 0 ? `${Math.round(impliedProb * 100)}%` : '—'}</b>
                        </span>
                        <span className="bg-[#f0f4f1] text-[#3d5248] px-1.5 py-0.5 rounded font-semibold">
                          Diff: {edge >= 0 ? `+${(edge * 100).toFixed(1)}%` : `${(edge * 100).toFixed(1)}%`}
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
                        {isSafeBanker ? 'LOWER ODDS' : 'STANDARD'}
                      </span>
                    </div>
                  </article>
                )
              })
            )}

            <div className="p-3 bg-[#f7f8f4] text-[10px] text-[#71807a] leading-relaxed">
              <strong className="text-[#16201c]">Notice:</strong> Analytical estimates combine live standings, web form/news, and OFI model calibration{optaTelemetry.skipped > 0 ? ` (${optaTelemetry.skipped} unverified matches skipped)` : ''}. No outcome is guaranteed.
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
                <span className="text-[#52615b]">Audit coverage</span>
                <b className="font-mono text-[11px] text-[#15966a] font-bold">ALL FOOTBALL</b>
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
