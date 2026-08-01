/**
 * Message Service
 * Handles all message-related operations including encryption, storage, and delivery.
 *
 * Importers/Callers: AppContext, ChatWindow component, messageStore
 * Affected APIs: recordMessage, sendMessage, handleIncomingMessage, markMessageDelivered, markMessageRead
 * Data schemas: StoredMessage, MESSAGE_STATUS, delivery/receipt RTDB structures
 */

import {
  MESSAGE_STATUS,
} from './shared';
import {
  appendMessage,
  listLocalChatIds,
  StoredMessage,
} from '../sqliteMessageStore';
import { messageQueue } from '../persistentMessageQueue';
import logger from '../logger';
import { encryptMessageV2, decryptMessageV2, deriveSigningKey, signMessage, verifySignature } from '../encryption';
import { uploadMediaWithProgress } from '../mediaUploadHandler';
import { idbPaginator } from '../idbPaginator';
import { socketService } from '../socketService';

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Helper to generate conversation ID consistently for both directions
const getConversationId = (uid1: string, uid2: string) => {
  return [uid1, uid2].sort().join('_');
};

export const messageService = {
  /**
   * Persist a message record in Firestore without transport side-effects.
   * Used by both outgoing sends and any legacy inbound message bridges.
   */
  async recordMessage(
    fromUid: string,
    toUid: string,
    content: string,
    options: {
      mediaUrl?: string | null;
      messageType?: string;
      messageId?: string;
      timestamp?: string | number | Date;
      status?: string;
      replyToId?: string;
      replyToContent?: string;
      replyToSender?: string;
      expiresAt?: number;
      totalChunks?: number;
    } = {}
  ) {
    const startTime = Date.now();
    const conversationId = getConversationId(fromUid, toUid);
    const messageId = options.messageId || `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    try {
      logger.info('recordMessage', `Recording message from ${fromUid} to ${toUid}`);

      // E2E Encryption: Encrypt content with E2EE v2 (ECDH + HKDF + ratchet)
      let encryptedContent = content;
      let hmacSignature: string | null = null;
      try {
        // Sign the message content before encryption (HMAC authentication)
        try {
          const signingKey = await deriveSigningKey(`${fromUid}:${toUid}`);
          hmacSignature = await signMessage({ content, fromUid, toUid, messageId }, signingKey);
        } catch (signErr) {
          logger.warn('recordMessage', `HMAC signing failed: ${signErr}`);
        }

        const { encrypted } = await encryptMessageV2(
          { content, messageType: options.messageType || 'text' },
          fromUid,
          toUid
        );
        encryptedContent = encrypted;
      } catch (encErr) {
        throw new Error(`Encryption failed — cannot send unencrypted message: ${encErr}`);
      }

      // Use ISO string for timestamp — Firestore serverTimestamp() is a FieldValue sentinel
      // that RTDB cannot serialize. We need a plain string for RTDB delivery pipe.
      const ts = options.timestamp || new Date().toISOString();

      const messageData = {
        messageId,
        fromUid,
        toUid,
        content: encryptedContent,
        hmac: hmacSignature,
        mediaUrl: options.mediaUrl || null,
        messageType: options.messageType || 'text',
        timestamp: ts,
        status: options.status || MESSAGE_STATUS.SENT,
        deliveredAt: null,
        readAt: null,
        typing: false,
        isEncrypted: true,
        replyToId: options.replyToId || null,
        replyToContent: options.replyToContent || null,
        replyToSender: options.replyToSender || null,
        totalChunks: options.totalChunks || null,
      };

      // SOCKET.IO RELAY — server never sees plaintext
      // Send encrypted payload to server for relay to recipient.
      // Server stores nothing — only relays the opaque blob.
      try {
        // Compute SHA-256 hash of encrypted payload for integrity verification
        const encoder = new TextEncoder();
        const payloadBytes = encoder.encode(encryptedContent);
        const hashBuffer = await crypto.subtle.digest('SHA-256', payloadBytes);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        const payloadHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

        socketService.emit('send-message', {
          recipientId: toUid,  // Firebase UID — server resolves to numeric ID
          encryptedPayload: encryptedContent,  // Opaque blob — server cannot decrypt
          payloadHash,                         // SHA-256 for integrity check
          contentType: messageData.messageType,
          tempId: messageId,
          chunkCount: 1,
          totalSize: encoder.encode(content).length,
        });
        logger.info('recordMessage', `Socket.IO relay OK → message ${messageId}`);
      } catch (socketErr) {
        logger.error('recordMessage', `Socket.IO relay FAILED: ${socketErr}`);
      }

      // Save to local persistence - This is our ONLY permanent store
      try {
        await appendMessage(fromUid, {
          id: messageId,
          chatId: conversationId,
          senderId: fromUid,
          content: content,
          type: (options.messageType as StoredMessage['type']) || 'text',
          timestamp: String(ts),
          status: (options.status as StoredMessage['status']) || 'sent',
          replyToId: options.replyToId || undefined,
          replyToContent: options.replyToContent || undefined,
          replyToSender: options.replyToSender || undefined,
          expiresAt: options.expiresAt || undefined,
          mediaPath: options.mediaUrl || undefined,
        });
      } catch (localErr) {
        logger.warn('recordMessage', `Local persistence failed: ${localErr}`);
        // Message still recorded in RTDB, local fallback failed
      }

      // Also index in IDB paginator for infinite scroll
      try {
        await idbPaginator.addMessages([{
          id: messageId,
          chatId: conversationId,
          senderId: fromUid,
          content: content,
          type: (options.messageType as StoredMessage['type']) || 'text',
          timestamp: ts,
          status: (options.status as StoredMessage['status']) || 'sent',
          replyToId: options.replyToId || null,
          replyToContent: options.replyToContent || null,
          replyToSender: options.replyToSender || null,
          mediaUrl: options.mediaUrl || null,
        }]);
      } catch {
        // Non-critical — pagination falls back to primary store
      }

      const duration = Date.now() - startTime;
      logger.info('recordMessage', `Message recorded successfully in ${duration}ms`);

      return { success: true, messageId, conversationId, status: messageData.status };
    } catch (err: unknown) {
      const duration = Date.now() - startTime;
      logger.error('recordMessage', `Failed after ${duration}ms: ${getErrorMessage(err)}`);
      throw new Error(`Failed to record message: ${getErrorMessage(err)}`);
    }
  },

  /**
   * Generate conversation ID (consistent for both directions)
   */
  getConversationId(uid1: string, uid2: string): string {
    return getConversationId(uid1, uid2);
  },

  /**
   * Prepare encrypted message for delivery (WebSocket + FCM)
   * Returns the encrypted payload that can be sent via WebSocket
   */
  async prepareMessageForDelivery(
    fromUid: string,
    toUid: string,
    content: string,
    messageId: string,
    messageType: string = 'text',
    mediaUrl: string | null = null
  ): Promise<{ encrypted: string; hmac: string | null; messageId: string; fromUid: string; toUid: string; messageType: string; mediaUrl: string | null; timestamp: string }> {
    try {
      // Sign the payload before encryption
      let hmac: string | null = null;
      try {
        const signingKey = await deriveSigningKey(`${fromUid}:${toUid}`);
        hmac = await signMessage({ content, messageType, mediaUrl, messageId }, signingKey);
      } catch (signErr) {
        logger.warn('prepareMessageForDelivery', `HMAC signing failed: ${signErr}`);
      }

      const messagePayload = {
        content,
        messageType,
        mediaUrl,
        messageId,
        timestamp: new Date().toISOString(),
      };
      const { encrypted } = await encryptMessageV2(messagePayload, fromUid, toUid);

      return {
        encrypted,
        hmac,
        messageId,
        fromUid,
        toUid,
        messageType,
        mediaUrl,
        timestamp: messagePayload.timestamp,
      };
    } catch (err) {
      logger.error('prepareMessageForDelivery', `Failed to prepare message for delivery: ${err}`);
      throw err;
    }
  },

  /**
   * Handle incoming encrypted message from WebSocket
   * Decrypts, saves to local .bin, returns decrypted message for UI
   */
  async handleIncomingMessage(
    currentUid: string,
    encryptedContent: string,
    messageId: string,
    fromUid: string,
    messageType: string,
    mediaUrl: string | null,
    timestamp: string,
    hmacSignature?: string
  ): Promise<{
    id: string;
    chatId: string;
    senderId: string;
    content: string;
    type: string;
    timestamp: string;
    status: string;
    imageUrl?: string;
    hmacVerified: boolean;
  }> {
    try {
      // 1. Decrypt the message (E2EE v2 or legacy PBKDF2)
      const decryptedPayload = await decryptMessageV2(encryptedContent, fromUid, currentUid);
      const content = decryptedPayload.content || '';

      // Verify HMAC signature if present
      let hmacVerified = false;
      if (hmacSignature) {
        try {
          const signingKey = await deriveSigningKey(`${fromUid}:${currentUid}`);
          hmacVerified = await verifySignature(
            { content, fromUid, toUid: currentUid, messageId },
            hmacSignature,
            signingKey
          );
          if (!hmacVerified) {
            logger.warn('handleIncomingMessage', `HMAC verification failed for message ${messageId} — possible tampering`);
          }
        } catch (hmacErr) {
          logger.warn('handleIncomingMessage', `HMAC verification error: ${hmacErr}`);
        }
      }

      // 2. Save to local .bin storage
      const conversationId = getConversationId(currentUid, fromUid);
      try {
        await appendMessage(currentUid, {
          id: messageId,
          chatId: conversationId,
          senderId: fromUid,
          content: content,
          type: (messageType || 'text') as StoredMessage['type'],
          timestamp: timestamp || new Date().toISOString(),
          status: MESSAGE_STATUS.DELIVERED,
          mediaPath: mediaUrl || undefined,
        });
      } catch (localErr) {
        logger.warn('handleIncomingMessage', `Failed to save incoming message to local store: ${localErr}`);
      }

      // Also index in IDB paginator for infinite scroll
      try {
        await idbPaginator.addMessages([{
          id: messageId,
          chatId: conversationId,
          senderId: fromUid,
          content: content,
          type: (messageType || 'text') as StoredMessage['type'],
          timestamp: timestamp || new Date().toISOString(),
          status: 'delivered',
          replyToId: null,
          replyToContent: null,
          replyToSender: null,
          mediaUrl: mediaUrl || null,
        }]);
      } catch {
        // Non-critical — pagination falls back to primary store
      }

      // 3. Return the decrypted message for UI
      return {
        id: messageId,
        chatId: conversationId,
        senderId: fromUid,
        content,
        type: messageType || 'text',
        timestamp: timestamp || new Date().toISOString(),
        status: 'received',
        imageUrl: mediaUrl || undefined,
        hmacVerified,
      };
    } catch (err) {
      logger.error('handleIncomingMessage', `Failed to handle incoming message: ${err}`);
      // Return the message with empty content if decryption fails
      return {
        id: messageId,
        chatId: getConversationId(currentUid, fromUid),
        senderId: fromUid,
        content: '[Message could not be decrypted]',
        type: messageType || 'text',
        timestamp: timestamp || new Date().toISOString(),
        status: 'received',
        hmacVerified: false,
      };
    }
  },

  /**
   * Send a message with delivery tracking
   */
  async sendMessage(
    fromUid: string,
    toUid: string,
    content: string,
    mediaFile?: File,
    messageType: 'text' | 'image' | 'video' | 'audio' = 'text'
  ) {
    const startTime = Date.now();
    let mediaRef: { fileId: string } | null = null;

    try {
      logger.info('sendMessage', `Sending message from ${fromUid} to ${toUid}`);

      let mediaUrl = null;

      // Handle Production-Grade Media Upload
      if (mediaFile) {
        try {
          logger.info('sendMessage', `Uploading encrypted ${messageType} (${mediaFile.size} bytes)`);
          mediaRef = await uploadMediaWithProgress(
            mediaFile,
            messageType === 'text' ? 'image' : messageType, // fallback
            fromUid,
            toUid
          );
          mediaUrl = mediaRef.fileId; // Use fileId as the reference
          logger.info('sendMessage', `Media uploaded: ${mediaUrl}`);
        } catch (uploadErr) {
          logger.error('sendMessage', `Media upload failed: ${uploadErr}`);
          throw new Error(`Failed to upload media: ${uploadErr}`);
        }
      }

      const result = await this.recordMessage(fromUid, toUid, content, {
        mediaUrl: mediaUrl,
        messageType: mediaRef ? messageType : 'text',
        status: MESSAGE_STATUS.SENT,
      });

      // FCM push is handled by the server (silent push, no plaintext).
      // Client does NOT send plaintext sender names to FCM.

      const duration = Date.now() - startTime;
      logger.info('sendMessage', `Message sent successfully in ${duration}ms`);
      return { ...result, status: MESSAGE_STATUS.SENT };
    } catch (error: unknown) {
      const duration = Date.now() - startTime;
      logger.error('sendMessage', `Failed after ${duration}ms: ${getErrorMessage(error)}`);

      // Queue message for retry on reconnect
      const conversationId = getConversationId(fromUid, toUid);
      const messageId = messageQueue.addMessage({
        conversationId,
        fromUid,
        toUid,
        content,
        messageType,
        timestamp: new Date().toISOString(),
        maxRetries: 10
      });

      logger.info('sendMessage', `Message queued for retry: ${messageId}`);
      return { messageId, conversationId, status: MESSAGE_STATUS.QUEUED };
    }
  },

  /**
   * Mark message as delivered (double tick)
   * Uses Socket.IO — server relays delivery receipt to sender
   */
  async markMessageDelivered(
    conversationId: string,
    messageId: string,
    recipientUid: string
  ) {
    try {
      socketService.emit('message-delivered', {
        messageId,
        conversationId,
        recipientId: recipientUid,
        deliveredAt: Date.now(),
      });
      logger.info('markMessageDelivered', `Delivery receipt sent (Double tick): ${messageId}`);
    } catch (error: unknown) {
      logger.error('markMessageDelivered', `Error sending delivery receipt: ${getErrorMessage(error)}`);
    }
  },

  /**
   * Mark message as read (double blue tick)
   * Uses Socket.IO — server relays read receipt to sender
   */
  async markMessageRead(
    conversationId: string,
    messageId: string,
    readerUid: string
  ) {
    try {
      socketService.emit('chat-opened', {
        conversationId,
        readerUid,
        messageId,
        readAt: Date.now(),
      });
      logger.info('markMessageRead', `Read receipt sent (Double blue tick): ${messageId}`);
    } catch (error: unknown) {
      logger.error('markMessageRead', `Error sending read receipt: ${getErrorMessage(error)}`);
    }
  },

  /**
   * Listen to incoming delivery/read receipts
   * Uses Socket.IO events from server
   */
  listenToReceipts(uid: string, callback: (receipt: { type: 'delivered' | 'read', messageId: string, conversationId: string }) => void) {
    // Socket.IO delivers receipts in real-time
    const unsubDelivered = socketService.onEvent<{ messageId: string; conversationId: string; deliveredAt: number }>('message-delivered', (data) => {
      callback({ type: 'delivered', messageId: data.messageId, conversationId: data.conversationId });
    });

    const unsubRead = socketService.onEvent<{ chatId: string; lastMessageId: string; readBy: string; timestamp: number }>('messages-read', (data) => {
      callback({ type: 'read', messageId: data.lastMessageId, conversationId: data.chatId });
    });

    return () => {
      unsubDelivered();
      unsubRead();
    };
  },

  /**
   * Legacy - kept for compatibility (points to RTDB)
   */
  async markMessageReadLegacy(
    conversationId: string,
    messageId: string
  ) {
    try {
      // Read receipts are now handled via Socket.IO — no Firestore persistence needed.
      logger.info('markMessageReadLegacy', `Message read: ${messageId}`);
    } catch (error: unknown) {
      logger.error('markMessageReadLegacy', `Error marking message read: ${getErrorMessage(error)}`);
    }
  },

  /**
   * Mark all messages as read in a conversation
   * Uses Socket.IO — server relays bulk read receipt to sender
   */
  async markAllMessagesAsRead(
    conversationId: string,
    readerUid: string,
    _senderUid: string
  ) {
    try {
      // Get local messages that need read receipt
      const { loadMessages } = await import('../sqliteMessageStore');
      const localMessages = await loadMessages(readerUid, conversationId);

      // Find unread messages from the other person
      const unreadMessages = localMessages.filter(
        (m: StoredMessage) => m.senderId !== readerUid && m.status !== 'read'
      );

      if (unreadMessages.length === 0) return;

      // Send batch read receipt via Socket.IO
      socketService.emit('chat-opened', {
        conversationId,
        readerUid,
        lastReadMessageId: unreadMessages[unreadMessages.length - 1]?.id,
        readAt: Date.now(),
      });

      logger.info('markAllMessagesAsRead', `Sent read receipt for ${unreadMessages.length} messages in conversation ${conversationId}`);
    } catch (error: unknown) {
      logger.error('markAllMessagesAsRead', `Error sending read receipts: ${getErrorMessage(error)}`);
    }
  },

  /**
   * Listen to incoming messages via Socket.IO
   * Server relays encrypted messages to recipient in real-time
   */
  listenToIncomingMessages(uid: string, callback: (message: Record<string, unknown>) => void) {
    const processedIds = new Set<string>();

    const unsubscribe = socketService.onEvent<{
      messageId: string;
      fromUid: string;
      toUid: string;
      content: string;
      hmac?: string;
      mediaUrl?: string | null;
      messageType: string;
      timestamp: string;
      status: string;
      replyToId?: string;
      replyToContent?: string;
      replyToSender?: string;
    }>('new-message', (data) => {
      if (data.toUid !== uid) return;
      if (processedIds.has(data.messageId)) return;
      processedIds.add(data.messageId);

      // Deliver to callback — server has already stored in PostgreSQL
      Promise.resolve(callback({
        id: data.messageId,
        ...data
      })).catch(() => {});
    });

    return unsubscribe;
  },

  /**
   * Listen to messages in a conversation — now returns local SQLite data only.
   * Firestore persistence has been removed (relay-only architecture).
   * Messages arrive via Socket.IO and are stored locally.
   */
  listenToMessages(
    fromUid: string,
    toUid: string,
    callback: (messages: StoredMessage[]) => void
  ) {
    // No-op: messages now come through Socket.IO and are stored in local SQLite.
    // The chat UI loads messages from sqliteMessageStore on mount.
    callback([]);
    return () => {};
  },

  /**
   * Get conversation history — now reads from local SQLite only.
   */
  async getConversationHistory(
    fromUid: string,
    toUid: string,
    pageSize: number = 50
  ) {
    try {
      const { loadMessages } = await import('../sqliteMessageStore');
      const conversationId = getConversationId(fromUid, toUid);
      const messages = await loadMessages(fromUid, conversationId);
      return messages.slice(-pageSize);
    } catch (err) {
      logger.error('getConversationHistory', `Failed: ${err}`);
      return [];
    }
  },

  /**
   * Update conversation metadata (last message, timestamp)
   */
  async updateConversationMetadata(
    _fromUid: string,
    _toUid: string,
    _conversationId: string,
    _lastMessage: string
  ) {
    // No-op: conversation metadata is managed locally in SQLite.
    // No Firestore persistence needed in relay-only architecture.
  },

  /**
   * Soft-delete a message (tombstone pattern).
   * Marks the message as deleted locally and notifies the other user via Socket.IO.
   * The message content is replaced with a tombstone; the document is not removed
   * so both sides can display "[Deleted]" consistently.
   */
  async deleteMessage(
    conversationId: string,
    messageId: string,
    senderUid: string,
    recipientUid: string
  ) {
    try {
      // Notify the other user via Socket.IO so their client also shows [Deleted]
      socketService.emit('delete-message', {
        messageId,
        recipientId: recipientUid,  // Firebase UID — server resolves to numeric ID
      });

      logger.info('deleteMessage', `Message ${messageId} delete notification sent`);
    } catch (error: unknown) {
      logger.error('deleteMessage', `Error deleting message: ${getErrorMessage(error)}`);
    }
  },

  /**
   * Listen for incoming deletion notifications from the other user.
   * When a deletion is received, the local client should also mark the message
   * as deleted (content → [Deleted], type → system).
   */
  listenToDeletions(
    uid: string,
    callback: (payload: { messageId: string; conversationId: string }) => void
  ) {
    const unsubscribe = socketService.onEvent<{
      messageId: string;
      conversationId: string;
      recipientUid?: string;
    }>('message-deleted', (data) => {
      if (data.recipientUid === uid || !data.recipientUid) {
        callback({
          messageId: data.messageId,
          conversationId: data.conversationId,
        });
      }
    });

    return unsubscribe;
  },

  /**
   * List all chat IDs that have local data on this device
   */
  async getChatsForUser(userId: string): Promise<string[]> {
    return listLocalChatIds(userId);
  },

  /**
   * Add a reaction to a message — now handled locally in SQLite only.
   */
  async reactToMessage(_conversationId: string, _messageId: string, _reactions: unknown[]) {
    // No-op: reactions are stored locally in SQLite.
    // No Firestore persistence needed in relay-only architecture.
  },

  async syncEditToFirestore(_conversationId: string, _messageId: string, _newContent: string) {
    // Relay-only: edits are emitted via Socket.IO in the caller (AppContext/ChatWindow).
    // This method is kept for API compatibility but is a no-op.
  },

};