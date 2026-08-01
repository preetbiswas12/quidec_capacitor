/**
 * Socket.IO Message Service — Relay-Only Architecture
 * ──────────────────────────────────────────────────
 * The server NEVER sees plaintext. All content is encrypted client-side.
 *
 * Flow:
 *   1. Send: encrypt locally → store in SQLite → emit('send-message') with encrypted blob
 *   2. Receive: socket.on('new-message') → decrypt → store in SQLite → update UI
 *   3. Reconnect: emit('get-pending') → receive queued messages → decrypt → store → update UI
 *   4. Read receipts: socket.on('messages-read') → update SQLite → update UI
 *
 * The server only relays opaque encrypted payloads. It cannot read message content.
 */

import { socketService } from '../socketService';
import {
  appendMessage,
  StoredMessage,
} from '../sqliteMessageStore';
import { encryptMessageV2, decryptMessageV2 } from '../encryption';
import logger from '../logger';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SendMessageOptions {
  to: string;           // recipient user ID (numeric string)
  content: string;      // plaintext — encrypted before sending
  messageType?: string; // text | image | audio | video | file
  mediaId?: string;     // pre-uploaded media metadata ID
  replyToId?: string;
  tempId?: string;      // client-generated temp ID for optimistic UI
  conversationId?: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Compute SHA-256 hash of a string (for payload integrity).
 */
async function sha256hex(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// ─── Service ─────────────────────────────────────────────────────────────────

class SocketMessageService {
  private currentUserId: string = '';

  /**
   * Initialize the service with the current user's ID.
   * Must be called after login, before using the service.
   *
   * NOTE: Listeners for incoming messages, receipts, deletions, and typing
   * are handled by messageService + AppContext. This service only provides
   * send-path methods (sendMessage, sendReadReceipt, etc.) and pending fetch.
   */
  init(userId: string) {
    this.currentUserId = userId;
  }

  /**
   * Request pending messages from server (called on reconnect / app open).
   * Server returns all queued encrypted payloads via ack callback, then deletes them.
   */
  async fetchPendingMessages() {
    try {
      const response = await socketService.request('get-pending') as {
        success: boolean;
        messages: Array<{
          senderId: string | number;
          encryptedPayload: string;
          contentType?: string;
          messageId?: string;
          tempId?: string;
          timestamp?: number;
        }>;
      };

      if (!response?.success || !response.messages || response.messages.length === 0) return;

      logger.info('SocketMessageService', `Fetched ${response.messages.length} pending messages via ack`);

      for (const msg of response.messages) {
        const senderId = String(msg.senderId);
        const encryptedPayload = msg.encryptedPayload;

        let content = '';
        try {
          const decrypted = await decryptMessageV2(encryptedPayload, this.currentUserId, senderId);
          content = decrypted.content || '';
        } catch (err) {
          logger.warn('SocketMessageService', `Pending decrypt failed: ${err}`);
          content = '[Encrypted message]';
        }

        const stored: StoredMessage = {
          id: msg.messageId || '',
          chatId: this.getConversationId(this.currentUserId, senderId),
          senderId,
          content,
          type: (msg.contentType || 'text') as StoredMessage['type'],
          timestamp: new Date(msg.timestamp || Date.now()).toISOString(),
          status: 'delivered',
          mediaPath: undefined,
        };

        await appendMessage(this.currentUserId, stored);

        // Confirm delivery — include recipientId
        socketService.emit('message-delivered', {
          messageId: msg.messageId,
          conversationId: stored.chatId,
          recipientId: senderId,
        });
      }
    } catch (err) {
      logger.warn('SocketMessageService', `fetchPendingMessages failed: ${err}`);
    }
  }

  /**
   * Send a message. Encrypts locally, sends encrypted blob to server relay.
   */
  async sendMessage(options: SendMessageOptions): Promise<string> {
    const tempId = options.tempId || `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    try {
      // 1. Encrypt content (server never sees plaintext)
      let encryptedContent = options.content;
      try {
        const { encrypted } = await encryptMessageV2(
          { content: options.content, messageType: options.messageType || 'text' },
          this.currentUserId,
          options.to
        );
        encryptedContent = encrypted;
      } catch (err) {
        logger.error('SocketMessageService', `Encrypt failed — refusing to send unencrypted: ${err}`);
        throw new Error('Encryption failed — cannot send unencrypted message');
      }

      // 2. Compute integrity hash
      const payloadHash = await sha256hex(encryptedContent);

      // 3. Store optimistically in local SQLite (plaintext for our own messages)
      const chatId = options.conversationId || this.getConversationId(this.currentUserId, options.to);
      const stored: StoredMessage = {
        id: tempId,
        chatId,
        senderId: this.currentUserId,
        content: options.content,
        type: (options.messageType || 'text') as StoredMessage['type'],
        timestamp: new Date().toISOString(),
        status: 'sending',
        replyToId: options.replyToId,
        mediaPath: options.mediaId || undefined,
      };

      await appendMessage(this.currentUserId, stored);

      // 4. Send encrypted payload to server relay
      socketService.emit('send-message', {
        recipientId: options.to,  // Firebase UID — server resolves to numeric ID
        encryptedPayload: encryptedContent,   // Opaque blob — server cannot decrypt
        payloadHash,                           // SHA-256 for integrity
        contentType: options.messageType || 'text',
        tempId,
        chunkCount: 1,
        totalSize: new TextEncoder().encode(options.content).length,
      });

      logger.info('SocketMessageService', `Sent: ${tempId}`);
      return tempId;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('SocketMessageService', `Send failed: ${message}`);
      throw err;
    }
  }

  /**
   * Send a read receipt (encrypted status update).
   */
  sendReadReceipt(chatId: string, lastMessageId: string) {
    socketService.emit('mark-read', { chatId, lastMessageId });
  }

  /**
   * Mark messages as read when opening a conversation.
   */
  markAsRead(conversationId: string, otherUserId: string) {
    socketService.emit('mark-read', {
      chatId: [this.currentUserId, otherUserId].sort().join('_'),
      lastMessageId: '',
    });
  }

  /**
   * Send typing indicator.
   */
  startTyping(to: string) {
    socketService.emit('typing-start', { to });
  }

  stopTyping(to: string) {
    socketService.emit('typing-stop', { to });
  }

  /**
   * Generate conversation ID (consistent for both directions).
   */
  private getConversationId(uid1: string, uid2: string): string {
    return [uid1, uid2].sort().join('_');
  }

  /**
   * Cleanup (no-op — listeners are managed by messageService + AppContext).
   */
  destroy() {
    // Intentionally empty — this service no longer owns listeners.
  }
}

export const socketMessageService = new SocketMessageService();
export default socketMessageService;
