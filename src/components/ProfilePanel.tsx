import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { auth, db, isFirebaseConfigured } from '../config/firebase'
import { signOut } from 'firebase/auth'
import { collection, getDocs, limit, orderBy, query } from 'firebase/firestore'
import type { Slip } from '../types'
import { CompactBanner, UiIcon } from './ui/PremiumPrimitives'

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
    <div className="space-y-4 max-w-4xl mx-auto pb-16 font-sans animate-in fade-in duration-300">
      <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-zinc-950 text-white font-black text-lg flex items-center justify-center shadow-xs shrink-0">
            {user?.displayName?.[0] || user?.email?.[0]?.toUpperCase() || 'P'}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap mb-0.5">
              <span className="text-[10px] font-black uppercase tracking-wider bg-emerald-50 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                <UiIcon name="crown" size={11} className="text-amber-500" />
                Pro Member
              </span>
              <span className="text-[10px] font-bold text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded-full">
                {savedSlips.length} Saved
              </span>
            </div>
            <h2 className="text-lg sm:text-xl font-black text-zinc-950 truncate m-0">
              {user?.displayName || (user?.email ? user.email.split('@')[0] : 'Odds Factory User')}
            </h2>
            <p className="text-[11px] text-zinc-400 font-mono mt-0.5 truncate m-0">
              {user?.email || 'guest@oddsfactory.local'}
            </p>
          </div>
        </div>

        <button
          onClick={handleLogout}
          className="py-2 px-3.5 bg-zinc-100 hover:bg-rose-50 hover:text-rose-600 text-zinc-700 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 cursor-pointer border border-zinc-200/60 shrink-0"
        >
          <UiIcon name="logout" size={14} />
          <span>Log Out</span>
        </button>
      </div>

      {isAdmin && (
        <CompactBanner
          eyebrow={
            <>
              <UiIcon name="admin" size={12} />
              <span>Superadmin</span>
            </>
          }
          title="Command Center"
          subtitle="Monitor active telemetry, flagged markets, and broadcasts."
          actions={
            <Link
              to="/control"
              className="py-2 px-4 bg-[#dfff46] hover:bg-[#d4f53f] text-[#16201c] font-extrabold text-xs rounded-xl flex items-center gap-1.5 shadow-xs"
            >
              <UiIcon name="sliders" size={14} />
              <span>Open Controls</span>
            </Link>
          }
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-3.5">
          <h3 className="text-xs font-black uppercase tracking-wider text-zinc-400 flex items-center gap-1.5 m-0">
            <UiIcon name="sliders" size={14} className="text-emerald-600" />
            <span>Preferred Style</span>
          </h3>

          <div className="grid grid-cols-3 gap-2">
            {([
              { key: 'banker', label: 'Conservative', hint: 'Lower risk' },
              { key: 'balanced', label: 'Balanced', hint: 'Value mix' },
              { key: 'high_yield', label: 'High Yield', hint: 'Higher odds' },
            ] as const).map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => updateRiskPref(opt.key)}
                className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                  riskPref === opt.key
                    ? 'bg-[#183b2d] text-white border-[#183b2d] shadow-xs'
                    : 'bg-zinc-50 text-zinc-700 border-zinc-200/70 hover:bg-zinc-100'
                }`}
              >
                <div className="text-[11px] font-extrabold">{opt.label}</div>
                <div className={`text-[10px] ${riskPref === opt.key ? 'text-[#dfff46]' : 'text-zinc-400'}`}>{opt.hint}</div>
              </button>
            ))}
          </div>

          <div className="space-y-2.5 pt-1">
            <div>
              <div className="flex justify-between text-xs font-bold text-zinc-600 mb-1">
                <span>Avg Slip Hit Rate</span>
                <span className="text-emerald-600 font-black">{avgWinChance !== null ? `${avgWinChance}%` : '—'}</span>
              </div>
              <div className="h-1.5 bg-zinc-100 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-500 rounded-full transition-all"
                  style={{ width: `${avgWinChance !== null ? Math.min(100, Math.max(8, avgWinChance)) : 0}%` }}
                />
              </div>
            </div>

            <div className="flex justify-between items-center text-xs font-bold text-zinc-600">
              <span>Top Market</span>
              <span className="text-indigo-600 font-black truncate max-w-[160px]">{favoriteMarket}</span>
            </div>
          </div>
        </div>

        <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-3">
          <h3 className="text-xs font-black uppercase tracking-wider text-zinc-400 flex items-center gap-1.5 m-0">
            <UiIcon name="stack" size={14} className="text-blue-600" />
            <span>Included Tools</span>
          </h3>

          <div className="space-y-1.5 text-xs font-semibold">
            {[
              { label: 'SportyBet Booking', tag: 'Unlimited' },
              { label: 'Live Odds Audit', tag: 'Active' },
              { label: 'Market Swapper', tag: 'Enabled' },
              { label: 'Rollover & Analyst', tag: 'Enabled' },
            ].map((item) => (
              <div key={item.label} className="flex items-center justify-between p-2 bg-zinc-50 rounded-xl border border-zinc-200/60">
                <span className="text-zinc-700">{item.label}</span>
                <span className="text-emerald-700 font-bold inline-flex items-center gap-1">
                  <UiIcon name="check" size={12} /> {item.tag}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
