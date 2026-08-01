/**
 * Encrypted Media Storage — .veill File Format
 *
 * All media is encrypted client-side into a single .veill file.
 * The .veill file is sent to the server (which never sees plaintext).
 * Recipient downloads the .veill file and decrypts locally.
 *
 * Flow:
 *   Sender:   binary data → encrypt → .veill file → upload to server
 *   Server:   stores .veill blob on disk (encrypted, never decrypted)
 *   Receiver: download .veill → decrypt → display
 */

import {
  writeFile as extWriteFile,
  readFile as extReadFile,
  deleteFile as extDeleteFile,
  readdir as extReaddir,
} from './externalStorage';
import {
  uploadVeillToServer,
  fetchVeillFromServer,
  deleteVeillFromServer,
  isVeillRelayConfigured,
} from './socketChunkRelay';
import {
  encryptToVeill,
  decryptVeill,
  sha256Hex,
  type VeillPayload,
} from './veillFormat';
import logger from './logger';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function toArrayBuffer(src: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(src.length);
  const out = new Uint8Array(buffer);
  out.set(src);
  return buffer;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout: ${label} after ${ms}ms`)), ms)
    ),
  ]);
}

// ─── Storage Paths ───────────────────────────────────────────────────────────
// All media lives in the app's external files directory (app-private, no MANAGE_EXTERNAL_STORAGE needed).
// Android: /storage/emulated/0/Android/data/com.veill.veill/media/...
// iOS:     <app-sandbox>/Documents/media/...
// This keeps media invisible to other apps and file managers.

const MEDIA_PATHS = {
  VEILL: 'media/veill',       // .veill encrypted container files
  METADATA: 'media/metadata', // JSON metadata for each .veill file
  CHUNKS: 'media/chunks',     // Temporary chunk storage during upload/download
};

// ─── Encrypt & Store ─────────────────────────────────────────────────────────

/**
 * Encrypt binary data into a .veill file and store locally + upload to server.
 * Returns file metadata for the message.
 */
export async function saveEncryptedMedia(
  binaryData: Uint8Array,
  mediaType: VeillPayload['mediaType'],
  mimeType: string,
  originalName: string,
  senderUserId: string,
  recipientUserId: string,
  onProgress?: (stage: string, percent?: number) => void
): Promise<{
  fileId: string;
  hash: string;
  fileSize: number;
}> {
  try {
    onProgress?.('encrypting');

    // Generate unique file ID
    const fileId = `${mediaType}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Compute hash
    const hash = await sha256Hex(binaryData);

    // Encrypt to .veill format
    const veillData = await encryptToVeill(
      binaryData,
      mediaType,
      mimeType,
      originalName,
      senderUserId,
      recipientUserId
    );

    onProgress?.('saving');

    // Store locally
    const veillPath = `${MEDIA_PATHS.VEILL}/${fileId}.veill`;
    const metadataPath = `${MEDIA_PATHS.METADATA}/${fileId}.json`;
    const metadata: VeillPayload = {
      mediaType,
      mimeType,
      originalName,
      hash,
      data: '', // Don't store plaintext data locally — just metadata
      createdAt: new Date().toISOString(),
    };

    // Convert .veill binary to base64 for Capacitor filesystem
    let binary = '';
    for (let i = 0; i < veillData.length; i += 8192) {
      binary += String.fromCharCode.apply(null, Array.from(veillData.subarray(i, i + 8192)));
    }
    const veillBase64 = btoa(binary);

    await withTimeout(
      extWriteFile(veillPath, veillBase64, 'base64'),
      10000,
      'Local FS write .veill'
    );

    await withTimeout(
      extWriteFile(metadataPath, JSON.stringify({ ...metadata, fileId }), 'utf8'),
      10000,
      'Local FS write metadata'
    );

    onProgress?.('uploading');

    // Upload to server (fire-and-forget)
    if (isVeillRelayConfigured()) {
      // Convert .veill binary to base64 for Socket.IO transfer
      let binary = '';
      for (let i = 0; i < veillData.length; i += 8192) {
        binary += String.fromCharCode.apply(null, Array.from(veillData.subarray(i, i + 8192)));
      }
      const veillBase64 = btoa(binary);

      uploadVeillToServer(veillBase64, fileId, recipientUserId, mimeType, originalName, binaryData.length)
        .then(() => logger.info('media', `☁️ .veill uploaded to server: ${fileId}`))
        .catch((err: unknown) => logger.error('media', `❌ Server upload failed: ${err instanceof Error ? err.message : String(err)}`));
    }

    onProgress?.('done');

    return { fileId, hash, fileSize: binaryData.length };
  } catch (err) {
    logger.error('media', '❌ Failed to save encrypted media:', err);
    throw err;
  }
}

// ─── Retrieve & Decrypt ──────────────────────────────────────────────────────

/**
 * Retrieve and decrypt a .veill file.
 * Checks local cache first, then fetches from server.
 */
export async function retrieveDecryptedMedia(
  fileId: string,
  recipientUserId: string,
  senderUserId: string
): Promise<{
  data: Uint8Array;
  mediaType: string;
  mimeType: string;
  originalName: string;
  hash: string;
  verified: boolean;
}> {
  let veillData: Uint8Array | null = null;

  // 1. Try local cache first
  try {
    const veillPath = `${MEDIA_PATHS.VEILL}/${fileId}.veill`;
    const file = await withTimeout(
      extReadFile(veillPath, 'base64'),
      3000,
      'Read local .veill'
    );

    // extReadFile returns base64 string
    const base64 = file;
    const binary = atob(base64);
    veillData = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      veillData[i] = binary.charCodeAt(i);
    }
  } catch {
    // Local cache miss
  }

  // 2. Fetch from server if not cached locally
  if (!veillData && isVeillRelayConfigured()) {
    try {
      logger.info('media', `📡 .veill not cached locally, fetching from server: ${fileId}`);
      const veillBase64 = await fetchVeillFromServer(fileId);
      const binary = atob(veillBase64);
      veillData = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        veillData[i] = binary.charCodeAt(i);
      }

      // Cache locally for next time (fire-and-forget)
      const veillPath = `${MEDIA_PATHS.VEILL}/${fileId}.veill`;
      let cacheBinary = '';
      for (let i = 0; i < veillData.length; i += 8192) {
        cacheBinary += String.fromCharCode.apply(null, Array.from(veillData.subarray(i, i + 8192)));
      }
      extWriteFile(veillPath, btoa(cacheBinary), 'base64').catch(() => {});
    } catch (err: unknown) {
      throw new Error(`Failed to fetch .veill from server: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!veillData) {
    throw new Error(`.veill file not found: ${fileId}`);
  }

  // 3. Decrypt
  const { payload, originalData } = await decryptVeill(veillData, recipientUserId, senderUserId);

  return {
    data: originalData,
    mediaType: payload.mediaType,
    mimeType: payload.mimeType,
    originalName: payload.originalName,
    hash: payload.hash,
    verified: true,
  };
}

// ─── Display ─────────────────────────────────────────────────────────────────

/**
 * Convert decrypted binary data to a displayable blob URL.
 */
export function createDisplayableMediaUrl(
  data: Uint8Array,
  mimeType: string
): string {
  const blob = new Blob([toArrayBuffer(data)], { type: mimeType });
  return URL.createObjectURL(blob);
}

// ─── Delete ──────────────────────────────────────────────────────────────────

/**
 * Delete local .veill file and notify server to delete.
 */
export async function deleteEncryptedMedia(fileId: string): Promise<void> {
  try {
    // Delete local
    const veillPath = `${MEDIA_PATHS.VEILL}/${fileId}.veill`;
    const metadataPath = `${MEDIA_PATHS.METADATA}/${fileId}.json`;

    try {
      await extDeleteFile(veillPath);
    } catch { /* ignore */ }

    try {
      await extDeleteFile(metadataPath);
    } catch { /* ignore */ }

    // Notify server
    if (isVeillRelayConfigured()) {
      deleteVeillFromServer(fileId);
    }

    logger.info('media', `✅ Deleted .veill: ${fileId}`);
  } catch (err) {
    logger.error('media', '❌ Failed to delete .veill:', err);
  }
}

// ─── Export ──────────────────────────────────────────────────────────────────

/**
 * Export a .veill file to the user's device as a downloadable file.
 */
export async function exportVeillFile(fileId: string): Promise<void> {
  try {
    const veillPath = `${MEDIA_PATHS.VEILL}/${fileId}.veill`;
    const base64 = await extReadFile(veillPath, 'base64');

    const blob = new Blob([base64], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `${fileId}.veill`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    logger.info('media', `📥 Exported .veill: ${fileId}`);
  } catch (err) {
    logger.error('media', '❌ Failed to export .veill:', err);
    throw err;
  }
}

// ─── Backward-compatible aliases ─────────────────────────────────────────────
// These functions existed in the old chunk-based API and are still referenced
// by mediaUploadHandler, messageDatabase, and migrationAndUtils.

export { saveEncryptedMedia as saveEncryptedMediaChunks };
export { retrieveDecryptedMedia as retrieveDecryptedMessage };
export { saveEncryptedMedia as saveEncryptedMessage };

export { sha256Hex as generateSHA256Hash };

/**
 * List all locally stored .veill file IDs.
 */
export async function listEncryptedMediaFiles(): Promise<string[]> {
  try {
    const files = await extReaddir(MEDIA_PATHS.VEILL);
    return files
      .filter((f: string) => f.endsWith('.veill'))
      .map((f: string) => f.replace('.veill', ''));
  } catch {
    return [];
  }
}
