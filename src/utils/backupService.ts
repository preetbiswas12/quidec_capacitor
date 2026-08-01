/**
 * Backup Service — encrypted export/import with master password
 * ─────────────────────────────────────────────────────────────
 * Exports all local data (SQLite DB + ECDH keys + metadata) into
 * a single AES-256-GCM encrypted file. The encryption key is derived
 * from a user-chosen master password via PBKDF2.
 *
 * Backup scope:
 *   - SQLite database (qchat_messages.db) — messages + call history
 *   - ECDH private/public keys (encrypted at rest already)
 *   - E2EE storage salt
 *   - SQLite encryption salt
 *
 * Encryption:
 *   master_password → PBKDF2(salt, 600_000, SHA-256) → AES-256-GCM key
 *   Backup file = salt (16 bytes) + iv (12 bytes) + ciphertext + authTag
 *
 * The backup file format is a single binary blob written as base64 to
 * external storage. On Android it lands in getExternalFilesDir()/backups/.
 */

import { Preferences } from '@capacitor/preferences';
import { Filesystem, Directory } from '@capacitor/filesystem';

// ─── Constants ──────────────────────────────────────────────────────────────

const BACKUP_DIR = 'backups';
const BACKUP_FILENAME = 'veill_backup';
const PBKDF2_ITERATIONS = 600_000;

// ─── Helpers ────────────────────────────────────────────────────────────────

function bufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 8192)));
  }
  return btoa(binary);
}

function base64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function concat(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const buffer = new ArrayBuffer(total);
  const out = new Uint8Array(buffer);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// ─── Key Derivation ─────────────────────────────────────────────────────────

async function deriveKeyFromPassword(
  password: string,
  salt: Uint8Array<ArrayBuffer>
): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// ─── Backup Data Structure ──────────────────────────────────────────────────

interface BackupPayload {
  version: 1;
  createdAt: string;
  userId: string;
  sqliteDb: string;           // base64-encoded raw SQLite file
  sqliteSalt: string;         // base64
  preferences: Record<string, string>;  // E2EE keys + salts
}

// ─── Collect Preferences ────────────────────────────────────────────────────

const PREFERENCE_KEYS_TO_BACKUP = [
  'e2ee_storage_salt',
  'quidec_sqlite_salt',
  'encryption_key_version_v1',
  'encryption_last_rotation_v1',
];

async function collectE2EEPreferences(userId: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};

  // Fixed keys
  for (const key of PREFERENCE_KEYS_TO_BACKUP) {
    const { value } = await Preferences.get({ key });
    if (value) result[key] = value;
  }

  // Per-user E2EE keys (private, public, IVs)
  for (const prefix of ['e2ee_privkey_', 'e2ee_privkey_iv_', 'e2ee_pubkey_']) {
    const { value } = await Preferences.get({ key: `${prefix}${userId}` });
    if (value) result[`${prefix}${userId}`] = value;
  }

  return result;
}

async function restorePreferences(prefs: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(prefs)) {
    await Preferences.set({ key, value });
  }
}

// ─── Export (Backup) ────────────────────────────────────────────────────────

export interface BackupResult {
  success: boolean;
  filePath?: string;
  size?: number;
  error?: string;
}

/**
 * Create an encrypted backup of all local data.
 * @param password  Master password to encrypt the backup
 * @param userId    Current user ID (to locate E2EE keys)
 */
export async function createBackup(
  password: string,
  userId: string
): Promise<BackupResult> {
  try {
    // 1. Read the SQLite database file
    let sqliteDbBase64: string;
    try {
      const { data } = await Filesystem.readFile({
        path: 'qchat_messages.db',
        directory: Directory.Data,
      });
      sqliteDbBase64 = typeof data === 'string' ? data : bufferToBase64(await (data as Blob).arrayBuffer());
    } catch {
      // DB may not exist yet
      sqliteDbBase64 = '';
    }

    // 2. Read SQLite encryption salt
    const { value: sqliteSalt } = await Preferences.get({ key: 'quidec_sqlite_salt' });

    // 3. Collect E2EE preferences
    const preferences = await collectE2EEPreferences(userId);

    // 4. Build the payload
    const payload: BackupPayload = {
      version: 1,
      createdAt: new Date().toISOString(),
      userId,
      sqliteDb: sqliteDbBase64,
      sqliteSalt: sqliteSalt || '',
      preferences,
    };

    const plaintext = new TextEncoder().encode(JSON.stringify(payload));

    // 5. Derive encryption key from master password
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKeyFromPassword(password, salt);
    const iv = crypto.getRandomValues(new Uint8Array(12));

    // 6. Encrypt
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      plaintext
    );

    // 7. Assemble: salt (16) + iv (12) + ciphertext (includes auth tag)
    const combined = concat(salt, iv, new Uint8Array(ciphertext));
    const b64 = bufferToBase64(combined.buffer as ArrayBuffer);

    // 8. Write to filesystem
    const backupPath = `${BACKUP_FILENAME}_${Date.now()}.vbackup`;
    await Filesystem.mkdir({ path: BACKUP_DIR, directory: Directory.Data, recursive: true });
    await Filesystem.writeFile({
      path: `${BACKUP_DIR}/${backupPath}`,
      data: b64,
      directory: Directory.Data,
    });

    const sizeBytes = b64.length * 0.75; // approximate decoded size
    return { success: true, filePath: backupPath, size: sizeBytes };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

// ─── Import (Restore) ───────────────────────────────────────────────────────

export interface RestoreResult {
  success: boolean;
  userId?: string;
  messageCount?: number;
  error?: string;
}

/**
 * Restore data from an encrypted backup file.
 * @param password       Master password that encrypted the backup
 * @param backupFileData Base64-encoded backup file content
 */
export async function restoreBackup(
  password: string,
  backupFileData: string
): Promise<RestoreResult> {
  try {
    // 1. Decode the backup blob
    const combined = new Uint8Array(base64ToBuffer(backupFileData));

    // 2. Extract salt, iv, ciphertext
    if (combined.length < 28) {
      return { success: false, error: 'Invalid backup file: too short' };
    }
    const salt = combined.slice(0, 16);
    const iv = combined.slice(16, 28);
    const ciphertext = combined.slice(28);

    // 3. Derive key from password
    const key = await deriveKeyFromPassword(password, salt);

    // 4. Decrypt
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ciphertext
      );
    } catch {
      return { success: false, error: 'Decryption failed — wrong password or corrupted backup' };
    }

    // 5. Parse payload
    const json = new TextDecoder().decode(plaintext);
    const payload: BackupPayload = JSON.parse(json);

    if (payload.version !== 1) {
      return { success: false, error: `Unsupported backup version: ${payload.version}` };
    }

    // 6. Restore SQLite database
    if (payload.sqliteDb) {
      await Filesystem.writeFile({
        path: 'qchat_messages.db',
        data: payload.sqliteDb,
        directory: Directory.Data,
      });
    }

    // 7. Restore preferences (E2EE keys + salts)
    if (payload.preferences) {
      await restorePreferences(payload.preferences);
    }

    // 8. Count messages in the restored DB
    let messageCount = 0;
    try {
      // The DB will be re-initialized on next app load
      // Parse the backup to count messages
      const { default: initSqlJs } = await import('sql.js');
      const SQL = await initSqlJs({
        locateFile: (file: string) => {
          if (file.endsWith('.wasm')) return '/sql-wasm-browser.wasm';
          return file;
        },
      });
      const dbData = new Uint8Array(base64ToBuffer(payload.sqliteDb));
      const sqlDb = new SQL.Database(dbData);
      const result = sqlDb.exec('SELECT COUNT(*) FROM messages');
      messageCount = result[0]?.values[0]?.[0] as number || 0;
      sqlDb.close();
    } catch {
      // Non-critical — we restored the file, count is informational
    }

    return {
      success: true,
      userId: payload.userId,
      messageCount,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

// ─── Backup Management ──────────────────────────────────────────────────────

export interface BackupInfo {
  filename: string;
  size: number;
  createdAt: string;
}

/**
 * List all existing backup files.
 */
export async function listBackups(): Promise<BackupInfo[]> {
  try {
    const { files } = await Filesystem.readdir({
      path: BACKUP_DIR,
      directory: Directory.Data,
    });
    const backups: BackupInfo[] = [];
    for (const file of files) {
      const name = typeof file === 'string' ? file : file.name || '';
      if (name.endsWith('.vbackup')) {
        const { size } = await Filesystem.stat({
          path: `${BACKUP_DIR}/${name}`,
          directory: Directory.Data,
        });
        backups.push({
          filename: name,
          size: size || 0,
          createdAt: '', // extracted from filename timestamp
        });
      }
    }
    return backups.sort((a, b) => b.filename.localeCompare(a.filename));
  } catch {
    return [];
  }
}

/**
 * Read a backup file's content (base64) for restore.
 */
export async function readBackupFile(filename: string): Promise<string | null> {
  try {
    const { data } = await Filesystem.readFile({
      path: `${BACKUP_DIR}/${filename}`,
      directory: Directory.Data,
    });
    return typeof data === 'string' ? data : bufferToBase64(await (data as Blob).arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Delete a backup file.
 */
export async function deleteBackup(filename: string): Promise<boolean> {
  try {
    await Filesystem.deleteFile({
      path: `${BACKUP_DIR}/${filename}`,
      directory: Directory.Data,
    });
    return true;
  } catch {
    return false;
  }
}
