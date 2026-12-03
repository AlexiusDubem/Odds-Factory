import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { auth, db, isFirebaseConfigured } from '../config/firebase'
import { signOut } from 'firebase/auth'
import { collection, getDocs, limit, orderBy, query } from 'firebase/firestore'
import type { Slip } from '../types'

const ADMIN_EMAIL = 'alexiusdubem7@gmail.com'
const PREFS_KEY = 'odds_factory_user_prefs'

type RiskPref = 'banker' | 'balanced' | 'high_yield'

export const ProfilePanel = () => {
  const user = auth.currentUser
  const isAdmin = Boolean(user?.email && user.email.toLowerCase().trim() === ADMIN_EMAIL)

  const [riskPref, setRiskPref] = useState<RiskPref>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
      return (saved.riskPref as RiskPref) || 'balanced'
    } catch {
      return 'balanced'
    }
  })
  const [savedSlips, setSavedSlips] = useState<Slip[]>([])

  useEffect(() => {
    if (!auth.currentUser || !isFirebaseConfigured) return
    const loadStats = async () => {
      try {
        const snap = await getDocs(query(collection(db, 'users', auth.currentUser!.uid, 'slips'), orderBy('createdAt', 'desc'), limit(25)))
        const list: Slip[] = []
        snap.forEach((doc) => list.push({ id: doc.id, ...doc.data() } as Slip))
        setSavedSlips(list)
      } catch (e) {
        console.warn('Profile stats fetch failed:', e)
      }
    }
    loadStats()
  }, [])

  const updateRiskPref = (next: RiskPref) => {
    setRiskPref(next)
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ riskPref: next }))
    } catch {}
  }

  const allLegs = savedSlips.flatMap((s) => s.legs || [])
  const avgWinChance = savedSlips.length > 0
    ? Math.round(savedSlips.reduce((sum, s) => sum + (s.survivalProbability || 0), 0) / savedSlips.length)
    : null
  const favoriteMarket = (() => {
    if (allLegs.length === 0) return 'Not enough slips yet'
    const counts = new Map<string, number>()
    for (const l of allLegs) {
      const key = (l.market || '1X2').split(' (')[0].trim()
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    let best = 'Double Chance / Goals'
    let bestCount = 0
    counts.forEach((c, k) => {
      if (c > bestCount) { best = k; bestCount = c }
    })
    return best
  })()

  const handleLogout = () => {
    if (confirm('Are you sure you want to log out of Odds Factory?')) {
      if (isFirebaseConfigured) {
        signOut(auth)
      } else {
        window.location.reload()
      }
    }
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto pb-16 font-sans animate-in fade-in duration-300">
      {/* ── Page Intro ──────────────────────────────────────────────────── */}
      <section className="space-y-2">
        <div className="font-mono text-[10px] uppercase font-bold tracking-[0.08em] text-[#84918a]">
          Account & Settings
        </div>
        <h2 className="text-3xl sm:text-4xl font-extrabold tracking-[-1.5px] text-[#16201c] leading-[1.12]">
          Your betting profile.
        </h2>
        <p className="text-xs sm:text-sm text-[#71807a] max-w-xl leading-relaxed">
          Set your preferred betting style, review your slip history stats, and manage your account.
        </p>
      </section>

      {/* ── User Identity Card ─────────────────────────────────────────── */}
      <div className="bg-white border border-zinc-200/80 rounded-[32px] p-6 sm:p-8 shadow-[0_2px_20px_rgba(0,0,0,0.02)] relative overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6">
          <div className="flex items-center gap-4">
            <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-zinc-950 text-white font-black text-xl sm:text-2xl flex items-center justify-center shadow-md shrink-0">
              {user?.displayName?.[0] || user?.email?.[0]?.toUpperCase() || 'P'}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap mb-1">
                <span className="text-[10px] font-black uppercase tracking-wider bg-emerald-50 text-emerald-800 border border-emerald-200 px-2.5 py-0.5 rounded-full inline-flex items-center gap-1">
                  <i className="fa-solid fa-crown text-[9px] text-amber-500"></i>
                  Pro Member
                </span>
                <span className="text-[10px] font-bold text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded-full">
                  {savedSlips.length} Saved {savedSlips.length === 1 ? 'Ticket' : 'Tickets'}
                </span>
              </div>
              <h2 className="text-xl sm:text-2xl font-black text-zinc-950 truncate">
                {user?.displayName || (user?.email ? user.email.split('@')[0] : 'Odds Factory Punter')}
              </h2>
              <p className="text-xs text-zinc-400 font-mono mt-0.5 truncate">
                {user?.email || 'guest@oddsfactory.local'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={handleLogout}
              className="py-2.5 px-4 bg-zinc-100 hover:bg-rose-50 hover:text-rose-600 text-zinc-700 text-xs font-bold rounded-xl transition-all flex items-center gap-2 cursor-pointer border border-zinc-200/60"
            >
              <i className="fa-solid fa-arrow-right-from-bracket text-xs"></i>
              <span>Log Out</span>
            </button>
          </div>
        </div>
      </div>

      {/* ── Admin Command Card (Strictly for alexiusdubem7@gmail.com) ── */}
      {isAdmin && (
        <div className="bg-[#183b2d] border border-[#2d5543] rounded-[24px] p-6 sm:p-7 shadow-sm text-white flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-mono uppercase tracking-wider bg-black/30 text-[#dfff46] px-2.5 py-0.5 rounded-full flex items-center gap-1.5 border border-[#dfff46]/20">
                <i className="fa-solid fa-shield-halved text-[9px]"></i>
                Superadmin Clearance
              </span>
            </div>
            <h3 className="text-lg font-extrabold text-white tracking-tight">
              Platform Command Center
            </h3>
            <p className="text-xs text-[#b4d4bd] font-medium">
              Monitor active users, live feed health, flagged traps, and send announcements.
            </p>
          </div>

          <Link
            to="/control"
            className="py-3 px-5 bg-[#dfff46] hover:bg-[#d4f53f] text-[#16201c] font-extrabold text-xs rounded-xl transition-all flex items-center justify-center gap-2 shrink-0 shadow-xs"
          >
            <i className="fa-solid fa-sliders text-xs"></i>
            <span>Open Command Center</span>
          </Link>
        </div>
      )}

      {/* ── Two-Column Stats Bento ─────────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* Betting Style & Live Account Summary */}
        <div className="bg-white border border-zinc-200/80 rounded-[32px] p-6 shadow-[0_2px_16px_rgba(0,0,0,0.02)] space-y-4">
          <h3 className="text-xs font-black uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
            <i className="fa-solid fa-sliders text-emerald-600"></i>
            Preferred Risk Style
          </h3>

          <div className="grid grid-cols-3 gap-2">
            {([
              { key: 'banker', label: 'Conservative', hint: 'Higher est. hit rate' },
              { key: 'balanced', label: 'Balanced', hint: 'Value + safety' },
              { key: 'high_yield', label: 'Big Payout', hint: 'Higher odds' },
            ] as const).map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => updateRiskPref(opt.key)}
                className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                  riskPref === opt.key
                    ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs'
                    : 'bg-zinc-50 text-zinc-700 border-zinc-200/70 hover:bg-zinc-100'
                }`}
              >
                <div className="text-xs font-extrabold">{opt.label}</div>
                <div className={`text-[10px] ${riskPref === opt.key ? 'text-[#dfff46]' : 'text-zinc-400'}`}>{opt.hint}</div>
              </button>
            ))}
          </div>

          <div className="space-y-3 pt-1">
            <div>
              <div className="flex justify-between text-xs font-bold text-zinc-600 mb-1">
                <span>Average Slip Win Chance</span>
                <span className="text-emerald-600 font-black">{avgWinChance !== null ? `${avgWinChance}%` : 'No slips yet'}</span>
              </div>
              <div className="h-2 bg-zinc-100 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-500 rounded-full transition-all"
                  style={{ width: `${avgWinChance !== null ? Math.min(100, Math.max(8, avgWinChance)) : 0}%` }}
                />
              </div>
            </div>

            <div className="flex justify-between items-center text-xs font-bold text-zinc-600 pt-1">
              <span>Most Picked Market</span>
              <span className="text-indigo-600 font-black truncate max-w-[180px]">{favoriteMarket}</span>
            </div>

            <div className="flex justify-between items-center text-xs font-bold text-zinc-600">
              <span>Sport Coverage</span>
              <span className="text-blue-600 font-black">Football &amp; Basketball (Builder) · All Sports (Audit)</span>
            </div>
          </div>
        </div>

        {/* Subscription & Capabilities */}
        <div className="bg-white border border-zinc-200/80 rounded-[32px] p-6 shadow-[0_2px_16px_rgba(0,0,0,0.02)] space-y-4">
          <h3 className="text-xs font-black uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
            <i className="fa-solid fa-layer-group text-blue-600"></i>
            Included Tools
          </h3>

          <div className="space-y-2 text-xs font-semibold">
            <div className="flex items-center justify-between p-2.5 bg-zinc-50 rounded-xl border border-zinc-200/60">
              <span className="text-zinc-700">SportyBet Instant Booking</span>
              <span className="text-emerald-700 font-bold flex items-center gap-1">
                <i className="fa-solid fa-check text-[10px]"></i> Unlimited
              </span>
            </div>
            <div className="flex items-center justify-between p-2.5 bg-zinc-50 rounded-xl border border-zinc-200/60">
              <span className="text-zinc-700">Live Stats &amp; Odds Audit</span>
              <span className="text-emerald-700 font-bold flex items-center gap-1">
                <i className="fa-solid fa-check text-[10px]"></i> Active
              </span>
            </div>
            <div className="flex items-center justify-between p-2.5 bg-zinc-50 rounded-xl border border-zinc-200/60">
              <span className="text-zinc-700">One-Click Audit Market Swap</span>
              <span className="text-emerald-700 font-bold flex items-center gap-1">
                <i className="fa-solid fa-check text-[10px]"></i> Enabled
              </span>
            </div>
            <div className="flex items-center justify-between p-2.5 bg-zinc-50 rounded-xl border border-zinc-200/60">
              <span className="text-zinc-700">Full SportyBet Market Access</span>
              <span className="text-emerald-700 font-bold flex items-center gap-1">
                <i className="fa-solid fa-check text-[10px]"></i> 1UP, 2UP, Combos & More
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
