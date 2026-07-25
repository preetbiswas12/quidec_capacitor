/**
 * Services - Index Barrel
 * Re-exports all service modules for clean imports.
 *
 * Transport layer migration:
 *   - Presence → Socket.IO (socketPresenceService)
 *   - Typing → Socket.IO (socketTypingService)
 *   - Calls → Socket.IO + OpenVidu (socketCallService)
 *   - Message delivery → Socket.IO (socketMessageService in ../socketMessageService.ts)
 *   - Auth, user identity, friends → Firebase (unchanged)
 *
 * Firebase is retained for Firestore identity data only.
 */

// Core services — Firebase (identity layer, unchanged)
export { authService } from './authService';
export { friendRequestService } from './friendRequestService';
export { notificationService } from './notificationService';
export { userService } from './userService';
export { conversationService } from './conversationService';
export { groupService } from './groupService';
export { statusService } from './statusService';

// Transport services — Socket.IO replacements
export { socketPresenceService as presenceService } from './socketPresenceService';
export { socketTypingService as typingService } from './socketTypingService';
export { socketCallService as callService } from './socketCallService';

// Message service — re-export the Socket.IO-backed version
// (messageService uses Socket.IO for delivery + RTDB for receipts as interim)
export { messageService } from './messageService';

// Shared utilities
export {
  MESSAGE_STATUS,
  sanitizePathComponent,
  normalizeFirestoreTimestamp,
  getCustomUsernameByFirebaseUid,
  generateUniqueUserId,
  generateUserIdSync,
  getConversationId,
  getGroupKey,
} from './shared';

// Default export for backward compatibility
import { authService } from './authService';
import { socketPresenceService as presenceService } from './socketPresenceService';
import { socketTypingService as typingService } from './socketTypingService';
import { friendRequestService } from './friendRequestService';
import { notificationService } from './notificationService';
import { userService } from './userService';
import { conversationService } from './conversationService';
import { messageService } from './messageService';
import { groupService } from './groupService';
import { statusService } from './statusService';
import { socketCallService as callService } from './socketCallService';
import { generateUniqueUserId, MESSAGE_STATUS } from './shared';

export default {
  authService,
  presenceService,
  messageService,
  typingService,
  friendRequestService,
  notificationService,
  userService,
  conversationService,
  groupService,
  statusService,
  callService,
  generateUniqueUserId,
  MESSAGE_STATUS,
};