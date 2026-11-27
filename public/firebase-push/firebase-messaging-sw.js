// Dedicated Firebase + Web Push worker. Narrow scope avoids competing with the Vite PWA worker at `/`.
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-app-compat.js')
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging-compat.js')

firebase.initializeApp({
  apiKey: 'AIzaSyCP9RNmj5Wfrv7UJXEKUIp5Yg8CSepzzks',
  authDomain: 'oddsfactory-betsai.firebaseapp.com',
  projectId: 'oddsfactory-betsai',
  storageBucket: 'oddsfactory-betsai.firebasestorage.app',
  messagingSenderId: '431503465290',
  appId: '1:431503465290:web:06a70c5d6be18a11c63fb3',
})

const messaging = firebase.messaging()

function displaySystemNotification(title, body, url, tag) {
  return self.registration.showNotification(title || 'Odds Factory Alert', {
    body: body || 'New broadcast update from Odds Factory.',
    icon: '/logo.png',
    badge: '/logo.png',
    vibrate: [200, 100, 200],
    tag: tag || 'odds-factory-broadcast',
    renotify: true,
    requireInteraction: false,
    data: { url: url || '/builder' },
    actions: [{ action: 'open_app', title: 'Open Odds Factory' }],
  })
}

messaging.onBackgroundMessage((payload) => {
  // Note: If payload already carries a `notification` block, FCM displays it automatically
  // on supported browsers. We still explicitly handle data-only payloads and ensure consistent display.
  if (payload.notification && !payload.data?.forceSwShow) {
    return
  }
  const title = payload.notification?.title || payload.data?.title || 'Odds Factory Alert'
  const body = payload.notification?.body || payload.data?.message || payload.data?.body || 'New Opta update ready.'
  const url = payload.data?.url || payload.fcmOptions?.link || '/builder'
  const tag = payload.data?.broadcastId || 'odds-factory-broadcast'
  return displaySystemNotification(title, body, url, tag)
})

self.addEventListener('push', (event) => {
  if (!event.data) return
  try {
    const payload = event.data.json()
    // Let Firebase Messaging SDK handle standard FCM payloads with notification block
    if (payload.from && payload.notification && !payload.data?.forceSwShow) {
      return
    }
    const title = payload.notification?.title || payload.data?.title || payload.title || 'Odds Factory Alert'
    const body = payload.notification?.body || payload.data?.message || payload.message || payload.body || 'New update.'
    const url = payload.data?.url || payload.fcmOptions?.link || payload.url || '/builder'
    const tag = payload.data?.broadcastId || payload.broadcastId || 'odds-factory-broadcast'
    event.waitUntil(displaySystemNotification(title, body, url, tag))
  } catch {
    const text = event.data.text()
    event.waitUntil(displaySystemNotification('Odds Factory Alert', text, '/builder'))
  }
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetPath = event.notification.data?.url || '/builder'
  const fullUrl = new URL(targetPath, self.location.origin).href

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) {
            client.navigate(fullUrl).catch(() => {})
          }
          return client.focus()
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(fullUrl)
      }
    })
  )
})
