/**
 * Socket.IO Call Service
 * ─────────────────────
 * Replaces Firebase RTDB/Firestore call service with Socket.IO + PostgreSQL.
 *
 * Incoming calls: Socket.IO `incoming-call` event (replaces RTDB onChildAdded)
 * Call history: REST API to quidec_server PostgreSQL (replaces Firestore subcollection)
 * Call state: Socket.IO events (replaces Firestore document)
 */

import { socketService } from '../socketService';
import logger from '../logger';

const SERVER_URL = import.meta.env.VITE_SERVER_URL || 'http://localhost:3000';

/**
 * Save a call record — now handled by server PostgreSQL on call end.
 * This is a no-op if the server auto-saves; kept for explicit saves.
 */
async function saveCallRecord(uid: string, callData: {
  callId: string;
  contactId: string;
  contactName: string;
  contactAvatar?: string;
  type: 'voice' | 'video';
  direction: 'incoming' | 'outgoing' | 'missed';
  duration?: number;
  timestamp?: any;
}): Promise<void> {
  // Server auto-saves call history when end-call is received.
  // This function is kept for any manual saves needed.
  logger.debug('socketCallService', `saveCallRecord — server handles this: ${callData.callId}`);
}

/**
 * Fetch call history from server PostgreSQL.
 */
async function getCallHistory(uid: string, limitCount: number = 50): Promise<any[]> {
  try {
    const token = localStorage.getItem('authToken');
    if (!token) return [];

    const response = await fetch(`${SERVER_URL}/api/calls/history?limit=${limitCount}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return data.calls || [];
  } catch (err: any) {
    logger.error('socketCallService', `getCallHistory failed: ${err.message}`);
    return [];
  }
}

/**
 * Listen to call history — polls server periodically or uses Socket.IO events.
 * Returns unsubscribe function.
 */
function listenToCallHistory(uid: string, callback: (records: any[]) => void): () => void {
  // Server pushes call-history-updated when a call ends
  const unsub = socketService.on('call-history-updated', (data: { calls: any[] }) => {
    callback(data.calls || []);
  });

  // Initial fetch
  getCallHistory(uid).then(callback).catch(() => {});

  return unsub;
}

/**
 * Listen for incoming calls — now via Socket.IO event (replaces RTDB onChildAdded).
 * Server emits `incoming-call` when a caller initiates.
 */
function listenToIncomingCalls(uid: string, callback: (call: any | null) => void): () => void {
  const unsub = socketService.on('incoming-call', (data: {
    callId: string;
    callerId: string;
    callerName: string;
    callerAvatar?: string;
    callType: 'voice' | 'video';
    sessionId: string | null;
    token: string | null;
  }) => {
    callback({
      id: data.callId,
      callId: data.callId,
      callerId: data.callerId,
      receiverId: uid,
      callerName: data.callerName,
      callerAvatar: data.callerAvatar,
      callType: data.callType,
      status: 'ringing',
      timestamp: Date.now(),
      sessionId: data.sessionId,
      token: data.token,
    });
  });

  return unsub;
}

/**
 * Delete a call record — server handles via call history.
 */
async function deleteCallRecord(uid: string, callId: string): Promise<void> {
  logger.debug('socketCallService', `deleteCallRecord — server-side: ${callId}`);
}

/**
 * Clear all call history — server handles via REST API.
 */
async function clearCallHistory(uid: string): Promise<void> {
  try {
    const token = localStorage.getItem('authToken');
    if (!token) return;

    await fetch(`${SERVER_URL}/api/calls/history`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (err: any) {
    logger.error('socketCallService', `clearCallHistory failed: ${err.message}`);
  }
}

export const socketCallService = {
  saveCallRecord,
  getCallHistory,
  listenToCallHistory,
  listenToIncomingCalls,
  deleteCallRecord,
  clearCallHistory,
};

export default socketCallService;
