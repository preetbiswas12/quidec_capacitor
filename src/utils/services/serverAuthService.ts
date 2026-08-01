/**
 * Server Auth Service
 * ───────────────────
 * Bridges Firebase Auth (client identity) with the quidec_server JWT system.
 * After Firebase login, registers/logs in with the server to obtain a JWT
 * used for Socket.IO authentication and REST API calls.
 *
 * Security: Uses Firebase ID tokens (not raw UIDs) to prove identity.
 * The server verifies the ID token with Firebase Admin SDK before issuing a JWT.
 */

import { auth } from '../firebase';
import logger from '../logger';

const SERVER_URL = 'https://veill.qzz.io';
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
 * Register with the server using a Firebase ID token.
 * Called once after first Firebase login to create the server-side user.
 */
async function registerWithServer(
  idToken: string,
  username: string,
  displayName?: string
): Promise<string | null> {
  try {
    const response = await fetch(`${SERVER_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken,
        username,
        displayName,
      }),
    });

    if (response.ok) {
      const data = await response.json();
      logger.info('ServerAuthService', `Registered with server: ${username}`);
      return data.token;
    }

    // 409 = already registered — try login instead
    if (response.status === 409) {
      return await loginWithServer(idToken);
    }

    logger.warn('ServerAuthService', `Register failed: ${response.status}`);
    return null;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('ServerAuthService', `Register error: ${message}`);
    return null;
  }
}

/**
 * Login to the server using a Firebase ID token.
 */
async function loginWithServer(idToken: string): Promise<string | null> {
  try {
    const response = await fetch(`${SERVER_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });

    if (response.ok) {
      const data = await response.json();
      logger.info('ServerAuthService', `Logged in to server`);
      return data.token;
    }

    // 404 = not registered — caller should try register
    if (response.status === 404) {
      return null;
    }

    logger.warn('ServerAuthService', `Login failed: ${response.status}`);
    return null;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('ServerAuthService', `Login error: ${message}`);
    return null;
  }
}

// ─── Singleton guard: prevent concurrent/repeated calls ──────────────────────
let inflightPromise: Promise<string | null> | null = null;
let lastFailureAt = 0;
const FAILURE_COOLDOWN_MS = 30_000; // don't retry for 30 s after failure

/**
 * Ensure we have a valid server JWT.
 * Tries stored token first, then registers/logs in with server.
 * Called once after Firebase auth state resolves.
 *
 * Deduplication: if a call is already in-flight, returns the same promise.
 * After failure, enforces a 30-second cooldown to avoid hammering the server.
 */
export async function ensureServerAuth(): Promise<string | null> {
  // Cooldown: don't retry too quickly after a failure
  if (Date.now() - lastFailureAt < FAILURE_COOLDOWN_MS) {
    const existing = getServerToken();
    return existing; // return whatever we have (may be null)
  }

  // Dedup: if already in-flight, return the existing promise
  if (inflightPromise) {
    return inflightPromise;
  }

  inflightPromise = _doServerAuth();
  try {
    const result = await inflightPromise;
    if (!result) lastFailureAt = Date.now();
    return result;
  } finally {
    inflightPromise = null;
  }
}

async function _doServerAuth(): Promise<string | null> {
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

  // 2. Need Firebase user to get ID token
  const firebaseUser = auth.currentUser;
  if (!firebaseUser) {
    logger.warn('ServerAuthService', 'No Firebase user — cannot authenticate with server');
    return null;
  }

  // 3. Get a fresh Firebase ID token (proves identity to server)
  let idToken: string;
  try {
    idToken = await firebaseUser.getIdToken();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('ServerAuthService', `Failed to get Firebase ID token: ${message}`);
    return null;
  }

  const userId = firebaseUser.displayName || firebaseUser.uid;

  // 4. Try login first (most common case — user already registered)
  const loginToken = await loginWithServer(idToken);
  if (loginToken) {
    setServerToken(loginToken);
    return loginToken;
  }

  // 5. Not registered — create account with server
  const registerToken = await registerWithServer(idToken, userId, firebaseUser.displayName || undefined);
  if (registerToken) {
    setServerToken(registerToken);
    return registerToken;
  }

  logger.error('ServerAuthService', 'Failed to authenticate with server');
  return null;
}
