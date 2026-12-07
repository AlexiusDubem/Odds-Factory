// @ts-nocheck
import type { VercelRequest, VercelResponse } from '@vercel/node'
import * as admin from 'firebase-admin'
import { verifyRolloverLegsResults } from '../_lib/rollover-settlement.js'

if (!admin.apps.length) {
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}')
    if (serviceAccount.project_id) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      })
    }
  } catch (error) {
    console.error('Firebase Admin Init Error:', error)
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  if (!admin.apps.length) {
    return res.status(200).json({
      success: false,
      skipped: true,
      message: 'Firebase Admin SDK not configured (FIREBASE_SERVICE_ACCOUNT missing).',
    })
  }

  try {
    const db = admin.firestore()
    const activeSlipsSnapshot = await db
      .collectionGroup('slips')
      .where('status', '==', 'active')
      .limit(50)
      .get()

    if (activeSlipsSnapshot.empty) {
      return res.status(200).json({ success: true, processed: 0, won: 0, lost: 0, notificationsSent: 0 })
    }

    let processedCount = 0
    let wonCount = 0
    let lostCount = 0
    let notificationsSent = 0

    for (const docSnap of activeSlipsSnapshot.docs) {
      const slip = docSnap.data()
      const slipRef = docSnap.ref
      const userId = slipRef.parent.parent?.id
      if (!userId) continue

      const rawLegs = Array.isArray(slip.legs) ? slip.legs : []
      if (rawLegs.length === 0) continue

      const formattedLegs = rawLegs.map((lg: any, idx: number) => ({
        id: lg.id || `leg-${idx}`,
        eventId: lg.rawSelection?.eventId || lg.eventId || '',
        matchLabel: lg.matchLabel || '',
        homeTeam: lg.homeTeam || '',
        awayTeam: lg.awayTeam || '',
        market: lg.market || '',
        odds: Number(lg.odds || 1),
        sport: 'football',
      }))

      const settlement = await verifyRolloverLegsResults(
        formattedLegs,
        slip.createdAt || null
      ).catch(() => null)

      if (!settlement) continue
      processedCount++

      if (settlement.overallStatus === 'WON') {
        wonCount++
        await slipRef.update({
          status: 'won',
          settledAt: new Date().toISOString(),
          effectiveOdds: settlement.effectiveOdds,
        })

        // Save in-app notification
        await db.collection('users').doc(userId).collection('notifications').add({
          title: 'Ticket Cashed!',
          message: `"${slip.name || 'Your Slip'}" cleared cleanly at @${Number(settlement.effectiveOdds || slip.combinedOdds || 1).toFixed(2)}x.`,
          url: '/saved',
          read: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {})

        // Send FCM push if token registered
        const userDoc = await db.collection('users').doc(userId).get().catch(() => null)
        const fcmToken = userDoc?.data()?.fcmToken
        if (fcmToken) {
          try {
            await admin.messaging().send({
              notification: {
                title: 'Ticket Cashed!',
                body: `"${slip.name || 'Saved Slip'}" won cleanly at @${Number(settlement.effectiveOdds || slip.combinedOdds || 1).toFixed(2)}x.`,
              },
              token: fcmToken,
            })
            notificationsSent++
          } catch (fcmErr) {
            console.error(`Failed to send FCM to user ${userId}:`, fcmErr)
          }
        }
      } else if (settlement.overallStatus === 'CUT') {
        lostCount++
        await slipRef.update({
          status: 'lost',
          settledAt: new Date().toISOString(),
        })
      }
    }

    return res.status(200).json({
      success: true,
      processed: processedCount,
      won: wonCount,
      lost: lostCount,
      notificationsSent,
    })
  } catch (error: any) {
    console.error('Cron Monitor Error:', error)
    return res.status(500).json({ success: false, error: error?.message || 'Cron execution failed' })
  }
}
