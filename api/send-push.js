import { getApps, initializeApp, cert } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { getMessaging } from 'firebase-admin/messaging'

function getAdminApp() {
  const existing = getApps()
  if (existing.length > 0) return existing[0]
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
  if (!rawServiceAccount) {
    const err = new Error('FIREBASE_SERVICE_ACCOUNT is not configured in server environment variables.')
    err.code = 'MISSING_SERVICE_ACCOUNT'
    throw err
  }
  const serviceAccount = JSON.parse(rawServiceAccount)
  return initializeApp({ credential: cert(serviceAccount) })
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const app = getAdminApp()
    const authorization = req.headers.authorization || ''
    const idToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (!idToken) {
      return res.status(401).json({ success: false, error: 'Authentication is required.' })
    }

    const decoded = await getAuth(app).verifyIdToken(idToken)
    if (decoded.email?.toLowerCase() !== 'alexiusdubem7@gmail.com') {
      return res.status(403).json({ success: false, error: 'Only the administrator can send phone alerts.' })
    }

    const {
      title,
      message,
      url = '/builder',
      broadcastId = `broadcast-${Date.now()}`,
      target = 'ALL',
    } = req.body || {}

    if (!title || !message) {
      return res.status(400).json({ success: false, error: 'Title and message are required for push notification.' })
    }

    const db = getFirestore(app)
    const [subscribers, users, userTokens] = await Promise.all([
      db.collection('push_subscribers').get(),
      db.collection('users').get(),
      db.collectionGroup('fcmTokens').get(),
    ])

    // Filter target user UIDs when admin selects registered or guests only
    const allowedUids = new Set()
    const filteredUsers = users.docs.filter((doc) => {
      const data = doc.data()
      if (target === 'registered' && data.isGuest) return false
      if (target === 'guests' && !data.isGuest) return false
      allowedUids.add(doc.id)
      return true
    })

    // Collect deduplicated valid FCM tokens for the selected audience
    const tokenSet = new Set()
    subscribers.forEach((doc) => {
      const d = doc.data()
      if (target !== 'ALL' && d.uid && !allowedUids.has(d.uid)) return
      if (typeof d.token === 'string' && d.token.length > 40) tokenSet.add(d.token)
    })
    filteredUsers.forEach((doc) => {
      const token = doc.data().fcmToken
      if (typeof token === 'string' && token.length > 40) tokenSet.add(token)
    })
    userTokens.forEach((doc) => {
      const parentUid = doc.ref.parent?.parent?.id
      if (target !== 'ALL' && parentUid && !allowedUids.has(parentUid)) return
      const token = doc.data().token
      if (typeof token === 'string' && token.length > 40) tokenSet.add(token)
    })

    // Write personal inbox notification for every matching user
    for (let index = 0; index < filteredUsers.length; index += 400) {
      const batch = db.batch()
      filteredUsers.slice(index, index + 400).forEach((user) => {
        batch.set(
          user.ref.collection('notifications').doc(broadcastId),
          {
            title,
            message,
            url,
            read: false,
            createdAt: FieldValue.serverTimestamp(),
            broadcastId,
          },
          { merge: true }
        )
      })
      await batch.commit()
    }

    // Dispatch high-priority OS background pushes (Android, iOS PWA, Desktop)
    let successCount = 0
    let failureCount = 0
    const staleTokens = []
    const deviceTokens = [...tokenSet]
    const messaging = getMessaging(app)

    for (let index = 0; index < deviceTokens.length; index += 500) {
      const chunk = deviceTokens.slice(index, index + 500)
      const response = await messaging.sendEachForMulticast({
        tokens: chunk,
        notification: {
          title,
          body: message,
        },
        android: {
          priority: 'high',
          notification: {
            title,
            body: message,
            icon: '/logo.png',
            clickAction: url,
          },
        },
        apns: {
          headers: {
            'apns-priority': '10',
          },
          payload: {
            aps: {
              alert: { title, body: message },
              sound: 'default',
              badge: 1,
            },
          },
        },
        webpush: {
          headers: {
            Urgency: 'high',
            TTL: '86400',
          },
          notification: {
            title,
            body: message,
            icon: '/logo.png',
            badge: '/logo.png',
            vibrate: [200, 100, 200],
            tag: broadcastId,
            renotify: true,
          },
          fcmOptions: { link: url },
        },
        data: {
          title,
          message,
          url,
          broadcastId,
        },
      })

      successCount += response.successCount
      failureCount += response.failureCount

      response.responses.forEach((resp, idx) => {
        const errCode = resp.error?.code
        if (
          errCode === 'messaging/registration-token-not-registered' ||
          errCode === 'messaging/invalid-registration-token'
        ) {
          staleTokens.push(chunk[idx])
        }
      })
    }

    // Prune dead tokens so future broadcasts stay fast and clean
    if (staleTokens.length > 0) {
      await Promise.all(
        staleTokens.map((t) => db.collection('push_subscribers').doc(t).delete().catch(() => {}))
      )
    }

    return res.status(200).json({
      success: true,
      broadcastedCount: successCount,
      failedCount: failureCount,
      prunedTokens: staleTokens.length,
      inAppRecipientCount: filteredUsers.length,
      registeredDeviceCount: deviceTokens.length,
      title,
      message,
      url,
      sentAt: new Date().toISOString(),
    })
  } catch (err) {
    console.error('Push broadcast error:', err.message)
    const isMissingAdmin = err.code === 'MISSING_SERVICE_ACCOUNT'
    return res.status(isMissingAdmin ? 503 : 500).json({
      success: false,
      configMissing: isMissingAdmin,
      error: err.message,
    })
  }
}
