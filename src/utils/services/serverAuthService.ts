/**
 * Server Auth Service
 * ───────────────────
 * Bridges Firebase Auth (client identity) with the quidec_server JWT system.
 * After Firebase login, registers/logs in with the server to obtain a JWT
 * used for Socket.IO authentication and REST API calls.
 */

import { auth } from '../firebase';
import logger from '../logger';

const SERVER_URL = import.meta.env.VITE_SERVER_URL || 'http://localhost:3000';
const TOKEN_KEY = 'authToken';

/**
 * Get the stored server JWT token.
 */
export function getServerToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

/**
 * Store the server JWT token.
 */
function setServerToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

/**
 * Clear the stored server JWT token.
 */
export function clearServerToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/**
 * Register with the quidec_server using Firebase UID as the identifier.
 * Called once after first Firebase login to create the server-side user.
 */
async function registerWithServer(
  userId: string,
  displayName: string,
  email?: string
): Promise<string | null> {
  try {
    const response = await fetch(`${SERVER_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: userId,
        displayName,
        email,
        password: `firebase_${userId}`, // Server requires a password; we use Firebase for real auth
      }),
    });

    if (response.ok) {
      const data = await response.json();
      logger.info('ServerAuthService', `Registered with server: ${userId}`);
      return data.token;
    }

    // 409 = already registered — try login instead
    if (response.status === 409) {
      return await loginWithServer(userId);
    }

    logger.warn('ServerAuthService', `Register failed: ${response.status}`);
    return null;
  } catch (err: any) {
    logger.error('ServerAuthService', `Register error: ${err.message}`);
    return null;
  }
}

/**
 * Login to the quidec_server using Firebase UID.
 */
async function loginWithServer(userId: string): Promise<string | null> {
  try {
    const response = await fetch(`${SERVER_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: userId,
        password: `firebase_${userId}`,
      }),
    });

    if (response.ok) {
      const data = await response.json();
      logger.info('ServerAuthService', `Logged in to server: ${userId}`);
      return data.token;
    }

    logger.warn('ServerAuthService', `Login failed: ${response.status}`);
    return null;
  } catch (err: any) {
    logger.error('ServerAuthService', `Login error: ${err.message}`);
    return null;
  }
}

/**
 * Ensure we have a valid server JWT.
 * Tries stored token first, then registers/logs in with server.
 * Called once after Firebase auth state resolves.
 */
export async function ensureServerAuth(): Promise<string | null> {
  // 1. Check if we already have a valid token
  const existing = getServerToken();
  if (existing) {
    // Verify it's still valid by hitting /api/auth/me
    try {
      const resp = await fetch(`${SERVER_URL}/api/auth/me`, {
        headers: { Authorization: `Bearer ${existing}` },
      });
      if (resp.ok) {
        return existing;
      }
    } catch {
      // Token invalid — fall through to re-auth
    }
    clearServerToken();
  }

  // 2. Need Firebase user to derive credentials
  const firebaseUser = auth.currentUser;
  if (!firebaseUser) {
    logger.warn('ServerAuthService', 'No Firebase user — cannot authenticate with server');
    return null;
  }

  // The Firebase UID is our userId in the server
  const userId = firebaseUser.displayName || firebaseUser.uid;
  const displayName = firebaseUser.displayName || userId;
  const email = firebaseUser.email || undefined;

  // 3. Register or login with server
  let token = await registerWithServer(userId, displayName, email);
  if (token) {
    setServerToken(token);
    return token;
  }

  logger.error('ServerAuthService', 'Failed to authenticate with server');
  return null;
}
