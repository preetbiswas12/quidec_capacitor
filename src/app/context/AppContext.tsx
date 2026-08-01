import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router';
import { App as CapacitorApp } from '@capacitor/app';
import { toast } from 'sonner';
import services from '../../utils/firebaseServices';
const { messageService, authService, presenceService, friendRequestService, typingService, userService, groupService, statusService, callService, conversationService } = services;
import { ensureServerAuth, clearServerToken } from '../../utils/services/serverAuthService';
import logger from '../../utils/logger';
import { socketMessageService } from '../../utils/services/socketMessageService';
import { useSocketConnection } from '../../utils/hooks/useSocketConnection';
import { getCustomUsernameByFirebaseUid } from '../../utils/services/shared';
import { getDoc, doc, query, collection, where, getDocs, updateDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, auth } from '../../utils/firebase';
import { initializePushNotifications, setOnMessageCallback } from '../../utils/fcm';
import { loadAllChats, listLocalChatIds, clearKeyCache, updateMessageReactions, updateMessageStar, updateMessageContent, getStarredMessages, searchAllMessages as searchLocalMessages, migrateOldEncryptionData, appendMessage as appendLocalMessage, type StoredMessage } from '../../utils/sqliteMessageStore';

import { getEncryptionKey, getKeyVersion, decryptMessageV2 } from '../../utils/encryption';
import { encryptUserData, decryptUserData } from '../../utils/e2ee';
import { sendMessageWhenAvailable, startAutoFlushOnReconnect, queueReadReceipt, flushMessageQueue } from '../../utils/offlineMessageSender';
import { uploadMediaWithProgress, loadMediaWithCache } from '../../utils/mediaUploadHandler';
import { permissionManager } from '../../utils/permissionManager';
import { setAppBadge } from '../../utils/services/notificationService';
import { initializeProductionCollections } from '../../scripts/initCollections';
import { socketService } from '../../utils/socketService';
import { 
  initSettingsPersistence, 
  saveSettingsToNative, 
  syncSettingsToFirebase,
  listenToSettingsChanges
} from '../../utils/settingsPersistence';
import { 
  initializeNotificationChannels,
  requestNotificationPermissions 
} from '../../utils/notificationSettingsManager';
import { 
  getPrivacySettings,
  getAccountSecuritySettings 
} from '../../utils/privacySettingsManager';
import {
  createDeviceSession,
  listenToDeviceSessions
} from '../../utils/linkedDevicesManager';

// ─── Types (Matching UI App Expectations) ──────────────────────────────────

export interface Contact {
  id: string;                    // unique internal id
  userId: string;                // e.g. "@username"
  name: string;
  avatar: string | null;
  avatarColor: string;
  initials: string;
  isOnline: boolean;
  lastSeen: string;
  phone?: string;
  email?: string;
  about: string;
  isGroup?: boolean;
  members?: string[];
}

export interface Message {
  id: string;
  chatId: string;
  content: string;
  type: 'text' | 'image' | 'audio' | 'video' | 'system' | 'document' | 'link' | 'sticker';
  senderId: string;
  timestamp: string;
  status: 'sending' | 'sent' | 'delivered' | 'read';
  reactions?: { emoji: string; count: number }[];
  isStarred?: boolean;
  replyToId?: string;
  replyToContent?: string;
  replyToSender?: string;
  imageUrl?: string;
  linkUrl?: string;
  linkTitle?: string;
  linkDomain?: string;
  expiresAt?: number;
  isEdited?: boolean;
  keyVersion?: number;
  hmac?: string;
  totalChunks?: number;
  fileName?: string;
  fileSize?: string | number;
}

export interface Chat {
  id: string;
  contactId: string;
  lastMessage: string;
  lastMessageTime: string;
  lastMessageSender?: string;
  unreadCount: number;
  isPinned?: boolean;
  isMuted?: boolean;
  isArchived?: boolean;
}

export interface SearchResult {
  chatId: string;
  messageId: string;
  content: string;
  senderId: string;
  timestamp: string;
  contactName?: string;
}

export interface CallRecord {
  id: string;
  contactId: string;
  type: 'voice' | 'video';
  direction: 'incoming' | 'outgoing' | 'missed';
  duration?: string;
  timestamp: string;
}

export interface Status {
  id: string;
  contactId: string;
  content: string;
  type: 'text' | 'image';
  imageUrl?: string;
  backgroundColor?: string;
  timestamp: string;
  viewed: boolean;
}

export interface ChatRequest {
  id: string;
  contactId: string;
  direction: 'incoming' | 'outgoing';
  status: 'pending' | 'accepted' | 'declined';
  timestamp: string;
  previewMessage: string;
}

export interface CurrentUser {
  name: string;
  email?: string;
  userId: string;
  avatar: string | null;
  about: string;
}

export interface AppSettings {
  notifications: boolean;
  groupNotifications: boolean;
  callNotifications: boolean;
  readReceipts: boolean;
  lastSeenVisibility: 'everyone' | 'contacts' | 'nobody';
  profilePhotoVisibility: 'everyone' | 'contacts' | 'nobody';
  mediaAutoDownload: boolean;
  fontSize: 'small' | 'medium' | 'large';
  enterSendsMessage: boolean;
  theme: 'dark' | 'light' | 'system';
  notificationTone: string;
  vibrationType: string;
  lastSyncedAt?: { toMillis?: () => number; getTime?: () => number } | string | number | null;
}

interface GroupData {
  groupId: string;
  name: string;
  description?: string;
  avatar?: string;
  members?: string[];
  admins?: string[];
  inviteCode?: string;
  lastMessage?: string;
  lastMessageTime?: { seconds: number } | string | null;
  lastMessageSender?: string;
}

interface RawContact {
  displayName?: string;
  name?: string;
  username?: string;
  handle?: string;
  id?: string;
  avatar?: string;
  photoURL?: string;
  isOnline?: boolean;
  online?: boolean;
  lastSeen?: string | { toDate?: () => Date; seconds?: number } | Date | null;
  about?: string;
}

/** Shape of documents returned by groupService.listenToGroupMessages */
interface FirestoreGroupMessage {
  id: string;
  senderId?: string;
  fromUid?: string;
  content?: string;
  messageType?: string;
  timestamp?: { seconds: number; nanoseconds: number } | { toDate?: () => Date } | null;
  mediaUrl?: string;
  replyToId?: string;
  replyToContent?: string;
  replyToSender?: string;
  [key: string]: unknown;
}

interface AppContextType {
  // Auth
  isOnboarded: boolean;
  currentUser: CurrentUser | null;
  authUid: string | null;       // Firebase Auth UID — for PeerJS ID, never for Firestore paths
  isAuthenticating: boolean;
  showSplash: boolean;
  needsVerification: boolean;
  completeOnboarding: (user: CurrentUser) => void;
  updateCurrentUser: (updates: Partial<CurrentUser>) => void;
  updateUserEmail: (newEmail: string) => Promise<void>;
  login: (email: string, password: string) => Promise<{ success: boolean; emailVerified?: boolean; message?: string }>;
  register: (email: string, username: string, password: string) => Promise<{ success: boolean; emailVerified?: boolean; message?: string }>;
  logout: () => Promise<void>;

  // WebSocket & Real Data
  isConnected: boolean;
  isOffline: boolean;
  isReconnecting: boolean;
  syncProgress: { sent: number; total: number } | null;
  contacts: Contact[];
  discoverableContacts: Contact[];
  updateContact: (id: string, updates: Partial<Contact>) => void;
  chats: Chat[];
  messages: Record<string, Message[]>;
  calls: CallRecord[];
  activeIncomingCall: CallRecord | null;
  clearIncomingCall: () => void;
  saveCallRecord: (contactId: string, type: 'voice' | 'video', direction: 'incoming' | 'outgoing' | 'missed', duration?: number) => Promise<void>;
  clearAllCalls: () => Promise<void>;
  statuses: Status[];

  // Chat Requests
  chatRequests: ChatRequest[];
  sendChatRequest: (contactId: string) => Promise<void>;
  acceptRequest: (requestId: string) => Promise<string>;
  declineRequest: (requestId: string) => Promise<void>;
  pendingIncomingCount: number;

  // UI State
  activeTab: 'chats' | 'calls' | 'status' | 'settings';
  setActiveTab: (tab: 'chats' | 'calls' | 'status' | 'settings') => void;
  activeChatId: string | null;
  setActiveChatId: (id: string | null) => void;
  showRequests: boolean;
  setShowRequests: (v: boolean) => void;
  chatsLoaded: boolean;

  // Messaging
  sendMessage: (chatId: string, content: string, type?: Message['type'], extra?: Partial<Message>, mediaFile?: File, options?: { msgId?: string; onUploadProgress?: (progress: { percentComplete: number; stage: string }) => void }) => Promise<void>;
  startChat: (contactId: string) => Promise<string>;
  addMessagesToChat: (chatId: string, items: Message[]) => void;
  reactToMessage: (chatId: string, messageId: string, emoji: string) => Promise<void>;
  markAsRead: (chatId: string) => Promise<void>;
  clearAllChats: () => Promise<void>;
  clearChat: (chatId: string) => Promise<void>;
  deleteMessage: (chatId: string, messageId: string) => Promise<void>;
  deleteMessageForMe: (chatId: string, messageId: string) => Promise<void>;
  forwardMessages: (messageIds: string[], targetChatId: string) => Promise<void>;
  typingContacts: Record<string, boolean>;

  // Groups
  groups: GroupData[];

  createGroup: (name: string, description: string, memberIds: string[]) => Promise<string>;
  sendGroupMessage: (groupId: string, content: string, type?: Message['type'], extra?: Partial<Message>) => Promise<void>;
  addGroupMembers: (groupId: string, memberIds: string[], callerId?: string) => Promise<void>;
  removeGroupMember: (groupId: string, memberId: string, callerId?: string) => Promise<void>;
  leaveGroup: (groupId: string) => Promise<void>;
  transferOwnership: (groupId: string, newOwnerId: string) => Promise<void>;
  updateGroupInfo: (groupId: string, updates: { name?: string; description?: string; avatar?: string }, callerId?: string) => Promise<void>;
  markGroupRead: (groupId: string) => Promise<void>;

  // Search & Filters
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  chatFilter: 'all' | 'unread' | 'groups';
  setChatFilter: (f: 'all' | 'unread' | 'groups') => void;

  // Status / Stories
  myStatuses: Status[];
  addStatus: (content: string, type: 'text' | 'image', backgroundColor?: string, mediaFile?: File) => Promise<void>;
  deleteMyStatus: (statusId: string) => Promise<void>;
  viewStatus: (contactId: string, statusId: string) => void;
  activeStatusViewer: { contactId: string; statusIndex: number } | null;
  setActiveStatusViewer: (viewer: { contactId: string; statusIndex: number } | null) => void;

  // Starred Messages
  starredMessages: Message[];
  toggleStarMessage: (chatId: string, messageId: string) => Promise<void>;
  editMessage: (chatId: string, messageId: string, newContent: string) => Promise<void>;
  refreshStarredMessages: () => Promise<void>;

  // Contact Info
  contactInfoOpen: boolean;
  setContactInfoOpen: (open: boolean) => void;
  replyTo: Message | null;
  setReplyTo: (msg: Message | null) => void;

  // Muted Chats
  mutedChats: string[];
  toggleMuteChat: (chatId: string) => void;

  // Settings
  settings: AppSettings;
  updateSettings: (updates: Partial<AppSettings>) => void;

  // Contact discovery
  searchUsers: (query: string) => void;

  // Cross-chat search
  searchAllMessages: (query: string) => Promise<SearchResult[]>;

  // Disappearing messages
  disappearingTimers: Record<string, number>;
  setDisappearingTimer: (chatId: string, ttlSeconds: number) => void;
  getDisappearingRemaining: (chatId: string) => number;
  isDisappearingActive: (chatId: string) => boolean;

  // Pull-to-refresh
  refreshChats: () => Promise<void>;
}

const DEFAULT_SETTINGS: AppSettings = {
  notifications: true,
  groupNotifications: true,
  callNotifications: true,
  readReceipts: true,
  lastSeenVisibility: 'everyone',
  profilePhotoVisibility: 'everyone',
  mediaAutoDownload: true,
  fontSize: 'medium',
  enterSendsMessage: true,
  theme: 'system',
  notificationTone: 'default',
  vibrationType: 'default',
};

const AppContext = createContext<AppContextType | undefined>(undefined);

// ─── Helper Functions ─────────────────────────────────────────────────────

function getInitials(name: string): string {
  return name
    .split(' ')
    .slice(0, 2)
    .map((n) => n[0])
    .join('')
    .toUpperCase();
}

function getAvatarColor(userId: string): string {
  const colors = [
    '#e91e8c', '#1976d2', '#388e3c', '#f57c00',
    '#7b1fa2', '#00796b', '#d32f2f', '#1565c0',
  ];
  const hash = userId.split('').reduce((h, c) => h + c.charCodeAt(0), 0);
  return colors[hash % colors.length];
}

function normalizeFirestoreTimestamp(value: unknown): string {
  if (!value) return new Date().toISOString();
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'object' && 'toDate' in value && typeof (value as { toDate?: unknown }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof value === 'object' && 'seconds' in value && typeof (value as { seconds?: unknown }).seconds === 'number') {
    return new Date((value as { seconds: number }).seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

function mapFirestoreMessage(raw: Record<string, unknown>, chatId: string): Message {
  const messageType = (raw.messageType || (raw.mediaUrl ? 'image' : 'text')) as Message['type'];

  return {
    id: (raw.messageId || raw.id || `${chatId}-${Date.now()}`) as string,
    chatId,
    content: (raw.content || '') as string,
    type: messageType,
    senderId: (raw.fromUid || raw.senderId || '') as string,
    timestamp: normalizeFirestoreTimestamp(raw.timestamp),
    status: (raw.status || 'sent') as Message['status'],
    imageUrl: raw.mediaUrl as string | undefined,
    replyToId: raw.replyToId as string | undefined,
    replyToContent: raw.replyToContent as string | undefined,
    replyToSender: raw.replyToSender as string | undefined,
    expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : undefined,
    totalChunks: raw.totalChunks as number | undefined,
  };
}

// ─── Provider ─────────────────────────────────────────────────────────────────

export function AppProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const _location = useLocation();
  const [isOnboarded, setIsOnboarded] = useState(false);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [currentUserAvatarUrl, setCurrentUserAvatarUrl] = useState<string | null>(null);
  const [isAuthenticating, setIsAuthenticating] = useState(true);
  const [showSplash, setShowSplash] = useState(true);
  const [needsVerification, setNeedsVerification] = useState(false);
  const [isConnected, setIsConnected] = useState(true); // Always true for Firebase as it manages its own connection
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{ sent: number; total: number } | null>(null);

  // ─── Socket.IO Server Auth ────────────────────────────────────────────────
  const [serverToken, setServerToken] = useState<string | null>(() => {
    return localStorage.getItem('authToken');
  });
  const socketConnection = useSocketConnection(serverToken);

  // Sync Socket.IO connection state with AppContext isConnected
  useEffect(() => {
    if (socketConnection.connected) {
      setIsConnected(true);
      setIsReconnecting(false);
    } else if (socketConnection.reconnecting) {
      setIsReconnecting(true);
    }
  }, [socketConnection.connected, socketConnection.reconnecting]);

  // Internal: Firebase Auth UID (e.g. "3tMFJtJK...") — used ONLY for Firestore paths
  // that require auth UID (friendships, subcollection rules), NEVER for display.
  const [authUid, setAuthUid] = useState<string | null>(null);

  // WebSocket & Real Data
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [discoverableContacts, setDiscoverableContacts] = useState<Contact[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [messages, setMessages] = useState<Record<string, Message[]>>({});
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [statuses, setStatuses] = useState<Status[]>([]);

  // Group Data
  const [groups, setGroups] = useState<GroupData[]>([]);


  // Chat Requests
  const [chatRequests, setChatRequests] = useState<ChatRequest[]>([]);

  // Call State
  const [activeIncomingCall, setActiveIncomingCall] = useState<CallRecord | null>(null);

  // Starred Messages State
  const [starredMessages, setStarredMessages] = useState<Message[]>([]);

  // Status State
  const [myStatuses, setMyStatuses] = useState<Status[]>([]);
  const [activeStatusViewer, setActiveStatusViewer] = useState<{ contactId: string; statusIndex: number } | null>(null);

  // UI State
  const [activeTab, setActiveTab] = useState<'chats' | 'calls' | 'status' | 'settings'>('chats');
  const activeTabRef = useRef<'chats' | 'calls' | 'status' | 'settings'>('chats');
  useEffect(() => { activeTabRef.current = activeTab; }, [activeTab]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const activeChatIdRef = useRef<string | null>(null);
  useEffect(() => { activeChatIdRef.current = activeChatId; }, [activeChatId]);

  // Loading state — true once initial listeners have fired at least once
  const [chatsLoaded, setChatsLoaded] = useState(false);
  const chatsLoadedTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showRequests, setShowRequests] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [chatFilter, setChatFilter] = useState<'all' | 'unread' | 'groups'>('all');
  const [contactInfoOpen, setContactInfoOpen] = useState(false);
  const [mutedChats, setMutedChats] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('veill_muted_chats') || '[]'); } catch { return []; }
  });
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [typingContacts, setTypingContacts] = useState<Record<string, boolean>>({});
  const [settings, setSettings] = useState<AppSettings>(() => {
    try {
      const saved = localStorage.getItem('quidec_settings');
      return saved ? { ...DEFAULT_SETTINGS, ...JSON.parse(saved) } : DEFAULT_SETTINGS;
    } catch { return DEFAULT_SETTINGS; }
  });
  
  // Apply theme to document
  useEffect(() => {
    const mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const apply = () => {
      const isDark = settings.theme === 'dark' || (settings.theme === 'system' && mq?.matches === true);
      if (isDark) {
        document.documentElement.classList.add('dark');
      } else {
        document.documentElement.classList.remove('dark');
      }
    };
    apply();
    if (settings.theme === 'system' && mq) {
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
  }, [settings.theme]);

  // ─── App Icon Badge (red circle with number on home screen) ────────────────
  useEffect(() => {
    const totalUnread = chats.reduce((sum, c) => sum + c.unreadCount, 0);
    setAppBadge(totalUnread);
  }, [chats]);

  // ─── Sort chats by lastMessageTime (most recent first) ────────────────────
  const sortChatsByTime = useCallback((chatsList: Chat[]): Chat[] => {
    return [...chatsList].sort((a, b) => {
      const ta = a.lastMessageTime ? new Date(a.lastMessageTime).getTime() : 0;
      const tb = b.lastMessageTime ? new Date(b.lastMessageTime).getTime() : 0;
      return tb - ta; // descending — most recent first
    });
  }, []);

  // ─── Network Status Listener ──────────────────────────────────────────────
  useEffect(() => {
    const handleOnline = () => {
      setIsOffline(false);
      setIsReconnecting(true);
      logger.info('app','🌐 Network: online');
    };
    const handleOffline = () => {
      setIsOffline(true);
      setIsReconnecting(false);
      logger.info('app','📴 Network: offline');
    };

    const handleFlushResult = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      setIsReconnecting(false);
      setSyncProgress(null);
      if (detail?.failed > 0) {
        import('sonner').then(({ toast }) => {
          toast.warning(`${detail.failed} message${detail.failed !== 1 ? 's' : ''} failed to send — will retry`);
        });
      } else if (detail?.sent > 0) {
        import('sonner').then(({ toast }) => {
          toast.success(`${detail.sent} message${detail.sent !== 1 ? 's' : ''} sent`);
        });
      }
    };

    const handleFlushProgress = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail) {
        setSyncProgress({ sent: detail.sent, total: detail.total });
      }
    };

    setIsOffline(!navigator.onLine);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('offlineFlushResult', handleFlushResult);
    window.addEventListener('offlineFlushProgress', handleFlushProgress);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('offlineFlushResult', handleFlushResult);
      window.removeEventListener('offlineFlushProgress', handleFlushProgress);
    };
  }, []);

  // ─── Auto-flush message queue on reconnect ────────────────────────────────
  useEffect(() => {
    const cleanup = startAutoFlushOnReconnect(() => currentUser?.userId || null);
    return cleanup;
  }, [currentUser]);

  // ─── Cross-device settings sync (real-time listener) ─────────────────────
  useEffect(() => {
    if (!currentUser) return;
    const unsub = listenToSettingsChanges(currentUser.userId, (remoteSettings) => {
      setSettings(prev => {
        // Only update if remote is actually newer to avoid loops
        // lastSyncedAt may be Firestore Timestamp (.toMillis) or plain Date (.getTime)
        const remoteTime = (() => {
          const v = remoteSettings.lastSyncedAt;
          if (v && typeof v === 'object' && 'toMillis' in v && typeof (v as { toMillis?: unknown }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis();
          if (v && typeof v === 'object' && 'getTime' in v && typeof (v as { getTime?: unknown }).getTime === 'function') return (v as { getTime: () => number }).getTime();
          return 0;
        })();
        const localTime = (() => {
          const v = prev.lastSyncedAt;
          if (v && typeof v === 'object' && 'toMillis' in v && typeof (v as { toMillis?: unknown }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis();
          if (v && typeof v === 'object' && 'getTime' in v && typeof (v as { getTime?: unknown }).getTime === 'function') return (v as { getTime: () => number }).getTime();
          return 0;
        })();
        if (remoteTime > localTime) {
          return { ...prev, ...remoteSettings };
        }
        return prev;
      });
    });
    return unsub;
  }, [currentUser]);

  // ─── Presence & Typing Refs ──────────────────────────────────────────────
  const presenceUnsubscribeRef = useRef<(() => void) | null>(null);
  const typingUnsubscribeRef = useRef<(() => void) | null>(null);
  const friendsUnsubscribeRef = useRef<(() => void) | null>(null);
  const requestsUnsubscribeRef = useRef<(() => void) | null>(null);
  const outgoingRequestsUnsubscribeRef = useRef<(() => void) | null>(null);
  const conversationsUnsubscribeRef = useRef<(() => void) | null>(null);
  const statusUnsubscribeRef = useRef<(() => void) | null>(null);
  const statusListenersRef = useRef<Record<string, () => void>>({});
  const callHistoryUnsubscribeRef = useRef<(() => void) | null>(null);
  const incomingCallUnsubscribeRef = useRef<(() => void) | null>(null);
  const deviceSessionUnsubscribeRef = useRef<(() => void) | null>(null);
  const groupMessageListenersRef = useRef<Record<string, () => void>>({});
  const groupMessageCountRef = useRef<Record<string, number>>({});
  const chatMessageListenersRef = useRef<Record<string, () => void>>({});

  // ─── Helper: merge messages into a chat (used by pagination/local store)
  const addMessagesToChat = useCallback((chatId: string, items: Message[]) => {
    if (!chatId || !items || items.length === 0) return;
    setMessages(prev => {
      const existing = prev[chatId] || [];
      // Prepend older items, dedupe by id and sort by timestamp
      const merged = [...items, ...existing];
      const map = new Map<string, Message>();
      merged.forEach((m) => map.set(m.id, m));
      const combined = Array.from(map.values());
      combined.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
      return { ...prev, [chatId]: combined };
    });
  }, []);

  // ─── Helper: lazily set up Firestore message listener for a chat ────────
  // Skips if already listening (tracked by chatMessageListenersRef).
  const ensureChatListener = useCallback((chatId: string, otherUserId: string) => {
    if (chatMessageListenersRef.current[chatId]) return; // already listening
    if (!currentUser) return;

    const unsub = messageService.listenToMessages(
      currentUser.userId,
      otherUserId,
      (rawMessages) => {
        const mappedMessages = rawMessages.map((raw) => mapFirestoreMessage(raw as unknown as Record<string, unknown>, chatId));

        setMessages((prev) => {
          if (rawMessages.length === 0 && prev[chatId] && prev[chatId].length > 0) {
            return prev;
          }
          const firestoreIds = new Set(mappedMessages.map(m => m.id));
          const optimistic = (prev[chatId] || []).filter(m => !firestoreIds.has(m.id));
          return {
            ...prev,
            [chatId]: [...optimistic, ...mappedMessages],
          };
        });

        if (mappedMessages.length > 0) {
          const lastMessage = mappedMessages[mappedMessages.length - 1];
          setChats((prev) =>
            sortChatsByTime(prev.map((item) =>
              item.id === chatId
                ? {
                    ...item,
                    lastMessage: lastMessage.content,
                    lastMessageTime: lastMessage.timestamp,
                    lastMessageSender: lastMessage.senderId,
                  }
                : item
            ))
          );
        }
      }
    );

    chatMessageListenersRef.current[chatId] = unsub;
  }, [currentUser, sortChatsByTime]);

  // ─── Auth Methods ─────────────────────────────────────────────────────────

  const login = useCallback(async (email: string, password: string): Promise<{ success: boolean; emailVerified?: boolean; message?: string; user?: Record<string, unknown>; username?: string }> => {
    setIsAuthenticating(true);
    loginInProgress.current = true;
    try {
      const result = await authService.loginUser(email, password);

      if (!result.success) {
        logger.error('app','Login failed:', result.message);
        setIsAuthenticating(false);
        loginInProgress.current = false;
        return { success: false, message: result.message ?? undefined, emailVerified: result.emailVerified ?? undefined };
      }

      // Resolve the custom handle (Quidec ID) by querying Firestore via auth UID.
      // result.user.displayName may be a human name (e.g. "preetb"), NOT the custom
      // handle doc ID (e.g. "preetb.5815"), so we query by uid field instead.
      let customId = result.username || result.user?.email?.split('@')[0] || email.split('@')[0];
      let profileName = result.user?.displayName || email.split('@')[0];
      let profileAvatar = result.user?.photoURL || null;
      let profileAbout = '';
      try {
        const uid = result.user?.uid;
        if (uid) {
          const q = query(collection(db, 'users'), where('uid', '==', uid));
          const querySnapshot = await getDocs(q);
          if (!querySnapshot.empty) {
            const userDoc = querySnapshot.docs[0];
            const rawData = userDoc.data();
            const data = await decryptUserData(userDoc.id, rawData).catch(() => rawData);
            profileName = data.displayName || profileName;
            profileAvatar = data.photoURL || profileAvatar;
            profileAbout = data.about || '';
            customId = userDoc.id || data.username || customId;
            logger.info('app','✅ Login profile resolved via uid:', { name: profileName, customId, docId: userDoc.id });
          } else {
            logger.warn('app','⚠️ Login: no Firestore doc found by uid, using fallback');
          }
        }
      } catch (profileErr) {
        logger.warn('app','⚠️ Could not fetch profile during login:', profileErr);
      }
      const user: CurrentUser = {
        name: profileName,
        email: email,
        userId: customId,
        avatar: profileAvatar,
        about: profileAbout,
      };
      setCurrentUser(user);
      setAuthUid(result.user?.uid || null); // Store auth UID for internal Firestore paths
      setNeedsVerification(!result.emailVerified);

      setIsOnboarded(!!result.emailVerified);

      // Initialize production collections
      if (result.emailVerified) {
        initializeProductionCollections().catch(err => logger.warn('app','⚠️ Collection init skipped:', err));

        // Initialize E2EE key pair (ECDH + HKDF + Ratchet)
        import('../../utils/e2ee').then(({ ensureKeyPair }) => {
          ensureKeyPair(customId).catch(err => logger.warn('app','⚠️ E2EE key pair init skipped:', err));
        });
      }

      // NOTE: Permission requests for returning users are handled by the
      // Native Permissions useEffect below (triggered by isOnboarded change).

      // ── Load locally stored messages for all known chats ──
      try {
        const uid = user.userId;
        // We load lazily per-chat as chats are opened (see loadChatMessages below)
        // But pre-load is triggered in the WebSocket open handler after friends-list arrives
        logger.info('app','📦 Local message store ready for user', uid);
      } catch (storeErr) {
        logger.warn('app','⚠️ Could not pre-load local messages:', storeErr);
      }

      return { success: true, emailVerified: true };
    } catch (err) {
      logger.error('app','Login error:', err);
      return { success: false, message: err instanceof Error ? err.message : 'Login failed' };
    } finally {
      setIsAuthenticating(false);
      loginInProgress.current = false;
    }
  }, []);


  const register = useCallback(async (email: string, username: string, password: string): Promise<{ success: boolean; emailVerified?: boolean; message?: string; user?: Record<string, unknown>; username?: string }> => {
    setIsAuthenticating(true);
    try {
      const result = await authService.registerUser(email, username, password);

      if (!result.success) {
        logger.error('app','Registration failed:', result.message);
        return { success: false, message: result.message ?? undefined };
      }

      // Registration successful - user needs to verify email
      // result.username = custom handle (e.g. "preet.5815") generated in registerUser
      const regCustomId = result.username || username;
      const user: CurrentUser = {
        name: username,
        email: email,
        userId: regCustomId,
        avatar: null,
        about: '',
      };
      setCurrentUser(user);
      setAuthUid((result as { user?: { uid?: string } }).user?.uid || null); // Store auth UID for internal Firestore paths
      setNeedsVerification(true);
      setIsOnboarded(false);

      // NOTE: Permission requests are deferred until after email verification
      // (see the Native Permissions useEffect). Requesting here is too early
      // and causes crashes when combined with the post-verification flow.

      return { success: true, emailVerified: false, user: (result as { user?: Record<string, unknown> }).user };
    } catch (err) {
      logger.error('app','Registration error:', err);
      return { success: false, message: err instanceof Error ? err.message : 'Registration failed' };
    } finally {
      setIsAuthenticating(false);
    }
  }, []);

  const logout = useCallback(async () => {
    setIsAuthenticating(true);
    try {
      await authService.logoutUser();
      setCurrentUser(null);
      setAuthUid(null);
      setIsOnboarded(false);
      setContacts([]);
      setMessages({});
      setChatRequests([]);
      setChats([]);
      setCalls([]);
      setStatuses([]);
      setGroups([]);
      setStarredMessages([]);
      setTypingContacts({});
      
      // Cleanup all Firebase listeners
      presenceUnsubscribeRef.current?.();
      typingUnsubscribeRef.current?.();
      friendsUnsubscribeRef.current?.();
      requestsUnsubscribeRef.current?.();
      outgoingRequestsUnsubscribeRef.current?.();
      conversationsUnsubscribeRef.current?.();

      // Cleanup socket connection
      socketService.disconnect();

      // Clear FCM token (best-effort, don't block logout)
      try {
        const { getMessaging, deleteToken } = await import('firebase/messaging');
        const messaging = getMessaging();
        deleteToken(messaging).catch(() => {});
      } catch { /* Firebase not configured */ }

      // Revoke server session token (best-effort)
      clearServerToken();

      // Clear socket token from localStorage
      localStorage.removeItem('socket_token');
      localStorage.removeItem('socketId');

      clearKeyCache(); // Clear encryption keys on logout

      // Reset onboarding state so next login goes through full flow
      permissionManager.resetOnboardingState().catch(() => {});
    } catch (err) {
      logger.error('app','Logout error:', err);
    } finally {
      setIsAuthenticating(false);
      navigate('/onboarding');
    }
  }, [navigate]);

  const initialAuthChecked = useRef(false);
  const loginInProgress = useRef(false);

  // ─── Splash Screen Timer ──────────────────────────────────────────────────
  // Always show splash screen for minimum 2.5s on every app open
  useEffect(() => {
    const timer = setTimeout(() => {
      setShowSplash(false);
    }, 2500);
    return () => clearTimeout(timer);
  }, []);

  // ─── Initialize Auth State on Mount ───────────────────────────────────────
  useEffect(() => {
    const authUnsubscribe = authService.onAuthStateChange(async (currentFirebaseUser) => {
      // If a login is in progress, skip — the login() function handles state
      if (loginInProgress.current) return;
      // If we already finished the initial check, don't do it again
      if (initialAuthChecked.current) return;

      logger.info('app','🔍 Initial Auth Check:', currentFirebaseUser ? `User ${currentFirebaseUser.email}` : 'No user detected');
      
      try {
        if (currentFirebaseUser) {
          logger.info('app','📧 Email verified:', currentFirebaseUser.emailVerified);
          if (currentFirebaseUser.emailVerified) {
            // Fetch profile — always resolve via auth UID first, since displayName
            // on the auth profile may be a human name (e.g. "preetb") while the
            // Firestore doc ID is the custom handle (e.g. "preetb.5815").
            let about = 'Available';
            let avatar = currentFirebaseUser.photoURL || null;
            let name = currentFirebaseUser.displayName || currentFirebaseUser.email?.split('@')[0] || 'User';
            let userId = currentFirebaseUser.uid; // Temporary; will be replaced by custom handle

            try {
              // PRIMARY: Query by uid field to find the Firestore doc.
              // The doc ID IS the custom handle / Quidec ID (e.g. "preetb.5815").
              logger.info('app','📥 Resolving profile via auth UID:', currentFirebaseUser.uid);
              const q = query(collection(db, 'users'), where('uid', '==', currentFirebaseUser.uid));
              const querySnapshot = await getDocs(q);

              if (!querySnapshot.empty) {
                const userDoc = querySnapshot.docs[0];
                const rawData = userDoc.data();
                const data = await decryptUserData(userDoc.id, rawData).catch(() => rawData);
                about = data.about || about;
                avatar = data.photoURL || avatar;
                name = data.displayName || name;
                // userId = custom handle from doc ID (preferred) or username field
                userId = userDoc.id || data.username || currentFirebaseUser.uid;
                logger.info('app','✅ Profile resolved via uid:', { name, userId, docId: userDoc.id });
                setIsOnboarded(true);
              } else {
                // Fallback: displayName might be the custom handle itself
                const handle = currentFirebaseUser.displayName || currentFirebaseUser.email?.split('@')[0] || 'User';
                logger.warn('app','⚠️ No doc found by uid, trying displayName as doc ID:', handle);
                const handleDoc = await getDoc(doc(db, 'users', handle));
                if (handleDoc.exists()) {
                  const rawData = handleDoc.data();
                  const data = await decryptUserData(handle, rawData).catch(() => rawData);
                  about = data.about || about;
                  avatar = data.photoURL || avatar;
                  name = data.displayName || name;
                  userId = data.username || handle;
                  logger.info('app','✅ Profile resolved via displayName:', { name, userId });
                } else {
                  logger.warn('app','⚠️ All profile lookups failed, using displayName as userId');
                  userId = handle;
                  name = handle;
                }
                setIsOnboarded(true);
              }
            } catch (docErr) {
              logger.warn('app','⚠️ Profile fetch skipped (error):', docErr);
              // Last resort: use displayName (could be human name, but never auth UID)
              const handle = currentFirebaseUser.displayName || currentFirebaseUser.email?.split('@')[0] || 'User';
              userId = handle;
              name = handle;
              setIsOnboarded(true);
            }

            const user: CurrentUser = {
              name,
              email: currentFirebaseUser.email || '',
              userId, // Always the custom handle, never the raw Firebase Auth UID
              avatar,
              about,
            };
            
            setCurrentUser(user);
            setAuthUid(currentFirebaseUser.uid); // Store auth UID for internal Firestore paths
            setNeedsVerification(false);
            // Moved isOnboarded to inside the if/else above
            logger.info('app','🚀 Finalizing state: ONBOARDED');

            // Background initializations
            initializeProductionCollections().catch(() => {});
            // Run migration to clear old device-salt encrypted data.
            // Key rotation is disabled for now — both users must agree on the same
            // key version, which requires shared state (not per-device Preferences).
            migrateOldEncryptionData().catch(() => {});
            getEncryptionKey(user.userId).then(key => initializePushNotifications(user.userId, key)).catch(() => {});

            // Initialize E2EE key pair (ECDH + HKDF + Ratchet)
            import('../../utils/e2ee').then(({ ensureKeyPair }) => {
              ensureKeyPair(user.userId).catch(err => logger.warn('app','⚠️ E2EE key pair init skipped:', err));
            });
          } else {
            logger.info('app','🚀 Finalizing state: NEEDS_VERIFICATION');
            
            // Resolve custom username for unverified users.
            // displayName was set to the custom ID (e.g. "preet.5815") during registration.
            let customUsernameForUnverified = currentFirebaseUser.displayName || currentFirebaseUser.email?.split('@')[0] || 'User';
            // Also try Firestore lookup to confirm, but prefer displayName
            try {
              const customUsername = await getCustomUsernameByFirebaseUid(currentFirebaseUser.uid);
              if (customUsername) {
                customUsernameForUnverified = customUsername;
              }
            } catch (err) {
              logger.warn('app','⚠️ Could not fetch custom username for unverified user:', err);
            }
            
            setCurrentUser({
              name: currentFirebaseUser.displayName || 'User',
              email: currentFirebaseUser.email || '',
              userId: customUsernameForUnverified,
              avatar: null,
              about: '',
            });
            setAuthUid(currentFirebaseUser.uid); // Store auth UID for internal Firestore paths
            setNeedsVerification(true);
            setIsOnboarded(false);
          }
        } else {
          // No user - but give it a tiny bit of extra time to be absolutely sure
          logger.info('app','❓ No user found yet, verifying...');
          await new Promise(r => setTimeout(r, 500));
          
          // Re-check current user from auth object directly
          const reCheckUser = authService.getCurrentUserSync(); 
          if (!reCheckUser) {
            logger.info('app','🚀 Finalizing state: NOT_LOGGED_IN');
            setCurrentUser(null);
            setIsOnboarded(false);
            setNeedsVerification(false);
          } else {
             // If we found a user on re-check, don't finish yet
             return; 
          }
        }
      } catch (err) {
        logger.error('app','❌ Auth init error:', err);
        setIsOnboarded(false);
      } finally {
        setIsAuthenticating(false);
        initialAuthChecked.current = true;
        logger.info('app','🏁 Auth Initialization Complete');
      }
    });

    return () => authUnsubscribe();
  }, []);

  // ─── Monitor Email Verification Changes ───────────────────────────────────
  useEffect(() => {
    if (!currentUser || !needsVerification) return;

    let verificationCheckInterval: ReturnType<typeof setInterval> | null = null;
    
    const checkEmailVerification = async () => {
      try {
        const firebaseUser = await authService.reloadUser();
        if (firebaseUser?.emailVerified) {
          logger.info('app','✅ Email verification detected! Updating app state...');
          
          // Fetch updated profile — resolve via auth UID first
          let about = 'Available';
          let avatar = firebaseUser.photoURL || null;
          let name = firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'User';
          let userId = firebaseUser.uid; // Temporary; will be replaced by custom handle

          try {
            // PRIMARY: Query by uid field to find the Firestore doc
            const q = query(collection(db, 'users'), where('uid', '==', firebaseUser.uid));
            const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 5000));
            const querySnapshot = await Promise.race([getDocs(q), timeout]) as { empty: boolean; docs: Array<{ data(): Record<string, unknown>; id: string }> };

            if (querySnapshot && !querySnapshot.empty) {
              const userDoc = querySnapshot.docs[0];
              const rawData = userDoc.data();
              const data = await decryptUserData(userDoc.id, rawData).catch(() => rawData);
              about = (data.about as string) || about;
              avatar = (data.photoURL as string) || avatar;
              name = (data.displayName as string) || name;
              userId = userDoc.id || (data.username as string) || firebaseUser.uid;
            } else {
              // Fallback: displayName might be the custom handle
              const handle = firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'User';
              const handleDoc = await getDoc(doc(db, 'users', handle));
              if (handleDoc.exists()) {
                const rawData = handleDoc.data();
                const data = await decryptUserData(handle, rawData).catch(() => rawData);
                about = data.about || about;
                avatar = data.photoURL || avatar;
                name = data.displayName || name;
                userId = data.username || handle;
              } else {
                userId = handle;
                name = handle;
              }
            }
          } catch (docErr) {
            logger.warn('app','⚠️ Profile fetch skipped:', docErr);
            const handle = firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'User';
            userId = handle;
            name = handle;
          }

          // Update context state
          setCurrentUser({
            name,
            email: firebaseUser.email || '',
            userId,
            avatar,
            about,
          });
          setAuthUid(firebaseUser.uid); // Store auth UID for internal Firestore paths
          setNeedsVerification(false);
          setIsOnboarded(true);
          
          // Stop checking
          if (verificationCheckInterval) clearInterval(verificationCheckInterval);

          // Initialize background services
          initializeProductionCollections().catch(() => {});

          // Initialize push notifications (non-blocking, with its own error handling)
          getEncryptionKey(userId).then(key => initializePushNotifications(userId, key)).catch(() => {});

          // Mark onboarding complete for crash recovery
          permissionManager.markOnboardingComplete().catch(() => {});

          logger.info('app','🚀 Email verified! User is now onboarded');
        }
      } catch (err) {
        logger.warn('app','⚠️ Verification check error:', err);
      }
    };

    // Check every 3 seconds for email verification
    verificationCheckInterval = setInterval(checkEmailVerification, 3000);
    
    return () => {
      if (verificationCheckInterval) clearInterval(verificationCheckInterval);
    };
  }, [currentUser, needsVerification]);

  // ─── Detect Email Change After Verification ───────────────────────────────
  // When a user changes their email via verifyBeforeUpdateEmail, Firebase
  // updates auth.currentUser.email after they click the verification link.
  // This effect detects that change and syncs it to Firestore + local state.
  useEffect(() => {
    if (!currentUser || !isOnboarded) return;

    const emailCheckInterval = setInterval(async () => {
      try {
        const firebaseUser = auth.currentUser;
        if (!firebaseUser) return;

        await firebaseUser.reload();
        const latestEmail = firebaseUser.email || '';

        // If the email in Firebase Auth differs from our local state, sync it
        if (latestEmail !== currentUser.email) {
          logger.info('app',`📧 Email change detected: ${currentUser.email} → ${latestEmail}`);

          // Update Firestore
          const userRef = doc(db, 'users', currentUser.userId);
          const encFields = await encryptUserData(currentUser.userId, { email: latestEmail });
          await updateDoc(userRef, {
            ...encFields,
            updatedAt: serverTimestamp(),
          });

          // Update local state
          setCurrentUser((prev) => (prev ? { ...prev, email: latestEmail } : null));
          logger.info('app','✅ Email synced to Firestore and local state');
          toast.success('Email updated successfully', { description: `Your email has been changed to ${latestEmail}` });
        }
      } catch {
        // Silently ignore — this is a background check
      }
    }, 5000);

    return () => clearInterval(emailCheckInterval);
  }, [currentUser, isOnboarded]);

  // ─── Native Permissions Initialization ────────────────────────────────────
  // Runs when isOnboarded becomes true (after email verification or returning user).
  // Uses crash recovery: if onboarding was already completed in a previous session,
  // skip re-requesting camera/mic/storage permissions but ALWAYS check notifications.
  useEffect(() => {
    if (!isOnboarded || !currentUser) return;

    const requestNativePermissions = async () => {
      try {
        const alreadyCompleted = await permissionManager.hasCompletedOnboarding();

        if (!alreadyCompleted) {
          logger.info('app','🛡️ First-time onboarding: requesting Android permissions...');

          const hasAsked = await permissionManager.hasAskedPermissions();

          if (!hasAsked) {
            const result = await permissionManager.requestAllPermissions();
            logger.info('app','📱 Permissions granted:', result);
          } else {
            logger.info('app','⚠️ Permissions were asked but onboarding did not complete — requesting missing only');
            const result = await permissionManager.requestMissingPermissions();
            logger.info('app','📱 Permission status:', result);
          }
        } else {
          logger.info('app','✅ Onboarding already completed — skipping camera/mic/storage permissions');
        }

        // ALWAYS check notification permission — even for returning users.
        // Users may have denied it previously, or it may have been revoked.
        const notifStatus = await requestNotificationPermissions();
        if (notifStatus) {
          const saved = await permissionManager.loadPermissionStatus() || { camera: true, microphone: true, storage: true, notifications: false };
          saved.notifications = true;
          await permissionManager.savePermissionStatus(saved);
        }
      } catch (err) {
        logger.warn('app','⚠️ Permission initialization error (non-fatal):', err);
      }
    };

    requestNativePermissions();
  }, [isOnboarded, currentUser]);

  // ─── Offline-First: Load messages from local .bin store on startup ─────────
  // Pre-populates the messages state from encrypted local storage so the user
  // sees their message history immediately, even before Firestore connects.
  useEffect(() => {
    if (!currentUser || !isOnboarded) return;

    let cancelled = false;

    const loadLocalMessages = async () => {
      try {
        // One-time: clear old data encrypted with incompatible device-salt key
        await migrateOldEncryptionData();

        const chatIds = await listLocalChatIds(currentUser.userId);
        if (cancelled || chatIds.length === 0) {
          if (!cancelled) setChatsLoaded(true);
          return;
        }

        const localData = await loadAllChats(currentUser.userId, chatIds);
        if (cancelled) return;

        const myId = currentUser.userId;

        setMessages(prev => {
          const next = { ...prev };
          for (const [chatId, storedMsgs] of Object.entries(localData)) {
            if (storedMsgs.length === 0) continue;
            if (!next[chatId] || next[chatId].length === 0) {
              next[chatId] = storedMsgs.map(m => ({
                id: m.id,
                chatId: m.chatId,
                content: m.content,
                type: m.type,
                senderId: m.senderId,
                timestamp: m.timestamp,
                status: m.status,
                imageUrl: m.mediaPath || undefined,
                replyToId: m.replyToId,
                replyToContent: m.replyToContent,
                replyToSender: m.replyToSender,
                expiresAt: m.expiresAt,
                isEdited: m.isEdited,
                keyVersion: m.keyVersion,
                hmac: m.hmac,
                isStarred: m.isStarred,
                reactions: m.reactions,
              }));
            } else {
              const statusMap = new Map(storedMsgs.map(m => [m.id, m.status]));
              next[chatId] = next[chatId].map(msg => {
                const sqliteStatus = statusMap.get(msg.id);
                if (sqliteStatus && sqliteStatus !== msg.status) {
                  const P: Record<string, number> = { sent: 0, delivered: 1, read: 2 };
                  if ((P[sqliteStatus] ?? 0) > (P[msg.status] ?? 0)) {
                    return { ...msg, status: sqliteStatus as Message['status'] };
                  }
                }
                return msg;
              });
            }
          }
          return next;
        });

        // Create Chat entries from local data so the chat list is populated
        setChats(prev => {
          const existingMap = new Map(prev.map(c => [c.id, c]));
          const newChats: Chat[] = [];

          for (const [chatId, storedMsgs] of Object.entries(localData)) {
            if (storedMsgs.length === 0) continue;

            // Derive contactId from conversation ID (sorted UIDs joined by _)
            let contactId = chatId;
            if (chatId.startsWith(myId + '_')) {
              contactId = chatId.slice(myId.length + 1);
            } else if (chatId.endsWith('_' + myId)) {
              contactId = chatId.slice(0, chatId.length - myId.length - 1);
            }

            const lastMsg = storedMsgs[storedMsgs.length - 1];
            const unreadCount = storedMsgs.filter(
              m => m.senderId !== myId && m.status !== 'read'
            ).length;

            const existing = existingMap.get(chatId);
            if (existing) {
              // Update existing entry with lastMessage from SQLite if it's empty or older
              const existingTime = existing.lastMessageTime ? new Date(existing.lastMessageTime).getTime() : 0;
              const sqliteTime = lastMsg.timestamp ? new Date(lastMsg.timestamp).getTime() : 0;
              if (!existing.lastMessage || sqliteTime > existingTime) {
                existingMap.set(chatId, {
                  ...existing,
                  lastMessage: lastMsg.content,
                  lastMessageTime: lastMsg.timestamp,
                  lastMessageSender: lastMsg.senderId,
                  unreadCount,
                });
              }
            } else {
              newChats.push({
                id: chatId,
                contactId,
                lastMessage: lastMsg.content,
                lastMessageTime: lastMsg.timestamp,
                lastMessageSender: lastMsg.senderId,
                unreadCount,
              });
            }
          }

          if (newChats.length > 0 || existingMap.size !== prev.length) {
            return sortChatsByTime([...existingMap.values(), ...newChats]);
          }
          return prev;
        });

        logger.info('app',`📦 Loaded local messages for ${chatIds.length} chats`);
        // Mark chats as loaded so skeleton loaders disappear and real data shows
        if (!cancelled) setChatsLoaded(true);
      } catch (err) {
        logger.warn('app','⚠️ Failed to load local messages:', err);
        // Still mark as loaded even on error to avoid permanent skeleton
        if (!cancelled) setChatsLoaded(true);
      }
    };

    loadLocalMessages();
    return () => { cancelled = true; };
  }, [currentUser, isOnboarded, sortChatsByTime]);

  // ─── Pull-to-refresh: Re-fetch chats from local store without full reload ──
  const refreshChats = useCallback(async () => {
    if (!currentUser) return;
    try {
      const chatIds = await listLocalChatIds(currentUser.userId);
      if (chatIds.length === 0) return;

      const localData = await loadAllChats(currentUser.userId, chatIds);
      const myId = currentUser.userId;

      setMessages(prev => {
        const next = { ...prev };
        for (const [chatId, storedMsgs] of Object.entries(localData)) {
          if (storedMsgs.length === 0) continue;
          if (!next[chatId] || next[chatId].length === 0) {
            next[chatId] = storedMsgs.map(m => ({
              id: m.id,
              chatId: m.chatId,
              content: m.content,
              type: m.type,
              senderId: m.senderId,
              timestamp: m.timestamp,
              status: m.status,
              imageUrl: m.mediaPath || undefined,
              replyToId: m.replyToId,
              replyToContent: m.replyToContent,
              replyToSender: m.replyToSender,
              expiresAt: m.expiresAt,
              isEdited: m.isEdited,
              keyVersion: m.keyVersion,
              hmac: m.hmac,
              isStarred: m.isStarred,
              reactions: m.reactions,
            }));
          } else {
            const statusMap = new Map(storedMsgs.map(m => [m.id, m.status]));
            next[chatId] = next[chatId].map(msg => {
              const sqliteStatus = statusMap.get(msg.id);
              if (sqliteStatus && sqliteStatus !== msg.status) {
                const P: Record<string, number> = { sent: 0, delivered: 1, read: 2 };
                if ((P[sqliteStatus] ?? 0) > (P[msg.status] ?? 0)) {
                  return { ...msg, status: sqliteStatus as Message['status'] };
                }
              }
              return msg;
            });
          }
        }
        return next;
      });

      setChats(prev => {
        const existingMap = new Map(prev.map(c => [c.id, c]));
        const newChats: Chat[] = [];

        for (const [chatId, storedMsgs] of Object.entries(localData)) {
          if (storedMsgs.length === 0) continue;

          let contactId = chatId;
          if (chatId.startsWith(myId + '_')) {
            contactId = chatId.slice(myId.length + 1);
          } else if (chatId.endsWith('_' + myId)) {
            contactId = chatId.slice(0, chatId.length - myId.length - 1);
          }

          const lastMsg = storedMsgs[storedMsgs.length - 1];
          const unreadCount = storedMsgs.filter(
            m => m.senderId !== myId && m.status !== 'read'
          ).length;

          const existing = existingMap.get(chatId);
          if (existing) {
            const existingTime = existing.lastMessageTime ? new Date(existing.lastMessageTime).getTime() : 0;
            const sqliteTime = lastMsg.timestamp ? new Date(lastMsg.timestamp).getTime() : 0;
            if (!existing.lastMessage || sqliteTime > existingTime) {
              existingMap.set(chatId, {
                ...existing,
                lastMessage: lastMsg.content,
                lastMessageTime: lastMsg.timestamp,
                lastMessageSender: lastMsg.senderId,
                unreadCount,
              });
            }
          } else {
            newChats.push({
              id: chatId,
              contactId,
              lastMessage: lastMsg.content,
              lastMessageTime: lastMsg.timestamp,
              lastMessageSender: lastMsg.senderId,
              unreadCount,
            });
          }
        }

        if (newChats.length > 0 || existingMap.size !== prev.length) {
          return sortChatsByTime([...existingMap.values(), ...newChats]);
        }
        return prev;
      });
    } catch (err) {
      logger.warn('app', '⚠️ Pull-to-refresh failed:', err);
    }
  }, [currentUser, sortChatsByTime]);

  // Store chat list in ref so the listener callback always sees latest chats without re-subscribing
  const chatsRef = useRef(chats);
  chatsRef.current = chats;

  // Store contacts in ref so the listener callback always sees latest contacts without re-subscribing
  const contactsRef = useRef(contacts);
  contactsRef.current = contacts;

  useEffect(() => {
    if (!currentUser) return;

    // Set up Firestore message listeners for all current chats.
    // Uses ensureChatListener which is idempotent (tracked by chatMessageListenersRef).
    // On a new device this may do nothing — listeners are added later when
    // listenToFriends creates chat entries and calls ensureChatListener.
    const currentChats = chatsRef.current;
    for (const chat of currentChats) {
      if (!chat.contactId) continue;
      const myId = currentUser.userId;
      let otherUserId = chat.contactId;
      if (otherUserId === myId) {
        if (chat.id.startsWith(myId + '_')) {
          otherUserId = chat.id.slice(myId.length + 1);
        } else if (chat.id.endsWith('_' + myId)) {
          otherUserId = chat.id.slice(0, chat.id.length - myId.length - 1);
        }
      }
      ensureChatListener(chat.id, otherUserId);
    }
    // Cleanup is handled by the main useEffect cleanup via chatMessageListenersRef
  }, [currentUser, ensureChatListener]);

  const completeOnboarding = useCallback((user: CurrentUser) => {
    setCurrentUser(user);
    setIsOnboarded(true);
  }, []);

  const updateCurrentUser = useCallback(async (updates: Partial<CurrentUser>) => {
    if (!currentUser) return;

    try {
      let avatarToSave = updates.avatar;

      // If updating avatar and it's a dataURL (new selection from camera/file picker)
      if (updates.avatar && updates.avatar.startsWith('data:')) {
        logger.info('app','📦 Saving profile picture directly...');
        // Store the compressed dataURL directly in Firestore (within 1MB doc limit)
        avatarToSave = updates.avatar;
        // Update resolved URL immediately for UI responsiveness
        setCurrentUserAvatarUrl(updates.avatar);
      }

      // Persist to Firebase
      await authService.updateUserProfile({
        name: updates.name,
        avatar: avatarToSave,
        about: updates.about,
        userId: updates.userId || currentUser.userId
      });

      // Update local state
      setCurrentUser((prev) => (prev ? { ...prev, ...updates, avatar: avatarToSave || prev.avatar } : null));
      logger.info('app','✅ Profile saved to Firestore and local storage');
    } catch (err) {
      logger.error('app','❌ Failed to save profile:', err);
      throw err;
    }
  }, [currentUser]);

  // ─── Update User Email ────────────────────────────────────────────────────
  const updateUserEmail = useCallback(async (newEmail: string) => {
    if (!currentUser) return;
    try {
      const user = auth.currentUser;
      if (!user) throw new Error('Not authenticated');

      // Reload Firebase user to get latest email (in case it was changed via verification link)
      await user.reload();
      const latestEmail = user.email || newEmail;

      // Update Firestore user document
      const userRef = doc(db, 'users', currentUser.userId);
      const encFields = await encryptUserData(currentUser.userId, { email: latestEmail });
      await updateDoc(userRef, {
        ...encFields,
        updatedAt: serverTimestamp(),
      });

      // Update local state
      setCurrentUser((prev) => (prev ? { ...prev, email: latestEmail } : null));
      logger.info('app','✅ Email updated to:', latestEmail);
    } catch (err: unknown) {
      logger.error('app','❌ Failed to update email:', err);
      throw err;
    }
  }, [currentUser]);

  // ─── Disappearing Messages ────────────────────────────────────────────────
  // chatId → ttl in seconds (0 = disabled)
  const [disappearingTimers, setDisappearingTimers] = useState<Record<string, number>>({});

  /** Enable or disable disappearing messages for a specific chat */
  const setDisappearingTimer = useCallback((chatId: string, ttlSeconds: number) => {
    setDisappearingTimers(prev => {
      const next = { ...prev };
      if (ttlSeconds <= 0) {
        delete next[chatId];
      } else {
        next[chatId] = ttlSeconds;
      }
      return next;
    });

    // Persist to Firestore
    if (currentUser) {
      const chatRef = doc(db, 'users', currentUser.userId, 'chatSettings', chatId);
      setDoc(chatRef, {
        disappearingTtl: ttlSeconds,
        updatedAt: serverTimestamp(),
      }, { merge: true }).catch(() => {});
    }

    logger.info('app',`⏱️ Disappearing messages ${ttlSeconds > 0 ? `enabled (${ttlSeconds}s)` : 'disabled'} for chat ${chatId}`);
  }, [currentUser]);

  /** Get remaining seconds for the last message in a chat, or 0 if disabled */
  const getDisappearingRemaining = useCallback((chatId: string): number => {
    const ttl = disappearingTimers[chatId];
    if (!ttl || ttl <= 0) return 0;
    const chatMsgs = messages[chatId];
    if (!chatMsgs || chatMsgs.length === 0) return 0;
    const lastMsg = chatMsgs[chatMsgs.length - 1];
    if (!lastMsg.expiresAt) return 0;
    const remaining = Math.round((lastMsg.expiresAt - Date.now()) / 1000);
    return remaining > 0 ? remaining : 0;
  }, [disappearingTimers, messages]);

  /** Check if disappearing messages are active for a chat */
  const isDisappearingActive = useCallback((chatId: string): boolean => {
    return (disappearingTimers[chatId] || 0) > 0;
  }, [disappearingTimers]);

  // Cleanup timer: runs every 10s and removes expired messages from local state + persists to local store
  useEffect(() => {
    if (!currentUser) return;

    const cleanupInterval = setInterval(async () => {
      const now = Date.now();
      const expiredByChat: Record<string, string[]> = {};

      setMessages(prev => {
        const next: typeof prev = {};
        for (const [chatId, msgs] of Object.entries(prev)) {
          const expired = msgs.filter(m => m.expiresAt && m.expiresAt <= now);
          if (expired.length > 0) {
            expiredByChat[chatId] = expired.map(m => m.id);
          }
          const filtered = msgs.filter(m => !m.expiresAt || m.expiresAt > now);
          next[chatId] = filtered;
        }
        return next;
      });

      // Persist deletions to local store
      for (const [chatId, expiredIds] of Object.entries(expiredByChat)) {
        try {
          const { loadMessages, saveMessages } = await import('../../utils/sqliteMessageStore');
          const stored = await loadMessages(currentUser.userId, chatId);
          const remaining = stored.filter(m => !expiredIds.includes(m.id));
          if (remaining.length !== stored.length) {
            await saveMessages(currentUser.userId, chatId, remaining);
            logger.info('app',`🧹 Removed ${expiredIds.length} expired message(s) from local store for chat ${chatId}`);
          }
        } catch (err) {
          logger.warn('app','⚠️ Failed to persist expired message cleanup:', err);
        }
      }
    }, 10000);

    return () => clearInterval(cleanupInterval);
  }, [currentUser]);

  // Load per-chat disappearing message settings on mount
  useEffect(() => {
    if (!currentUser || !isOnboarded) return;

    const loadSettings = async () => {
      try {
        const q2 = query(collection(db, 'users', currentUser.userId, 'chatSettings'));
        const snap = await getDocs(q2);
        const timers: Record<string, number> = {};
        snap.forEach(d => {
          const data = d.data();
          if (data.disappearingTtl > 0) {
            timers[d.id] = data.disappearingTtl;
          }
        });
        if (Object.keys(timers).length > 0) {
          setDisappearingTimers(prev => ({ ...prev, ...timers }));
          logger.info('app',`⏱️ Loaded disappearing message settings for ${Object.keys(timers).length} chats`);
        }
      } catch (err) {
        logger.warn('app','⚠️ Could not load disappearing message settings:', err);
      }
    };
    loadSettings();
  }, [currentUser, isOnboarded]);

  // ─── Helper: Convert raw contact to UI Contact ────────────────────────────

  const normalizeContact = useCallback((rawContact: RawContact, index: number): Contact => {
    const name = rawContact.displayName || rawContact.name || rawContact.username || `User ${index}`;
    const contactHandle = rawContact.handle || rawContact.id || rawContact.username || `user${index}`;
    const userId = contactHandle;
    
    return {
      id: contactHandle,
      userId,
      name,
      avatar: rawContact.avatar || rawContact.photoURL || null,
      avatarColor: getAvatarColor(userId),
      initials: getInitials(name),
      isOnline: rawContact.isOnline ?? rawContact.online ?? false,
      lastSeen: (() => {
        const ls = rawContact.lastSeen;
        if (!ls) return 'offline';
        if (typeof ls === 'string') {
          const d = new Date(ls);
          return isNaN(d.getTime()) ? ls : `last seen ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        }
        if (ls instanceof Date) return `last seen ${ls.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        if (typeof ls === 'object' && 'toDate' in ls && typeof (ls as { toDate?: unknown }).toDate === 'function') return `last seen ${(ls as { toDate: () => Date }).toDate().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        if (typeof ls === 'object' && 'seconds' in ls && typeof (ls as { seconds?: unknown }).seconds === 'number') return `last seen ${new Date((ls as { seconds: number }).seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        try { const d = new Date(ls as string | number); return isNaN(d.getTime()) ? 'offline' : `last seen ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`; } catch { return 'offline'; }
      })(),
      about: rawContact.about || '',
    };
  }, []);

  // ─── Initialize Real-time Listeners ───────────────────────────────────────
  // This is the main initialization that runs after isOnboarded becomes true.
  // It sets up push notifications, Android settings, and all Firebase listeners.
  // On success, it marks onboarding as complete for crash recovery.
  useEffect(() => {
    if (!currentUser || !isOnboarded) {
      return;
    }

    const uid = currentUser.userId;
    logger.info('app','🔗 Establishing real-time Firebase listeners for', uid);

    // Small delay to let any in-flight permission dialogs settle
    // before starting async initialization
    const INIT_DELAY_MS = 500;

    const initializeAll = async () => {
      await new Promise(resolve => setTimeout(resolve, INIT_DELAY_MS));

      // 0. Initialize Push Notifications & Action Groups
      try {
        const { initializePushNotifications, setupNotificationActions, setNotificationsEnabled } = await import('../../utils/fcm');
        await setupNotificationActions();
        await initializePushNotifications(uid, null);
        setNotificationsEnabled(settings.notifications);
        // Wire up foreground notification callback to trigger message delivery
        setOnMessageCallback((type: string, fromName: string) => {
          logger.info('app',`📬 Foreground notification: ${fromName} sent ${type}`);
          // Flush any queued offline messages on notification wake
          flushMessageQueue(uid).catch(() => {});
        });
        logger.info('app','✅ Push notifications initialized');
      } catch (err) {
        logger.warn('app','⚠️ Notification init failed (non-fatal):', err);
      }

      // 0.0.0 Server Auth — obtain JWT for Socket.IO connection
      try {
        const token = await ensureServerAuth();
        if (token) {
          setServerToken(token);
          logger.info('app','✅ Server JWT obtained — Socket.IO connection will initialize');
          // Initialize socket message service with current user
          socketMessageService.init(uid);
        } else {
          logger.warn('app','⚠️ Server auth failed — Socket.IO messaging unavailable');
        }
      } catch (err) {
        logger.warn('app','⚠️ Server auth init failed (non-fatal):', err);
      }

      // 0.0.1 Web push fallback: on web, fcm.js exits early — use Firebase Messaging SDK
      if (!((window as unknown as Record<string, unknown>).Capacitor as { isNativePlatform?: () => boolean })?.isNativePlatform?.()) {
        try {
          const { initializePushNotifications: initWebPush, getFCMToken } = await import('../../utils/firebase');
          await initWebPush((payload) => {
            logger.info('app','📬 Web foreground message:', payload);
            // Flush queued messages when foreground notification arrives
            flushMessageQueue(uid).catch(() => {});
          });
          const token = await getFCMToken();
          if (token) {
            logger.info('app','✅ Web FCM token obtained');
          }
        } catch (err) {
          logger.warn('app','⚠️ Web push init failed (non-fatal):', err);
        }
      }

      // 0.1 Initialize notification channels (Android 8+)
      try {
        await initializeNotificationChannels();
        logger.info('app','✅ Android notification channels initialized');
      } catch (err) {
        logger.warn('app','⚠️ Notification channels init failed (non-fatal):', err);
      }

      // 0.2 Initialize settings persistence (load from native storage + Firebase)
      try {
        const loadedSettings = await initSettingsPersistence(uid);
        setSettings(prev => ({ ...prev, ...loadedSettings }));
        logger.info('app','✅ Settings loaded from native storage and Firebase');
      } catch (err) {
        logger.warn('app','⚠️ Settings persistence init failed (non-fatal):', err);
      }

      // 0.3 Load privacy settings
      try {
        await getPrivacySettings(uid);
        logger.info('app','✅ Privacy settings loaded');
      } catch (err) {
        logger.warn('app','⚠️ Privacy settings load failed (non-fatal):', err);
      }

      // 0.4 Load account security settings
      try {
        await getAccountSecuritySettings(uid);
        logger.info('app','✅ Account security settings loaded');
      } catch (err) {
        logger.warn('app','⚠️ Security settings load failed (non-fatal):', err);
      }

      // 0.5 Create device session and listen for linked devices
      try {
        const pushToken = localStorage.getItem('fcm_token');
        await createDeviceSession(uid, 'mobile', pushToken || undefined);
        logger.info('app','✅ Device session created for linked devices');
      } catch (err) {
        logger.warn('app','⚠️ Device session creation failed (non-fatal):', err);
      }

      // 0.6 Listen to device sessions for real-time updates
      try {
        deviceSessionUnsubscribeRef.current = listenToDeviceSessions(uid, (sessions) => {
          logger.info('app','📱 Active devices: ' + sessions.length);
        });
      } catch (err) {
        logger.warn('app','⚠️ Device session listener failed (non-fatal):', err);
      }

      // 0.7 Mark onboarding as complete ONLY after all initialization succeeded
      // This is the crash-recovery flag that prevents re-requesting permissions
      try {
        await permissionManager.markOnboardingComplete();
        logger.info('app','✅ Onboarding marked complete');
      } catch (err) {
        logger.warn('app','⚠️ Failed to mark onboarding complete:', err);
      }

      // 0.8 Run data retention cleanup (non-blocking, fire-and-forget)
      try {
        const { dataRetention } = await import('../../utils/services/dataRetention');
        dataRetention.runAllCleanup(uid).catch(err => {
          logger.warn('app','⚠️ Data retention cleanup failed (non-fatal):', err);
        });
      } catch (err) {
        logger.warn('app','⚠️ Data retention module load failed (non-fatal):', err);
      }
    };

    // Run initialization in background (don't block listener setup)
    initializeAll().catch(err => {
      logger.error('app','❌ Unexpected error during initialization:', err);
    });

    // Service Worker message listener — navigate to conversation when notification is clicked
    const swMessageHandler = (event: MessageEvent) => {
      if (event.data?.type === 'OPEN_CONVERSATION' && event.data?.conversationId) {
        logger.info('app','📬 SW: Navigate to conversation', event.data.conversationId);
        setActiveChatId(event.data.conversationId);
      }
    };
    navigator.serviceWorker?.addEventListener('message', swMessageHandler);

    // 1. Listen to Friends List — friendships doc is keyed by custom handle
    friendsUnsubscribeRef.current = presenceService.listenToFriends(uid, (rawFriends) => {
      const normalized = rawFriends.map((f, i) => normalizeContact(f, i));
      setContacts(normalized);
      if (!chatsLoaded) setChatsLoaded(true);

      // Set up Firestore message listeners for all contacts (idempotent via chatMessageListenersRef).
      // Must run outside setChats updater to avoid side effects in state updaters.
      for (const contact of normalized) {
        const chatId = messageService.getConversationId(uid, contact.userId);
        ensureChatListener(chatId, contact.userId);
      }

      // Ensure chat entries exist for all contacts (needed on new device where chats are empty)
      setChats(prev => {
        const existingIds = new Set(prev.map(c => c.id));
        const newChats: Chat[] = [];
        for (const contact of normalized) {
          const chatId = messageService.getConversationId(uid, contact.userId);
          if (!existingIds.has(chatId)) {
            newChats.push({
              id: chatId,
              contactId: contact.userId,
              lastMessage: '',
              lastMessageTime: '',
              lastMessageSender: '',
              unreadCount: 0,
            });
          }
        }
        return newChats.length > 0 ? [...newChats, ...prev] : prev;
      });
    });

    // 2. Listen to Friends Presence — friendships doc is keyed by custom handle
    presenceUnsubscribeRef.current = presenceService.listenToFriendsPresence(uid, (friendsStatus) => {
      setContacts(prev => prev.map(contact => {
        const status = friendsStatus[contact.id];
        if (status) {
          return {
            ...contact,
            isOnline: status.online,
            lastSeen: status.online ? 'online' : `last seen ${(() => {
              const ls = status.lastSeen;
              if (!ls) return 'offline';
              const fmt = { hour: '2-digit', minute: '2-digit' } as const;
              if (typeof ls === 'object' && ls !== null && 'toDate' in ls && typeof (ls as { toDate?: unknown }).toDate === 'function') return (ls as { toDate: () => Date }).toDate().toLocaleTimeString([], fmt);
              if (typeof ls === 'number') return new Date(ls).toLocaleTimeString([], fmt);
              if (typeof ls === 'object' && 'toDate' in ls && typeof (ls as { toDate?: unknown }).toDate === 'function') return (ls as { toDate: () => Date }).toDate().toLocaleTimeString([], fmt);
              if (typeof ls === 'object' && 'seconds' in ls && typeof (ls as { seconds?: unknown }).seconds === 'number') return new Date((ls as { seconds: number }).seconds * 1000).toLocaleTimeString([], fmt);
              try { const d = new Date(ls as string | number); return isNaN(d.getTime()) ? 'offline' : d.toLocaleTimeString([], fmt); } catch { return 'offline'; }
            })()}`,
          };
        }
        return contact;
      }));
    });

    // 3. Listen to Friend Requests (Incoming + Outgoing)
    const incomingRequestsRef = { current: [] as Record<string, unknown>[] };
    const outgoingRequestsRef = { current: [] as Record<string, unknown>[] };

    const mergeRequests = () => {
      const incoming = incomingRequestsRef.current.map((req: Record<string, unknown>): ChatRequest => ({
        id: req.id as string,
        contactId: req.fromUid as string,
        direction: 'incoming' as const,
        status: 'pending' as const,
        timestamp: normalizeFirestoreTimestamp(req.createdAt),
        previewMessage: `Friend request from ${(req.fromUsername || req.fromUid) as string}`,
      }));
      const outgoing = outgoingRequestsRef.current.map((req: Record<string, unknown>): ChatRequest => ({
        id: req.id as string,
        contactId: req.toUid as string,
        direction: 'outgoing' as const,
        status: 'pending' as const,
        timestamp: normalizeFirestoreTimestamp(req.createdAt),
        previewMessage: `Friend request to ${(req.toUsername || req.toUid) as string}`,
      }));
      setChatRequests([...incoming, ...outgoing]);
    };

    requestsUnsubscribeRef.current = friendRequestService.listenToPendingRequests(uid, (rawRequests) => {
      incomingRequestsRef.current = rawRequests;
      mergeRequests();
    });

    outgoingRequestsUnsubscribeRef.current = friendRequestService.listenToOutgoingRequests(uid, (rawRequests) => {
      outgoingRequestsRef.current = rawRequests;
      mergeRequests();
    });

    // 4. Listen to Incoming Messages (RTDB transient pipe - messages deleted after receipt)
    logger.info('app',`👂 Setting up RTDB delivery listener for user: ${uid}`);
    conversationsUnsubscribeRef.current = messageService.listenToIncomingMessages(uid, async (msg) => {
      logger.info('app','📬 New incoming message via Pipe:', msg.id, 'from:', msg.fromUid, 'conv:', msg.conversationId);
      const chatId = (msg.conversationId || msg.fromUid) as string;

      let decryptedContent = (msg.content || '') as string;
      if (msg.isEncrypted && msg.content) {
        try {
          const decrypted = await decryptMessageV2(msg.content as string, msg.fromUid as string, uid);
          decryptedContent = decrypted.content || '';
        } catch {
          logger.warn('app','⚠️ Failed to decrypt incoming pipe message:', msg.id);
          decryptedContent = '[Message could not be decrypted]';
        }
      }

      const incomingMsg = mapFirestoreMessage({ ...msg, content: decryptedContent } as Record<string, unknown>, chatId);

      setMessages((prev) => {
        const existing = prev[chatId] || [];
        // Deduplicate — RTDB pipe may arrive before or after the Firestore listener
        if (existing.some((m: Message) => m.id === incomingMsg.id)) return prev;
        return {
          ...prev,
          [chatId]: [...existing, incomingMsg],
        };
      });

      // Persist incoming message to local SQLite so it survives refresh
      try {
        await appendLocalMessage(uid, {
          id: (msg.id as string) || incomingMsg.id,
          chatId,
          senderId: msg.fromUid as string,
          content: decryptedContent,
          type: (msg.messageType || 'text') as Message['type'],
          timestamp: incomingMsg.timestamp,
          status: 'delivered' as Message['status'],
          mediaPath: msg.mediaUrl as string | undefined,
          replyToId: msg.replyToId as string | undefined,
          replyToContent: msg.replyToContent as string | undefined,
          replyToSender: msg.replyToSender as string | undefined,
        });
      } catch (persistErr) {
        logger.warn('app','⚠️ Failed to persist incoming pipe message to SQLite:', persistErr);
      }

      // Send delivery receipt back to sender (📨 double tick)
      try {
        await messageService.markMessageDelivered(chatId, msg.id as string, msg.fromUid as string);
      } catch (err) {
        logger.warn('app','⚠️ Failed to send delivery receipt:', err);
      }

      // Update chat preview (sort by most recent first)
      setChats((prev) => {
        const existing = prev.find(c => c.id === chatId);
        const updated = existing
          ? prev.map(c => c.id === chatId ? {
              ...c,
              lastMessage: incomingMsg.content,
              lastMessageTime: incomingMsg.timestamp,
              lastMessageSender: incomingMsg.senderId,
              unreadCount: (activeChatIdRef.current === chatId) ? 0 : (c.unreadCount + 1)
            } : c)
          : [{
              id: chatId,
              contactId: msg.fromUid as string,
              lastMessage: incomingMsg.content,
              lastMessageTime: incomingMsg.timestamp,
              lastMessageSender: incomingMsg.senderId,
              unreadCount: 1
            } as Chat, ...prev];
        return sortChatsByTime(updated);
      });

      // If user is actively viewing this chat, immediately send read receipts (blue tick)
      // This bypasses the markAsRead guard which skips when unreadCount is already 0
      if (activeChatIdRef.current === chatId && currentUser) {
        try {
          await messageService.markAllMessagesAsRead(chatId, currentUser.userId, msg.fromUid as string);
          const { markChatMessagesRead } = await import('../../utils/sqliteMessageStore');
          await markChatMessagesRead(currentUser.userId, chatId);
        } catch (err) {
          logger.warn('app','⚠️ Failed to send immediate read receipts:', err);
        }
      }
    });

    // 5. Listen to Typing Indicators (global — convert string[] to Record<string, boolean>)
    typingUnsubscribeRef.current = typingService.listenToTyping(uid, 'all', (typingUsers) => {
      const typingRecord: Record<string, boolean> = {};
      typingUsers.forEach(u => { typingRecord[u] = true; });
      setTypingContacts(typingRecord);
    });

    // 6. Listen to Receipts (delivered double tick, read double blue tick)
    const STATUS_PRIORITY: Record<string, number> = { sent: 0, delivered: 1, read: 2 };
    const unsubscribeReceipts = messageService.listenToReceipts(uid, async (receipt) => {
      logger.info('app',`📨 Received receipt: ${receipt.type} for ${receipt.messageId}`);

      const newStatus = receipt.type === 'delivered' ? 'delivered' : 'read';

      // Update in-memory state (only upgrade, never downgrade)
      setMessages((prev) => {
        const chatMessages = prev[receipt.conversationId];
        if (!chatMessages) return prev;

        return {
          ...prev,
          [receipt.conversationId]: chatMessages.map((msg) =>
            msg.id === receipt.messageId
              ? { ...msg, status: (STATUS_PRIORITY[newStatus] ?? 0) > (STATUS_PRIORITY[msg.status] ?? 0) ? newStatus : msg.status }
              : msg
          ),
        };
      });

      // Also persist to local .bin file (so status survives app restart)
      try {
        const { updateMessageStatus } = await import('../../utils/sqliteMessageStore');
        await updateMessageStatus(uid, receipt.conversationId, receipt.messageId, newStatus);
        logger.info('app',`💾 Receipt status saved to local .bin: ${receipt.messageId} → ${newStatus}`);
      } catch (err) {
        logger.warn('app','⚠️ Failed to persist receipt to local .bin:', err);
      }

      // Persist to Firestore so status survives sender refresh
      // Use setDoc with merge because the message may only exist in the RTDB pipe
      // (not in Firestore) — updateDoc would fail on a nonexistent document.
      try {
        const { doc, setDoc } = await import('firebase/firestore');
        const { db } = await import('../../utils/firebase');
        const msgRef = doc(db, 'conversations', receipt.conversationId, 'messages', receipt.messageId);
        await setDoc(msgRef, {
          status: newStatus,
          [newStatus === 'read' ? 'readAt' : 'deliveredAt']: Date.now(),
        }, { merge: true });
      } catch {
        // Non-critical — local state and SQLite already updated
      }
    });

    // 7. Listen to Deletions (cross-device message deletion sync)
    const unsubscribeDeletions = messageService.listenToDeletions(uid, async (payload) => {
      logger.info('app',`🗑️ Received deletion for message: ${payload.messageId}`);

      setMessages(prev => {
        const chatMessages = prev[payload.conversationId];
        if (!chatMessages) return prev;
        return {
          ...prev,
          [payload.conversationId]: chatMessages.map(m =>
            m.id === payload.messageId
              ? { ...m, content: '[Deleted]', type: 'system' as const }
              : m
          ),
        };
      });

      try {
        const { deleteMessageById } = await import('../../utils/sqliteMessageStore');
        await deleteMessageById(uid, payload.conversationId, payload.messageId);
      } catch (err) {
        logger.warn('app','⚠️ Failed to sync deletion to local store:', err);
      }
    });

    // 7. Listen to user's groups
    const unsubscribeGroups = groupService.listenToUserGroups(uid, (userGroups) => {
      setGroups(userGroups as unknown as GroupData[]);
      // Sync groups into contacts list so they appear in chat list
      const groupContacts: Contact[] = (userGroups as unknown as GroupData[]).map((g) => ({
        id: g.groupId,
        userId: g.groupId,
        name: g.name,
        avatar: g.avatar || null,
        avatarColor: getAvatarColor(g.groupId),
        initials: getInitials(g.name),
        isOnline: false,
        lastSeen: '',
        about: g.description || '',
        isGroup: true,
        members: g.members || [],
      }));
      // Merge group contacts with friend contacts (avoid duplicates)
      setContacts(prev => {
        const friendContacts = prev.filter(c => !c.isGroup);
        const existingGroupIds = new Set(prev.filter(c => c.isGroup).map(c => c.id));
        const newGroups = groupContacts.filter(gc => !existingGroupIds.has(gc.id));
        // Update existing group contacts with fresh data
        const updatedGroups = prev.filter(c => c.isGroup).map(c => {
          const fresh = groupContacts.find(gc => gc.id === c.id);
          return fresh || c;
        });
        return [...friendContacts, ...updatedGroups, ...newGroups];
      });
      // Create chat entries for groups that don't have one yet
      setChats(prev => {
        const existingGroupChatIds = new Set(prev.filter(c => {
          const contact = contactsRef.current.find(ct => ct.id === c.contactId);
          return contact?.isGroup;
        }).map(c => c.id));
        const newChatEntries: Chat[] = (userGroups as unknown as GroupData[])
          .filter((g) => !existingGroupChatIds.has(g.groupId))
          .map((g) => ({
            id: g.groupId,
            contactId: g.groupId,
            lastMessage: g.lastMessage || '',
            lastMessageTime: g.lastMessageTime ? normalizeFirestoreTimestamp(g.lastMessageTime) : '',
            lastMessageSender: g.lastMessageSender || '',
            unreadCount: 0,
          }));
        return [...prev, ...newChatEntries];
      });
    });

    // 8. Listen to my own statuses
    statusUnsubscribeRef.current = statusService.listenToUserStatuses(uid, (rawStatuses) => {
      const mapped: Status[] = rawStatuses.map((s: Record<string, unknown>) => ({
        id: (s.statusId || s.id) as string,
        contactId: uid,
        content: (s.content || '') as string,
        type: (s.type || 'text') as Status['type'],
        backgroundColor: (s.backgroundColor || '#4D91FB') as string,
        timestamp: normalizeFirestoreTimestamp(s.createdAt),
        viewed: true, // my own statuses are always "viewed"
      }));
      setMyStatuses(mapped);
    });

    // 9. Listen to call history
    callHistoryUnsubscribeRef.current = callService.listenToCallHistory(uid, (records) => {
      logger.info('app',`📞 [AppContext] Call history update: ${records.length} records`);
      const mapped: CallRecord[] = records.map((r) => ({
        id: r.id,
        contactId: r.contactId as string,
        type: (r.type || 'voice') as CallRecord['type'],
        direction: (r.direction || 'outgoing') as CallRecord['direction'],
        // duration is stored as seconds (number); format as "M:SS" — only show if > 0
        duration: typeof r.duration === 'number' && r.duration > 0 ? `${Math.floor(r.duration / 60)}:${(r.duration % 60).toString().padStart(2, '0')}` : undefined,
        timestamp: normalizeFirestoreTimestamp(r.timestamp),
      }));
      setCalls(mapped);
    });

    // 10. Listen for incoming calls (ringing)
    incomingCallUnsubscribeRef.current = callService.listenToIncomingCalls(uid, (call) => {
      if (!call) {
        setActiveIncomingCall(null);
        return;
      }
      const incoming: CallRecord = {
        id: call.callId || call.id,
        contactId: call.callerId,
        type: call.callType || 'voice',
        direction: 'incoming',
        duration: undefined,
        timestamp: new Date().toISOString(),
      };
      setActiveIncomingCall(incoming);
    });

    // 11. Listen to each friend's statuses — setup moved to a separate
    //    useContext + useEffect block below so it reacts to contacts changes.

    // Fallback: mark loaded after 3s even if no friends listener fires
    chatsLoadedTimeout.current = setTimeout(() => {
      if (!chatsLoaded) setChatsLoaded(true);
    }, 3000);

    // Cleanup all listeners on unmount or user change
    // 9. Visibility-based presence: foreground=online, background 5s=last seen, killed=immediate last seen
    let backgroundTimer: ReturnType<typeof setTimeout> | null = null;
    const handleVisibilityChange = () => {
      if (document.hidden) {
        // App went to background — after 5 seconds, mark offline with local timestamp
        backgroundTimer = setTimeout(() => {
          presenceService.setUserOffline(uid);
          logger.info('app','😴 App backgrounded >5s — marked offline');
        }, 5000);
      } else {
        // App came to foreground — cancel any pending offline timer, mark online immediately
        if (backgroundTimer) {
          clearTimeout(backgroundTimer);
          backgroundTimer = null;
        }
        presenceService.setUserOnline(uid, currentUser?.name || uid);
        logger.info('app','👁️ App foreground — marked online');
      }
    };

    const handleBeforeUnload = () => {
      // App killed / tab closed — immediately mark offline with local timestamp
      presenceService.setUserOffline(uid);
      logger.info('app','🔌 beforeunload — marked offline immediately');
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      if (chatsLoadedTimeout.current) clearTimeout(chatsLoadedTimeout.current);
      if (backgroundTimer) clearTimeout(backgroundTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      navigator.serviceWorker?.removeEventListener('message', swMessageHandler);
      presenceUnsubscribeRef.current?.();
      typingUnsubscribeRef.current?.();
      friendsUnsubscribeRef.current?.();
      requestsUnsubscribeRef.current?.();
      outgoingRequestsUnsubscribeRef.current?.();
      conversationsUnsubscribeRef.current?.();
      statusUnsubscribeRef.current?.();
      Object.values(statusListenersRef.current).forEach(unsub => unsub());
      statusListenersRef.current = {};
      callHistoryUnsubscribeRef.current?.();
      incomingCallUnsubscribeRef.current?.();
      unsubscribeReceipts?.();
      unsubscribeDeletions?.();
      unsubscribeGroups();
      deviceSessionUnsubscribeRef.current?.();
      Object.values(groupMessageListenersRef.current).forEach(unsub => unsub());
      groupMessageListenersRef.current = {};
      Object.values(chatMessageListenersRef.current).forEach(unsub => unsub());
      chatMessageListenersRef.current = {};
      // Mark offline on cleanup (logout, navigate away)
      presenceService.setUserOffline(uid);
      // Cleanup Socket.IO message service
      socketMessageService.destroy();
      clearServerToken();
    };
  // NOTE: `contacts` removed from deps — the friends listener INSIDE this effect
  // writes contacts, so including it caused an infinite re-init loop.
  }, [currentUser, isOnboarded, navigate, chatsLoaded, ensureChatListener, normalizeContact, settings.notifications, sortChatsByTime]);

  // ─── Android Back Button Handler ──────────────────────────────────────────
  // Register ONCE on mount — uses refs to read current state without re-registering.

  useEffect(() => {
    let handler: { remove: () => void } | undefined;
    CapacitorApp.addListener('backButton', () => {
      const path = window.location.hash.replace(/^#/, '') || window.location.pathname;

      // If on a sub-route (chat, group, call), navigate to /app explicitly
      if (path.startsWith('/app/chat/') || path.startsWith('/app/group/') ||
          path.startsWith('/call/video/') || path.startsWith('/call/voice/')) {
        navigate('/app');
        return;
      }

      // If on other sub-routes (privacy, terms, etc), go back in history
      if (path !== '/app' && path !== '/' && path !== '') {
        navigate(-1);
        return;
      }

      // If on /app but not on chats tab, go back to chats tab
      if (activeTabRef.current !== 'chats') {
        setActiveTab('chats');
        return;
      }

      // Already on chats tab with no sub-route — minimize the app
      CapacitorApp.minimizeApp();
    }).then((handle) => { handler = handle; });

    return () => { handler?.remove?.(); };
  }, [navigate]);

  // ─── Friend Status Listeners (reacts to contacts changes) ─────────────────

  const MAX_STATUS_LISTENERS = 50;

  const setupFriendStatusListeners = useCallback((friendsList: string[]) => {
    if (!currentUser) return;
    const uid = currentUser.userId;
    // Unsubscribe from old listeners that are no longer friends
    Object.keys(statusListenersRef.current).forEach(friendUid => {
      if (!friendsList.includes(friendUid)) {
        statusListenersRef.current[friendUid]?.();
        delete statusListenersRef.current[friendUid];
      }
    });
    // Cap at MAX_STATUS_LISTENERS — sort by lastSeen descending (most recently active first)
    const capped = friendsList.length > MAX_STATUS_LISTENERS
      ? [...friendsList].sort((a, b) => {
          const ca = contacts.find(c => c.id === a);
          const cb = contacts.find(c => c.id === b);
          const ta = ca?.lastSeen ? new Date(ca.lastSeen).getTime() : 0;
          const tb = cb?.lastSeen ? new Date(cb.lastSeen).getTime() : 0;
          return tb - ta;
        }).slice(0, MAX_STATUS_LISTENERS)
      : friendsList;
    // Remove listeners for friends now beyond the cap
    Object.keys(statusListenersRef.current).forEach(friendUid => {
      if (!capped.includes(friendUid)) {
        statusListenersRef.current[friendUid]?.();
        delete statusListenersRef.current[friendUid];
      }
    });
    // Add listeners for new friends
    capped.forEach(friendUid => {
      if (statusListenersRef.current[friendUid]) return; // already listening
      statusListenersRef.current[friendUid] = statusService.listenToUserStatuses(friendUid, (rawStatuses) => {
        const mapped: Status[] = rawStatuses.map((s) => ({
          id: (s.statusId as string) || (s.id as string),
          contactId: friendUid,
          content: (s.content as string) || '',
          type: ((s.type as string) || 'text') as 'text' | 'image',
          backgroundColor: (s.backgroundColor as string) || '#4D91FB',
          timestamp: normalizeFirestoreTimestamp(s.createdAt),
          viewed: Array.isArray(s.viewedBy) ? (s.viewedBy as string[]).includes(uid) : false,
        }));
        // Merge into the statuses state, replacing this friend's statuses
        setStatuses(prev => {
          const others = prev.filter(s => s.contactId !== friendUid);
          return [...others, ...mapped];
        });
      });
    });
  }, [currentUser, contacts]);

  // Whenever contacts list changes, (re-)attach status listeners for all friends
  useEffect(() => {
    if (!currentUser) return;
    const friendUids = contacts.map(c => c.id);
    setupFriendStatusListeners(friendUids);
  }, [contacts, currentUser, setupFriendStatusListeners]);

  // ─── Global Group Message Listeners (real-time chat list updates) ──────────
  // When any group receives a new message, update the chat list preview and
  // unread count so the user sees it without opening the group chat.
  useEffect(() => {
    if (!currentUser || groups.length === 0) return;

    // Unsubscribe from old listeners for groups no longer in the list
    const currentGroupIds = new Set(groups.map((g: GroupData) => g.groupId));
    Object.keys(groupMessageListenersRef.current).forEach(gid => {
      if (!currentGroupIds.has(gid)) {
        groupMessageListenersRef.current[gid]();
        delete groupMessageListenersRef.current[gid];
      }
    });

    // Attach listeners for new groups
    groups.forEach((g: GroupData) => {
      if (groupMessageListenersRef.current[g.groupId]) return; // already listening

      groupMessageListenersRef.current[g.groupId] = groupService.listenToGroupMessages(g.groupId, (rawMsgs) => {
        const msgs = rawMsgs as FirestoreGroupMessage[];
        if (msgs.length === 0) return;
        const lastMsg = msgs[msgs.length - 1];
        const senderId = (lastMsg.senderId || lastMsg.fromUid || '') as string;
        const isMyMessage = senderId === currentUser.userId;

        // Calculate new messages since last callback
        const prevCount = groupMessageCountRef.current[g.groupId] || 0;
        const newCount = msgs.length;
        const _newMsgsSinceLast = Math.max(0, newCount - prevCount);
        groupMessageCountRef.current[g.groupId] = newCount;

        // Count new messages from others (not from me)
        const newUnreadFromOthers = isMyMessage
          ? 0
          : msgs.slice(prevCount).filter((m) => ((m.senderId || m.fromUid) as string) !== currentUser.userId).length;

        // Update chat list preview (sort by most recent first)
        setChats(prev => {
          const existing = prev.find(c => c.id === g.groupId);
          if (existing) {
            return sortChatsByTime(prev.map(c => c.id === g.groupId ? {
              ...c,
              lastMessage: (lastMsg.content || '') as string,
              lastMessageTime: normalizeFirestoreTimestamp(lastMsg.timestamp),
              lastMessageSender: senderId,
              // Only increment unread if not viewing this chat AND there are new messages from others
              unreadCount: (activeChatIdRef.current === g.groupId)
                ? 0
                : (c.unreadCount || 0) + newUnreadFromOthers,
            } : c));
          }
          return prev;
        });

        // Always update messages state for this group (same pattern as ensureChatListener
        // for 1:1 chats — keeps messages fresh regardless of which chat is active).
        {
          const mappedMessages: Message[] = msgs.map((m) => ({
            id: m.id as string,
            chatId: g.groupId,
            senderId: (m.senderId || m.fromUid || '') as string,
            content: (m.content || '') as string,
            type: (m.messageType || 'text') as Message['type'],
            timestamp: normalizeFirestoreTimestamp(m.timestamp),
            status: 'sent' as const,
            imageUrl: m.mediaUrl || undefined,
            replyToId: m.replyToId || undefined,
            replyToContent: m.replyToContent || undefined,
            replyToSender: m.replyToSender || undefined,
          }));
          setMessages(prev => {
            const firestoreIds = new Set(mappedMessages.map(m => m.id));
            const optimistic = (prev[g.groupId] || []).filter(m => !firestoreIds.has(m.id));
            return { ...prev, [g.groupId]: [...optimistic, ...mappedMessages] };
          });
        }
      });
    });

    return () => {
      Object.values(groupMessageListenersRef.current).forEach(unsub => unsub());
      groupMessageListenersRef.current = {};
    };
  }, [currentUser, groups, sortChatsByTime]);

  // ─── Group Methods (must be before sendMessage) ──────────────────────────

  const sendGroupMessage = useCallback(
    async (groupId: string, content: string, type: Message['type'] = 'text', extra?: Partial<Message>) => {
      if (!currentUser) return;

      const msgId = `gmsg-${Date.now()}`;
      const ttl = disappearingTimers[groupId] || 0;
      const msg: Message = {
        id: msgId,
        chatId: groupId,
        senderId: currentUser.userId,
        content,
        type,
        timestamp: new Date().toISOString(),
        status: 'sent',
        ...extra,
        expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : undefined,
        keyVersion: await getKeyVersion(),
      };

      // Optimistic update
      setMessages(prev => ({
        ...prev,
        [groupId]: [...(prev[groupId] || []), msg],
      }));


      // Send to Firestore (encrypted + updates group preview)
      let firestoreMsgId: string | null = null;
      if (!navigator.onLine) {
        const result = await sendMessageWhenAvailable(currentUser.userId, groupId, content, {
          messageType: type as 'text' | 'image' | 'video' | 'audio' | 'document' | 'link',
          mediaUrl: extra?.imageUrl || null,
          replyToId: extra?.replyToId,
          replyToContent: extra?.replyToContent,
          replyToSender: extra?.replyToSender,
          expiresAt: msg.expiresAt,
          keyVersion: await getKeyVersion(),
          groupId,
        });
        if (result.status === 'queued') {
          import('sonner').then(({ toast }) => {
            toast.info('Group message will be sent when you\'re back online');
          });
        }
      } else {
        firestoreMsgId = await groupService.sendGroupMessage(groupId, currentUser.userId, content, {
          messageType: type,
          mediaUrl: extra?.imageUrl || null,
          replyToId: extra?.replyToId,
          replyToContent: extra?.replyToContent,
          replyToSender: extra?.replyToSender,
          expiresAt: msg.expiresAt,
        });
      }

      // Patch optimistic message ID to match Firestore's ID so the group listener
      // deduplicates correctly instead of showing a duplicate.
      if (firestoreMsgId && firestoreMsgId !== msgId) {
        setMessages(prev => ({
          ...prev,
          [groupId]: (prev[groupId] || []).map(m =>
            m.id === msgId ? { ...m, id: firestoreMsgId! } : m
          ),
        }));
      }

      // Push notifications to other group members via Render FCM relay
      const notifyUrl = import.meta.env.VITE_NOTIFY_URL;
      if (notifyUrl) {
        const senderName = currentUser.name || 'Someone';
        const notifyType = (type === 'image' || type === 'video' || type === 'audio' || type === 'document')
          ? type
          : 'text';
        const memberIds = (groups.find(g => g.groupId === groupId)?.members || [])
          .filter((m: string) => m !== currentUser.userId);
        for (const memberId of memberIds) {
          fetch(`${notifyUrl}/notify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ to: memberId, fromName: senderName, type: notifyType, conversationId: groupId }),
          }).catch(() => {});
        }
      }
    },
    [currentUser, disappearingTimers, groups]
  );

  // ─── Chat Methods ─────────────────────────────────────────────────────────

  const sendMessage = useCallback(
    async (chatId: string, content: string, type: Message['type'] = 'text', extra?: Partial<Message>, mediaFile?: File, options?: { msgId?: string; onUploadProgress?: (progress: { percentComplete: number; stage: string }) => void }) => {
      if (!currentUser) return;

      // Check if this is a group chat
      const isGroupChat = groups.some(g => g.groupId === chatId);

      if (isGroupChat) {
        // Route to group messaging
        await sendGroupMessage(chatId, content, type, extra);
        return;
      }

      // ─── 1-on-1 messaging via offline-aware sender ───
      const msgId = options?.msgId || `msg-${Date.now()}`;

      // Derive toUid FIRST — needed for media encryption key derivation
      const myId = currentUser.userId;
      let toUid: string;
      if (chatId.startsWith(myId + '_')) {
        toUid = chatId.slice(myId.length + 1);
      } else if (chatId.endsWith('_' + myId)) {
        toUid = chatId.slice(0, chatId.length - myId.length - 1);
      } else {
        const otherContact = contacts.find(c => chatId.includes(c.id) && c.id !== myId);
        toUid = otherContact?.id || chatId;
      }

      // 1. Show optimistic message IMMEDIATELY with local blob URL preview (WhatsApp-style)
      const sharedTimestamp = new Date().toISOString();
      const ttl = disappearingTimers[chatId] || 0;
      const localPreviewUrl = mediaFile ? URL.createObjectURL(mediaFile) : extra?.imageUrl;
      const msg: Message = {
        id: msgId,
        chatId,
        senderId: 'me',
        content,
        type,
        timestamp: sharedTimestamp,
        status: 'sent',
        ...extra,
        imageUrl: localPreviewUrl,
        expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : undefined,
        keyVersion: await getKeyVersion(),
      };

      setMessages((prev) => ({
        ...prev,
        [chatId]: [...(prev[chatId] || []), msg],
      }));

      setChats((prev) => prev.map(c =>
        c.id === chatId
          ? { ...c, lastMessage: content, lastMessageTime: msg.timestamp, lastMessageSender: currentUser.userId }
          : c
      ));

      // 2. Upload media in background, then patch the message with the real fileId
      let finalImageUrl = extra?.imageUrl;
      let finalTotalChunks = 0;
      if (mediaFile) {
        logger.info('app',`📦 Chunking and encrypting ${type} for local vault...`);
        try {
          const mediaRef = await uploadMediaWithProgress(
            mediaFile,
            (['image', 'video', 'audio', 'document'].includes(type) ? type : 'image') as 'image' | 'video' | 'audio' | 'document',
            currentUser.userId,
            toUid,
            options?.onUploadProgress ? (p) => options.onUploadProgress!({ percentComplete: p.percentComplete, stage: p.stage }) : undefined
          );
          finalImageUrl = mediaRef.fileId;
          finalTotalChunks = mediaRef.totalChunks || 0;

          // Patch the optimistic message with the real fileId and totalChunks
          setMessages((prev) => ({
            ...prev,
            [chatId]: (prev[chatId] || []).map(m =>
              m.id === msgId ? { ...m, imageUrl: finalImageUrl, totalChunks: finalTotalChunks } : m
            ),
          }));

          if (localPreviewUrl && localPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(localPreviewUrl);
        } catch (err) {
          logger.error('app','❌ Media chunking failed:', err);
          toast.error('Media upload failed');
        }
      }

      // 3. Send via Socket.IO (falls back to offline queue if disconnected)
      logger.info('app',`📤 sendMessage: from=${myId} to=${toUid} chatId=${chatId}`);
      try {
        await socketMessageService.sendMessage({
          to: toUid,
          content,
          messageType: type as string,
          mediaId: finalImageUrl || undefined,
          replyToId: extra?.replyToId,
          tempId: msgId,
          conversationId: chatId,
        });
        logger.info('app','📤 Message sent via Socket.IO');
        // Update status from 'sending' to 'sent'
        setMessages((prev) => ({
          ...prev,
          [chatId]: (prev[chatId] || []).map(m =>
            m.id === msgId ? { ...m, status: 'sent' as const } : m
          ),
        }));
      } catch (err) {
        logger.error('app','❌ Socket.IO send failed, queuing offline:', err);
        // Fall back to offline queue
        const result = await sendMessageWhenAvailable(currentUser.userId, toUid, content, {
          messageType: type as 'text' | 'image' | 'video' | 'audio' | 'document' | 'link',
          mediaUrl: finalImageUrl,
          messageId: msgId,
          replyToId: extra?.replyToId,
          replyToContent: extra?.replyToContent,
          replyToSender: extra?.replyToSender,
          expiresAt: msg.expiresAt,
          keyVersion: await getKeyVersion(),
          timestamp: sharedTimestamp,
          totalChunks: finalTotalChunks,
        });
        if (result.status === 'queued') {
          logger.info('app',`📴 Message queued for offline delivery (${result.messageId})`);
          toast.info('Message will be sent when you\'re back online');
        }
      }
    },
    [currentUser, groups, sendGroupMessage, contacts, disappearingTimers]
  );

  // ─── Start Chat ────────────────────────────────────────────────────────────

  const startChat = useCallback(
    async (contactId: string): Promise<string> => {
      if (!currentUser) throw new Error('Not authenticated');

      // If contactId is self, try to derive the other user from contacts list
      if (contactId === currentUser.userId && contacts.length > 0) {
        logger.warn('app','⚠️ startChat called with self — contacts:', contacts.map(c => c.id));
      }

      // Check if a chat already exists with this contact
      const existingChat = chats.find(c => c.contactId === contactId);
      if (existingChat) {
        logger.info('app',`ℹ️ Chat already exists: ${existingChat.id}`);
        return existingChat.id;
      }

      // Create the conversation in Firestore
      const conversationId = await conversationService.createConversation(currentUser.userId, contactId);

      // Add the chat to the local chat list immediately (optimistic)
      const newChat: Chat = {
        id: conversationId,
        contactId,
        lastMessage: '',
        lastMessageTime: '',
        lastMessageSender: '',
        unreadCount: 0,
      };
      setChats(prev => [newChat, ...prev]);
      logger.info('app',`✅ New chat started: ${conversationId} with ${contactId}`);
      return conversationId;
    },
    [currentUser, chats, contacts]
  );

  // ─── Group Methods ────────────────────────────────────────────────────────

  const createGroup = useCallback(
    async (name: string, description: string, memberIds: string[]): Promise<string> => {
      if (!currentUser) throw new Error('Not authenticated');
      const groupId = await groupService.createGroup(name, description, currentUser.userId, memberIds);
      return groupId;
    },
    [currentUser]
  );

  const addGroupMembers = useCallback(
    async (groupId: string, memberIds: string[], callerId?: string) => {
      await groupService.addMembers(groupId, memberIds, callerId);
    },
    []
  );

  const removeGroupMember = useCallback(
    async (groupId: string, memberId: string, callerId?: string) => {
      await groupService.removeMember(groupId, memberId, callerId);
    },
    []
  );

  const transferOwnership = useCallback(
    async (groupId: string, newOwnerId: string) => {
      if (!currentUser) return;
      await groupService.transferOwnership(groupId, newOwnerId, currentUser.userId);
    },
    [currentUser]
  );

  const leaveGroup = useCallback(
    async (groupId: string) => {
      if (!currentUser) return;
      await groupService.leaveGroup(groupId, currentUser.userId);
    },
    [currentUser]
  );

  const updateGroupInfo = useCallback(
    async (groupId: string, updates: { name?: string; description?: string; avatar?: string }, callerId?: string) => {
      await groupService.updateGroup(groupId, updates, callerId);
    },
    []
  );

  const markGroupRead = useCallback(
    async (groupId: string) => {
      if (!currentUser) return;
      // Guard: skip if already read
      const existing = chats.find(c => c.id === groupId);
      if (existing && existing.unreadCount === 0) return;
      await groupService.markGroupMessagesRead(groupId, currentUser.userId);
      try {
        const { markChatMessagesRead } = await import('../../utils/sqliteMessageStore');
        await markChatMessagesRead(currentUser.userId, groupId);
      } catch { /* ignore */ }
      setChats(prev => prev.map(c => c.id === groupId ? { ...c, unreadCount: 0 } : c));
    },
    [currentUser, chats]
  );

  const reactToMessage = useCallback(
    async (chatId: string, messageId: string, emoji: string) => {
      if (!currentUser) return;

      setMessages((prev) => {
        const chatMsgs = prev[chatId] || [];
        const msg = chatMsgs.find((m) => m.id === messageId);
        if (!msg) return prev;

        const currentReactions = msg.reactions || [];
        const existingIdx = currentReactions.findIndex((r) => r.emoji === emoji);

        let nextReactions;
        if (existingIdx > -1) {
          // Toggle off if it's the same emoji, or could increment count
          // For simplicity, let's just toggle for now
          nextReactions = currentReactions.filter((r) => r.emoji !== emoji);
        } else {
          nextReactions = [...currentReactions, { emoji, count: 1 }];
        }

        // Update local state
        const next = {
          ...prev,
          [chatId]: chatMsgs.map((m) =>
            m.id === messageId ? { ...m, reactions: nextReactions } : m
          ),
        };

        // Persist locally
        updateMessageReactions(currentUser.userId, chatId, messageId, nextReactions)
          .catch(err => logger.warn('app','⚠️ Failed to persist reaction locally:', err));

        // Sync with Firestore (optional but good for persistence)
        messageService.reactToMessage(chatId, messageId, nextReactions);

        // 5. (No WebSocket needed)

        return next;
      });
    },
    [currentUser]
  );

  const markAsRead = useCallback(async (chatId: string) => {
    if (!currentUser) return;

    const existingChat = chatsRef.current.find(c => c.id === chatId);
    const isGroupChat = groups.some(g => g.groupId === chatId);

    if (isGroupChat) {
      if (existingChat && existingChat.unreadCount === 0) return;
      await markGroupRead(chatId);
    } else {
      const contactId = existingChat?.contactId || chatId;
      if (!navigator.onLine) {
        queueReadReceipt(chatId, '', contactId, currentUser.userId, 'read');
      } else {
        await messageService.markAllMessagesAsRead(chatId, currentUser.userId, contactId);

        try {
          const { loadMessages, markChatMessagesRead } = await import('../../utils/sqliteMessageStore');
          await markChatMessagesRead(currentUser.userId, chatId);
          const localMsgs = await loadMessages(currentUser.userId, chatId);
          const unreadReceived = localMsgs.filter(
            (m: StoredMessage) => m.senderId !== currentUser.userId && m.status !== 'delivered' && m.status !== 'read'
          );
          for (const m of unreadReceived) {
            await messageService.markMessageDelivered(chatId, m.id, contactId);
          }
        } catch (err) {
          logger.warn('app','⚠️ Failed to send catch-up delivery receipts:', err);
        }
      }
      setChats((prev) => prev.map(c => c.id === chatId ? { ...c, unreadCount: 0 } : c));
    }
  }, [currentUser, groups, markGroupRead]);

  const clearAllChats = useCallback(async () => {
    if (!window.confirm('Are you sure you want to delete all messages? This cannot be undone.')) return;
    
    // 1. Clear local files
    const { clearAllMessages } = await import('../../utils/sqliteMessageStore');
    await clearAllMessages();
    
    // 2. Clear state
    setMessages({});
    setChats(prev => prev.map(c => ({ ...c, lastMessage: '', lastMessageTime: '', unreadCount: 0 })));
    
    logger.info('app','🧹 All chats cleared locally.');
  }, []);

  const clearChat = useCallback(async (chatId: string) => {
    if (!window.confirm('Clear all messages in this chat?')) return;
    
    const { deleteLocalChat } = await import('../../utils/sqliteMessageStore');
    await deleteLocalChat(chatId);
    
    setMessages(prev => ({ ...prev, [chatId]: [] }));
    setChats(prev => prev.map(c => c.id === chatId ? { ...c, lastMessage: '', lastMessageTime: '', unreadCount: 0 } : c));
    
    logger.info('app',`🧹 Chat ${chatId} cleared locally.`);
  }, []);

  const toggleMuteChat = useCallback((chatId: string) => {
    setMutedChats(prev => {
      const next = prev.includes(chatId)
        ? prev.filter(id => id !== chatId)
        : [...prev, chatId];
      localStorage.setItem('veill_muted_chats', JSON.stringify(next));
      return next;
    });
  }, []);

  const deleteMessage = useCallback(async (chatId: string, messageId: string) => {
    if (!currentUser) return;

    // 1. Optimistic update — replace content with [Deleted] so both sides see it
    setMessages(prev => {
      const chatMessages = prev[chatId] || [];
      const targetMsg = chatMessages.find(m => m.id === messageId);

      // 2. Cleanup server .veill file if this is a media message
      if (targetMsg?.imageUrl && targetMsg.totalChunks && targetMsg.totalChunks > 0) {
        import('../../utils/socketChunkRelay').then(({ deleteVeillFromServer }) => {
          deleteVeillFromServer(targetMsg.imageUrl!);
        }).catch(() => {});
      }

      return {
        ...prev,
        [chatId]: chatMessages.map(m =>
          m.id === messageId ? { ...m, content: '[Deleted]', type: 'system' as const } : m
        ),
      };
    });

    // 3. Persist to local store
    const { deleteMessageById } = await import('../../utils/sqliteMessageStore');
    await deleteMessageById(currentUser.userId, chatId, messageId);

    // 4. Notify the other user + tombstone in Firestore
    const chat = chats.find(c => c.id === chatId);
    if (chat) {
      const conversationId = messageService.getConversationId(currentUser.userId, chat.contactId);
      await messageService.deleteMessage(conversationId, messageId, currentUser.userId, chat.contactId);
    }
  }, [currentUser, chats]);

  const deleteMessageForMe = useCallback(async (chatId: string, messageId: string) => {
    if (!currentUser) return;

    setMessages(prev => {
      const chatMessages = prev[chatId] || [];
      return {
        ...prev,
        [chatId]: chatMessages.filter(m => m.id !== messageId),
      };
    });

    try {
      const { deleteMessageById } = await import('../../utils/sqliteMessageStore');
      await deleteMessageById(currentUser.userId, chatId, messageId);
    } catch (err) {
      logger.warn('app','⚠️ Failed to delete message from local store:', err);
    }
  }, [currentUser]);

  const forwardMessages = useCallback(async (messageIds: string[], targetChatId: string) => {
    if (!currentUser || messageIds.length === 0) return;

    const errors: string[] = [];
    for (const msgId of messageIds) {
      let foundMsg: Message | undefined;
      for (const chatMsgs of Object.values(messages)) {
        foundMsg = chatMsgs.find(m => m.id === msgId);
        if (foundMsg) break;
      }
      if (!foundMsg) continue;

      try {
        const prefix = foundMsg.content.startsWith('[Forwarded]') ? '' : '[Forwarded] ';
        const content = `${prefix}${foundMsg.content}`;

        await sendMessage(targetChatId, content, foundMsg.type, {
          imageUrl: foundMsg.imageUrl,
          linkUrl: foundMsg.linkUrl,
          linkTitle: foundMsg.linkTitle,
          linkDomain: foundMsg.linkDomain,
        });
      } catch (err: unknown) {
        logger.error('app',`❌ Failed to forward message ${msgId}:`, err instanceof Error ? err.message : err);
        errors.push(msgId);
      }
    }
    if (errors.length > 0) {
      logger.warn('app',`⚠️ ${errors.length}/${messageIds.length} messages failed to forward`);
    }
  }, [currentUser, messages, sendMessage]);

  // ─── Friend Request Methods ────────────────────────────────────────────────

  const sendChatRequest = useCallback(async (contactId: string) => {
    if (!currentUser) return;
    const result = await friendRequestService.sendFriendRequest(currentUser.userId, contactId);
    if (result?.requestId) {
      setChatRequests(prev => [...prev, {
        id: result.requestId,
        contactId,
        direction: 'outgoing' as const,
        status: 'pending' as const,
        timestamp: new Date().toLocaleString(),
        previewMessage: '',
      }]);
    }
  }, [currentUser]);

  const acceptRequest = useCallback(async (requestId: string): Promise<string> => {
    const request = chatRequests.find((r) => r.id === requestId);
    if (request && currentUser) {
      await friendRequestService.acceptFriendRequest(requestId, request.contactId, currentUser.userId);
      const chatId = await startChat(request.contactId);
      return chatId;
    }
    return '';
  }, [chatRequests, currentUser, startChat]);

  const declineRequest = useCallback(async (requestId: string) => {
    if (!currentUser) return;
    await friendRequestService.rejectFriendRequest(requestId, currentUser.userId);
  }, [currentUser]);

  // ─── Other Methods ────────────────────────────────────────────────────────

  const updateContact = useCallback((id: string, updates: Partial<Contact>) => {
    setContacts((prev) =>
      prev.map((c) => (c.id === id ? { ...c, ...updates } : c))
    );
  }, []);

  // ─── Theme & Appearance Management ───────────────────────────────────────
  useEffect(() => {
    const mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const applyTheme = async () => {
      const isDark = settings.theme === 'dark' || (settings.theme === 'system' && mq?.matches === true);
      
      // 1. DOM class
      if (isDark) {
        document.documentElement.classList.add('dark');
      } else {
        document.documentElement.classList.remove('dark');
      }

      // 2. Android Status Bar (Native Binding)
      try {
        const { StatusBar, Style } = await import('@capacitor/status-bar');
        await StatusBar.setStyle({ style: isDark ? Style.Dark : Style.Light });
        await StatusBar.setBackgroundColor({ color: isDark ? '#000000' : '#F0F2F5' });
      } catch {
        // Not on mobile or plugin failed
      }
    };

    applyTheme();
    if (settings.theme === 'system' && mq) {
      mq.addEventListener('change', applyTheme);
      return () => mq.removeEventListener('change', applyTheme);
    }
  }, [settings.theme]);

  const updateSettings = useCallback((updates: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...updates };
      try { 
        localStorage.setItem('quidec_settings', JSON.stringify(next));
      } catch { /* ignore */ }
      
      // Also save to native storage and sync to Firebase
      if (currentUser) {
        const persistenceReady = next as unknown as import('../../utils/settingsPersistence').AppSettings;
        saveSettingsToNative(persistenceReady).catch(err => logger.warn('app','⚠️ Failed to save to native storage:', err));
        syncSettingsToFirebase(currentUser.userId, persistenceReady).catch(err => logger.warn('app','⚠️ Failed to sync to Firebase:', err));
      }
      
      return next;
    });
  }, [currentUser]);

  // ─── Status Methods ──────────────────────────────────────────────────────

  const addStatus = useCallback(
    async (content: string, type: 'text' | 'image' = 'text', backgroundColor: string = '#4D91FB', mediaFile?: File) => {
      if (!currentUser) return;

      let mediaUrl: string | null = null;
      if (mediaFile && type === 'image') {
        try {
          const mediaRef = await uploadMediaWithProgress(mediaFile, 'image', currentUser.userId, currentUser.userId);
          mediaUrl = mediaRef.fileId;
        } catch (err) {
          logger.error('app','❌ Media upload for status failed:', err);
        }
      }

      if (!navigator.onLine) {
        const queuedStatus = { userId: currentUser.userId, content, type, backgroundColor, mediaUrl, createdAt: Date.now() };
        const existing = JSON.parse(localStorage.getItem('queued_statuses') || '[]');
        existing.push(queuedStatus);
        localStorage.setItem('queued_statuses', JSON.stringify(existing));
        import('sonner').then(({ toast }) => toast.info('Status will be posted when you\'re back online'));
        const newStatus: Status = {
          id: `status_${Date.now()}`, contactId: currentUser.userId, content, type, backgroundColor,
          timestamp: new Date().toISOString(), viewed: true,
        };
        setMyStatuses(prev => [newStatus, ...prev]);
        return;
      }

      await statusService.createStatus(currentUser.userId, content, type, backgroundColor, mediaUrl);

      const newStatus: Status = {
        id: `status_${Date.now()}`,
        contactId: currentUser.userId,
        content,
        type,
        backgroundColor,
        timestamp: new Date().toISOString(),
        viewed: true,
      };
      setMyStatuses(prev => [newStatus, ...prev]);
    },
    [currentUser],
  );

  const deleteMyStatus = useCallback(async (statusId: string) => {
    if (!currentUser) return;
    await statusService.deleteStatus(currentUser.userId, statusId);
    setMyStatuses(prev => prev.filter(s => s.id !== statusId));
    setStatuses(prev => prev.filter(s => !(s.contactId === currentUser.userId && s.id === statusId)));
  }, [currentUser]);

  const viewStatus = useCallback((contactId: string, statusId: string) => {
    if (!currentUser) return;
    // Mark as viewed in Firestore
    statusService.markStatusViewed(contactId, statusId, currentUser.userId);
    // Update local state
    setStatuses(prev =>
      prev.map(s => (s.id === statusId && s.contactId === contactId ? { ...s, viewed: true } : s))
    );
  }, [currentUser]);

  // ─── Call Methods ────────────────────────────────────────────────────────

  const clearIncomingCall = useCallback(() => {
    setActiveIncomingCall(null);
  }, []);

  const lastCallSaveRef = useRef<Record<string, number>>({});

  const saveCallRecord = useCallback(
    async (contactId: string, type: 'voice' | 'video', direction: 'incoming' | 'outgoing' | 'missed', duration?: number) => {
      if (!currentUser) return;

      // Dedup: ignore if same contact+type+direction saved within 10 seconds
      const dedupKey = `${contactId}:${type}:${direction}`;
      const now = Date.now();
      if (lastCallSaveRef.current[dedupKey] && now - lastCallSaveRef.current[dedupKey] < 10000) {
        return;
      }
      lastCallSaveRef.current[dedupKey] = now;

      const contact = contacts.find(c => c.id === contactId);
      await callService.saveCallRecord(currentUser.userId, {
        callId: `call_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
        contactId,
        contactName: contact?.name || 'Unknown',
        contactAvatar: contact?.avatar || undefined,
        type,
        direction,
        duration,
        timestamp: Date.now(),
      });
    },
    [currentUser, contacts],
  );

  const clearAllCalls = useCallback(async () => {
    if (!currentUser) return;
    if (!window.confirm('Clear all call history? This cannot be undone.')) return;
    await callService.clearCallHistory(currentUser.userId);
    setCalls([]);
  }, [currentUser]);

  // ─── Starred Messages ─────────────────────────────────────────────────────

  const refreshStarredMessages = useCallback(async () => {
    if (!currentUser) return;
    const starred = await getStarredMessages(currentUser.userId);
    setStarredMessages(starred);
  }, [currentUser]);

  const toggleStarMessage = useCallback(
    async (chatId: string, messageId: string) => {
      if (!currentUser) return;

      // Find current starred state from messages
      const chatMsgs = messages[chatId] || [];
      const msg = chatMsgs.find(m => m.id === messageId);
      if (!msg) return;

      const newStarred = !msg.isStarred;

      // Update in-memory state
      setMessages(prev => ({
        ...prev,
        [chatId]: (prev[chatId] || []).map(m =>
          m.id === messageId ? { ...m, isStarred: newStarred } : m
        ),
      }));

      // Persist to local store
      try {
        await updateMessageStar(currentUser.userId, chatId, messageId, newStarred);
      } catch (err) {
        logger.error('app','❌ Failed to persist star toggle:', err);
      }

      // Refresh starred messages list
      await refreshStarredMessages();
    },
    [currentUser, messages, refreshStarredMessages],
  );

  const editMessage = useCallback(
    async (chatId: string, messageId: string, newContent: string) => {
      if (!currentUser) return;

      setMessages(prev => ({
        ...prev,
        [chatId]: (prev[chatId] || []).map(m =>
          m.id === messageId ? { ...m, content: newContent, isEdited: true } : m
        ),
      }));

      try {
        await updateMessageContent(currentUser.userId, chatId, messageId, newContent, true);
        messageService.syncEditToFirestore(chatId, messageId, newContent);
      } catch (err) {
        logger.error('app','Failed to persist edited message:', err);
      }
    },
    [currentUser],
  );

  // Refresh starred messages on load and when messages change
  useEffect(() => {
    if (currentUser) {
      refreshStarredMessages();
    }
  }, [currentUser, refreshStarredMessages]);

  // ─── User Discovery (#6) ──────────────────────────────────────────────────

  const searchUsers = useCallback(async (query: string) => {
    if (!currentUser) return;
    const results = await userService.searchUsers(query, currentUser.userId);
    const normalized = results.map((u: RawContact, i: number) => normalizeContact(u, i));
    setDiscoverableContacts(normalized);
  }, [currentUser, normalizeContact]);

  const searchAllMessagesFn = useCallback(async (query: string): Promise<SearchResult[]> => {
    if (!currentUser) return [];
    const localResults = await searchLocalMessages(currentUser.userId, query);
    return localResults.map(r => {
      const contact = contacts.find(c => c.id === r.chatId);
      return { ...r, contactName: contact?.name };
    });
  }, [currentUser, contacts]);

  // NOTE: Session restore is handled entirely by Firebase's browserLocalPersistence.
  // The initializeAuth useEffect above (using authService.getCurrentUser()) is
  // sufficient — no manual credential storage is needed or safe.

  // ─── Resolve Avatar Hash ──────────────────────────────────────────────────
  useEffect(() => {
    let retryCount = 0;
    const maxRetries = 3;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const resolveAvatar = async () => {
      if (cancelled) return;
      if (currentUser?.avatar && currentUser.avatar.startsWith('image_')) {
        try {
          logger.info('app',`🔍 Resolving avatar hash: ${currentUser.avatar} (Attempt ${retryCount + 1})`);
          const url = await loadMediaWithCache(currentUser.avatar, 'image', currentUser.userId, currentUser.userId);
          if (!cancelled) {
            setCurrentUserAvatarUrl(url);
            logger.info('app','✅ Avatar resolved successfully');
          }
        } catch (err) {
          if (cancelled) return;
          logger.warn('app',`⚠️ Failed to resolve avatar hash (Attempt ${retryCount + 1}):`, err);
          
          if (retryCount < maxRetries) {
            retryCount++;
            retryTimer = setTimeout(resolveAvatar, 500 * retryCount);
          } else {
            logger.error('app','❌ Max retries reached for avatar resolution');
            setCurrentUserAvatarUrl(null);
          }
        }
      } else {
        setCurrentUserAvatarUrl(currentUser?.avatar || null);
      }
    };
    resolveAvatar();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [currentUser?.avatar, currentUser?.userId]);

  // ─── Real-time Typing (Per Active Chat, 1:1 or group) ────────────────────
  useEffect(() => {
    if (!currentUser || !activeChatId) {
      setTypingContacts({});
      return;
    }

    const activeChat = chatsRef.current.find(c => c.id === activeChatId);
    if (!activeChat) return;

    // Detect group chat: check if this contact has isGroup set
    const activeContact = contacts.find(c => c.id === activeChat.contactId);
    const isGroupChat = !!activeContact?.isGroup;

    let _unsubGroupTyping: (() => void) | undefined;
    const _cancelled = false;

    if (isGroupChat) {
      logger.info('app',`⌨️ Listening for group typing in ${activeChatId}`);
      const unsubscribeGroupTyping = typingService.listenToGroupTyping(
        activeChatId,
        currentUser.userId,
        (typingUsers: string[]) => {
          const isAnyoneTyping = typingUsers.filter(u => u !== currentUser.userId).length > 0;
          setTypingContacts(prev => ({
            ...prev,
            [activeChatId]: isAnyoneTyping,
          }));
        }
      );
      return () => unsubscribeGroupTyping();
    }

    // ── 1:1 typing ──
    const contact = activeChat.contactId;
    logger.info('app',`⌨️ Listening for typing in ${activeChatId}`);
    const unsubscribe = typingService.listenToTyping(currentUser.userId, contact, (typingData) => {
      setTypingContacts(prev => ({
        ...prev,
        [activeChatId]: typingData.includes(contact)
      }));
    });

    return () => unsubscribe();
  }, [currentUser, activeChatId, contacts]); // Removed `chats` — use chatsRef.current instead

  // Sync Mute status with FCM service
  useEffect(() => {
    const syncMute = async () => {
      try {
        const { setNotificationsEnabled } = await import('../../utils/fcm');
        setNotificationsEnabled(settings.notifications);
      } catch {
        // ignore
      }
    };
    syncMute();
  }, [settings.notifications]);

  const value: AppContextType = {
    isOnboarded,
    currentUser: currentUser ? { ...currentUser, avatar: currentUserAvatarUrl } : null,
    authUid,
    isAuthenticating,
    showSplash,
    needsVerification,
    completeOnboarding,
    updateCurrentUser,
    updateUserEmail,
    login,
    register,
    logout,
    isConnected,
    isOffline,
    isReconnecting,
    syncProgress,
    contacts,
    discoverableContacts,
    updateContact,
    chats,
    messages,
    calls,
    activeIncomingCall,
    clearIncomingCall,
    saveCallRecord,
    clearAllCalls,
    starredMessages,
    toggleStarMessage,
    editMessage,
    refreshStarredMessages,
    statuses,
    searchUsers,
    searchAllMessages: searchAllMessagesFn,
    disappearingTimers,
    setDisappearingTimer,
    getDisappearingRemaining,
    isDisappearingActive,
    chatRequests,
    sendChatRequest,
    acceptRequest,
    declineRequest,
    pendingIncomingCount: chatRequests.filter(r => r.direction === 'incoming' && r.status === 'pending').length,
    activeTab,
    setActiveTab,
    activeChatId,
    setActiveChatId,
    showRequests,
    setShowRequests,
    sendMessage,
    startChat,
    reactToMessage,
    markAsRead,
    clearAllChats,
    clearChat,
    mutedChats,
    toggleMuteChat,
    deleteMessage,
    deleteMessageForMe,
    forwardMessages,
    addMessagesToChat,
    typingContacts,
    searchQuery,
    setSearchQuery,
    chatFilter,
    setChatFilter,
    chatsLoaded,
    myStatuses,
    addStatus,
    deleteMyStatus,
    viewStatus,
    activeStatusViewer,
    setActiveStatusViewer,
    contactInfoOpen,
    setContactInfoOpen,
    replyTo,
    setReplyTo,
    settings,
    updateSettings,
    groups,
    createGroup,
    sendGroupMessage,
    addGroupMembers,
    removeGroupMember,
    leaveGroup,
    transferOwnership,
    updateGroupInfo,
    markGroupRead,
    refreshChats,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useApp(): AppContextType {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within AppProvider');
  }
  return context;
}


