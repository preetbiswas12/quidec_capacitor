import { doc, getDoc, collection, query, orderBy, limit as firestoreLimit, getDocs } from 'firebase/firestore';
import { db } from './firebase';
import { userService } from './services/userService';
import { callService } from './services/callService';
import { statusService } from './services/statusService';
import { conversationService } from './services/conversationService';
import { getPrivacySettings } from './privacySettingsManager';
import { getDeviceSessions } from './linkedDevicesManager';
import { loadAllChats, listLocalChatIds } from './sqliteMessageStore';
import { messageQueue } from './persistentMessageQueue';

interface GdprExportData {
  exportVersion: string;
  exportedAt: string;
  app: string;
  userId: string;
  profile: Record<string, unknown>;
  friendships: Record<string, unknown>;
  friendRequests: Record<string, unknown>[];
  conversations: Record<string, unknown>[];
  groups: Record<string, unknown>[];
  callHistory: Record<string, unknown>[];
  statuses: Record<string, unknown>[];
  privacySettings: Record<string, unknown>;
  blockedUsers: Record<string, unknown>;
  deviceSessions: Record<string, unknown>[];
  settings: Record<string, unknown>;
  localMessages: Record<string, Record<string, unknown>[]>;
  queuedMessages: Record<string, unknown>[];
}

export async function exportAllUserData(userId: string): Promise<GdprExportData> {
  const [profile, friendshipsDoc, conversations, callHistory, statuses, privacySettings, blockedUsers, deviceSessions] = await Promise.allSettled([
    userService.getUserProfile(userId),
    getDoc(doc(db, 'friendships', userId)),
    conversationService.getUserConversations(userId),
    callService.getCallHistory(userId, 500),
    statusService.getUserStatuses(userId),
    getPrivacySettings(userId),
    getDoc(doc(db, 'users', userId, 'settings', 'blocklist')),
    getDeviceSessions(userId),
  ]);

  let friendRequests: Record<string, unknown>[] = [];
  try {
    const requestsRef = collection(db, 'friendRequests');
    const q = query(
      requestsRef,
      orderBy('createdAt', 'desc'),
      firestoreLimit(200)
    );
    const snap = await getDocs(q);
    friendRequests = snap.docs
      .map(d => d.data())
      .filter((r: Record<string, unknown>) => (r.fromUid as string) === userId || (r.toUid as string) === userId);
  } catch {
    // ignore
  }

  let groups: Record<string, unknown>[] = [];
  try {
    const groupsRef = collection(db, 'groups');
    const snap = await getDocs(groupsRef);
    groups = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter((g: Record<string, unknown>) => {
        const members = g.members as string[] | undefined;
        return members?.includes(userId);
      });
  } catch {
    // ignore
  }

  let settings: Record<string, unknown> | null = null;
  try {
    const settingsSnap = await getDoc(doc(db, 'users', userId, 'settings', 'config'));
    if (settingsSnap.exists()) {
      settings = settingsSnap.data() as Record<string, unknown>;
    }
  } catch {
    // ignore
  }

  const localMessages: Record<string, Record<string, unknown>[]> = {};
  try {
    const chatIds = await listLocalChatIds(userId);
    if (chatIds.length > 0) {
      const allChats = await loadAllChats(userId, chatIds);
      Object.assign(localMessages, allChats);
    }
  } catch {
    // ignore
  }

  let queuedMessages: Record<string, unknown>[] = [];
  try {
    queuedMessages = messageQueue.getMessages() as unknown as Record<string, unknown>[];
  } catch {
    // ignore
  }

  return {
    exportVersion: '1.0',
    exportedAt: new Date().toISOString(),
    app: 'Veill (Quidec)',
    userId,
    profile: profile.status === 'fulfilled' ? (profile.value as Record<string, unknown>) ?? {} : {},
    friendships: friendshipsDoc.status === 'fulfilled' && friendshipsDoc.value.exists()
      ? (friendshipsDoc.value.data() as Record<string, unknown>) ?? {}
      : {},
    friendRequests,
    conversations: conversations.status === 'fulfilled' ? (conversations.value as unknown as Record<string, unknown>[]) : [],
    groups,
    callHistory: callHistory.status === 'fulfilled' ? (callHistory.value as unknown as Record<string, unknown>[]) : [],
    statuses: statuses.status === 'fulfilled' ? statuses.value : [],
    privacySettings: privacySettings.status === 'fulfilled' ? (privacySettings.value as unknown as Record<string, unknown>) ?? {} : {},
    blockedUsers: blockedUsers.status === 'fulfilled' && blockedUsers.value.exists()
      ? (blockedUsers.value.data() as Record<string, unknown>) ?? {}
      : {},
    deviceSessions: deviceSessions.status === 'fulfilled' ? (deviceSessions.value as unknown as Record<string, unknown>[]) : [],
    settings: settings ?? {},
    localMessages,
    queuedMessages,
  };
}

export function downloadGdprExport(data: GdprExportData) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `veill_gdpr_export_${new Date().toISOString().split('T')[0]}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
