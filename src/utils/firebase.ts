/**
 * Firebase Setup & Configuration
 * Initializes Firebase services with all required modules:
 * - Authentication (Email/Password, Google, Apple)
 * - Firestore Database
 * - Cloud Storage
 * - Cloud Messaging (Push notifications)
 */

import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, Auth } from 'firebase/auth';
import { initializeFirestore, Firestore } from 'firebase/firestore';
import { getMessaging, Messaging, onMessage } from 'firebase/messaging';
import logger from './logger';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const EMBEDDED_VAPID_KEY = import.meta.env.VITE_VAPID_KEY || '';

let firebaseApp: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let firestoreInstance: Firestore | null = null;
let messagingInstance: Messaging | null = null;

/**
 * Initialize Firebase with all services
 */
export function initializeFirebase() {
  try {
    if (!firebaseConfig.apiKey) {
      logger.error('Firebase', 'Firebase credentials not configured. Set VITE_FIREBASE_API_KEY and other VITE_FIREBASE_* env vars in your .env file.');
      return null;
    }

    if (!firebaseApp) {
      firebaseApp = initializeApp(firebaseConfig);
      logger.info('Firebase', `Firebase initialized for project: ${firebaseConfig.projectId}`);
    }

    return firebaseApp;
  } catch (err) {
    logger.error('Firebase', 'Firebase initialization failed', err);
    return null;
  }
}

/**
 * Get Firebase Auth instance
 */
export function getAuthInstance(): Auth {
  if (!authInstance) {
    initializeFirebase();
    authInstance = getAuth(firebaseApp!);
  }
  return authInstance;
}

/**
 * Get Firestore instance
 */
export function getFirestoreInstance(): Firestore {
  if (!firestoreInstance) {
    initializeFirebase();
    // Using initializeFirestore with experimentalForceLongPolling to resolve QUIC protocol errors 
    // and connection closed issues frequently seen in browser/web environments.
    firestoreInstance = initializeFirestore(firebaseApp!, {
      experimentalForceLongPolling: true,
    }, 'quidec');
  }
  return firestoreInstance;
}

// Export instances for backward compatibility
export const auth = getAuthInstance();
export const db = getFirestoreInstance();


// ============ CLOUD MESSAGING SERVICES ============

/**
 * Get Firebase Messaging instance
 */
export function getMessagingInstance(): Messaging | null {
  if (!messagingInstance) {
    try {
      initializeFirebase();
      messagingInstance = getMessaging(firebaseApp!);
    } catch (err) {
      logger.error('Firebase', 'Failed to get messaging instance', err);
      return null;
    }
  }
  return messagingInstance;
}

/**
 * Handle foreground messages (Silent Push — data-only)
 *
 * SECURITY: The server sends data-only FCM messages (no notification payload).
 * The client decrypts locally and shows its own notification.
 * This means plaintext never touches FCM servers.
 */
export function setupForegroundMessageHandler(callback: (payload: Record<string, unknown>) => void) {
  const msg = getMessagingInstance();

  if (!msg) {
    logger.warn('Firebase', 'Messaging not available');
    return;
  }

  onMessage(msg, (payload) => {
    logger.info('Firebase', 'Foreground data message received', payload);

    const data = payload.data || {};
    const type = data.type; // 'new-message' | 'call' | 'receipt'

    if (type === 'new-message') {
      // Forward to main app — it will fetch pending, decrypt, and show notification
      callback({ ...payload, _silentPush: true });
    } else if (type === 'call') {
      // Forward call event to main app — it will show call UI
      callback({ ...payload, _silentPush: true });
    } else if (type === 'receipt') {
      // Forward receipt to main app — it will update message status
      callback({ ...payload, _silentPush: true });
    } else {
      // Unknown type — just forward
      callback(payload as unknown as Record<string, unknown>);
    }
  });

  // Listen for messages from service worker (notification clicks)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'NOTIFICATION_CLICKED') {
        logger.info('Firebase', 'Notification clicked via SW:', event.data);
        callback({
          _notificationClick: true,
          action: event.data.action,
          data: event.data.data,
        });
      }
    });
  }

  logger.info('Firebase', 'Foreground silent push handler set up');
}

/**
 * Request notification permission
 */
export async function requestNotificationPermission() {
  try {
    if (!('Notification' in window)) {
      logger.warn('Firebase', 'This browser does not support notifications');
      return false;
    }

    if (Notification.permission === 'granted') {
      logger.info('Firebase', 'Notification permission already granted');
      return true;
    }

    const permission = await Notification.requestPermission();
    
    if (permission === 'granted') {
      logger.info('Firebase', 'Notification permission granted');
      return true;
    } else {
      logger.warn('Firebase', 'Notification permission denied');
      return false;
    }
  } catch (err) {
    logger.error('Firebase', 'Error requesting notification permission', err);
    return false;
  }
}

/**
 * Register service worker for background messages
 */
export async function registerServiceWorker() {
  try {
    if (!('serviceWorker' in navigator)) {
      logger.warn('Firebase', 'Service Workers not supported');
      return false;
    }

    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
    logger.info('Firebase', 'Service Worker registered', registration);
    return true;
  } catch (err) {
    logger.error('Firebase', 'Service Worker registration failed', err);
    return false;
  }
}

/**
 * Get FCM Token (for sending to backend)
 * Requires VAPID key to be configured
 */
export async function getFCMToken(): Promise<string | null> {
  try {
    const msg = getMessagingInstance();

    if (!msg) {
      logger.warn('Firebase', 'Messaging not available for token generation');
      return null;
    }

    // Import getToken dynamically to avoid circular dependencies
    const { getToken } = await import('firebase/messaging');
    
    const permission = await requestNotificationPermission();
    
    if (!permission) {
      logger.warn('Firebase', 'Notification permission not granted');
      return null;
    }

    const vapidKey = EMBEDDED_VAPID_KEY;
    if (!vapidKey) {
      logger.warn('Firebase', 'VAPID key not configured');
      return null;
    }

    const token = await getToken(msg, { vapidKey });
    logger.info('Firebase', `FCM Token obtained: ${token.substring(0, 20)}...`);
    return token;
  } catch (err) {
    logger.error('Firebase', 'Error getting FCM token', err);
    return null;
  }
}

/**
 * Initialize complete push notification system
 */
export async function initializePushNotifications(onMessageCallback: (payload: Record<string, unknown>) => void) {
  try {
    logger.info('Firebase', 'Initializing push notifications...');

    // Initialize Firebase
    initializeFirebase();

    // Register service worker
    await registerServiceWorker();

    // Request notification permission
    await requestNotificationPermission();

    // Setup foreground message handler
    setupForegroundMessageHandler(onMessageCallback);

    logger.info('Firebase', 'Push notifications initialized');
    return true;
  } catch (err) {
    logger.error('Firebase', 'Failed to initialize push notifications', err);
    return false;
  }
}

export default {
  initializeFirebase,
  getAuthInstance,
  getFirestoreInstance,
  getMessagingInstance,
  setupForegroundMessageHandler,
  requestNotificationPermission,
  registerServiceWorker,
  getFCMToken,
  initializePushNotifications,
};
