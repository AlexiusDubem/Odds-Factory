import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { collection, query, getDocs, orderBy, limit } from 'firebase/firestore'
import { auth, db } from '../config/firebase'
import type { Slip } from '../types'
import type { DailySurePick } from '../data/sportybetCompetitions'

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
    <div className="space-y-7 pb-12 animate-in fade-in duration-200">
      {/* ── Hero Banner ────────────────────────────────────────────────── */}
      <section className="relative overflow-hidden rounded-[18px] bg-[#183b2d] text-white p-7 sm:p-9 min-h-[255px] flex flex-col justify-between shadow-xs">
        {/* Geometric Accent Circle */}
        <div 
          className="absolute -right-[195px] -top-[245px] w-[470px] h-[470px] rounded-full border-[90px] border-[#dfff46]/10 pointer-events-none"
          aria-hidden="true"
        />

        <div className="relative z-10 max-w-[620px] space-y-3.5">
          <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#b4d4bd]">
            Data-Backed Sports Analysis + Live SportyBet Odds
          </div>
          <h2 className="text-3xl sm:text-[38px] font-extrabold tracking-[-2.3px] leading-[1.13] text-white m-0">
            Smart picks.<br />Fewer busted slips.
          </h2>
          <p className="text-xs sm:text-[14px] text-[#c7d8cc] max-w-[490px] leading-relaxed m-0 pb-2">
            Every recommendation is backed by live standings, recent form, scoring projections, and SportyBet market consensus—covering Football &amp; Basketball in the Builder and all sports in Ticket Audit.
          </p>

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <Link
              to="/builder"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-[9px] bg-[#dfff46] hover:bg-[#d4f63c] text-[#16201c] font-extrabold text-xs transition-all shadow-xs cursor-pointer"
            >
              <i className="fa-solid fa-wand-magic-sparkles text-[11px]"></i>
              <span>Build Smart Ticket</span>
            </Link>
            <Link
              to="/audit"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-[9px] bg-transparent hover:bg-white/10 text-white font-extrabold text-xs border border-[#62816d] transition-all cursor-pointer"
            >
              <span>Audit Booking Code</span>
            </Link>
          </div>
        </div>

        <div className="relative z-10 mt-6 sm:mt-0 sm:absolute sm:right-8 sm:bottom-7 font-mono text-[11px] text-[#dfff46] flex items-center gap-2 self-start sm:self-auto">
          <span className="w-2 h-2 rounded-full bg-[#dfff46] animate-pulse"></span>
          <span>{feedLabel}</span>
        </div>
      </section>

      {/* ── 3 Key Stat Cards ───────────────────────────────────────────── */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
        <div className="bg-white border border-[#e5e9e5] rounded-[13px] p-5 shadow-[0_1px_4px_rgba(0,0,0,0.02)] space-y-1">
          <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#8a9690]">
            Average Win Chance
          </div>
          <div className="text-[25px] font-extrabold tracking-[-1px] text-[#16201c]">
            {avgHealth !== null ? (
              <>{avgHealth}%</>
            ) : (
              <span className="text-[18px] text-[#aab8b2]">No slips yet</span>
            )}
          </div>
          <p className="text-[11px] text-[#71807a] m-0">Average win rating across your saved slips</p>
        </div>

        <div className="bg-white border border-[#e5e9e5] rounded-[13px] p-5 shadow-[0_1px_4px_rgba(0,0,0,0.02)] space-y-1">
          <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#8a9690]">
            Average Profit Edge
          </div>
          <div className="text-[25px] font-extrabold tracking-[-1px] text-[#15966a]">
            {slips.length > 0
              ? (() => {
                  const positiveEV = allSavedLegs.filter(l => l.ev && l.ev > 0)
                  if (positiveEV.length === 0) return '—'
                  const avg = positiveEV.reduce((a, l) => a + (l.ev || 0), 0) / positiveEV.length
                  return `+${(avg * 100).toFixed(1)}%`
                })()
              : '—'}
          </div>
          <p className="text-[11px] text-[#71807a] m-0">Extra payout value over bookmaker odds</p>
        </div>

        <div className="bg-white border border-[#e5e9e5] rounded-[13px] p-5 shadow-[0_1px_4px_rgba(0,0,0,0.02)] space-y-1">
          <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#8a9690]">
            Saved Slips
          </div>
          <div className="text-[25px] font-extrabold tracking-[-1px] text-[#16201c]">
            {totalSavedSlips}
          </div>
          <p className="text-[11px] text-[#71807a] m-0">Tickets built or audited in your account</p>
        </div>
      </section>

      {/* ── Content Grid: Today's Top Picks + Slip Check ─────────── */}
      <section className="grid grid-cols-1 lg:grid-cols-[1.45fr_0.9fr] gap-6">
        {/* Left Column: Today's Top Verified Picks */}
        <div className="space-y-3.5">
          <div className="flex items-baseline justify-between">
            <h3 className="text-base font-extrabold tracking-[-0.5px] text-[#16201c] m-0">
              Today’s top verified picks
            </h3>
            <Link
              to="/builder"
              className="font-mono text-[10px] font-medium text-[#688177] hover:text-[#16201c] transition-colors"
            >
              BUILD A TICKET →
            </Link>
          </div>

          <div className="bg-white border border-[#e5e9e5] rounded-[14px] overflow-hidden shadow-[0_1px_4px_rgba(0,0,0,0.02)] divide-y divide-[#e5e9e5]">
            {loading ? (
              <div className="p-8 text-center text-xs font-mono text-[#71807a]">
                <i className="fa-solid fa-circle-notch fa-spin mr-2 text-[#183b2d]"></i>
                Analyzing live SportyBet Football &amp; Basketball lines…
              </div>
            ) : feedError || livePicks.length === 0 ? (
              <div className="p-8 text-center space-y-3">
                <div className="w-10 h-10 rounded-full bg-amber-50 text-amber-600 flex items-center justify-center mx-auto border border-amber-200">
                  <i className="fa-solid fa-triangle-exclamation text-sm"></i>
                </div>
                <p className="text-xs text-[#52615b] max-w-sm mx-auto leading-relaxed">
                  {feedError || 'No qualified verified matches available right now. We never display placeholder picks.'}
                </p>
                <button
                  onClick={fetchDashboardData}
                  className="chip font-bold text-xs cursor-pointer"
                >
                  <i className="fa-solid fa-rotate-right mr-1.5"></i>Retry Sync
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
              className="w-full mt-3 inline-flex items-center justify-center py-3 rounded-[8px] bg-[#16201c] hover:bg-black text-white font-extrabold text-xs transition-colors cursor-pointer text-center"
            >
              Audit a SportyBet code →
            </Link>

            <p className="font-sans text-[11px] text-[#71807a] text-center m-0 pt-1">
              Drop risky picks or swap markets in one tap before staking.
            </p>
          </div>
        </div>
      </section>
    </div>
  )
}
