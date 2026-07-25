/**
 * Socket.IO Typing Service
 * ────────────────────────
 * Replaces Firebase RTDB typing indicators with Socket.IO.
 *
 * Events: `typing-start`, `typing-stop`, `typing-users`
 */

import { socketService } from '../socketService';
import logger from '../logger';

/**
 * Send typing indicator for a 1:1 conversation.
 */
async function setTyping(
  fromUid: string,
  toUid: string,
  isTyping: boolean
): Promise<void> {
  if (!navigator.onLine) return;

  try {
    if (isTyping) {
      socketService.emit('typing-start', { from: fromUid, to: toUid });
    } else {
      socketService.emit('typing-stop', { from: fromUid, to: toUid });
    }
  } catch (err) {
    logger.warn('socketTypingService', `Failed to send typing indicator: ${err}`);
  }
}

/**
 * Send typing indicator for a group conversation.
 */
async function setGroupTyping(
  groupId: string,
  fromUid: string,
  isTyping: boolean
): Promise<void> {
  if (!navigator.onLine) return;

  try {
    if (isTyping) {
      socketService.emit('typing-start', { from: fromUid, groupId });
    } else {
      socketService.emit('typing-stop', { from: fromUid, groupId });
    }
  } catch (err) {
    logger.warn('socketTypingService', `Failed to send group typing indicator: ${err}`);
  }
}

/**
 * Listen to typing indicators for a 1:1 conversation.
 */
function listenToTyping(
  fromUid: string,
  toUid: string,
  callback: (typingUsers: string[]) => void
): () => void {
  const unsub = socketService.on('typing-users', (data: { conversationId: string; users: string[] }) => {
    const convId = [fromUid, toUid].sort().join('_');
    if (data.conversationId === convId) {
      callback(data.users.filter(u => u !== fromUid));
    }
  });

  return unsub;
}

/**
 * Listen to typing indicators for a group conversation.
 */
function listenToGroupTyping(
  groupId: string,
  currentUid: string,
  callback: (typingUsers: string[]) => void
): () => void {
  const unsub = socketService.on('typing-users', (data: { conversationId: string; users: string[] }) => {
    if (data.conversationId === groupId) {
      callback(data.users.filter(u => u !== currentUid));
    }
  });

  return unsub;
}

// Aliases for backward compatibility
const sendTypingIndicator = setTyping;
const sendGroupTypingIndicator = setGroupTyping;
const listenToTypingIndicators = listenToTyping;
const listenToGroupTypingIndicators = listenToGroupTyping;

export const socketTypingService = {
  setTyping,
  setGroupTyping,
  listenToTyping,
  listenToGroupTyping,
  sendTypingIndicator,
  sendGroupTypingIndicator,
  listenToTypingIndicators,
  listenToGroupTypingIndicators,
};

export default socketTypingService;
