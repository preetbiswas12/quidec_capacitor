/**
 * Typing Indicator Service
 * Delegates to Socket.IO transport (socketTypingService).
 * This file exists for backward compatibility — importers using
 * `import { typingService } from './services/typingService'` get
 * the Socket.IO-backed implementation.
 */
export { socketTypingService as typingService } from './socketTypingService';
export { socketTypingService as default } from './socketTypingService';
