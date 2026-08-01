import { io, Socket } from 'socket.io-client';
import logger from './logger';

// Derive WebSocket URL from the HTTP server URL (https:// → wss://)
const SERVER_BASE = import.meta.env.VITE_SERVER_URL || 'http://localhost:3000';
const SOCKET_URL = SERVER_BASE.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');

export interface SocketServiceConfig {
  token: string;
  onConnect?: () => void;
  onDisconnect?: (reason: string) => void;
  onConnectError?: (err: Error) => void;
}

class SocketService {
  private socket: Socket | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- socket transport is inherently untyped
  private listeners: Map<string, Set<(...args: any[]) => void>> = new Map();
  private _connected = false;
  private _reconnectAttempts = 0;
  private maxReconnectAttempts = 10;

  get connected(): boolean {
    return this._connected;
  }

  /**
   * Connect to the Socket.IO server.
   * Call this after successful login (JWT token obtained).
   */
  connect(config: SocketServiceConfig): Socket {
    if (this.socket?.connected) {
      this.socket.disconnect();
    }

    this.socket = io(SOCKET_URL, {
      auth: { token: config.token },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30000,
      reconnectionAttempts: this.maxReconnectAttempts,
      timeout: 20_000,
      forceNew: false,
    });

    this.socket.on('connect', () => {
      this._connected = true;
      this._reconnectAttempts = 0;
      logger.info('SocketService', `Connected to server (${this.socket?.id})`);
      config.onConnect?.();
    });

    this.socket.on('disconnect', (reason) => {
      this._connected = false;
      logger.warn('SocketService', `Disconnected: ${reason}`);
      config.onDisconnect?.(reason);
    });

    this.socket.on('connect_error', (err) => {
      this._reconnectAttempts++;
      logger.error('SocketService', `Connection error (${this._reconnectAttempts}/${this.maxReconnectAttempts}): ${err.message}`);
      config.onConnectError?.(err);
    });

    this.socket.on('reconnect', (attempt) => {
      this._connected = true;
      logger.info('SocketService', `Reconnected after ${attempt} attempts`);
    });

    // Re-register all stored listeners
    this.listeners.forEach((callbacks, event) => {
      for (const cb of callbacks) {
        this.socket!.on(event, (...args: unknown[]) => cb(...args));
      }
    });

    return this.socket;
  }

  /**
   * Disconnect from the server.
   */
  disconnect() {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
      this._connected = false;
      this.listeners.clear();
    }
  }

  /**
   * Emit an event to the server.
   */
  emit(event: string, data?: unknown) {
    if (!this.socket?.connected) {
      logger.warn('SocketService', `Cannot emit '${event}': not connected`);
      return;
    }
    this.socket.emit(event, data);
  }

  /**
   * Register a listener for a server event.
   * Returns an unsubscribe function.
   */
  on(event: string, callback: (...args: unknown[]) => void): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback);

    // Also register with socket if connected
    this.socket?.on(event, callback as (...a: unknown[]) => void);

    return () => {
      this.listeners.get(event)?.delete(callback);
      this.socket?.off(event, callback as (...a: unknown[]) => void);
    };
  }

  /**
   * Type-safe listener registration for a server event.
   * Wraps the untyped socket.on with a typed callback.
   * Returns an unsubscribe function.
   */
  onEvent<T>(event: string, callback: (data: T) => void): () => void {
    return this.on(event, (args: unknown) => callback(args as T));
  }

  /**
   * Remove a specific listener.
   */
  off(event: string, callback: (...args: unknown[]) => void) {
    this.listeners.get(event)?.delete(callback);
    this.socket?.off(event, callback as (...a: unknown[]) => void);
  }

  /**
   * Remove all listeners for an event.
   */
  offAll(event: string) {
    this.listeners.delete(event);
    this.socket?.removeAllListeners(event);
  }

  /**
   * Send a typed emit with callback (one-time response).
   */
  request(event: string, data?: unknown, timeout = 10_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) {
        reject(new Error('Not connected'));
        return;
      }

      const timer = setTimeout(() => {
        reject(new Error(`Request '${event}' timed out (${timeout}ms)`));
      }, timeout);

      this.socket.emit(event, data, (response: unknown) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
  }

  /**
   * Register a binary event listener (for media chunks).
   */
  onBinary(event: string, callback: (data: ArrayBuffer | Blob | Buffer) => void): () => void {
    return this.on(event, (args: unknown) => callback(args as ArrayBuffer | Blob | Buffer));
  }

  /**
   * Send binary data via the socket.
   */
  emitBinary(event: string, data: ArrayBuffer | Blob | Buffer) {
    if (!this.socket?.connected) {
      logger.warn('SocketService', `Cannot emit binary '${event}': not connected`);
      return;
    }
    this.socket.volatile.emit(event, data);
  }
}

// Singleton
export const socketService = new SocketService();
export default socketService;
