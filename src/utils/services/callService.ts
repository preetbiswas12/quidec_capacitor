/**
 * Call Service
 * Delegates to Socket.IO + PostgreSQL transport (socketCallService).
 * This file exists for backward compatibility — importers using
 * `import { callService } from './services/callService'` get
 * the Socket.IO-backed implementation.
 */
export { socketCallService as callService } from './socketCallService';
export { socketCallService as default } from './socketCallService';
