/**
 * Socket.IO Typing Service
 * ────────────────────────
 * Replaces Firebase RTDB typing indicators with Socket.IO.
 *
 * Client emits: `typing-start`, `typing-stop` with `{ to: string }`
 * Server relays: `typing-start`, `typing-stop` with `{ from: string, username: string }`
 *
 * Group typing:
 * Client emits: `typing-group-start`, `typing-group-stop` with `{ groupId: string }`
 * Server relays: `typing-group-start`, `typing-group-stop` with `{ from, username, groupId }`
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
      socketService.emit('typing-start', { to: toUid });
    } else {
      socketService.emit('typing-stop', { to: toUid });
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
  _fromUid: string,
  isTyping: boolean
): Promise<void> {
  if (!navigator.onLine) return;

  try {
    if (isTyping) {
      socketService.emit('typing-group-start', { groupId });
    } else {
      socketService.emit('typing-group-stop', { groupId });
    }
  } catch (err) {
    logger.warn('socketTypingService', `Failed to send group typing indicator: ${err}`);
  }
}

/**
 * Listen to typing indicators for a 1:1 conversation.
 * Server relays: `typing-start` / `typing-stop` with `{ from: string, username: string }`
 */
function listenToTyping(
  _fromUid: string,
  toUid: string,
  callback: (typingUsers: string[]) => void
): () => void {
  const startUnsub = socketService.onEvent<{ from: string; username: string }>('typing-start', (data) => {
    callback([data.from]);
  });

  const stopUnsub = socketService.onEvent<{ from: string }>('typing-stop', (_data) => {
    callback([]);
  });

  return () => {
    startUnsub();
    stopUnsub();
  };
}

/**
 * Listen to typing indicators for a group conversation.
 * Server relays: `typing-group-start` / `typing-group-stop` with `{ from, username, groupId }`
 */
function listenToGroupTyping(
  groupId: string,
  _currentUid: string,
  callback: (typingUsers: string[]) => void
): () => void {
  const activeUsers = new Set<string>();

  const startUnsub = socketService.onEvent<{ from: string; groupId: string }>('typing-group-start', (data) => {
    if (data.groupId === groupId) {
      activeUsers.add(data.from);
      callback(Array.from(activeUsers));
    }
  });

  const stopUnsub = socketService.onEvent<{ from: string; groupId: string }>('typing-group-stop', (data) => {
    if (data.groupId === groupId) {
      activeUsers.delete(data.from);
      callback(Array.from(activeUsers));
    }
  });

  return () => {
    startUnsub();
    stopUnsub();
  };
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
