/**
 * Socket.IO Presence Service
 * ──────────────────────────
 * Replaces Firebase RTDB presence with Socket.IO.
 *
 * Transport: Socket.IO `check-online`, `get-contacts-status`, `user-online`, `user-offline`
 * Storage: Server maintains onlineUsers Map in memory, persists to PostgreSQL on connect/disconnect
 */

import { doc, onSnapshot, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { socketService } from '../socketService';
import logger from '../logger';

interface FriendData {
  id: string;
  handle: string;
  [key: string]: unknown;
}

/**
 * Set user online — Socket.IO auto-registers on connect.
 * No-op: kept for API compatibility with callers.
 */
async function setUserOnline(_uid: string, _username: string): Promise<void> {
  logger.debug('socketPresenceService', 'setUserOnline — handled by Socket.IO connect');
}

/**
 * Set user offline — handled by Socket.IO disconnect.
 * No-op: kept for API compatibility with callers.
 */
async function setUserOffline(_uid: string): Promise<void> {
  logger.debug('socketPresenceService', 'setUserOffline — handled by Socket.IO disconnect');
}

/**
 * Listen to a specific user's online/offline status.
 * Uses Socket.IO `user-status` event from server.
 */
function listenToUserPresence(
  uid: string,
  callback: (isOnline: boolean, lastSeen: number | null) => void
): () => void {
  const unsub = socketService.onEvent<{ userId: string; online: boolean; lastSeen?: number }>('user-status', (data) => {
    if (data.userId === uid) {
      callback(data.online, data.lastSeen || null);
    }
  });

  // Also request current status
  socketService.emit('check-online', { userId: uid });

  return unsub;
}

/**
 * Listen to all friends' online status.
 * Socket.IO server broadcasts `contacts-presence` on connect and on change.
 */
function listenToFriendsPresence(
  currentUserUid: string,
  callback: (friendsStatus: Record<string, { online: boolean; lastSeen?: number; username?: string }>) => void
): () => void {
  let friendsStatus: Record<string, { online: boolean; lastSeen?: number; username?: string }> = {};

  const unsub = socketService.onEvent<{ contacts: Record<string, { online: boolean; lastSeen?: number; username?: string }> }>('contacts-presence', (data) => {
    if (data.contacts) {
      friendsStatus = { ...data.contacts };
      callback({ ...friendsStatus });
    }
  });

  // Request initial status for all contacts
  socketService.emit('get-contacts-status', {});

  return unsub;
}

/**
 * Get online users list — server returns current online set.
 */
async function getOnlineUsers(): Promise<Record<string, { online: boolean; lastSeen?: number; username?: string }>> {
  try {
    const response = await socketService.request('get-contacts-status', {}, 5000) as { contacts?: Record<string, { online: boolean; lastSeen?: number; username?: string }> } | null;
    return response?.contacts || {};
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('socketPresenceService', `getOnlineUsers failed: ${message}`);
    return {};
  }
}

/**
 * Listen to friends list — uses Firestore for identity data.
 * Real-time listener on friendships/{uid} document.
 *
 * Uses Promise.allSettled so one failed friend fetch doesn't block the rest.
 */
function listenToFriends(uid: string, callback: (friends: FriendData[]) => void): () => void {
  const friendshipRef = doc(db, 'friendships', uid);

  const unsubscribe = onSnapshot(
    friendshipRef,
    async (snapshot) => {
      const friends: string[] = snapshot.data()?.friends || [];

      if (friends.length === 0) {
        callback([]);
        return;
      }

      try {
        const results = await Promise.allSettled(
          friends.map(async (friendUid: string) => {
            const friendDoc = await getDoc(doc(db, 'users', friendUid));
            const data = friendDoc.data();
            if (!data) return null;
            return {
              ...data,
              id: data.handle || data.username || friendUid,
              handle: data.handle || data.username || friendUid,
            } as FriendData;
          })
        );

        const friendDocs = results
          .filter((r): r is PromiseFulfilledResult<FriendData> => r.status === 'fulfilled' && r.value !== null)
          .map(r => r.value);

        callback(friendDocs);
      } catch (err: unknown) {
        logger.error('socketPresenceService', `listenToFriends resolve failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    (err) => {
      logger.error('socketPresenceService', `listenToFriends snapshot error: ${err.message}`);
    }
  );

  return unsubscribe;
}

/**
 * Send WebRTC signaling via Socket.IO instead of Firebase RTDB.
 */
async function sendSignaling(fromUid: string, toUid: string, signal: Record<string, unknown>): Promise<string> {
  const signalId = `${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  socketService.emit('webrtc-signal', {
    fromUid,
    toUid,
    signalId,
    ...signal,
  });
  return signalId;
}

/**
 * Listen to incoming WebRTC signaling via Socket.IO.
 */
function listenToSignaling(uid: string, callback: (signal: Record<string, unknown>) => void): () => void {
  const unsub = socketService.onEvent<Record<string, unknown>>('webrtc-signal', (data) => {
    if (data.toUid === uid || !data.toUid) {
      callback(data);
    }
  });

  return unsub;
}

export const socketPresenceService = {
  setUserOnline,
  setUserOffline,
  listenToUserPresence,
  listenToFriendsPresence,
  getOnlineUsers,
  listenToFriends,
  sendSignaling,
  listenToSignaling,
};

export default socketPresenceService;
