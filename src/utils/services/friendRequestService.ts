/**
 * Friend Request Service
 * Manages friend requests, friendships, and related notifications.
 */

import {
  doc,
  setDoc,
  updateDoc,
  getDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  writeBatch,
  arrayUnion,
  arrayRemove,
  serverTimestamp,
} from 'firebase/firestore';
import { db } from '../firebase';
import { friendRequestLimiter } from '../validators';
import { decryptUserData } from '../e2ee';
import logger from '../logger';

interface FriendRequestNotification {
  type: string;
  from?: string;
  message: string;
  timestamp?: Date;
}

interface UserInfo {
  username?: string;
  [key: string]: unknown;
}

export const friendRequestService = {
  /**
   * Send friend request with error handling
   */
  async sendFriendRequest(fromUid: string, toUid: string) {
    const startTime = Date.now();

    try {
      if (!friendRequestLimiter.checkLimit(fromUid)) {
        throw new Error('Too many friend requests. Please try again later.');
      }

      logger.info('friend-request', `👥 Sending friend request from ${fromUid} to ${toUid}`);

      const requestId = `${Date.now()}_${Math.random()}`;

      // Get user info with timeout
      let fromUserInfo: UserInfo | null = null, toUserInfo: UserInfo | null = null;
      try {
        [fromUserInfo, toUserInfo] = await Promise.all([
          Promise.race([
            this.getUserInfo(fromUid),
            new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Timeout')), 5000))
          ]),
          Promise.race([
            this.getUserInfo(toUid),
            new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Timeout')), 5000))
          ])
        ]);
      } catch (infoErr) {
        logger.warn('friend-request', `sendFriendRequest - Failed to get user info: ${infoErr}`);
      }

      // Create request document
      await setDoc(doc(db, 'friendRequests', requestId), {
        fromUid,
        toUid,
        fromUsername: fromUserInfo?.username || 'Unknown',
        toUsername: toUserInfo?.username || 'Unknown',
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      // Send notification (non-critical)
      try {
        await this.sendNotificationToUser(toUid, {
          type: 'friend-request',
          from: fromUid,
          message: `${fromUserInfo?.username || 'Someone'} sent you a friend request`,
          timestamp: new Date(),
        });
      } catch (notifErr) {
        logger.warn('friend-request', `sendFriendRequest - Notification failed: ${notifErr}`);
      }

      const duration = Date.now() - startTime;
      logger.info('friend-request', `✅ Friend request sent in ${duration}ms`);
      return { success: true, requestId };
    } catch (error: unknown) {
      const duration = Date.now() - startTime;
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', `sendFriendRequest - Failed after ${duration}ms: ${message}`);
      throw new Error(`Failed to send friend request: ${message}`);
    }
  },

  /**
   * Accept friend request with error handling
   */
  async acceptFriendRequest(requestId: string, fromUid: string, toUid: string) {
    const startTime = Date.now();

    try {
      logger.info('friend-request', `👥 Accepting friend request ${requestId}`);

      const batch = writeBatch(db);

      // Update request status
      batch.update(doc(db, 'friendRequests', requestId), {
        status: 'accepted',
        updatedAt: serverTimestamp(),
      });

      // Add to both users' friend lists
      batch.update(doc(db, 'friendships', fromUid), {
        friends: arrayUnion(toUid),
      });

      batch.update(doc(db, 'friendships', toUid), {
        friends: arrayUnion(fromUid),
      });

      await batch.commit();

      // Send notification (non-critical)
      try {
        const toUserInfo = await this.getUserInfo(toUid);
        await this.sendNotificationToUser(fromUid, {
          type: 'friend-request-accepted',
          from: toUid,
          message: `${toUserInfo?.username || 'Someone'} accepted your friend request`,
          timestamp: new Date(),
        });
      } catch (notifErr) {
        logger.warn('friend-request', `acceptFriendRequest - Notification failed: ${notifErr}`);
      }

      const duration = Date.now() - startTime;
      logger.info('friend-request', `✅ Friend request accepted in ${duration}ms`);
      return { success: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error accepting friend request:', message);
      throw error;
    }
  },

  /**
   * Reject friend request
   */
  async rejectFriendRequest(requestId: string, _toUid: string) {
    try {
      await updateDoc(doc(db, 'friendRequests', requestId), {
        status: 'rejected',
        updatedAt: serverTimestamp(),
      });

      logger.info('friend-request', `✅ Friend request rejected`);
      return { success: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error rejecting friend request:', message);
      throw error;
    }
  },

  /**
   * Get pending friend requests
   */
  async getPendingRequests(uid: string) {
    try {
      const q = query(
        collection(db, 'friendRequests'),
        where('toUid', '==', uid),
        where('status', '==', 'pending')
      );

      const snapshot = await getDocs(q);
      const requests = snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));

      return requests;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error getting pending requests:', message);
      return [];
    }
  },

  /**
   * Listen to pending friend requests in real-time
   */
  listenToPendingRequests(uid: string, callback: (requests: Record<string, unknown>[]) => void) {
    const q = query(
      collection(db, 'friendRequests'),
      where('toUid', '==', uid),
      where('status', '==', 'pending')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const requests = snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));
      callback(requests);
    }, (error) => {
      logger.error('friend-request', '❌ Error listening to pending requests:', error.message);
      callback([]);
    });

    return unsubscribe;
  },

  /**
   * Listen to outgoing friend requests in real-time
   */
  listenToOutgoingRequests(uid: string, callback: (requests: Record<string, unknown>[]) => void) {
    const q = query(
      collection(db, 'friendRequests'),
      where('fromUid', '==', uid),
      where('status', '==', 'pending')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const requests = snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));
      callback(requests);
    }, (error) => {
      logger.error('friend-request', '❌ Error listening to outgoing requests:', error.message);
      callback([]);
    });

    return unsubscribe;
  },

  /**
   * Remove friend
   */
  async removeFriend(uid1: string, uid2: string) {
    try {
      const batch = writeBatch(db);

      batch.update(doc(db, 'friendships', uid1), {
        friends: arrayRemove(uid2),
      });

      batch.update(doc(db, 'friendships', uid2), {
        friends: arrayRemove(uid1),
      });

      await batch.commit();
      logger.info('friend-request', `✅ Friend removed`);
      return { success: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error removing friend:', message);
      throw error;
    }
  },

  /**
   * Get user's friend list
   */
  async getFriendsList(uid: string) {
    try {
      const friendshipDoc = await getDoc(doc(db, 'friendships', uid));
      const friends = friendshipDoc.data()?.friends || [];

      // Get friend details
      const friendsDetails = await Promise.all(
        friends.map(async (friendUid: string) => {
          const friendInfo = await this.getUserInfo(friendUid);
          return friendInfo;
        })
      );

      return friendsDetails.filter(Boolean);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error getting friends list:', message);
      return [];
    }
  },

  /**
   * Get user info by UID
   */
  async getUserInfo(uid: string) {
    try {
      const userDoc = await getDoc(doc(db, 'users', uid));
      const raw = userDoc.data();
      if (!raw) return null;
      try {
        return await decryptUserData(uid, raw);
      } catch {
        return raw;
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error getting user info:', message);
      return null;
    }
  },

  /**
   * Send notification to user


   */
  async sendNotificationToUser(uid: string, notification: FriendRequestNotification) {
    try {
      const notificationsRef = collection(
        db,
        'users',
        uid,
        'notifications'
      );
      const notificationId = `${Date.now()}_${Math.random()}`;

      await setDoc(doc(notificationsRef, notificationId), {
        ...notification,
        read: false,
        createdAt: serverTimestamp(),
      });

      logger.info('friend-request', `✅ Notification sent to user ${uid}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('friend-request', '❌ Error sending notification:', message);
    }
  },
};