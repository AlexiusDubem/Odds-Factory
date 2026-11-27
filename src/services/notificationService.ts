import { getToken, onMessage } from 'firebase/messaging'
import { doc, setDoc, serverTimestamp } from 'firebase/firestore'
import { messaging, db, auth, isFirebaseConfigured } from '../config/firebase'

const PUSH_TOKEN_KEY = 'odds_factory_fcm_token'
const LAST_PUSHED_BCAST_KEY = 'odds_factory_last_pushed_bcast'
const PUSH_SW_URL = '/firebase-push/firebase-messaging-sw.js'
const PUSH_SW_SCOPE = '/firebase-push/'

export type PhoneAlertStatus =
  | 'unsupported'
  | 'insecure_context'
  | 'ios_needs_homescreen'
  | 'denied'
  | 'default'
  | 'tray_only'
  | 'fcm_ready'

export function isIosNonStandalone(): boolean {
  if (typeof window === 'undefined') return false
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent)
  if (!isIos) return false
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    (window.navigator as any).standalone === true
  return !isStandalone
}

export function getPhoneAlertStatus(): PhoneAlertStatus {
  if (typeof window === 'undefined') return 'unsupported'
  if (isIosNonStandalone()) return 'ios_needs_homescreen'
  if (!('Notification' in window)) return 'unsupported'
  if (!window.isSecureContext) return 'insecure_context'
  if (Notification.permission === 'denied') return 'denied'
  if (Notification.permission !== 'granted') return 'default'
  return localStorage.getItem(PUSH_TOKEN_KEY) ? 'fcm_ready' : 'tray_only'
}

export function phoneAlertsAreEnabled(): boolean {
  const status = getPhoneAlertStatus()
  return status === 'fcm_ready' || status === 'tray_only'
}

export async function getPushWorkerRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined
  try {
    const existing = await navigator.serviceWorker.getRegistration(PUSH_SW_SCOPE)
    if (existing) return existing
    return await navigator.serviceWorker.register(PUSH_SW_URL, { scope: PUSH_SW_SCOPE })
  } catch (err) {
    console.warn('Push service worker registration note:', err)
    try {
      return await navigator.serviceWorker.ready
    } catch {
      return undefined
    }
  }
}

/**
 * Displays a native OS / phone notification tray alert (swipe-down notification panel)
 * via ServiceWorkerRegistration.showNotification so Android & Desktop both render it reliably.
 */
export async function showSystemPhoneNotification(
  title: string,
  message: string,
  url = '/builder',
  tag?: string
): Promise<{ shown: boolean; error?: string }> {
  try {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return { shown: false, error: 'System notifications are not supported on this browser.' }
    }
    if (Notification.permission !== 'granted') {
      return { shown: false, error: 'Notification permission has not been granted yet.' }
    }

    const notifTag = tag || `odds-factory-${Date.now()}`
    if (tag) {
      const lastTag = localStorage.getItem(LAST_PUSHED_BCAST_KEY)
      if (lastTag === tag) {
        return { shown: false }
      }
      localStorage.setItem(LAST_PUSHED_BCAST_KEY, tag)
    }

    const options: NotificationOptions & { vibrate?: number[]; renotify?: boolean; actions?: any[] } = {
      body: message,
      icon: '/logo.png',
      badge: '/logo.png',
      tag: notifTag,
      renotify: true,
      vibrate: [200, 100, 200],
      data: { url },
      actions: [{ action: 'open_app', title: 'Open Odds Factory' }],
    }

    const registration = await getPushWorkerRegistration()
    if (registration && 'showNotification' in registration) {
      await registration.showNotification(title, options)
      return { shown: true }
    }

    const n = new Notification(title, options)
    n.onclick = () => {
      window.focus()
      if (url && url !== window.location.pathname) {
        window.location.href = url
      }
      n.close()
    }
    return { shown: true }
  } catch (err: any) {
    console.warn('System phone notification error:', err)
    return { shown: false, error: err?.message || 'Could not display system notification.' }
  }
}

export async function subscribeForegroundFCM(): Promise<() => void> {
  try {
    const msgInstance = await messaging()
    if (!msgInstance) return () => {}
    return onMessage(msgInstance, (payload) => {
      const title = payload.notification?.title || payload.data?.title || 'Odds Factory Alert'
      const body = payload.notification?.body || payload.data?.message || payload.data?.body || ''
      const url = payload.data?.url || '/builder'
      const tag = payload.data?.broadcastId || `fcm-${Date.now()}`
      if (title || body) {
        showSystemPhoneNotification(title, body, url, tag).catch(() => {})
      }
    })
  } catch {
    return () => {}
  }
}

export async function requestPhoneNotificationPermission(): Promise<{
  success: boolean
  mode?: 'fcm_and_tray' | 'tray_only'
  token?: string
  warning?: string
  error?: string
}> {
  try {
    if (isIosNonStandalone()) {
      return {
        success: false,
        error: 'On iPhone/iPad, tap Share → Add to Home Screen first, then open Odds Factory from your Home Screen to enable phone notifications.',
      }
    }

    if (!('Notification' in window)) {
      return { success: false, error: 'Push notifications are not supported on this browser.' }
    }

    if (!window.isSecureContext) {
      return { success: false, error: 'Phone alerts require HTTPS (or localhost).' }
    }

    const permission = Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission()

    if (permission !== 'granted') {
      return { success: false, error: 'Notification permission was blocked. Allow notifications in your browser settings.' }
    }

    const registration = await getPushWorkerRegistration()
    const user = auth.currentUser
    const vapidKey = (import.meta as any).env?.VITE_FIREBASE_VAPID_KEY

    if (!vapidKey) {
      // System notification tray alerts still work whenever app/PWA is open or synced
      if (user?.uid && isFirebaseConfigured) {
        await setDoc(doc(db, 'users', user.uid), {
          phoneAlertsEnabled: true,
          phoneAlertsUpdatedAt: serverTimestamp(),
        }, { merge: true }).catch(() => {})
      }
      return {
        success: true,
        mode: 'tray_only',
        warning: 'Phone notification panel is enabled when Odds Factory is active. To push even when the browser is closed, set VITE_FIREBASE_VAPID_KEY in Vercel.',
      }
    }

    const msgInstance = await messaging()
    if (!msgInstance) {
      return {
        success: true,
        mode: 'tray_only',
        warning: 'Browser notifications granted; background FCM push is unavailable on this browser.',
      }
    }

    const token = await getToken(msgInstance, {
      serviceWorkerRegistration: registration,
      vapidKey,
    }).catch((err) => {
      console.warn('FCM token registration failed:', err)
      return null
    })

    if (!token) {
      return {
        success: true,
        mode: 'tray_only',
        warning: 'Phone tray notifications granted, but FCM token registration did not finish. Check VITE_FIREBASE_VAPID_KEY.',
      }
    }

    if (isFirebaseConfigured) {
      await setDoc(doc(db, 'push_subscribers', token), {
        token,
        uid: user?.uid || 'anonymous',
        email: user?.email || '',
        userAgent: navigator.userAgent,
        updatedAt: serverTimestamp(),
        platform: /iphone|ipad|ipod/i.test(navigator.userAgent)
          ? 'iOS'
          : /android/i.test(navigator.userAgent)
          ? 'Android'
          : 'Desktop',
      }, { merge: true })

      if (user?.uid) {
        await setDoc(doc(db, 'users', user.uid), {
          fcmToken: token,
          phoneAlertsEnabled: true,
          fcmTokenUpdatedAt: serverTimestamp(),
        }, { merge: true })
        await setDoc(doc(db, 'users', user.uid, 'fcmTokens', token), {
          token,
          updatedAt: serverTimestamp(),
        }, { merge: true })
      }
    }

    localStorage.setItem(PUSH_TOKEN_KEY, token)
    return { success: true, mode: 'fcm_and_tray', token }
  } catch (err: any) {
    console.error('Failed to enable push notifications:', err)
    return { success: false, error: err?.message || 'Failed to enable notifications.' }
  }
}

export async function broadcastPhoneNotification(
  title: string,
  message: string,
  url = '/builder',
  broadcastId?: string,
  target = 'ALL'
): Promise<{
  success: boolean
  recipientCount: number
  failedCount?: number
  inAppRecipientCount?: number
  registeredDeviceCount?: number
  configMissing?: boolean
  error?: string
}> {
  try {
    const finalBroadcastId = broadcastId || `bcast-${Date.now()}`

    // Only write a broadcast document here if caller did not create one first
    if (!broadcastId && isFirebaseConfigured) {
      await setDoc(doc(db, 'broadcasts', finalBroadcastId), {
        title,
        message,
        url,
        target,
        active: true,
        createdAt: serverTimestamp(),
        sentBy: auth.currentUser?.email || 'admin',
      })
    }

    const idToken = await auth.currentUser?.getIdToken()
    if (!idToken) {
      return { success: false, recipientCount: 0, error: 'Please sign in again before sending phone alerts.' }
    }

    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` }
    const body = JSON.stringify({ title, message, url, broadcastId: finalBroadcastId, target })

    let pushRes = await fetch('/api/send-push', { method: 'POST', headers, body }).catch(() => null)
    if (!pushRes || pushRes.status === 404) {
      pushRes = await fetch('/api/local/send-push', { method: 'POST', headers, body }).catch(() => null)
    }

    const result = pushRes ? await pushRes.json().catch(() => null) : null
    if (!pushRes?.ok || !result?.success) {
      return {
        success: false,
        recipientCount: 0,
        configMissing: Boolean(result?.configMissing),
        error: result?.error || 'Phone push server could not send alerts.',
      }
    }

    return {
      success: true,
      recipientCount: result.broadcastedCount || 0,
      failedCount: result.failedCount || 0,
      inAppRecipientCount: result.inAppRecipientCount || 0,
      registeredDeviceCount: result.registeredDeviceCount || 0,
      configMissing: Boolean(result.configMissing),
    }
  } catch (err: any) {
    return { success: false, recipientCount: 0, error: err?.message || 'Push request failed.' }
  }
}
