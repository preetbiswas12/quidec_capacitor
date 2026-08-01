/**
 * Socket.IO Call Service — Local-Only History
 * ────────────────────────────────────────────
 * Call history is stored locally in SQLite (encrypted at rest).
 * Server is used only for signaling (initiate/accept/reject/end).
 * No call metadata leaves the device.
 */

import { socketService } from '../socketService';
import { saveCallRecord, getCallHistory as getLocalCallHistory, deleteCallRecord as deleteLocalCallRecord, clearCallHistory as clearLocalCallHistory, type StoredCallRecord } from '../sqliteMessageStore';

/**
 * Save a call record to local SQLite only.
 */
async function saveCall(uid: string, callData: {
  callId: string;
  contactId: string;
  contactName: string;
  contactAvatar?: string;
  type: 'voice' | 'video';
  direction: 'incoming' | 'outgoing' | 'missed';
  duration?: number;
  timestamp?: number;
}): Promise<void> {
  await saveCallRecord({
    id: callData.callId,
    contactId: callData.contactId,
    contactName: callData.contactName,
    contactAvatar: callData.contactAvatar,
    type: callData.type,
    direction: callData.direction,
    duration: callData.duration || 0,
    timestamp: callData.timestamp || Date.now(),
  });
}

/**
 * Fetch call history from local SQLite.
 */
async function getCallHistory(uid: string, limitCount: number = 50): Promise<StoredCallRecord[]> {
  return getLocalCallHistory(limitCount);
}

/**
 * Listen to call history — purely local, updates via callback after saves.
 * Returns unsubscribe function (no-op since there's no server subscription).
 */
function listenToCallHistory(uid: string, callback: (records: StoredCallRecord[]) => void): () => void {
  // Initial fetch from local SQLite
  getCallHistory(uid).then(callback).catch(() => {});

  // No server-side subscription needed — history is local-only.
  // Callers should re-fetch after saveCall/deleteCall/clearCallHistory.
  return () => {};
}

/**
 * Listen for incoming calls via Socket.IO (signaling only, no metadata stored).
 */
interface IncomingCallData {
  id: string;
  callId: string;
  callerId: string;
  receiverId: string;
  callerName: string;
  callerAvatar?: string;
  callType: 'voice' | 'video';
  status: string;
  timestamp: number;
  sessionId: string | null;
  token: string | null;
}

function listenToIncomingCalls(uid: string, callback: (call: IncomingCallData | null) => void): () => void {
  const unsub = socketService.onEvent<{
    callId: string;
    callerId: string;
    callerName: string;
    callerAvatar?: string;
    callType: 'voice' | 'video';
    sessionId: string | null;
    token: string | null;
  }>('incoming-call', (data) => {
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
 * Delete a single call record from local SQLite.
 */
async function deleteCallRecord(uid: string, callId: string): Promise<void> {
  await deleteLocalCallRecord(callId);
}

/**
 * Clear all call history from local SQLite.
 */
async function clearCallHistory(_uid: string): Promise<void> {
  await clearLocalCallHistory();
}

export const socketCallService = {
  saveCallRecord: saveCall,
  getCallHistory,
  listenToCallHistory,
  listenToIncomingCalls,
  deleteCallRecord,
  clearCallHistory,
};

export default socketCallService;
