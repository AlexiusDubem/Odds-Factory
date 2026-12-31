import { useEffect, useState, useMemo } from 'react'
import { collection, getDocs, doc, deleteDoc, addDoc, serverTimestamp, query, orderBy, limit, updateDoc } from 'firebase/firestore'
import { auth, db, isFirebaseConfigured } from '../config/firebase'
import { broadcastPhoneNotification, showSystemPhoneNotification, requestPhoneNotificationPermission } from '../services/notificationService'
import { UiIcon } from './ui/PremiumPrimitives'

interface DailyActivityEntry {
  visits?: number
  pageHits?: number
  lastRoute?: string
  tabs?: string[]
}

interface UserSlipPreview {
  id: string
  name: string
  combinedOdds: number
  survivalProbability: number
  legCount: number
  createdAt?: string
  legs: Array<{ matchLabel: string; market: string; odds: number }>
}

interface UserRolloverPreview {
  status: string
  currentDay: number
  currentStake: number
  config?: {
    planName?: string
    initialStake?: number
    dailyTargetOdds?: number
    totalDays?: number
    riskLevel?: string
  }
  daysLog?: Array<{ day: number; odds: number; stakeBefore: number; stakeAfter: number; status: string }>
}

interface UserStats {
  id: string
  email: string
  displayName?: string
  isGuest?: boolean
  slipCount: number
  lastLogin: string
  lastLoginRaw?: number
  device?: string
  isMobile?: boolean
  createdAt?: string
  lastRoute?: string
  todayVisits?: number
  todayHits?: number
  todayTabs?: string[]
  rolloverSummary?: string | null
  rolloverDetail?: UserRolloverPreview | null
  slipsPreview?: UserSlipPreview[]
  dailyActivity?: Record<string, DailyActivityEntry>
}

interface OfiLearningLogItem {
  id: string
  matchLabel: string
  market: string
  odds: number
  predictedProb: number
  actualOutcome: number
  errorCategory: string
  scoreText?: string
}

interface DroppedPickStats {
  matchLabel: string
  market: string
  count: number
}

interface BroadcastItem {
  id: string
  title: string
  message: string
  target: string
  active: boolean
  createdAt: any
  author?: string
}

interface BotAnalyticsData {
  loading: boolean
  online: boolean
  persistentReady: boolean
  configMissing: boolean
  secretProtected: boolean
  botLink: string
  totalUsers: number
  active24h: number
  totalCommands: number
  codesBooked: number
  alertSubscribers: number
  commandCounts: Record<string, number>
  topUsers: Array<{
    chatId: string
    username: string | null
    firstName: string | null
    lastCommand: string
    totalCommands: number
    codesBooked: number
    lastShareCode: string | null
    lastSeenAt: string | null
  }>
  recentEvents: Array<{
    id?: string
    chatId: string
    username: string | null
    firstName: string | null
    command: string
    detail: string
    shareCode: string | null
    legsCount: number
    combinedOdds: number | null
    createdAt: string | null
  }>
}

const ADMIN_EMAIL = 'alexiusdubem7@gmail.com'

export const ControlPanel = () => {
  const currentEmail = auth.currentUser?.email?.toLowerCase().trim()
  const isAuthorized = currentEmail === ADMIN_EMAIL

  const [users, setUsers] = useState<UserStats[]>([])
  const [selectedUser, setSelectedUser] = useState<UserStats | null>(null)
  const [dashboardInspectUser, setDashboardInspectUser] = useState<UserStats | null>(null)
  const [learningLogs, setLearningLogs] = useState<OfiLearningLogItem[]>([])
  const [droppedPicks, setDroppedPicks] = useState<DroppedPickStats[]>([])
  const [broadcasts, setBroadcasts] = useState<BroadcastItem[]>([])
  const [totalSlips, setTotalSlips] = useState(0)
  const [totalMatches, setTotalMatches] = useState(0)
  const [loading, setLoading] = useState(true)
  const [searchQuery, setSearchQuery] = useState('')
  const [userFilter, setUserFilter] = useState<'all' | 'active_today' | 'rollover' | 'registered' | 'guests'>('all')
  const [sortBy, setSortBy] = useState<'recent' | 'slips' | 'hits' | 'rollover'>('recent')

  // Notification Form State
  const [notifTitle, setNotifTitle] = useState('')
  const [notifMessage, setNotifMessage] = useState('')
  const [notifTarget, setNotifTarget] = useState('ALL')
  const [notifUrl, setNotifUrl] = useState('/builder')
  const [isSending, setIsSending] = useState(false)
  const [broadcastBanner, setBroadcastBanner] = useState<string | null>(null)
  const [pushDeviceCount, setPushDeviceCount] = useState(0)
  const [dispatchNotice, setDispatchNotice] = useState<{ ok: boolean; text: string } | null>(null)

  // Analytics Filter State
  const [timeFilter, setTimeFilter] = useState<number>(24 * 60 * 60 * 1000) // Default 24h
  const [optaHealth, setOptaHealth] = useState<{ live: boolean; fixtures: number; skipped: number; detail: string }>({
    live: false,
    fixtures: 0,
    skipped: 0,
    detail: 'Checking…',
  })
  const [botStats, setBotStats] = useState<BotAnalyticsData>({
    loading: true,
    online: false,
    persistentReady: false,
    configMissing: false,
    secretProtected: false,
    botLink: 'https://t.me/OddsFactoryBetsBot',
    totalUsers: 0,
    active24h: 0,
    totalCommands: 0,
    codesBooked: 0,
    alertSubscribers: 0,
    commandCounts: {},
    topUsers: [],
    recentEvents: [],
  })

  // Fetch genuine admin, telemetry, and broadcast data
  const fetchAdminData = async () => {
    if (!isAuthorized) {
      setLoading(false)
      return
    }
    try {
      setLoading(true)

      let userData: UserStats[] = []
      let allSlipsCount = 0
      let matchCount = 0
      const pickCounts: Record<string, number> = {}
      const broadcastList: BroadcastItem[] = []

      if (isFirebaseConfigured) {
        // 1. Fetch genuine users
        try {
          const usersRef = collection(db, 'users')
          const userSnap = await getDocs(usersRef)

          for (const userDoc of userSnap.docs) {
            const data = userDoc.data()
            let userSlipCount = 0
            const userSlips: UserSlipPreview[] = []

            try {
              const slipsRef = collection(db, 'users', userDoc.id, 'slips')
              const slipsSnap = await getDocs(slipsRef)
              userSlipCount = slipsSnap.size
              allSlipsCount += userSlipCount
              slipsSnap.docs.forEach((sDoc) => {
                const sd = sDoc.data() as any
                userSlips.push({
                  id: sDoc.id,
                  name: sd.name || 'Saved Ticket',
                  combinedOdds: Number(sd.combinedOdds || 1),
                  survivalProbability: Number(sd.survivalProbability || 0),
                  legCount: Array.isArray(sd.legs) ? sd.legs.length : 0,
                  createdAt: sd.createdAt || undefined,
                  legs: Array.isArray(sd.legs)
                    ? sd.legs.slice(0, 8).map((l: any) => ({
                        matchLabel: l.matchLabel || 'Match',
                        market: l.market || 'Selection',
                        odds: Number(l.odds || 1),
                      }))
                    : [],
                })
              })
              userSlips.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
            } catch {
              // Subcollection read may be restricted
            }

            const lastLoginDate = data.lastSeenAt?.toDate
              ? data.lastSeenAt.toDate()
              : data.lastLogin?.toDate
              ? data.lastLogin.toDate()
              : null

            const todayKey = new Date().toISOString().slice(0, 10)
            const dailyAct = (data.dailyActivity && typeof data.dailyActivity === 'object')
              ? (data.dailyActivity as Record<string, DailyActivityEntry>)
              : {}
            const todayEntry = dailyAct[todayKey] || {}
            const rolloverInfo = data.rolloverState?.status === 'active'
              ? `Day ${data.rolloverState.currentDay}/${data.rolloverState.config?.totalDays || '?'} (@${data.rolloverState.config?.dailyTargetOdds || '?'}x)`
              : data.rolloverState?.status === 'busted'
              ? 'Rollover Ended'
              : data.rolloverState?.status === 'completed'
              ? 'Rollover Completed'
              : null

            userData.push({
              id: userDoc.id,
              email: data.email || 'guest@oddsfactory.local',
              displayName: data.displayName || (data.email ? data.email.split('@')[0] : 'Punter'),
              isGuest: data.isGuest ?? (data.email?.includes('@oddsfactory.local') || false),
              slipCount: userSlipCount,
              lastLogin: lastLoginDate ? lastLoginDate.toLocaleString() : 'Active Now',
              lastLoginRaw: lastLoginDate ? lastLoginDate.getTime() : Date.now(),
              device: data.device || (data.isMobile ? 'Mobile Device' : 'Desktop Browser'),
              isMobile: data.isMobile ?? false,
              createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toLocaleDateString() : 'Today',
              lastRoute: data.lastRoute || todayEntry.lastRoute || '/dashboard',
              todayVisits: todayEntry.visits || 0,
              todayHits: todayEntry.pageHits || 0,
              todayTabs: Array.isArray(todayEntry.tabs) ? todayEntry.tabs : [],
              rolloverSummary: rolloverInfo,
              rolloverDetail: data.rolloverState || null,
              slipsPreview: userSlips.slice(0, 25),
              dailyActivity: dailyAct,
            })
          }
        } catch (userErr) {
          console.warn('Firestore user fetch note:', userErr)
        }

        // 2. Fetch live broadcasts
        try {
          const bQuery = query(collection(db, 'broadcasts'), orderBy('createdAt', 'desc'), limit(15))
          const bSnap = await getDocs(bQuery)
          bSnap.docs.forEach((d) => {
            const data = d.data()
            broadcastList.push({
              id: d.id,
              title: data.title || 'Announcement',
              message: data.message || '',
              target: data.target || 'ALL',
              active: data.active !== false,
              createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toLocaleString() : 'Just now',
              author: data.author || 'Admin',
            })
          })
        } catch (bErr) {
          console.warn('Broadcast fetch note:', bErr)
        }

        // 3. Fetch genuine dropped picks telemetry
        try {
          const droppedRef = collection(db, 'dropped_picks')
          const droppedSnap = await getDocs(droppedRef)
          const cutoffTime = timeFilter > 0 ? Date.now() - timeFilter : 0

          droppedSnap.docs.forEach((d) => {
            const data = d.data()
            if (cutoffTime > 0 && data.droppedAt && typeof data.droppedAt.toMillis === 'function') {
              if (data.droppedAt.toMillis() < cutoffTime) return
            }
            const key = `${data.matchLabel || 'Match'} | ${data.market || 'Market'}`
            pickCounts[key] = (pickCounts[key] || 0) + 1
          })
        } catch {
          // Handled gracefully
        }

        // 4. Fetch genuine processed matches count + registered phone push devices
        try {
          const matchesRef = collection(db, 'processed_matches')
          const matchesSnap = await getDocs(matchesRef)
          matchCount = matchesSnap.size
        } catch {}

        try {
          const pushSnap = await getDocs(collection(db, 'push_subscribers'))
          setPushDeviceCount(pushSnap.size)
        } catch {}

        try {
          const learnQ = query(collection(db, 'ofi_learning_logs'), orderBy('recordedAt', 'desc'), limit(25))
          const learnSnap = await getDocs(learnQ)
          const items: OfiLearningLogItem[] = []
          learnSnap.docs.forEach((ld) => {
            const d = ld.data()
            items.push({
              id: ld.id,
              matchLabel: d.matchLabel || '',
              market: d.market || '',
              odds: Number(d.odds || 1.4),
              predictedProb: typeof d.predictedProb === 'number' && Number.isFinite(d.predictedProb) ? d.predictedProb : 0,
              actualOutcome: Number(d.actualOutcome ?? -1),
              errorCategory: d.errorCategory || 'unknown',
              scoreText: d.scoreText || '',
            })
          })
          setLearningLogs(items)
        } catch {}
      }

      // If no users returned yet, show only current user's genuine active session
      if (userData.length === 0 && auth.currentUser) {
        const u = auth.currentUser
        userData = [
          {
            id: u.uid,
            email: u.email || 'admin@oddsfactory.io',
            displayName: u.displayName || (u.email ? u.email.split('@')[0] : 'Administrator'),
            isGuest: false,
            slipCount: allSlipsCount,
            lastLogin: 'Active Now',
            lastLoginRaw: Date.now(),
            device: navigator.userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser',
            isMobile: /iPhone|iPad|iPod|Android/i.test(navigator.userAgent),
            createdAt: 'Today',
          },
        ]
      }

      const sortedPicks = Object.entries(pickCounts)
        .map(([key, count]) => {
          const [matchLabel, market] = key.split(' | ')
          return { matchLabel, market, count }
        })
        .sort((a, b) => b.count - a.count)
        .slice(0, 8)

      setUsers(userData)
      setBroadcasts(broadcastList)
      setTotalSlips(allSlipsCount)
      setTotalMatches(matchCount)
      setDroppedPicks(sortedPicks)

      // 5. Probe live SportyBet + Opta backend health cleanly
      let probeOk = false
      const healthEndpoints = import.meta.env.PROD
        ? ['/api/today-sure-picks?duration=today']
        : ['/api/local/today-sure-picks?duration=today', '/api/today-sure-picks?duration=today']
      for (const ep of healthEndpoints) {
        try {
          const r = await fetch(ep)
          if (r.ok) {
            const payload = await r.json()
            if (payload.success) {
              setOptaHealth({
                live: true,
                fixtures: payload.optaVerifiedFixtures || 0,
                skipped: payload.skippedNoDataFixtures || 0,
                detail: `${payload.optaVerifiedFixtures || 0} matches active · ${payload.skippedNoDataFixtures || 0} excluded`,
              })
              probeOk = true
              break
            }
          }
        } catch {}
      }
      if (!probeOk) {
        setOptaHealth({
          live: false,
          fixtures: 0,
          skipped: 0,
          detail: 'Offline or unreachable right now',
        })
      }

      // 6. Fetch Telegram Bot Analytics (/api/telegram/stats with Admin token -> fallback /api/telegram/webhook)
      try {
        const idToken = auth.currentUser ? await auth.currentUser.getIdToken().catch(() => '') : ''
        const statsResp = idToken
          ? await fetch('/api/telegram/stats', { headers: { Authorization: `Bearer ${idToken}` } })
          : null
        if (statsResp && statsResp.ok) {
          const st = await statsResp.json()
          setBotStats({
            loading: false,
            online: Boolean(st.botConfigured),
            persistentReady: Boolean(st.persistentReady),
            configMissing: Boolean(st.configMissing),
            secretProtected: Boolean(st.secretProtected),
            botLink: st.botLink || 'https://t.me/OddsFactoryBetsBot',
            totalUsers: Number(st.totalUsers || 0),
            active24h: Number(st.active24h || 0),
            totalCommands: Number(st.totalCommands || 0),
            codesBooked: Number(st.codesBooked || 0),
            alertSubscribers: Number(st.alertSubscribers || 0),
            commandCounts: st.commandCounts || {},
            topUsers: Array.isArray(st.topUsers) ? st.topUsers : [],
            recentEvents: Array.isArray(st.recentEvents) ? st.recentEvents : [],
          })
        } else {
          const wh = await fetch('/api/telegram/webhook').then((r) => (r.ok ? r.json() : null)).catch(() => null)
          setBotStats((prev) => ({
            ...prev,
            loading: false,
            online: Boolean(wh?.botConfigured),
            secretProtected: Boolean(wh?.secretProtected),
            botLink: wh?.botLink || prev.botLink,
            totalUsers: Number(wh?.warmStats?.uniqueChats || 0),
            active24h: Number(wh?.warmStats?.uniqueChats || 0),
            totalCommands: Number(wh?.warmStats?.totalCommands || 0),
            codesBooked: Number(wh?.warmStats?.codesBooked || 0),
            commandCounts: wh?.warmStats?.commandCounts || {},
            recentEvents: Array.isArray(wh?.warmStats?.recentEvents) ? wh.warmStats.recentEvents : [],
          }))
        }
      } catch {
        setBotStats((prev) => ({ ...prev, loading: false }))
      }
    } catch (err: any) {
      console.error('Failed to fetch admin data:', err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchAdminData()
  }, [timeFilter])

  const handleDeleteUser = async (userId: string) => {
    if (!confirm('Are you sure you want to remove this user profile from telemetry?')) return
    try {
      if (isFirebaseConfigured) {
        await deleteDoc(doc(db, 'users', userId))
      }
      setUsers((prev) => prev.filter((u) => u.id !== userId))
    } catch (err) {
      console.error(err)
      alert('Failed to delete user profile.')
    }
  }

  const handleDeactivateBroadcast = async (broadcastId: string) => {
    try {
      if (isFirebaseConfigured) {
        await updateDoc(doc(db, 'broadcasts', broadcastId), { active: false })
      }
      setBroadcasts((prev) => prev.map((b) => (b.id === broadcastId ? { ...b, active: false } : b)))
      alert('Broadcast deactivated.')
    } catch (err) {
      console.error(err)
      alert('Failed to deactivate broadcast.')
    }
  }

  const handleDeleteBroadcast = async (broadcastId: string) => {
    if (!confirm('Are you sure you want to delete this broadcast?')) return
    try {
      if (isFirebaseConfigured) {
        await deleteDoc(doc(db, 'broadcasts', broadcastId))
      }
      setBroadcasts((prev) => prev.filter((b) => b.id !== broadcastId))
    } catch (err) {
      console.error(err)
      alert('Failed to delete broadcast.')
    }
  }

  const handleSendNotification = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!notifTitle.trim() || !notifMessage.trim()) return

    setIsSending(true)
    setDispatchNotice(null)
    const cleanTitle = notifTitle.trim()
    const cleanMessage = notifMessage.trim()

    try {
      const newBroadcast = {
        title: cleanTitle,
        message: cleanMessage,
        target: notifTarget,
        url: notifUrl,
        active: true,
        createdAt: serverTimestamp(),
        author: auth.currentUser?.email || 'admin@oddsfactory.io',
      }

      let createdBroadcastId = `bcast-${Date.now()}`
      if (isFirebaseConfigured) {
        const docRef = await addDoc(collection(db, 'broadcasts'), newBroadcast)
        createdBroadcastId = docRef.id
        setBroadcasts((prev) => [
          {
            id: docRef.id,
            ...newBroadcast,
            createdAt: 'Just now',
          },
          ...prev,
        ])
      }

      // Also persist to localStorage for instant local preview banner
      try {
        localStorage.setItem(
          'odds_factory_active_broadcast',
          JSON.stringify({
            title: cleanTitle,
            message: cleanMessage,
            timestamp: Date.now(),
          })
        )
      } catch {}

      // Trigger local OS / phone notification tray if admin has granted permission
      if ('Notification' in window && Notification.permission === 'granted') {
        showSystemPhoneNotification(cleanTitle, cleanMessage, notifUrl, createdBroadcastId).catch(() => {})
      }

      // Trigger server FCM push to closed/backgrounded phones + write user inboxes
      const pushResult = await broadcastPhoneNotification(
        cleanTitle,
        cleanMessage,
        notifUrl,
        createdBroadcastId,
        notifTarget
      )

      setBroadcastBanner(`${cleanTitle}: ${cleanMessage}`)

      if (pushResult.success) {
        setDispatchNotice({
          ok: true,
          text: `Sent live broadcast! ${pushResult.inAppRecipientCount ?? 0} in-app inbox alerts updated, and ${pushResult.recipientCount} of ${pushResult.registeredDeviceCount ?? 0} subscribed phone push devices delivered.`,
        })
      } else if (pushResult.configMissing) {
        setDispatchNotice({
          ok: false,
          text: `Broadcast is live in-app and in open phone tabs, but background push to closed phones requires setting FIREBASE_SERVICE_ACCOUNT & VITE_FIREBASE_VAPID_KEY in Vercel (${pushResult.error}).`,
        })
      } else {
        setDispatchNotice({
          ok: false,
          text: `Broadcast posted in-app, but background phone push reported: ${pushResult.error || 'Unable to reach push server'}.`,
        })
      }

      setNotifTitle('')
      setNotifMessage('')
    } catch (err: any) {
      console.error('Error sending broadcast:', err)
      setDispatchNotice({
        ok: false,
        text: err?.message || 'Failed to send broadcast. Check Firestore permissions or connection.',
      })
    } finally {
      setIsSending(false)
    }
  }

  // Filtered & sorted users
  const filteredUsers = useMemo(() => {
    const filtered = users.filter((u) => {
      if (userFilter === 'registered' && u.isGuest) return false
      if (userFilter === 'guests' && !u.isGuest) return false
      if (userFilter === 'active_today' && !((u.todayVisits || 0) > 0 || (u.todayHits || 0) > 0)) return false
      if (userFilter === 'rollover' && !u.rolloverSummary?.startsWith('Day')) return false
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase()
        return (
          u.email.toLowerCase().includes(q) ||
          (u.displayName && u.displayName.toLowerCase().includes(q)) ||
          u.id.toLowerCase().includes(q)
        )
      }
      return true
    })
    return [...filtered].sort((a, b) => {
      if (sortBy === 'slips') return (b.slipCount || 0) - (a.slipCount || 0)
      if (sortBy === 'hits') return (b.todayHits || 0) - (a.todayHits || 0)
      if (sortBy === 'rollover') {
        const aAct = a.rolloverSummary?.startsWith('Day') ? 1 : 0
        const bAct = b.rolloverSummary?.startsWith('Day') ? 1 : 0
        if (aAct !== bAct) return bAct - aAct
      }
      return (b.lastLoginRaw || 0) - (a.lastLoginRaw || 0)
    })
  }, [users, userFilter, sortBy, searchQuery])

  // Platform-wide saved slip & market analytics
  const platformSlipAnalytics = useMemo(() => {
    const allSlips = users.flatMap((u) => u.slipsPreview || [])
    const avgSurvival = allSlips.length > 0
      ? Math.round(allSlips.reduce((sum, s) => sum + (s.survivalProbability || 0), 0) / allSlips.length)
      : null
    const marketCounts = new Map<string, number>()
    for (const s of allSlips) {
      for (const lg of (s.legs || [])) {
        const mKey = String(lg.market || 'Other').split('(')[0].trim()
        marketCounts.set(mKey, (marketCounts.get(mKey) || 0) + 1)
      }
    }
    const topMarkets = [...marketCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
    return { totalAnalyzedSlips: allSlips.length, avgSurvival, topMarkets }
  }, [users])

  const handleExportTelemetryCsv = () => {
    const headers = ['UID', 'DisplayName', 'Email', 'Type', 'Device', 'Slips', 'TodayVisits', 'TodayHits', 'Rollover', 'LastRoute', 'LastLogin']
    const rows = filteredUsers.map((u) => [
      u.id,
      (u.displayName || '').replace(/"/g, '""'),
      u.email,
      u.isGuest ? 'Guest' : 'Registered',
      (u.device || '').replace(/"/g, '""'),
      u.slipCount,
      u.todayVisits || 0,
      u.todayHits || 0,
      (u.rolloverSummary || 'None').replace(/"/g, '""'),
      u.lastRoute || '/dashboard',
      (u.lastLogin || '').replace(/"/g, '""'),
    ])
    const csv = [headers.join(','), ...rows.map((r) => r.map((c) => `"${c}"`).join(','))].join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `odds-factory-users-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // Device & daily telemetry breakdown
  const mobileCount = useMemo(() => users.filter((u) => u.isMobile).length, [users])
  const desktopCount = useMemo(() => users.length - mobileCount, [users, mobileCount])
  const mobilePct = users.length > 0 ? Math.round((mobileCount / users.length) * 100) : 0
  const activeTodayCount = useMemo(() => users.filter((u) => (u.todayVisits || 0) > 0 || (u.todayHits || 0) > 0).length, [users])
  const totalTodayHits = useMemo(() => users.reduce((s, u) => s + (u.todayHits || 0), 0), [users])
  const activeRolloversCount = useMemo(() => users.filter((u) => u.rolloverSummary?.startsWith('Day')).length, [users])
  const settledWins = useMemo(() => learningLogs.filter((l) => l.actualOutcome === 1).length, [learningLogs])
  const learningWinRate = learningLogs.length > 0 ? Math.round((settledWins / learningLogs.length) * 100) : null

  if (!isAuthorized) {
    return (
      <div className="max-w-md mx-auto my-12 bg-white border border-rose-200 rounded-2xl p-6 text-center space-y-3 shadow-sm font-sans animate-in fade-in duration-200">
        <div className="w-12 h-12 mx-auto rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center">
          <UiIcon name="lock" size={22} />
        </div>
        <h2 className="text-lg font-black text-zinc-950 m-0">Access Restricted</h2>
        <p className="text-xs text-zinc-500 leading-snug m-0">
          Reserved for authorized administrators (<span className="font-mono text-zinc-800 font-semibold">{auth.currentUser?.email || 'Guest'}</span>).
        </p>
        <button
          onClick={() => window.location.href = '/dashboard'}
          className="w-full py-2.5 px-4 bg-zinc-900 hover:bg-zinc-800 text-white font-bold text-xs rounded-xl cursor-pointer transition-colors"
        >
          Return to Dashboard
        </button>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-zinc-500 space-y-2.5">
        <UiIcon name="refresh" size={26} className="text-zinc-900 animate-spin" />
        <p className="text-xs font-bold text-zinc-500 m-0">Loading Telemetry…</p>
      </div>
    )
  }

  return (
    <div className="space-y-4 max-w-6xl mx-auto pb-12 font-sans animate-in fade-in duration-300">
      {/* ── Header Banner ────────────────────────────────────────────────── */}
      <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-xs relative overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1.5 flex-wrap">
              <span className="text-[10px] font-black uppercase tracking-wider bg-zinc-950 text-white px-2.5 py-0.5 rounded-full flex items-center gap-1.5">
                <UiIcon name="shield_check" size={11} className="text-emerald-400" />
                <span>Superadmin</span>
              </span>
              <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                Live Telemetry
              </span>
            </div>
            <h2 className="text-xl sm:text-2xl font-black text-zinc-950 tracking-tight m-0">
              Platform Telemetry
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5 font-medium m-0">
              User metrics, risk catches, and push broadcasts.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <button
              type="button"
              onClick={handleExportTelemetryCsv}
              className="py-2 px-3 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-xs font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
            >
              <UiIcon name="copy" size={13} />
              <span>Export CSV</span>
            </button>
            <button
              onClick={fetchAdminData}
              className="py-2 px-3.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 text-xs font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              <UiIcon name="refresh" size={13} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {broadcastBanner && (
          <div className="mt-3 p-3 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center justify-between text-xs text-emerald-900 font-semibold">
            <div className="flex items-center gap-2">
              <UiIcon name="megaphone" size={14} className="text-emerald-600 shrink-0" />
              <span>{broadcastBanner}</span>
            </div>
            <button
              onClick={() => setBroadcastBanner(null)}
              className="text-emerald-700 hover:text-emerald-950 font-bold cursor-pointer p-1"
              aria-label="Dismiss banner"
            >
              <UiIcon name="close" size={13} />
            </button>
          </div>
        )}
      </div>

      {/* ── 4 Key Metric Bento Cards ────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Total Users */}
        <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-zinc-400">
            <span className="text-[10px] font-black uppercase tracking-wider">Active Today</span>
            <div className="w-7 h-7 rounded-full bg-zinc-100 text-zinc-700 flex items-center justify-center">
              <UiIcon name="users" size={14} />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-zinc-950">{activeTodayCount} <span className="text-sm font-bold text-zinc-400">/ {users.length}</span></div>
          <p className="text-[11px] text-zinc-500 font-medium m-0">
            <strong className="text-emerald-600 font-bold">{totalTodayHits}</strong> page hits today
          </p>
        </div>

        {/* Slips Processed */}
        <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-zinc-400">
            <span className="text-[10px] font-black uppercase tracking-wider">Slips &amp; Rollovers</span>
            <div className="w-7 h-7 rounded-full bg-emerald-50 text-emerald-700 flex items-center justify-center">
              <UiIcon name="ticket" size={14} />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-zinc-950">{totalSlips}</div>
          <p className="text-[11px] text-zinc-500 font-medium m-0">
            <strong className="text-emerald-700 font-bold">{activeRolloversCount}</strong> active rollovers
          </p>
        </div>

        {/* OFI Learning Accuracy */}
        <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-zinc-400">
            <span className="text-[10px] font-black uppercase tracking-wider">OFI Settled Hit Rate</span>
            <div className="w-7 h-7 rounded-full bg-blue-50 text-blue-700 flex items-center justify-center">
              <UiIcon name="football" size={14} />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-zinc-950">{learningWinRate !== null ? `${learningWinRate}%` : `${totalMatches}`}</div>
          <p className="text-[11px] text-zinc-500 font-medium m-0">
            {learningLogs.length > 0 ? `${settledWins}/${learningLogs.length} settled green` : 'Football telemetry live'}
          </p>
        </div>

        {/* Mobile vs Desktop */}
        <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-zinc-400">
            <span className="text-[10px] font-black uppercase tracking-wider">Mobile Share</span>
            <div className="w-7 h-7 rounded-full bg-purple-50 text-purple-700 flex items-center justify-center">
              <UiIcon name="mobile" size={14} />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-zinc-950">{mobilePct}%</div>
          <p className="text-[11px] text-zinc-500 font-medium m-0">
            {mobileCount} Mobile · {desktopCount} Web
          </p>
        </div>
      </div>

      {/* ── Main Two-Column Layout ────────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Left Column (2 Cols): Live User Directory */}
        <div className="lg:col-span-2 space-y-3">
          <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div>
                <h3 className="text-base font-black text-zinc-950 tracking-tight m-0">User Directory</h3>
                <p className="text-xs text-zinc-500 font-medium m-0">
                  Registered &amp; guest sessions
                </p>
              </div>

              {/* Segmented Filter */}
              <div className="bg-zinc-100 p-1 rounded-xl flex items-center gap-1 flex-wrap text-xs font-bold">
                {[
                  { id: 'all', label: `All (${users.length})` },
                  { id: 'active_today', label: `Today (${activeTodayCount})` },
                  { id: 'rollover', label: `Rollover (${activeRolloversCount})` },
                  { id: 'registered', label: 'Reg' },
                  { id: 'guests', label: 'Guests' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setUserFilter(tab.id as any)}
                    className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${
                      userFilter === tab.id ? 'bg-white text-zinc-900 shadow-xs' : 'text-zinc-500 hover:text-zinc-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Platform Slip Demand Summary Strip */}
            {platformSlipAnalytics.totalAnalyzedSlips > 0 && (
              <div className="p-2.5 rounded-xl bg-[#f7faf8] border border-[#dce7df] flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-bold text-[#183b2d]">Top User Markets:</span>
                  {platformSlipAnalytics.topMarkets.map(([mk, cnt]) => (
                    <span key={mk} className="px-2 py-0.5 rounded bg-white border border-[#dce4de] font-mono text-[10px] text-[#16201c]">
                      {mk} ({cnt})
                    </span>
                  ))}
                </div>
                {platformSlipAnalytics.avgSurvival !== null && (
                  <span className="font-mono font-bold text-emerald-700 shrink-0">
                    Avg User Ticket Health: {platformSlipAnalytics.avgSurvival}%
                  </span>
                )}
              </div>
            )}

            {/* Search & Sort Row */}
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <UiIcon name="audit" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
                <input
                  type="text"
                  placeholder="Search email, name, or UID…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-4 py-2 bg-zinc-50 border border-zinc-200/80 rounded-xl text-xs font-medium text-zinc-800 placeholder-zinc-400 focus:outline-none focus:border-zinc-400 transition-colors"
                />
              </div>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as any)}
                aria-label="Sort users"
                className="px-3 py-2 bg-zinc-50 border border-zinc-200/80 rounded-xl text-xs font-bold text-zinc-700 cursor-pointer"
              >
                <option value="recent">Sort: Recent Activity</option>
                <option value="hits">Sort: Most Hits Today</option>
                <option value="slips">Sort: Most Saved Slips</option>
                <option value="rollover">Sort: Active Rollover</option>
              </select>
            </div>

            {/* User List */}
            <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
              {filteredUsers.length === 0 ? (
                <div className="text-center py-10 text-zinc-400 space-y-1.5">
                  <UiIcon name="folder" size={28} className="text-zinc-300 mx-auto" />
                  <p className="text-xs font-semibold m-0">No users matching filter</p>
                </div>
              ) : (
                filteredUsers.map((u) => {
                  const isInspecting = selectedUser?.id === u.id
                  return (
                  <div
                    key={u.id}
                    onClick={() => setSelectedUser(isInspecting ? null : u)}
                    className={`p-3 border rounded-xl transition-colors cursor-pointer space-y-2 ${
                      isInspecting ? 'bg-emerald-50/40 border-emerald-300' : 'bg-zinc-50/70 hover:bg-zinc-50 border-zinc-200/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 ${
                          u.isGuest
                            ? 'bg-zinc-200 text-zinc-600'
                            : 'bg-emerald-100 text-emerald-800'
                        }`}
                      >
                        {u.displayName ? u.displayName.slice(0, 2).toUpperCase() : 'PU'}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-black text-zinc-900 truncate">
                            {u.displayName || u.email}
                          </span>
                          <span
                            className={`text-[9px] font-bold px-1.5 py-0.2 rounded ${
                              u.isGuest
                                ? 'bg-zinc-200/80 text-zinc-600'
                                : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            }`}
                          >
                            {u.isGuest ? 'Guest' : 'Reg'}
                          </span>
                          {(u.todayVisits || 0) > 0 && (
                            <span className="text-[9px] font-mono font-bold px-1.5 py-0.2 rounded bg-blue-50 text-blue-700 border border-blue-200">
                              {u.todayVisits}x today
                            </span>
                          )}
                          {u.rolloverSummary && (
                            <span className="text-[9px] font-mono font-bold px-1.5 py-0.2 rounded bg-amber-50 text-amber-800 border border-amber-200">
                              {u.rolloverSummary}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-zinc-400 flex-wrap">
                          <span className="truncate">{u.email}</span>
                          <span>·</span>
                          <span className="flex items-center gap-1 shrink-0">
                            <UiIcon name={u.isMobile ? 'mobile' : 'laptop'} size={11} />
                            {u.device || 'Browser'}
                          </span>
                          {u.lastRoute && (
                            <>
                              <span>·</span>
                              <span className="font-mono text-[10px] text-emerald-700 font-semibold">{u.lastRoute}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                      <div className="text-right hidden sm:block">
                        <div className="text-xs font-black text-zinc-900">
                          {u.slipCount} slips · {u.todayHits || 0} hits today
                        </div>
                        <div className="text-[10px] text-zinc-400 font-medium">
                          {u.lastLogin}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          setDashboardInspectUser(u)
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] text-[10px] font-extrabold cursor-pointer transition-colors"
                      >
                        Dashboard
                      </button>

                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDeleteUser(u.id)
                        }}
                        className="w-7 h-7 rounded-lg hover:bg-rose-50 text-zinc-400 hover:text-rose-600 flex items-center justify-center transition-colors cursor-pointer"
                        title="Delete User Telemetry"
                      >
                        <UiIcon name="trash" size={14} />
                      </button>
                    </div>
                    </div>

                    {isInspecting && (
                      <div className="pt-2 border-t border-zinc-200/70 text-[11px] text-zinc-700 space-y-1.5">
                        <div className="flex items-center justify-between flex-wrap gap-1">
                          <span className="font-bold text-zinc-900">Daily Activity Breakdown</span>
                          <span className="font-mono text-[10px] text-zinc-500">UID: {u.id.slice(0, 12)}…</span>
                        </div>
                        {u.todayTabs && u.todayTabs.length > 0 && (
                          <div className="flex items-center gap-1 flex-wrap">
                            <span className="text-zinc-500">Tabs today:</span>
                            {u.todayTabs.map((t) => (
                              <span key={t} className="px-1.5 py-0.5 rounded bg-white border border-zinc-200 font-mono text-[10px] text-zinc-800">
                                {t}
                              </span>
                            ))}
                          </div>
                        )}
                        {u.dailyActivity && Object.keys(u.dailyActivity).length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                            {Object.entries(u.dailyActivity)
                              .sort(([a], [b]) => b.localeCompare(a))
                              .slice(0, 6)
                              .map(([dayStr, act]) => (
                                <div key={dayStr} className="p-2 rounded-lg bg-white border border-zinc-200/80 flex items-center justify-between text-[10px] font-mono">
                                  <span className="font-bold text-zinc-900">{dayStr}</span>
                                  <span className="text-zinc-600">
                                    {act.visits || 0} visits · {act.pageHits || 0} hits · {act.lastRoute || '/'}
                                  </span>
                                </div>
                              ))}
                          </div>
                        ) : (
                          <div className="text-zinc-500">No dated activity recorded yet — logs automatically as user browses.</div>
                        )}
                      </div>
                    )}
                  </div>
                )})
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Dropped Traps & System Health */}
        <div className="space-y-4">
          {/* Top Dropped Traps */}
          <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-black text-zinc-950 tracking-tight m-0">Flagged Risks</h3>
                <p className="text-[11px] text-zinc-400 font-medium m-0">High-risk selections caught</p>
              </div>

              <select
                value={timeFilter}
                onChange={(e) => setTimeFilter(Number(e.target.value))}
                aria-label="Filter dropped traps timeframe"
                className="text-[11px] font-bold bg-zinc-50 border border-zinc-200 rounded-lg px-2 py-1 text-zinc-700"
              >
                <option value={24 * 3600 * 1000}>24h</option>
                <option value={7 * 24 * 3600 * 1000}>7d</option>
                <option value={30 * 24 * 3600 * 1000}>30d</option>
                <option value={0}>All</option>
              </select>
            </div>

            <div className="space-y-2">
              {droppedPicks.length === 0 ? (
                <div className="text-center py-6 text-zinc-400 space-y-1">
                  <UiIcon name="shield_check" size={24} className="text-zinc-300 mx-auto" />
                  <p className="text-xs font-semibold m-0">No risky traps recorded</p>
                </div>
              ) : (
                droppedPicks.map((p, idx) => (
                  <div
                    key={idx}
                    className="p-2.5 bg-zinc-50/70 border border-zinc-200/60 rounded-xl flex items-center justify-between text-xs"
                  >
                    <div className="min-w-0 pr-2">
                      <div className="font-bold text-zinc-900 truncate">{p.matchLabel}</div>
                      <div className="text-[10px] text-rose-600 font-semibold flex items-center gap-1 mt-0.5">
                        <UiIcon name="warning" size={11} />
                        <span className="truncate">{p.market}</span>
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 text-[10px] font-black shrink-0 border border-rose-200">
                      {p.count}x
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* System Infrastructure Health */}
          <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-2.5">
            <h3 className="text-sm font-black text-zinc-950 tracking-tight m-0">Infrastructure</h3>

            <div className="space-y-2 text-xs font-medium">
              <div className="p-2.5 bg-zinc-50 border border-zinc-200/60 rounded-xl flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-zinc-700">
                  <UiIcon name="server" size={14} className={optaHealth.live ? 'text-emerald-500' : 'text-amber-500'} />
                  <span>Live Odds Feed</span>
                </span>
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                  optaHealth.live
                    ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                    : 'text-amber-800 bg-amber-50 border-amber-200'
                }`}>
                  {optaHealth.detail}
                </span>
              </div>

              <div className="p-2.5 bg-zinc-50 border border-zinc-200/60 rounded-xl flex items-center justify-between">
                <span className="flex items-center gap-2 text-zinc-700">
                  <UiIcon name="shield_check" size={14} className="text-blue-500" />
                  <span>Multi-Sport Verification</span>
                </span>
                <span className="text-[10px] font-bold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full">
                  Active
                </span>
              </div>

              <div className="p-2.5 bg-zinc-50 border border-zinc-200/60 rounded-xl flex items-center justify-between">
                <span className="flex items-center gap-2 text-zinc-700">
                  <UiIcon name="cloud" size={14} className="text-purple-500" />
                  <span>Firebase &amp; API</span>
                </span>
                <span className="text-[10px] font-bold text-purple-700 bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full">
                  {isFirebaseConfigured ? 'Connected' : 'Local'}
                </span>
              </div>
            </div>
          </div>

          {/* OFI Continuous Learning Telemetry */}
          <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-black text-zinc-950 tracking-tight m-0">OFI Learning Feed</h3>
                <p className="text-[11px] text-zinc-400 font-medium m-0">Settled picks &amp; error taxonomy</p>
              </div>
              {learningWinRate !== null && (
                <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                  {learningWinRate}% Win
                </span>
              )}
            </div>

            {learningLogs.length === 0 ? (
              <div className="text-center py-5 text-zinc-400 text-xs">
                No settled OFI predictions recorded yet.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {learningLogs.slice(0, 8).map((log) => (
                  <div key={log.id} className="p-2 bg-zinc-50 border border-zinc-200/60 rounded-xl flex items-center justify-between text-[11px] gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-zinc-900 truncate">{log.matchLabel}</div>
                      <div className="text-[10px] text-zinc-500 truncate">
                        {log.market} @{log.odds.toFixed(2)} · {log.errorCategory.replace(/_/g, ' ')}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full font-mono text-[10px] font-bold shrink-0 ${
                      log.actualOutcome === 1 ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                    }`}>
                      {log.actualOutcome === 1 ? 'WON' : 'LOST'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Telegram Bot Analytics (@OddsFactoryBetsBot) ─────────────────── */}
      <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div>
            <div className="flex items-center gap-2 mb-0.5">
              <div className="w-6 h-6 rounded-lg bg-[#183b2d] text-[#dfff46] flex items-center justify-center">
                <UiIcon name="send" size={13} />
              </div>
              <h3 className="text-base sm:text-lg font-black text-zinc-950 tracking-tight m-0">
                Telegram Bot Analytics
              </h3>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                  botStats.online
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-zinc-100 text-zinc-600 border-zinc-200'
                }`}
              >
                {botStats.loading
                  ? 'Checking…'
                  : botStats.online
                  ? botStats.secretProtected
                    ? 'Online · Protected'
                    : 'Online'
                  : 'Offline'}
              </span>
            </div>
            <p className="text-xs text-zinc-500 font-medium m-0">
              Live command usage, booked SportyBet codes &amp; subscriber alerts for @OddsFactoryBetsBot.
            </p>
          </div>
          <a
            href={botStats.botLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-[11px] font-bold px-3 py-1.5 rounded-xl bg-[#f4f7f5] hover:bg-[#e8f0eb] text-[#183b2d] border border-[#dce4de] self-start sm:self-auto shrink-0 no-underline"
          >
            <span>Open @OddsFactoryBetsBot</span>
            <UiIcon name="external" size={12} />
          </a>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/70 space-y-0.5">
            <div className="text-[10px] font-black uppercase tracking-wider text-zinc-400">Bot Users</div>
            <div className="text-xl font-black text-zinc-950">{botStats.totalUsers}</div>
            <div className="text-[11px] text-zinc-500">{botStats.active24h} active in 24h</div>
          </div>
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/70 space-y-0.5">
            <div className="text-[10px] font-black uppercase tracking-wider text-zinc-400">Commands Run</div>
            <div className="text-xl font-black text-zinc-950">{botStats.totalCommands}</div>
            <div className="text-[11px] text-zinc-500">
              {Object.keys(botStats.commandCounts).length} command types
            </div>
          </div>
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/70 space-y-0.5">
            <div className="text-[10px] font-black uppercase tracking-wider text-zinc-400">Codes Booked</div>
            <div className="text-xl font-black text-emerald-700">{botStats.codesBooked}</div>
            <div className="text-[11px] text-zinc-500">Live SportyBet shares</div>
          </div>
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/70 space-y-0.5">
            <div className="text-[10px] font-black uppercase tracking-wider text-zinc-400">Alert Subs</div>
            <div className="text-xl font-black text-zinc-950">{botStats.alertSubscribers}</div>
            <div className="text-[11px] text-zinc-500">Opted-in via /alerts</div>
          </div>
        </div>

        {!botStats.loading && !botStats.persistentReady && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2">
            <UiIcon name="warning" size={15} className="shrink-0 mt-0.5 text-amber-600" />
            <span>
              Showing current warm-instance counters only. Add <code>FIREBASE_SERVICE_ACCOUNT</code> in Vercel
              Environment Variables to persist full Telegram bot history across serverless restarts.
            </span>
          </div>
        )}

        {Object.keys(botStats.commandCounts).length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-bold text-zinc-600 mr-1">Command Mix:</span>
            {Object.entries(botStats.commandCounts)
              .sort((a, b) => b[1] - a[1])
              .map(([cmd, count]) => (
                <span
                  key={cmd}
                  className="px-2.5 py-0.5 rounded-lg bg-[#f4f7f5] border border-[#dce4de] font-mono text-[11px] font-bold text-[#183b2d]"
                >
                  {cmd} ({count})
                </span>
              ))}
          </div>
        )}

        {botStats.recentEvents.length > 0 ? (
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
            {botStats.recentEvents.slice(0, 10).map((ev, idx) => (
              <div
                key={ev.id || `${ev.chatId}-${idx}`}
                className="p-2.5 bg-zinc-50 border border-zinc-200/60 rounded-xl flex items-center justify-between gap-3 text-[11px]"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-mono font-bold text-[#183b2d]">{ev.command}</span>
                    <span className="text-zinc-500">
                      by {ev.username ? `@${ev.username}` : ev.firstName || `Chat ${ev.chatId.slice(-4)}`}
                    </span>
                    {ev.detail && <span className="text-zinc-400 truncate max-w-[220px]">· {ev.detail}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0 font-mono">
                  {ev.combinedOdds ? (
                    <span className="px-1.5 py-0.5 rounded bg-white border border-zinc-200 text-[10px] text-zinc-700">
                      @{Number(ev.combinedOdds).toFixed(2)}x
                    </span>
                  ) : null}
                  {ev.shareCode ? (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                      {ev.shareCode}
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-center py-4 text-xs text-zinc-400">
            No bot commands logged yet — send /picks or /rollover in @OddsFactoryBetsBot to populate telemetry.
          </div>
        )}
      </div>

      {/* ── Global Broadcast Center ──────────────────────────────────────── */}
      <div id="admin-broadcast-center" className="bg-white border border-zinc-200/80 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div>
            <div className="flex items-center gap-2 mb-0.5">
              <div className="w-6 h-6 rounded-lg bg-zinc-900 text-white flex items-center justify-center">
                <UiIcon name="megaphone" size={13} />
              </div>
              <h3 className="text-base sm:text-lg font-black text-zinc-950 tracking-tight m-0">Broadcast Center</h3>
            </div>
            <p className="text-xs text-zinc-500 font-medium m-0">
              Send real-time banners &amp; phone push alerts.
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-3 py-1 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 self-start sm:self-auto shrink-0">
            <UiIcon name="mobile" size={13} />
            <span>{pushDeviceCount} Push {pushDeviceCount === 1 ? 'Device' : 'Devices'}</span>
          </span>
        </div>

        {dispatchNotice && (
          <div className={`p-3 rounded-xl border text-xs font-semibold flex items-start gap-2 ${
            dispatchNotice.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}>
            <UiIcon
              name={dispatchNotice.ok ? 'check_circle' : 'warning'}
              size={15}
              className={`shrink-0 mt-0.5 ${dispatchNotice.ok ? 'text-emerald-600' : 'text-amber-600'}`}
            />
            <span>{dispatchNotice.text}</span>
          </div>
        )}

        <form onSubmit={handleSendNotification} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2 space-y-1">
              <label className="text-xs font-bold text-zinc-700">Title</label>
              <input
                type="text"
                value={notifTitle}
                onChange={(e) => setNotifTitle(e.target.value)}
                placeholder="e.g. Weekend Update or Notice"
                required
                className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200/80 rounded-xl text-xs font-medium text-zinc-900 placeholder-zinc-400 focus:outline-none focus:border-zinc-400"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-zinc-700">Audience</label>
              <select
                value={notifTarget}
                onChange={(e) => setNotifTarget(e.target.value)}
                className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200/80 rounded-xl text-xs font-bold text-zinc-800 focus:outline-none focus:border-zinc-400"
              >
                <option value="ALL">All Users</option>
                <option value="registered">Registered Only</option>
                <option value="guests">Guests Only</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-zinc-700">Tap Link</label>
              <select
                value={notifUrl}
                onChange={(e) => setNotifUrl(e.target.value)}
                className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200/80 rounded-xl text-xs font-bold text-zinc-800 focus:outline-none focus:border-zinc-400"
              >
                <option value="/builder">Model Picks (/builder)</option>
                <option value="/audit">Slip Audit (/audit)</option>
                <option value="/history">History (/history)</option>
                <option value="/dashboard">Overview (/dashboard)</option>
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-bold text-zinc-700">Message</label>
            <textarea
              value={notifMessage}
              onChange={(e) => setNotifMessage(e.target.value)}
              placeholder="Broadcast message…"
              rows={2}
              required
              className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200/80 rounded-xl text-xs font-medium text-zinc-900 placeholder-zinc-400 focus:outline-none focus:border-zinc-400 resize-none"
            ></textarea>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={async () => {
                const perm = await requestPhoneNotificationPermission()
                if (!perm.success && perm.error) {
                  setDispatchNotice({ ok: false, text: perm.error })
                  return
                }
                const shown = await showSystemPhoneNotification(
                  notifTitle.trim() || 'Odds Factory Phone Alert Test',
                  notifMessage.trim() || 'Preview of notification tray alert.',
                  notifUrl,
                  `admin-test-${Date.now()}`
                )
                setDispatchNotice({
                  ok: shown.shown,
                  text: shown.shown
                    ? (perm.warning
                      ? `Phone alert fired: ${perm.warning}`
                      : 'Test alert delivered to this device.')
                    : (shown.error || 'Could not display test notification.'),
                })
              }}
              className="px-3.5 py-2 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 text-xs font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
            >
              <UiIcon name="bell" size={14} className="text-emerald-600" />
              <span>Test Phone</span>
            </button>

            <button
              type="submit"
              disabled={isSending}
              className="px-5 py-2 bg-zinc-950 hover:bg-black text-white text-xs font-black rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
            >
              {isSending ? (
                <>
                  <UiIcon name="refresh" size={14} className="animate-spin" />
                  <span>Sending…</span>
                </>
              ) : (
                <>
                  <UiIcon name="send" size={14} />
                  <span>Send Broadcast</span>
                </>
              )}
            </button>
          </div>
        </form>

        {/* Live Broadcast Feed */}
        {broadcasts.length > 0 && (
          <div className="pt-3 border-t border-zinc-100 space-y-2">
            <h4 className="text-xs font-black text-zinc-900 uppercase tracking-wider m-0">
              Broadcasts ({broadcasts.length})
            </h4>
            <div className="space-y-2">
              {broadcasts.map((b) => (
                <div
                  key={b.id}
                  className={`p-3 rounded-xl border flex items-start justify-between gap-3 transition-colors ${
                    b.active ? 'bg-emerald-50/50 border-emerald-200/80' : 'bg-zinc-50 border-zinc-200/60 opacity-60'
                  }`}
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-xs text-zinc-900">{b.title}</span>
                      <span
                        className={`text-[9px] font-bold px-2 py-0.5 rounded-full ${
                          b.active
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-zinc-200 text-zinc-600'
                        }`}
                      >
                        {b.active ? 'Live' : 'Inactive'}
                      </span>
                      <span className="text-[10px] text-zinc-400 font-medium">· {b.createdAt}</span>
                    </div>
                    <p className="text-xs text-zinc-600 font-medium m-0">{b.message}</p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {b.active && (
                      <button
                        onClick={() => handleDeactivateBroadcast(b.id)}
                        className="px-2 py-1 text-[10px] font-bold bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-lg transition-colors cursor-pointer"
                        title="Deactivate broadcast"
                      >
                        Stop
                      </button>
                    )}
                    <button
                      onClick={() => handleDeleteBroadcast(b.id)}
                      className="w-7 h-7 rounded-lg hover:bg-rose-50 text-zinc-400 hover:text-rose-600 flex items-center justify-center transition-colors cursor-pointer"
                      title="Delete broadcast"
                    >
                      <UiIcon name="trash" size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ── Responsive User Dashboard Inspector Modal ────────────────────── */}
      {dashboardInspectUser && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setDashboardInspectUser(null)}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/55 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[92dvh] bg-white rounded-2xl border border-[#dce4de] shadow-2xl flex flex-col overflow-hidden"
          >
            {/* Modal Header */}
            <div className="px-4 sm:px-5 py-3.5 bg-[#183b2d] text-white flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-[#dfff46] font-bold">
                  Admin User Dashboard View
                </div>
                <h3 className="text-sm sm:text-base font-extrabold truncate m-0">
                  {dashboardInspectUser.displayName || dashboardInspectUser.email}
                </h3>
                <div className="text-[11px] text-[#c7d8cc] truncate">
                  {dashboardInspectUser.email} · {dashboardInspectUser.device} · Last: {dashboardInspectUser.lastRoute}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const uid = dashboardInspectUser.id
                    setDashboardInspectUser(null)
                    setNotifTarget(uid)
                    setTimeout(() => {
                      document.getElementById('admin-broadcast-center')?.scrollIntoView({ behavior: 'smooth' })
                    }, 120)
                  }}
                  className="px-2.5 py-1.5 rounded-xl bg-[#dfff46] hover:bg-[#d2f537] text-[#16201c] text-[11px] font-extrabold cursor-pointer transition-colors"
                >
                  Message User
                </button>
                <button
                  type="button"
                  onClick={() => setDashboardInspectUser(null)}
                  className="w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer shrink-0"
                  aria-label="Close user dashboard"
                >
                  <UiIcon name="close" size={14} />
                </button>
              </div>
            </div>

            {/* Scrollable Body */}
            <div className="p-4 sm:p-5 overflow-y-auto space-y-4 bg-[#f7faf8]">
              {/* KPI Overview */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="p-3 rounded-xl bg-white border border-[#e3e9e5]">
                  <span className="text-[10px] font-mono text-[#71807a] uppercase block">Saved Slips</span>
                  <strong className="text-lg font-black text-[#16201c]">{dashboardInspectUser.slipCount}</strong>
                </div>
                <div className="p-3 rounded-xl bg-white border border-[#e3e9e5]">
                  <span className="text-[10px] font-mono text-[#71807a] uppercase block">Avg Win Chance</span>
                  <strong className="text-lg font-black text-emerald-700">
                    {dashboardInspectUser.slipsPreview && dashboardInspectUser.slipsPreview.length > 0
                      ? `${Math.round(
                          dashboardInspectUser.slipsPreview.reduce((s, sl) => s + (sl.survivalProbability || 0), 0) /
                            dashboardInspectUser.slipsPreview.length
                        )}%`
                      : '—'}
                  </strong>
                </div>
                <div className="p-3 rounded-xl bg-white border border-[#e3e9e5]">
                  <span className="text-[10px] font-mono text-[#71807a] uppercase block">Today Hits</span>
                  <strong className="text-lg font-black text-[#16201c]">{dashboardInspectUser.todayHits || 0}</strong>
                </div>
                <div className="p-3 rounded-xl bg-white border border-[#e3e9e5]">
                  <span className="text-[10px] font-mono text-[#71807a] uppercase block">Rollover Status</span>
                  <strong className="text-xs font-extrabold text-amber-800 block mt-0.5 truncate">
                    {dashboardInspectUser.rolloverSummary || 'None active'}
                  </strong>
                </div>
              </div>

              {/* Rollover Snapshot */}
              {dashboardInspectUser.rolloverDetail && (
                <div className="p-3.5 rounded-xl bg-white border border-[#dce4de] space-y-2">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <h4 className="text-xs font-extrabold text-[#16201c] m-0">
                      Rollover: {dashboardInspectUser.rolloverDetail.config?.planName || 'Plan'}
                    </h4>
                    <span className="px-2 py-0.5 rounded bg-[#eef5f0] text-[#183b2d] font-mono text-[10px] font-bold uppercase">
                      {dashboardInspectUser.rolloverDetail.status} · Day {dashboardInspectUser.rolloverDetail.currentDay}/
                      {dashboardInspectUser.rolloverDetail.config?.totalDays || '?'}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-xs font-mono">
                    <div className="p-2 rounded-lg bg-[#f8faf8]">
                      <span className="text-[10px] text-[#71807a] block">Start Stake</span>
                      <b>₦{(dashboardInspectUser.rolloverDetail.config?.initialStake || 0).toLocaleString()}</b>
                    </div>
                    <div className="p-2 rounded-lg bg-[#f8faf8]">
                      <span className="text-[10px] text-[#71807a] block">Current Stake</span>
                      <b className="text-emerald-700">₦{(dashboardInspectUser.rolloverDetail.currentStake || 0).toLocaleString()}</b>
                    </div>
                    <div className="p-2 rounded-lg bg-[#f8faf8]">
                      <span className="text-[10px] text-[#71807a] block">Daily Target</span>
                      <b>@{Number(dashboardInspectUser.rolloverDetail.config?.dailyTargetOdds || 1.5).toFixed(2)}x</b>
                    </div>
                  </div>
                  {Array.isArray(dashboardInspectUser.rolloverDetail.daysLog) &&
                    dashboardInspectUser.rolloverDetail.daysLog.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap pt-1">
                        {dashboardInspectUser.rolloverDetail.daysLog.slice(-10).map((d) => (
                          <span
                            key={d.day}
                            className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                              d.status === 'won'
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : 'bg-rose-50 text-rose-700 border-rose-200'
                            }`}
                          >
                            D{d.day} {d.status === 'won' ? '✓' : '✕'} @{Number(d.odds || 1).toFixed(2)}x
                          </span>
                        ))}
                      </div>
                    )}
                </div>
              )}

              {/* Saved Slips Mirror */}
              <div className="space-y-2">
                <h4 className="text-xs font-extrabold text-[#16201c] uppercase tracking-wider m-0">
                  User&apos;s Saved Slips ({dashboardInspectUser.slipsPreview?.length || 0})
                </h4>
                {!dashboardInspectUser.slipsPreview || dashboardInspectUser.slipsPreview.length === 0 ? (
                  <div className="p-4 rounded-xl bg-white border border-[#e3e9e5] text-xs text-[#71807a] text-center">
                    No saved slips found for this user yet.
                  </div>
                ) : (
                  dashboardInspectUser.slipsPreview.map((sl) => (
                    <div key={sl.id} className="p-3 rounded-xl bg-white border border-[#e3e9e5] space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                          <div className="text-xs font-extrabold text-[#16201c]">{sl.name}</div>
                          <div className="text-[10px] font-mono text-[#71807a]">
                            {sl.legCount} legs · {sl.createdAt ? new Date(sl.createdAt).toLocaleString() : 'Saved'}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 font-mono text-xs">
                          <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-bold">
                            {Math.round(sl.survivalProbability)}% win
                          </span>
                          <span className="font-black text-[#16201c]">@{sl.combinedOdds.toFixed(2)}x</span>
                        </div>
                      </div>
                      {sl.legs.length > 0 && (
                        <div className="space-y-1 pt-1.5 border-t border-[#eef2ee]">
                          {sl.legs.map((lg, idx) => (
                            <div key={idx} className="flex items-center justify-between text-[11px] gap-2">
                              <span className="text-[#2b3a32] truncate">{lg.matchLabel}</span>
                              <span className="font-mono font-bold text-[#183b2d] shrink-0">
                                {lg.market} @{lg.odds.toFixed(2)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              {/* Daily Activity Timeline */}
              {dashboardInspectUser.dailyActivity && Object.keys(dashboardInspectUser.dailyActivity).length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-xs font-extrabold text-[#16201c] uppercase tracking-wider m-0">
                    Daily Activity History
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {Object.entries(dashboardInspectUser.dailyActivity)
                      .sort(([a], [b]) => b.localeCompare(a))
                      .slice(0, 8)
                      .map(([dStr, act]) => (
                        <div key={dStr} className="p-2.5 rounded-xl bg-white border border-[#e3e9e5] text-[11px] space-y-1">
                          <div className="flex items-center justify-between font-mono">
                            <b className="text-[#16201c]">{dStr}</b>
                            <span className="text-emerald-700 font-bold">{act.visits || 0}v / {act.pageHits || 0}h</span>
                          </div>
                          {act.tabs && act.tabs.length > 0 && (
                            <div className="text-[10px] text-[#71807a] truncate">
                              Tabs: {act.tabs.join(', ')}
                            </div>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
