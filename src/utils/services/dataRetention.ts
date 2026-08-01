/**
 * Data Retention Service
 * Client-side cleanup for Firestore collections.
 * Runs on app startup since Cloud Functions require Blaze plan.
 */

import {
  collection,
  query,
  where,
  getDocs,
  writeBatch,
  limit,
  startAfter,
  Timestamp,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import { db } from '../firebase';
import logger from '../logger';

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 500;

async function paginatedDelete(
  baseQuery: ReturnType<typeof query>,
): Promise<number> {
  let totalDeleted = 0;
  let lastDoc: QueryDocumentSnapshot | undefined;

  let hasMore = true;
  while (hasMore) {
    const pagedQuery = lastDoc
      ? query(baseQuery, startAfter(lastDoc), limit(BATCH_SIZE))
      : query(baseQuery, limit(BATCH_SIZE));

    const snapshot = await getDocs(pagedQuery);
    if (snapshot.empty) {
      hasMore = false;
      break;
    }

    const batch = writeBatch(db);
    snapshot.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();

    totalDeleted += snapshot.size;
    lastDoc = snapshot.docs[snapshot.docs.length - 1] as QueryDocumentSnapshot<DocumentData>;
    if (snapshot.docs.length < BATCH_SIZE) hasMore = false;
  }

  return totalDeleted;
}

export const dataRetention = {
  /**
   * Delete call logs older than 90 days.
   */
  async cleanupOldCallHistory(uid: string): Promise<number> {
    try {
      const threshold = Timestamp.fromMillis(Date.now() - NINETY_DAYS_MS);
      const q = query(
        collection(db, 'users', uid, 'callHistory'),
        where('timestamp', '<', threshold),
      );
      const deleted = await paginatedDelete(q);
      return deleted;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('dataRetention', `Error cleaning up call history: ${message}`);
      return 0;
    }
  },

  /**
   * Delete notifications older than 30 days.
   */
  async cleanupOldNotifications(uid: string): Promise<number> {
    try {
      const threshold = Timestamp.fromMillis(Date.now() - THIRTY_DAYS_MS);
      const q = query(
        collection(db, 'users', uid, 'notifications'),
        where('createdAt', '<', threshold),
      );
      const deleted = await paginatedDelete(q);
      return deleted;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('dataRetention', `Error cleaning up notifications: ${message}`);
      return 0;
    }
  },

  /**
   * Delete device sessions with expired expiresAt or inactive >30 days.
   */
  async cleanupStaleSessions(uid: string): Promise<number> {
    try {
      const now = Timestamp.now();
      const threshold = Timestamp.fromMillis(Date.now() - THIRTY_DAYS_MS);

      // Delete sessions that have expired
      const expiredQuery = query(
        collection(db, 'users', uid, 'deviceSessions'),
        where('expiresAt', '<=', now),
      );
      let deleted = await paginatedDelete(expiredQuery);

      // Also delete sessions inactive for >30 days (based on lastSeen)
      const staleQuery = query(
        collection(db, 'users', uid, 'deviceSessions'),
        where('lastSeen', '<', threshold),
      );
      deleted += await paginatedDelete(staleQuery);

      return deleted;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('dataRetention', `Error cleaning up device sessions: ${message}`);
      return 0;
    }
  },

  /**
   * Delete rejected/expired friend requests older than 30 days.
   */
  async cleanupStaleFriendRequests(uid: string): Promise<number> {
    try {
      const threshold = Timestamp.fromMillis(Date.now() - THIRTY_DAYS_MS);

      // Delete rejected requests older than 30 days
      const rejectedQuery = query(
        collection(db, 'friendRequests'),
        where('status', 'in', ['rejected', 'expired']),
        where('updatedAt', '<', threshold),
      );
      let deleted = await paginatedDelete(rejectedQuery);

      // Also clean requests where user is sender or recipient
      const sentQuery = query(
        collection(db, 'friendRequests'),
        where('fromUid', '==', uid),
        where('status', 'in', ['rejected', 'expired']),
        where('updatedAt', '<', threshold),
      );
      deleted += await paginatedDelete(sentQuery);

      const receivedQuery = query(
        collection(db, 'friendRequests'),
        where('toUid', '==', uid),
        where('status', 'in', ['rejected', 'expired']),
        where('updatedAt', '<', threshold),
      );
      deleted += await paginatedDelete(receivedQuery);

      return deleted;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('dataRetention', `Error cleaning up friend requests: ${message}`);
      return 0;
    }
  },

  /**
   * Run all data retention cleanup tasks.
   * Call this on app startup (non-blocking).
   */
  async runAllCleanup(uid: string): Promise<void> {
    const results = await Promise.allSettled([
      this.cleanupOldCallHistory(uid),
      this.cleanupOldNotifications(uid),
      this.cleanupStaleSessions(uid),
      this.cleanupStaleFriendRequests(uid),
    ]);

    results.forEach((r) => {
      if (r.status === 'rejected') {
        logger.error('dataRetention', `Data retention task failed: ${r.reason}`);
      }
    });
  },
};
