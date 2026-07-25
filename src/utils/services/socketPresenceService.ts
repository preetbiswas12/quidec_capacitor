/**
 * Socket.IO Presence Service
 * ──────────────────────────
 * Replaces Firebase RTDB presence with Socket.IO.
 *
 * Transport: Socket.IO `check-online`, `get-contacts-status`, `user-online`, `user-offline`
 * Storage: Server maintains onlineUsers Map in memory, persists to PostgreSQL on connect/disconnect
 */

import { socketService } from '../socketService';
import logger from '../logger';

/** Online status payload from server */
interface OnlineStatus {
  online: boolean;
  lastSeen?: number;
  username?: string;
}

/**
 * Set user online — Socket.IO auto-registers on connect.
 * This is a no-op if already connected; kept for API compat.
 */
async function setUserOnline(_uid: string, _username: string): Promise<void> {
  // Socket.IO server tracks online status automatically via connect/disconnect.
  // This function is kept for API compatibility with Firebase services.
  // If explicit registration is needed, emit here.
  logger.debug('socketPresenceService', 'setUserOnline — handled by Socket.IO connect');
}

/**
 * Set user offline — handled by Socket.IO disconnect.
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
  callback: (isOnline: boolean, lastSeen: any) => void
): () => void {
  const unsub = socketService.on('user-status', (data: { userId: string; online: boolean; lastSeen?: number }) => {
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
  callback: (friendsStatus: Record<string, any>) => void
): () => void {
  let friendsStatus: Record<string, any> = {};

  const unsub = socketService.on('contacts-presence', (data: { contacts: Record<string, { online: boolean; lastSeen?: number; username?: string }> }) => {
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
async function getOnlineUsers(): Promise<Record<string, any>> {
  try {
    const response = await socketService.request('get-contacts-status', {}, 5000);
    return response?.contacts || {};
  } catch (err: any) {
    logger.error('socketPresenceService', `getOnlineUsers failed: ${err.message}`);
    return {};
  }
}

/**
 * Listen to friends list — still uses Firestore for identity data.
 * Only presence tracking moves to Socket.IO.
 */
function listenToFriends(uid: string, callback: (friends: any[]) => void) {
  // Friends list still comes from Firestore (identity layer).
  // This is a passthrough — import from the original Firebase service.
  const { presenceService } = require('./presenceService');
  return presenceService.listenToFriends(uid, callback);
}

/**
 * Send WebRTC signaling via Socket.IO instead of Firebase RTDB.
 */
async function sendSignaling(fromUid: string, toUid: string, signal: any): Promise<string> {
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
function listenToSignaling(uid: string, callback: (signal: any) => void): () => void {
  const unsub = socketService.on('webrtc-signal', (data: any) => {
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
