/**
 * useSocketConnection Hook
 * ─────────────────────────
 * Manages the Socket.IO connection lifecycle.
 * Connects on login, disconnects on logout, handles reconnection.
 */

import { useState, useEffect, useRef } from 'react';
import { socketService } from '../socketService';
import logger from '../logger';

export interface ConnectionState {
  connected: boolean;
  reconnecting: boolean;
  reconnectAttempts: number;
  lastConnectedAt: number | null;
  error: string | null;
}

export function useSocketConnection(jwtToken: string | null) {
  const [state, setState] = useState<ConnectionState>({
    connected: false,
    reconnecting: false,
    reconnectAttempts: 0,
    lastConnectedAt: null,
    error: null,
  });

  const tokenRef = useRef(jwtToken);
  tokenRef.current = jwtToken;

  // Connect when token becomes available
  useEffect(() => {
    if (!jwtToken) {
      socketService.disconnect();
      setState({ connected: false, reconnecting: false, reconnectAttempts: 0, lastConnectedAt: null, error: null });
      return;
    }

    logger.info('useSocketConnection', 'Connecting to server...');

    socketService.connect({
      token: jwtToken,
      onConnect: () => {
        logger.info('useSocketConnection', 'Connected');
        setState(prev => ({
          ...prev,
          connected: true,
          reconnecting: false,
          reconnectAttempts: 0,
          lastConnectedAt: Date.now(),
          error: null,
        }));
      },
      onDisconnect: (reason) => {
        logger.warn('useSocketConnection', `Disconnected: ${reason}`);
        setState(prev => ({
          ...prev,
          connected: false,
          reconnecting: reason === 'io server disconnect' ? false : true,
          error: reason,
        }));
      },
      onConnectError: (err) => {
        logger.error('useSocketConnection', `Connection error: ${err.message}`);
        setState(prev => ({
          ...prev,
          connected: false,
          reconnecting: true,
          reconnectAttempts: prev.reconnectAttempts + 1,
          error: err.message,
        }));
      },
    });

    return () => {
      socketService.disconnect();
    };
  }, [jwtToken]);

  // Register FCM device token when connected
  useEffect(() => {
    if (!state.connected) return;

    // Request notification permission and register FCM token
    const registerFCM = async () => {
      try {
        if ('Notification' in window && Notification.permission === 'default') {
          await Notification.requestPermission();
        }

        // Get FCM token via Firebase (if configured)
        const { getMessaging, getToken } = await import('firebase/messaging');
        const messaging = getMessaging();
        const fcmToken = await getToken(messaging, { vapidKey: import.meta.env.VITE_VAPID_KEY });

        if (fcmToken) {
          socketService.emit('register-device', {
            token: fcmToken,
            platform: 'web',
            appVersion: import.meta.env.VITE_APP_VERSION || '1.0.0',
          });
          logger.info('useSocketConnection', 'FCM token registered');
        }
      } catch (err: unknown) {
        // FCM registration is optional — don't block connection
        logger.debug('useSocketConnection', `FCM registration skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    registerFCM();
  }, [state.connected]);

  return state;
}
