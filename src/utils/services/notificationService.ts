/**
 * Notification Service
 * Handles FCM push notifications, local notifications, and app icon badge.
 */

import {
  getMessaging,
  getToken,
  onMessage,
} from 'firebase/messaging';
import {
  doc,
  updateDoc,
} from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
import { encryptUserData } from '../e2ee';
import { db, EMBEDDED_VAPID_KEY } from '../firebase';
import logger from '../logger';

export const notificationService = {
  async requestFCMPermission(uid: string) {
    try {
      const messaging = getMessaging();
      const permission = await Notification.requestPermission();

      if (permission === 'granted') {
        const token = await getToken(messaging, {
          vapidKey: EMBEDDED_VAPID_KEY,
        });

        const enc = await encryptUserData(uid, { fcmToken: token }).catch(() => ({}));
        await updateDoc(doc(db, 'users', uid), {
          ...enc,
          notificationsEnabled: true,
        });

        logger.info('notification', `✅ FCM token obtained and saved`);
        return token;
      } else {
        logger.info('notification', '⚠️ Notification permission denied');
        return null;
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('notification', '❌ Error requesting FCM permission:', message);
      return null;
    }
  },

  listenToNotifications(
    callback: (notification: Record<string, unknown>) => void
  ) {
    try {
      const messaging = getMessaging();
      const unsubscribe = onMessage(messaging, (payload) => {
        logger.info('notification', '📬 Foreground notification received:', payload);
        callback({
          title: payload.notification?.title,
          body: payload.notification?.body,
          data: payload.data,
        });
      });
      return unsubscribe;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('notification', '❌ Error listening to notifications:', message);
      return () => {};
    }
  },

  async sendLocalNotification(
    title: string,
    options?: NotificationOptions
  ) {
    if ('Notification' in window && Notification.permission === 'granted') {
      return new Notification(title, options);
    }
  },
};

/**
 * App icon badge utilities using @capawesome/capacitor-badge.
 * Shows the OS-native red circle with number on the app icon.
 */
interface BadgePlugin {
  setBadge(options: { count: number }): Promise<void>;
  clear(): Promise<void>;
}

let Badge: BadgePlugin | null = null;

async function getBadgePlugin() {
  if (Badge) return Badge;
  if (Capacitor.getPlatform() === 'web') return null;
  try {
    const mod = await import('@capawesome/capacitor-badge');
    Badge = mod.Badge as unknown as BadgePlugin;
    return Badge;
  } catch {
    return null;
  }
}

export async function setAppBadge(count: number) {
  const plugin = await getBadgePlugin();
  if (!plugin) return;
  try {
    if (count > 0) {
      await plugin.setBadge({ count });
    } else {
      await plugin.clear();
    }
  } catch { /* non-critical */ }
}

export async function clearAppBadge() {
  const plugin = await getBadgePlugin();
  if (!plugin) return;
  try {
    await plugin.clear();
  } catch { /* non-critical */ }
}
