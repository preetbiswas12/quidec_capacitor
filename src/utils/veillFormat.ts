/**
 * .veill File Format — End-to-End Encrypted Media Container
 *
 * Binary format:
 *   Bytes 0-4:   Magic "VEILL" (5 bytes)
 *   Byte 5:      Version uint8 = 1
 *   Bytes 6-17:  IV (12 bytes, AES-GCM nonce)
 *   Bytes 18+:   Ciphertext (AES-256-GCM encrypted payload)
 *                 WebCrypto appends 16-byte GCM auth tag automatically
 *
 * Encrypted payload (after decryption):
 *   { mediaType, mimeType, originalName, hash, data, createdAt }
 *
 * Encryption key: ECDH session key derived from user key pairs.
 * Server never sees plaintext, IV, or encryption key.
 */

import { getSessionKey, ensureKeyPair } from './e2ee';
import logger from './logger';

// ─── Constants ───────────────────────────────────────────────────────────────

const MAGIC = new Uint8Array([0x56, 0x45, 0x49, 0x4C, 0x4C]); // "VEILL"
const FORMAT_VERSION = 1;
const IV_LENGTH = 12;

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

function toArrayBuffer(src: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(src.length);
  const out = new Uint8Array(buffer);
  out.set(src);
  return buffer;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface VeillPayload {
  mediaType: 'image' | 'video' | 'audio' | 'message' | 'document';
  mimeType: string;
  originalName: string;
  hash: string; // SHA-256 hex of original data
  data: string; // Base64-encoded original bytes
  createdAt: string;
}

export interface VeillDecryptResult {
  payload: VeillPayload;
  originalData: Uint8Array;
}

// ─── SHA-256 Hash ────────────────────────────────────────────────────────────

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', toArrayBuffer(data));
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ─── Encrypt → .veill File ───────────────────────────────────────────────────

/**
 * Encrypt binary data into a .veill file.
 * Returns the raw .veill file bytes (Uint8Array).
 *
 * Flow:
 *   1. Ensure sender has ECDH key pair
 *   2. Derive ECDH session key with recipient
 *   3. Build payload JSON (metadata + base64 data)
 *   4. Encrypt payload with AES-256-GCM using session key
 *   5. Wrap in .veill binary format
 */
export async function encryptToVeill(
  binaryData: Uint8Array,
  mediaType: VeillPayload['mediaType'],
  mimeType: string,
  originalName: string,
  senderUserId: string,
  recipientUserId: string
): Promise<Uint8Array> {
  // 1. Ensure key pair exists
  await ensureKeyPair(senderUserId);

  // 2. Derive session key
  const sessionKey = await getSessionKey(senderUserId, recipientUserId);
  if (!sessionKey) {
    throw new Error('No ECDH session key — cannot encrypt .veill file');
  }

  // 3. Compute hash
  const hash = await sha256Hex(binaryData);

  // 4. Build payload
  const payload: VeillPayload = {
    mediaType,
    mimeType,
    originalName,
    hash,
    data: bufferToBase64(toArrayBuffer(binaryData)),
    createdAt: new Date().toISOString(),
  };

  const payloadJson = new TextEncoder().encode(JSON.stringify(payload));

  // 5. Encrypt with AES-256-GCM
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    sessionKey,
    toArrayBuffer(payloadJson)
  );

  // 6. Build .veill binary
  //    [magic:5] [version:1] [iv:12] [ciphertext+N:remaining]
  const encryptedBytes = new Uint8Array(encrypted);
  const veillFile = new Uint8Array(5 + 1 + IV_LENGTH + encryptedBytes.length);
  veillFile.set(MAGIC, 0);
  veillFile[5] = FORMAT_VERSION;
  veillFile.set(iv, 6);
  veillFile.set(encryptedBytes, 6 + IV_LENGTH);

  logger.info('veill', `.veill file created: ${mediaType} (${veillFile.length} bytes, ${originalName})`);
  return veillFile;
}

// ─── Decrypt .veill File ─────────────────────────────────────────────────────

/**
 * Decrypt a .veill file back to original data.
 * Returns the decoded payload and raw binary data.
 *
 * Flow:
 *   1. Parse .veill binary header
 *   2. Derive ECDH session key
 *   3. Decrypt payload with AES-256-GCM
 *   4. Verify SHA-256 hash
 *   5. Return decoded data
 */
export async function decryptVeill(
  veillFile: Uint8Array,
  recipientUserId: string,
  senderUserId: string
): Promise<VeillDecryptResult> {
  // 1. Validate magic
  if (veillFile.length < 5 + 1 + IV_LENGTH) {
    throw new Error('Invalid .veill file: too short');
  }
  for (let i = 0; i < 5; i++) {
    if (veillFile[i] !== MAGIC[i]) {
      throw new Error('Invalid .veill file: bad magic bytes');
    }
  }

  // 2. Parse header
  const version = veillFile[5];
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported .veill version: ${version}`);
  }

  const iv = veillFile.slice(6, 6 + IV_LENGTH);
  const ciphertext = veillFile.slice(6 + IV_LENGTH);

  // 3. Derive session key (recipient decrypts with sender's public key)
  const sessionKey = await getSessionKey(recipientUserId, senderUserId);
  if (!sessionKey) {
    throw new Error('No ECDH session key — cannot decrypt .veill file');
  }

  // 4. Decrypt
  let decrypted: ArrayBuffer;
  try {
    decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      sessionKey,
      toArrayBuffer(ciphertext)
    );
  } catch {
    throw new Error('Decryption failed — wrong key or corrupted file');
  }

  // 5. Parse payload
  const payloadJson = new TextDecoder().decode(decrypted);
  const payload: VeillPayload = JSON.parse(payloadJson);

  // 6. Decode data
  const originalData = new Uint8Array(base64ToBuffer(payload.data));

  // 7. Verify hash
  const computedHash = await sha256Hex(originalData);
  if (computedHash !== payload.hash) {
    logger.warn('veill', `.veill hash mismatch! File may be corrupted.`);
  }

  logger.info('veill', `.veill file decrypted: ${payload.mediaType} (${originalData.length} bytes, ${payload.originalName})`);
  return { payload, originalData };
}

// ─── Export / Download ───────────────────────────────────────────────────────

/**
 * Export a .veill file to the user's device (download).
 */
export function downloadVeillFile(
  veillData: Uint8Array,
  fileName: string
): void {
  const blob = new Blob([toArrayBuffer(veillData)], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = fileName.endsWith('.veill') ? fileName : `${fileName}.veill`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  logger.info('veill', `.veill file exported: ${fileName}`);
}

/**
 * Import a .veill file from the user's device (file picker).
 */
export function importVeillFile(): Promise<{ file: File; data: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.veill';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        reject(new Error('No file selected'));
        return;
      }
      if (!file.name.endsWith('.veill')) {
        reject(new Error('Not a .veill file'));
        return;
      }
      const buffer = await file.arrayBuffer();
      resolve({ file, data: new Uint8Array(buffer) });
    };
    input.click();
  });
}
