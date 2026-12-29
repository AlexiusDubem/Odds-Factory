// @ts-nocheck
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { loadAdminApp } from '../_lib/firebase-admin-app.js'
import { verifyRolloverLegsResults } from '../_lib/rollover-settlement.js'
import { escapeHtml, sendTelegramMessage } from '../_lib/telegram-client.js'
import {
  createFirestorePredictionStore,
  drainPendingSettlements,
} from '../_lib/prediction-ledger.js'

const SITE_ORIGIN = (process.env.URL || 'https://oddsfactorybetsai.vercel.app').replace(/\/$/, '')

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  let app
  try {
    app = await loadAdminApp()
  } catch (error) {
    console.error('Firebase Admin Init Error:', error)
    return res.status(200).json({
      success: false,
      skipped: true,
      message: 'Firebase Admin SDK not configured (FIREBASE_SERVICE_ACCOUNT missing).',
    })
  }

  try {
    const { getFirestore, FieldValue } = await import('firebase-admin/firestore')
    const { getMessaging } = await import('firebase-admin/messaging')
    const db = getFirestore(app)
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
          url: '/history',
          read: false,
          createdAt: FieldValue.serverTimestamp(),
        }).catch(() => {})

        // Send FCM push if token registered
        const userDoc = await db.collection('users').doc(userId).get().catch(() => null)
        const fcmToken = userDoc?.data()?.fcmToken
        if (fcmToken) {
          try {
            await getMessaging(app).send({
              notification: {
                title: 'Ticket Cashed!',
                body: `"${slip.name || 'Saved Slip'}" won cleanly at @${Number(settlement.effectiveOdds || slip.combinedOdds || 1).toFixed(2)}x.`,
              },
              webpush: {
                fcmOptions: { link: `${SITE_ORIGIN}/history` },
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

        const lostLeg = (settlement.results || []).find((r: any) => r.status === 'lost')
        const cutReason = lostLeg ? `${lostLeg.matchLabel} (${lostLeg.scoreText})` : 'One or more legs cut.'
        await db.collection('users').doc(userId).collection('notifications').add({
          title: 'Slip Settled — Cut',
          message: `"${slip.name || 'Your Slip'}" did not clear (${cutReason}). Open Audit to review safer markets.`,
          url: '/history',
          read: false,
          createdAt: FieldValue.serverTimestamp(),
        }).catch(() => {})
      }
    }

    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHANNEL_ID && (wonCount > 0 || lostCount > 0)) {
      await sendTelegramMessage(
        process.env.TELEGRAM_CHANNEL_ID,
        `<b>📊 Daily Settlement Summary</b>\nChecked: <b>${processedCount}</b> slips\n✅ Won: <b>${wonCount}</b> · ❌ Cut: <b>${lostCount}</b>\n\n<a href="${escapeHtml(SITE_ORIGIN)}/history">View Full History</a>`
      ).catch(() => {})
    }

    // Drain due pre-kickoff predictions in cursor-paginated batches (pending matches cannot block newer ones)
    let predictionDrain: any = null
    try {
      const predStore = await createFirestorePredictionStore()
      predictionDrain = await drainPendingSettlements({
        store: predStore,
        batchSize: 50,
        maxBatches: 10,
        resolveBatch: async (batchPreds: any[]) => {
          const verifyRes = await verifyRolloverLegsResults(
            batchPreds.map((p: any) => ({
              id: p.predictionKey,
              eventId: p.fixtureId,
              matchLabel: `${p.homeTeam} vs ${p.awayTeam}`,
              homeTeam: p.homeTeam,
              awayTeam: p.awayTeam,
              market: p.selection,
              marketName: p.market,
              odds: p.price,
              sport: 'football',
            })),
            batchPreds[0]?.kickoffAt || null
          ).catch(() => null)

          const resolvedMap = new Map()
          for (const r of (verifyRes?.results || [])) {
            const p = batchPreds.find((x: any) => x.predictionKey === r.legId)
            if (!p) continue
            const scoreParts = String(r.scoreText || '').match(/^(\d+)\s*-\s*(\d+)/)
            resolvedMap.set(p.predictionKey, {
              homeTeam: p.homeTeam,
              awayTeam: p.awayTeam,
              isFinished: r.status === 'won' || r.status === 'lost' || r.status === 'void',
              isCancelled: r.status === 'void' && /cancel|abandon/i.test(String(r.reason || '')),
              isPostponed: r.status === 'void' && /postpon/i.test(String(r.reason || '')),
              detail: r.reason || r.scoreText || '',
              homeScore: scoreParts ? parseInt(scoreParts[1], 10) : null,
              awayScore: scoreParts ? parseInt(scoreParts[2], 10) : null,
            })
          }
          return resolvedMap
        },
      })
    } catch (predErr) {
      console.warn('Prediction ledger settlement note:', predErr)
    }

    return res.status(200).json({
      success: true,
      processed: processedCount,
      won: wonCount,
      lost: lostCount,
      notificationsSent,
      predictionsSettled: predictionDrain?.settledCount || 0,
      predictionDrain,
    })
  } catch (error: any) {
    console.error('Cron Monitor Error:', error)
    return res.status(200).json({ success: false, error: error?.message || 'Cron execution failed' })
  }
}
