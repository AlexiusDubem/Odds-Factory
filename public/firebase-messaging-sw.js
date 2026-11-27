// Odds Factory — Background Push Notification Service Worker (root fallback)
// Enables native system push notifications on Android & iOS lockscreens and notification panels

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
    body: body || 'New Opta picks or admin alert available.',
    icon: '/logo.png',
    badge: '/logo.png',
    vibrate: [200, 100, 200],
    tag: tag || 'odds-factory-broadcast',
    renotify: true,
    data: { url: url || '/builder' },
    actions: [{ action: 'open_app', title: 'Open Odds Factory' }],
  })
}

messaging.onBackgroundMessage((payload) => {
  if (payload.notification && !payload.data?.forceSwShow) {
    return
  }
  const title = payload.notification?.title || payload.data?.title || 'Odds Factory Alert'
  const body = payload.notification?.body || payload.data?.message || 'New Opta update ready.'
  const url = payload.data?.url || payload.fcmOptions?.link || '/builder'
  const tag = payload.data?.broadcastId || 'odds-factory-broadcast'
  return displaySystemNotification(title, body, url, tag)
})

self.addEventListener('push', (event) => {
  if (!event.data) return
  try {
    const data = event.data.json()
    if (data.from && data.notification && !data.data?.forceSwShow) {
      return
    }
    const title = data.title || data.data?.title || data.notification?.title || 'Odds Factory Alert'
    const body = data.message || data.data?.message || data.body || data.notification?.body || 'New Opta update ready.'
    const url = data.url || data.data?.url || '/builder'
    const tag = data.broadcastId || data.data?.broadcastId || 'odds-factory-broadcast'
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
