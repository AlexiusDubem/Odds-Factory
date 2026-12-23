import { useState, useEffect } from 'react'
import { Routes, Route, NavLink, Navigate, useNavigate, useLocation } from 'react-router-dom'
import type { Slip } from './types'
import { sampleMatches } from './data/sampleMatches'
import { LoginPanel } from './components/LoginPanel'
import { NotificationCenter } from './components/NotificationCenter'
import { SlipEditorPanel } from './components/SlipEditorPanel'
import { SavedSlipsPanel } from './components/SavedSlipsPanel'
import { DashboardPanel } from './components/DashboardPanel'
import { ProfilePanel } from './components/ProfilePanel'
import { ControlPanel } from './components/ControlPanel'
import { AccaBuilderPanel } from './components/AccaBuilderPanel'
import { ChatAssistantPanel } from './components/ChatAssistantPanel'
import { RolloverPanel } from './components/RolloverPanel'
import { UiIcon } from './components/ui/PremiumPrimitives'
import { auth, db, isFirebaseConfigured } from './config/firebase'
import { onAuthStateChanged, signOut } from 'firebase/auth'
import type { User } from 'firebase/auth'
import {
  getPhoneAlertStatus,
  requestPhoneNotificationPermission,
  showSystemPhoneNotification,
  subscribeForegroundFCM,
  type PhoneAlertStatus,
} from './services/notificationService'
import { doc, setDoc, serverTimestamp, collection, query, where, orderBy, limit, onSnapshot, increment, arrayUnion } from 'firebase/firestore'
import { UpdatePrompt } from './components/UpdatePrompt'

const ADMIN_EMAIL = 'alexiusdubem7@gmail.com'
const NEW_SITE_ORIGIN = 'https://oddsfactorybetsai.netlify.app'

interface ActiveBroadcast {
  id: string
  title: string
  message: string
}

function DomainMovedNotice({ targetUrl, sourceHost }: { targetUrl: string; sourceHost: string }) {
  useEffect(() => {
    if (typeof window === 'undefined') return
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => regs.forEach((r) => r.unregister().catch(() => {})))
        .catch(() => {})
    }
    const timer = window.setTimeout(() => {
      try {
        window.location.replace(targetUrl)
      } catch {
        window.location.href = targetUrl
      }
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [targetUrl])

  return (
    <div className="min-h-screen bg-[#f7f8f4] text-[#16201c] flex items-center justify-center p-4 font-sans">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-[0_2px_24px_rgba(0,0,0,0.05)] border border-[#e5e9e5] p-8 sm:p-10 text-center space-y-5">
        <img
          src="/logo.png"
          alt="Odds Factory"
          className="w-14 h-14 object-contain rounded-2xl mx-auto shadow-xs"
        />
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#f2f7ef] border border-[#dce8d5] text-[#183b2d] text-[11px] font-mono font-bold uppercase tracking-wider">
          Domain Moved
        </div>
        <div className="space-y-2">
          <h1 className="text-xl font-extrabold text-[#16201c] tracking-tight m-0">
            We moved to oddsfactorybetsai.netlify.app
          </h1>
          <p className="text-xs text-[#64786c] leading-relaxed m-0">
            <span className="font-mono font-semibold text-[#16201c]">{sourceHost}</span> has moved to{' '}
            <span className="font-mono font-semibold text-[#183b2d]">oddsfactorybetsai.netlify.app</span>.
            Redirecting you automatically...
          </p>
        </div>
        <a
          href={targetUrl}
          className="w-full py-3 px-4 rounded-xl bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-xs transition-colors flex items-center justify-center gap-2 shadow-xs no-underline"
        >
          <span>Continue to oddsfactorybetsai.netlify.app</span>
          <span aria-hidden="true">→</span>
        </a>
        <p className="text-[11px] text-[#8a9690] m-0">
          If you are not redirected automatically, click the button above.
        </p>
      </div>
    </div>
  )
}

function App() {
  const isVercelHost =
    typeof window !== 'undefined' && window.location.hostname.toLowerCase().endsWith('.vercel.app')
  const redirectTargetUrl =
    typeof window !== 'undefined'
      ? `${NEW_SITE_ORIGIN}${window.location.pathname}${window.location.search}${window.location.hash}`
      : NEW_SITE_ORIGIN

  if (isVercelHost) {
    return (
      <DomainMovedNotice
        targetUrl={redirectTargetUrl}
        sourceHost={typeof window !== 'undefined' ? window.location.hostname : 'oddsfactorybetsai.vercel.app'}
      />
    )
  }

  return <OddsFactoryWorkspace />
}

function OddsFactoryWorkspace() {
  const navigate = useNavigate()
  const location = useLocation()
  const [user, setUser] = useState<User | null>(null)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [slips, setSlips] = useState<Slip[]>([])
  const [activeBroadcast, setActiveBroadcast] = useState<ActiveBroadcast | null>(null)
  const [phoneAlertStatus, setPhoneAlertStatus] = useState<PhoneAlertStatus>(() => getPhoneAlertStatus())
  const [showPushPrompt, setShowPushPrompt] = useState<boolean>(() => {
    try {
      return !sessionStorage.getItem('dismissed_push_prompt')
    } catch {
      return true
    }
  })
  const [enablingPhoneAlerts, setEnablingPhoneAlerts] = useState(false)

  const isAdmin = Boolean(user?.email && user.email.toLowerCase().trim() === ADMIN_EMAIL)

  const handleSendToAudit = (newSlip: Slip) => {
    setSlips((prev) => [newSlip, ...prev.filter((s) => s.id !== newSlip.id)])
    navigate('/audit')
  }

  // 1. Auth & Telemetry tracking
  useEffect(() => {
    if (!isFirebaseConfigured) {
      setLoading(false)
      return
    }

    let unsubFcmForeground: (() => void) | null = null

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser)
      setLoading(false)

      if (currentUser) {
        // Record user session telemetry in Firestore
        try {
          const todayKey = new Date().toISOString().slice(0, 10)
          await setDoc(
            doc(db, 'users', currentUser.uid),
            {
              uid: currentUser.uid,
              email: currentUser.email || 'guest@oddsfactory.local',
              displayName: currentUser.displayName || (currentUser.email ? currentUser.email.split('@')[0] : 'Punter'),
              lastSeenAt: serverTimestamp(),
              device: navigator.userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser',
              isMobile: /iPhone|iPad|iPod|Android/i.test(navigator.userAgent),
              isGuest: !currentUser.email || currentUser.email.includes('@oddsfactory.local'),
              createdAt: serverTimestamp(),
              [`dailyActivity.${todayKey}.visits`]: increment(1),
            },
            { merge: true }
          ).catch(() => {})
        } catch (e) {
          console.warn('Telemetry error:', e)
        }

        // Phone push token & worker sync (if already permitted)
        if ('Notification' in window && Notification.permission === 'granted') {
          requestPhoneNotificationPermission().then(() => {
            setPhoneAlertStatus(getPhoneAlertStatus())
          }).catch(() => {})
          subscribeForegroundFCM().then((fn) => {
            unsubFcmForeground = fn
          }).catch(() => {})
        }
      }
    })
    return () => {
      unsubscribe()
      if (unsubFcmForeground) unsubFcmForeground()
    }
  }, [])

  // Track route/tab navigation for daily user telemetry
  useEffect(() => {
    if (!isFirebaseConfigured || !user) return
    const todayKey = new Date().toISOString().slice(0, 10)
    const routePath = location.pathname || '/dashboard'
    setDoc(
      doc(db, 'users', user.uid),
      {
        lastSeenAt: serverTimestamp(),
        lastRoute: routePath,
        [`dailyActivity.${todayKey}.lastRoute`]: routePath,
        [`dailyActivity.${todayKey}.tabs`]: arrayUnion(routePath),
        [`dailyActivity.${todayKey}.pageHits`]: increment(1),
      },
      { merge: true }
    ).catch(() => {})
  }, [location.pathname, user])

  // 2. Real-time Broadcast Listener (+ triggers native phone notification tray alert!)
  useEffect(() => {
    if (!isFirebaseConfigured) {
      try {
        const local = localStorage.getItem('odds_factory_active_broadcast')
        if (local) {
          const parsed = JSON.parse(local)
          setActiveBroadcast({ id: 'local-bcast', title: parsed.title, message: parsed.message })
        }
      } catch {}
      return
    }

    try {
      const bQuery = query(
        collection(db, 'broadcasts'),
        where('active', '==', true),
        orderBy('createdAt', 'desc'),
        limit(1)
      )
      let isInitialSnapshot = true
      const unsub = onSnapshot(bQuery, (snap) => {
        if (!snap.empty) {
          const d = snap.docs[0]
          const data = d.data()
          const title = data.title || 'Announcement'
          const message = data.message || ''
          const url = data.url || '/builder'

          const dismissedId = sessionStorage.getItem('dismissed_broadcast_id')
          if (dismissedId !== d.id) {
            setActiveBroadcast({ id: d.id, title, message })
          }

          // Push to the OS / Phone Notification Panel whenever a fresh broadcast lands
          // or is < 10 minutes old on initial sync
          const createdMs = data.createdAt?.toMillis ? data.createdAt.toMillis() : Date.now()
          const isFresh = Date.now() - createdMs < 10 * 60 * 1000
          if ((!isInitialSnapshot || isFresh) && 'Notification' in window && Notification.permission === 'granted') {
            showSystemPhoneNotification(title, message, url, d.id).catch(() => {})
          }
        } else {
          setActiveBroadcast(null)
        }
        isInitialSnapshot = false
      }, (err) => {
        console.warn('Broadcast listener note:', err)
      })
      return () => unsub()
    } catch {
      // Fallback
    }
  }, [])

  const handleEnablePhoneAlerts = async () => {
    setEnablingPhoneAlerts(true)
    const result = await requestPhoneNotificationPermission()
    setPhoneAlertStatus(getPhoneAlertStatus())
    setEnablingPhoneAlerts(false)
    if (result.success) {
      await showSystemPhoneNotification(
        'Phone Alerts Enabled',
        'Admin broadcasts and daily smart pick alerts will now appear directly in your phone notification panel.',
        '/builder',
        `welcome-push-${Date.now()}`
      )
      setShowPushPrompt(false)
    } else if (result.error) {
      alert(result.error)
    }
  }

  const handleDismissBroadcast = (id: string) => {
    try {
      sessionStorage.setItem('dismissed_broadcast_id', id)
    } catch {}
    setActiveBroadcast(null)
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#f7f8f4] flex items-center justify-center">
        <img
          src="/logo.png"
          alt="Odds Factory"
          className="w-12 h-12 object-contain rounded-2xl animate-pulse shadow-xs"
        />
      </div>
    )
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-[#f7f8f4] flex items-center justify-center p-4">
        <LoginPanel />
      </div>
    )
  }

  // Greeting & date calculations
  const now = new Date()
  const hour = now.getHours()
  const greetingTime = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
  const todayFormatted = now.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
  const firstName = user.displayName?.split(' ')[0] || (user.email ? user.email.split('@')[0] : 'Punter')
  const initials = (user.displayName || user.email || 'OF')
    .split(' ')
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase()

  return (
    <div className="min-h-screen bg-[#f3f5f1] text-[#0f1914]">
      {/* ── Active Broadcast Announcement Banner ──────────────────────────── */}
      {activeBroadcast && (
        <div className="bg-[#183b2d] text-white px-4 py-2.5 text-xs font-semibold border-b border-[#2d5543] shadow-sm animate-in fade-in duration-200">
          <div className="max-w-7xl mx-auto flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-2 h-2 rounded-full bg-[#dfff46] shrink-0 animate-ping"></span>
              <span className="px-2 py-0.5 rounded bg-black/40 text-[10px] uppercase font-mono font-bold tracking-wider text-[#dfff46] shrink-0 border border-[#dfff46]/20">
                Live Broadcast
              </span>
              <span className="truncate">
                <strong className="text-white">{activeBroadcast.title}:</strong>{' '}
                <span className="text-[#c7d8cc]">{activeBroadcast.message}</span>
              </span>
            </div>
            <button
              onClick={() => handleDismissBroadcast(activeBroadcast.id)}
              className="text-[#c7d8cc] hover:text-white text-xs p-1.5 rounded hover:bg-black/20 transition-colors cursor-pointer shrink-0"
              title="Dismiss announcement"
            >
              <UiIcon name="close" size={14} />
            </button>
          </div>
        </div>
      )}

      {/* ── Phone Notification Opt-In Prompt (renders only until granted/dismissed) ── */}
      {showPushPrompt && (phoneAlertStatus === 'default' || phoneAlertStatus === 'ios_needs_homescreen') && (
        <div className="bg-[#f2f7ef] border-b border-[#dce8d5] px-4 py-1.5 text-xs text-[#16201c]">
          <div className="max-w-7xl mx-auto flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <UiIcon name="bell" size={14} className="text-[#183b2d] shrink-0" />
              <span className="font-medium text-[11px]">
                {phoneAlertStatus === 'ios_needs_homescreen'
                  ? 'iOS: tap Share → Add to Home Screen for push alerts.'
                  : 'Enable phone push alerts for broadcasts & Rollover updates.'}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {phoneAlertStatus === 'default' && (
                <button
                  onClick={handleEnablePhoneAlerts}
                  disabled={enablingPhoneAlerts}
                  className="px-2.5 py-1 rounded-lg bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] font-extrabold text-[11px] cursor-pointer disabled:opacity-50"
                >
                  {enablingPhoneAlerts ? 'Enabling…' : 'Enable Alerts'}
                </button>
              )}
              <button
                onClick={() => {
                  try { sessionStorage.setItem('dismissed_push_prompt', '1') } catch {}
                  setShowPushPrompt(false)
                }}
                className="text-[#71807a] hover:text-[#16201c] p-1 cursor-pointer"
                title="Dismiss"
              >
                <UiIcon name="close" size={13} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Main App Grid (Desktop Sidebar + Main Content) ────────────────── */}
      <div className="app-container">
        {/* Desktop Sticky Sidebar */}
        <aside className="side">
          <div className="brand">
            <img
              src="/logo.png"
              alt="Odds Factory"
              className="w-8 h-8 object-contain rounded-xl shadow-xs ring-1 ring-black/5"
            />
            <div className="min-w-0 leading-tight">
              <div className="text-[15px] font-extrabold text-[#0f1914]">Odds Factory</div>
              <div className="text-[9px] font-mono font-bold uppercase tracking-[0.08em] text-[#0e8a5c]">
                6 Core Markets
              </div>
            </div>
          </div>

          <div className="nav">
            <div className="nav-label">Workspace</div>
            <NavLink to="/dashboard" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="overview" size={16} /></span>
              Overview
            </NavLink>
            <NavLink to="/builder" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="picks" size={16} /></span>
              Model Picks
            </NavLink>
            <NavLink to="/rollover" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="rollover" size={16} className="text-emerald-700" /></span>
              Rollover
            </NavLink>
            <NavLink to="/audit" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="audit" size={16} /></span>
              Audit Slip
            </NavLink>
            <NavLink to="/chat" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="chat" size={16} className="text-emerald-700" /></span>
              AI Analyst
            </NavLink>

            <div className="nav-label">Library</div>
            <NavLink to="/history" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="history" size={16} /></span>
              History
            </NavLink>
            <NavLink to="/profile" className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="icon-slot"><UiIcon name="profile" size={16} /></span>
              Profile
            </NavLink>

            {/* Admin Center - ONLY available to alexiusdubem7@gmail.com */}
            {isAdmin && (
              <>
                <div className="nav-label">System</div>
                <NavLink to="/control" className={({ isActive }) => (isActive ? 'active' : '')}>
                  <span className="icon-slot"><UiIcon name="admin" size={16} className="text-emerald-600" /></span>
                  Superadmin
                </NavLink>
              </>
            )}
          </div>

          <div className="side-footer">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="avatar shrink-0">{initials}</div>
              <div className="min-w-0 truncate">
                <div className="truncate text-xs font-bold text-[#16201c] leading-tight">
                  {user.displayName || user.email?.split('@')[0]}
                </div>
                <div className="text-[10px] text-[#8a9690] font-mono leading-tight">
                  {isAdmin ? 'Superadmin' : 'Pro Member'}
                </div>
              </div>
            </div>
            <button
              onClick={() => {
                if (isFirebaseConfigured) {
                  signOut(auth)
                } else {
                  setUser(null)
                }
              }}
              title="Log out"
              className="text-[#8a9690] hover:text-rose-600 transition-colors p-1.5 rounded-lg hover:bg-[#edf1eb] cursor-pointer shrink-0"
            >
              <UiIcon name="logout" size={15} />
            </button>
          </div>
        </aside>

        {/* Main Workspace Area */}
        <main className="main-content">
          <header className="top">
            <div className="flex items-center gap-2.5 min-w-0">
              {/* Unique Geometric Side-Nav Trigger (Mobile/Tablet) */}
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label="Open navigation"
                className="min-[861px]:hidden w-9 h-9 rounded-[10px] bg-[#123326] text-[#dfff46] flex items-center justify-center shrink-0 cursor-pointer shadow-xs active:scale-95 transition-transform"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <rect x="3" y="3" width="8" height="8" rx="2.5" fill="currentColor" />
                  <rect x="13" y="3" width="8" height="5" rx="2" fill="currentColor" fillOpacity="0.45" />
                  <rect x="3" y="13" width="5" height="8" rx="2" fill="currentColor" fillOpacity="0.45" />
                  <rect x="10" y="10" width="11" height="11" rx="3" stroke="currentColor" strokeWidth="2.2" />
                </svg>
              </button>

              <div className="greeting min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="truncate">Good {greetingTime}, {firstName}</h1>
                  <span className="hidden sm:inline-block px-2 py-0.5 rounded-md bg-[#e8f5ec] border border-[#cbe3d2] font-mono text-[10px] font-bold text-[#123326]">
                    {todayFormatted}
                  </span>
                </div>
              </div>
            </div>

            <div className="actions shrink-0">
              <div className="hidden sm:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[10px] bg-white border border-[#dce2dc] text-[10px] font-mono font-bold text-[#123326]">
                <span className="w-1.5 h-1.5 rounded-full bg-[#0e8a5c] animate-pulse" />
                <span>OFI LIVE</span>
              </div>
              <NotificationCenter />
            </div>
          </header>

          <Routes>
            <Route path="/" element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<DashboardPanel />} />
            <Route path="/builder" element={<AccaBuilderPanel onSendToAudit={handleSendToAudit} />} />
            <Route path="/rollover" element={<RolloverPanel onSendToAudit={handleSendToAudit} />} />
            <Route path="/chat" element={<ChatAssistantPanel onSendToAudit={handleSendToAudit} />} />
            <Route
              path="/audit"
              element={
                <SlipEditorPanel
                  matches={sampleMatches}
                  slips={slips}
                  setSlips={setSlips}
                  onSlipUpdated={(slip: Slip) => setSlips((prev) => prev.map((s) => (s.id === slip.id ? slip : s)))}
                />
              }
            />
            <Route
              path="/history"
              element={
                <SavedSlipsPanel
                  onLoadSlip={(slip) => {
                    handleSendToAudit(slip)
                  }}
                />
              }
            />
            <Route path="/profile" element={<ProfilePanel />} />
            {/* STRICT ADMIN ROUTE: Only accessible by alexiusdubem7@gmail.com */}
            <Route
              path="/control"
              element={isAdmin ? <ControlPanel /> : <Navigate to="/dashboard" replace />}
            />
          </Routes>
        </main>
      </div>

      {/* ── Mobile Slide-Over Side Navigation Drawer ──────────────────────── */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0f1914]/50 backdrop-blur-[2px] min-[861px]:hidden animate-in fade-in duration-150"
          onClick={() => setMobileMenuOpen(false)}
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="w-[268px] max-w-[82vw] h-full bg-white border-r border-[#dce2dc] shadow-2xl flex flex-col p-4 animate-in slide-in-from-left duration-200"
          >
            <div className="flex items-center justify-between pb-4 border-b border-[#eaeeea]">
              <div className="flex items-center gap-2.5">
                <img
                  src="/logo.png"
                  alt="Odds Factory"
                  className="w-8 h-8 object-contain rounded-xl shadow-xs ring-1 ring-black/5"
                />
                <div className="leading-tight">
                  <div className="text-sm font-extrabold text-[#0f1914]">Odds Factory</div>
                  <div className="text-[9px] font-mono font-bold uppercase tracking-wider text-[#0e8a5c]">
                    {todayFormatted}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation"
                className="w-8 h-8 rounded-lg bg-[#f3f5f1] text-[#5d6e66] flex items-center justify-center cursor-pointer"
              >
                <UiIcon name="close" size={14} />
              </button>
            </div>

            <div className="nav mt-3 flex-1 overflow-y-auto">
              <div className="nav-label">Workspace</div>
              <NavLink to="/dashboard" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="overview" size={16} /></span>
                Overview
              </NavLink>
              <NavLink to="/builder" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="picks" size={16} /></span>
                Model Picks
              </NavLink>
              <NavLink to="/rollover" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="rollover" size={16} /></span>
                Rollover
              </NavLink>
              <NavLink to="/audit" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="audit" size={16} /></span>
                Audit Slip
              </NavLink>
              <NavLink to="/chat" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="chat" size={16} /></span>
                AI Analyst
              </NavLink>

              <div className="nav-label">Library</div>
              <NavLink to="/history" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="history" size={16} /></span>
                History
              </NavLink>
              <NavLink to="/profile" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="icon-slot"><UiIcon name="profile" size={16} /></span>
                Profile
              </NavLink>

              {isAdmin && (
                <>
                  <div className="nav-label">System</div>
                  <NavLink to="/control" onClick={() => setMobileMenuOpen(false)} className={({ isActive }) => (isActive ? 'active' : '')}>
                    <span className="icon-slot"><UiIcon name="admin" size={16} className="text-emerald-600" /></span>
                    Superadmin
                  </NavLink>
                </>
              )}
            </div>

            <div className="side-footer">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="avatar shrink-0">{initials}</div>
                <div className="min-w-0 truncate">
                  <div className="truncate text-xs font-bold text-[#16201c] leading-tight">
                    {user.displayName || user.email?.split('@')[0]}
                  </div>
                  <div className="text-[10px] text-[#8a9690] font-mono leading-tight">
                    {isAdmin ? 'Superadmin' : 'Pro Member'}
                  </div>
                </div>
              </div>
              <button
                onClick={() => {
                  setMobileMenuOpen(false)
                  if (isFirebaseConfigured) {
                    signOut(auth)
                  } else {
                    setUser(null)
                  }
                }}
                title="Log out"
                className="text-[#8a9690] hover:text-rose-600 transition-colors p-1.5 rounded-lg hover:bg-[#edf1eb] cursor-pointer shrink-0"
              >
                <UiIcon name="logout" size={15} />
              </button>
            </div>
          </aside>
        </div>
      )}

      <UpdatePrompt />
    </div>
  )
}

export default App
