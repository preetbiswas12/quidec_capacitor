/**
 * Presence Service
 * Handles user online/offline status and friend presence tracking.
 *
 * Transport: Socket.IO for real-time presence, Firestore for identity/friends list.
 * RTDB has been fully removed — Socket.IO server handles online/offline tracking
 * and broadcasts presence changes to connected clients.
 */

import { doc, setDoc, collection, query, where, getDocs, onSnapshot, serverTimestamp, documentId } from 'firebase/firestore';
import { db } from '../firebase';
import logger from '../logger';
import { decryptUserData } from '../e2ee';

export const presenceService = {
  /**
   * Set user online status.
   * Socket.IO handles this automatically on connect — this updates Firestore metadata only.
   */
  async setUserOnline(uid: string, username: string) {
    try {
      logger.info('setUserOnline', `Setting user ${username} online`);
      try {
        await setDoc(doc(db, 'users', uid), {
          isOnline: true,
          lastSeen: serverTimestamp(),
        }, { merge: true });
      } catch (firestoreErr) {
        logger.warn('setUserOnline', `Firestore update failed: ${firestoreErr}`);
      }
      logger.info('setUserOnline', `User ${username} marked online`);
    } catch (error: any) {
      logger.error('setUserOnline', `Failed to set online status: ${error.message}`);
    }
  },

  /**
   * Set user offline status.
   * Socket.IO handles this automatically on disconnect — this updates Firestore metadata only.
   */
  async setUserOffline(uid: string) {
    try {
      logger.info('setUserOffline', `Setting user ${uid} offline`);
      try {
        await setDoc(doc(db, 'users', uid), {
          isOnline: false,
          lastSeen: serverTimestamp(),
        }, { merge: true });
      } catch (firestoreErr) {
        logger.warn('setUserOffline', `Firestore update failed: ${firestoreErr}`);
      }
      logger.info('setUserOffline', `User ${uid} marked offline`);
    } catch (error: any) {
      logger.error('setUserOffline', `Failed to set offline status: ${error.message}`);
    }
  },

  /**
   * Listen to user's online/offline status via Firestore metadata.
   * For real-time presence, use socketPresenceService.listenToUserPresence.
   */
  listenToUserPresence(
    uid: string,
    callback: (isOnline: boolean, lastSeen: any) => void
  ) {
    const userRef = doc(db, 'users', uid);
    const unsubscribe = onSnapshot(userRef, (snapshot) => {
      const data = snapshot.data();
      if (data) {
        callback(data.isOnline || false, data.lastSeen);
      }
    });
    return unsubscribe;
  },

  /**
   * Listen to all friends' online status via Firestore.
   * For real-time presence, use socketPresenceService.listenToFriendsPresence.
   */
  listenToFriendsPresence(
    currentUserUid: string,
    callback: (friendsStatus: Record<string, any>) => void
  ) {
    const friendsUnsubs = new Map<string, () => void>();
    let friendshipUnsub: (() => void) | null = null;
    const friendsStatus: Record<string, any> = {};

    const friendshipRef = doc(db, 'friendships', currentUserUid);
    friendshipUnsub = onSnapshot(friendshipRef, async (snapshot) => {
      const friendsList: string[] = snapshot.data()?.friends || [];
      const newFriendSet = new Set(friendsList);

      for (const [uid, unsub] of friendsUnsubs) {
        if (!newFriendSet.has(uid)) {
          unsub();
          friendsUnsubs.delete(uid);
          delete friendsStatus[uid];
        }
      }

      for (const friendUid of friendsList) {
        if (!friendsUnsubs.has(friendUid)) {
          const userRef = doc(db, 'users', friendUid);
          const unsubUser = onSnapshot(userRef, (snap) => {
            const userData = snap.data();
            friendsStatus[friendUid] = {
              online: userData?.isOnline || false,
              lastSeen: userData?.lastSeen,
              username: userData?.username,
            };
            callback({ ...friendsStatus });
          }, (error) => {
            console.error(`❌ Error listening to presence for ${friendUid}:`, error.message);
            friendsStatus[friendUid] = { online: false, lastSeen: null };
            callback({ ...friendsStatus });
          });
          friendsUnsubs.set(friendUid, unsubUser);
        }
      }
    }, (error) => {
      console.error('❌ Error listening to friendships:', error.message);
      callback({});
    });

    return () => {
      if (friendshipUnsub) friendshipUnsub();
      for (const unsub of friendsUnsubs.values()) {
        unsub();
      }
      friendsUnsubs.clear();
    };
  },

  /**
   * Get online users list from Firestore.
   */
  async getOnlineUsers() {
    try {
      const usersRef = collection(db, 'users');
      const q = query(usersRef, where('isOnline', '==', true));
      const snapshot = await getDocs(q);
      const onlineUsers: Record<string, any> = {};
      snapshot.forEach((d) => {
        onlineUsers[d.id] = d.data();
      });
      return onlineUsers;
    } catch (error: any) {
      console.error('❌ Error getting online users:', error.message);
      return {};
    }
  },

  /**
   * Listen to current user's friend list from Firestore.
   */
  listenToFriends(uid: string, callback: (friends: any[]) => void) {
    const friendshipRef = doc(db, 'friendships', uid);
    return onSnapshot(friendshipRef, async (snapshot) => {
      const friendHandles = snapshot.data()?.friends || [];
      if (friendHandles.length === 0) {
        callback([]);
        return;
      }

      const usersRef = collection(db, 'users');
      const chunks = [];
      for (let i = 0; i < friendHandles.length; i += 30) {
        chunks.push(friendHandles.slice(i, i + 30));
      }

      const allFriends: any[] = [];
      for (const chunk of chunks) {
        const q = query(usersRef, where(documentId(), 'in', chunk));
        const userSnapshots = await getDocs(q);
        for (const d of userSnapshots.docs) {
          const raw = { id: d.id, ...d.data() };
          try {
            const decrypted = await decryptUserData(d.id, raw);
            allFriends.push({ ...raw, ...decrypted });
          } catch {
            allFriends.push(raw);
          }
        }
      }
      callback(allFriends);
    }, (error) => {
      console.error('❌ Error listening to friends list:', error.message);
      callback([]);
    });
  },

  /**
   * WebRTC signaling — delegated to Socket.IO (socketPresenceService).
   */
  async sendSignaling(fromUid: string, toUid: string, signal: any) {
    const { socketPresenceService } = await import('./socketPresenceService');
    return socketPresenceService.sendSignaling(fromUid, toUid, signal);
  },

  /**
   * Listen to incoming WebRTC signaling — delegated to Socket.IO.
   */
  listenToSignaling(uid: string, callback: (signal: any) => void) {
    return () => {};
  },
};
