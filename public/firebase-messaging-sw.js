/**
 * Firebase Messaging Service Worker — Silent Push Handler
 *
 * SECURITY MODEL: This service worker NEVER sees plaintext message content.
 * The server sends data-only FCM messages (no notification payload).
 * The service worker forwards the opaque data to the main app,
 * which decrypts locally and shows its own notification.
 *
 * Flow:
 *   1. Silent push arrives (data-only, no notification.title/body)
 *   2. Service worker forwards data to main app via postMessage
 *   3. Main app fetches encrypted payload from server
 *   4. Main app decrypts locally with ECDH key
 *   5. Main app shows local notification with decrypted content
 */

importScripts('https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging-compat.js');

const firebaseConfig = {
  apiKey: 'AIzaSyDRjYVeogF29znhNtSVNm9OvELFalusumc',
  authDomain: 'octate-wee.firebaseapp.com',
  projectId: 'octate-wee',
  storageBucket: 'octate-wee.firebasestorage.app',
  messagingSenderId: '1016231429284',
  appId: '1:1016231429284:web:4118fbe8207adfc8a9d231',
  databaseURL: 'https://octate-wee-default-rtdb.europe-west1.firebasedatabase.app',
};

firebase.initializeApp(firebaseConfig);
const messaging = firebase.messaging();

// ─── Background Messages (Silent Push) ─────────────────────────────────────
messaging.onBackgroundMessage((payload) => {
  console.log('[SW] Silent push received:', payload);

  // Silent push: only data fields, NO notification payload
  const data = payload.data || {};
  const type = data.type; // 'new-message' | 'call' | 'receipt'

  if (type === 'new-message') {
    // Show a generic notification — the actual content will be fetched
    // by the main app when the user opens the notification
    const title = 'New Message';
    const body = 'You have a new encrypted message';

    const notificationOptions = {
      body,
      icon: '/manifest.json',
      badge: '/manifest.json',
      tag: `veill-${data.messageId || 'msg'}`,
      requireInteraction: true,
      data: {
        ...data,
        action: 'OPEN_AND_FETCH', // Signal to main app to fetch pending
      },
    };

    return self.registration.showNotification(title, notificationOptions);
  }

  if (type === 'call') {
    // Show incoming call notification — the app will handle the call UI
    const title = 'Incoming Call';
    const body = 'You have an incoming call';

    const notificationOptions = {
      body,
      icon: '/manifest.json',
      tag: `veill-call-${data.callerId || 'caller'}`,
      requireInteraction: true,
      data: {
        ...data,
        action: 'ANSWER_CALL',
      },
    };

    return self.registration.showNotification(title, notificationOptions);
  }

  if (type === 'receipt') {
    // Receipt — no notification needed, just forward to app
    // The main app handles read/delivery status updates
    console.log('[SW] Receipt received:', data);
    return;
  }
});

// ─── Notification Click ──────────────────────────────────────────────────────
self.addEventListener('notificationclick', (event) => {
  console.log('[SW] Notification clicked:', event);
  event.notification.close();

  const data = event.notification.data || {};
  const action = data.action;

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Find existing app window
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          // Forward the notification data to the main app
          client.postMessage({
            type: 'NOTIFICATION_CLICKED',
            action,
            data,
          });
          return client.focus();
        }
      }

      // No existing window — open new one
      if (clients.openWindow) {
        const url = data.messageId
          ? `${self.location.origin}/?messageId=${data.messageId}`
          : self.location.origin;
        return clients.openWindow(url);
      }
    })
  );
});
