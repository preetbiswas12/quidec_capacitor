/**
 * Socket.IO Chunk Relay
 * Replaces cloudinaryRelay for encrypted chunk storage.
 * Chunks are stored on the server via Socket.IO binary transfer.
 * Metadata is stored in Firestore (same as before).
 */

import { doc, setDoc, getDoc } from 'firebase/firestore';
import { db } from './firebase';
import { socketService } from './socketService';
import { sanitizePathComponent } from './services/shared';

const FIRESTORE_PATH = 'mediaChunkRelay';

export interface UploadResult {
  publicId: string;
  secureUrl: string;
  bytes: number;
}

interface ChunkMetadata {
  fileId: string;
  chunkIndex: number;
  totalChunks: number;
  chunkHash: string;
  chunkSize: number;
  mediaType: string;
  originalName?: string;
  timestamp: number;
  keyVersion?: number;
  encryption: {
    algorithm: string;
    iv: string;
    salt: string;
  };
}

/**
 * Upload an encrypted chunk to the server via Socket.IO.
 * The server stores it temporarily until the recipient downloads it.
 */
export async function uploadChunkToServer(
  chunkDataBase64: string,
  fileId: string,
  chunkIndex: number
): Promise<UploadResult> {
  const path = `${sanitizePathComponent(fileId)}/chunk_${chunkIndex}`;

  // Emit chunk to server — server stores it temporarily
  socketService.emit('chunk-relay-upload', {
    path,
    fileId,
    chunkIndex,
    data: chunkDataBase64,
  });

  return {
    publicId: path,
    secureUrl: `socket://${path}`,
    bytes: chunkDataBase64.length,
  };
}

/**
 * Upload chunk metadata to Firestore.
 * Receiver fetches this to know totalChunks, mediaType, encryption params.
 */
export async function uploadChunkMetadata(
  chunksMetadata: ChunkMetadata[],
  fileId: string
): Promise<UploadResult> {
  const path = `${FIRESTORE_PATH}/${sanitizePathComponent(fileId)}`;

  await setDoc(doc(db, path), {
    metadata: JSON.stringify(chunksMetadata),
    fileId,
    chunkCount: chunksMetadata.length,
    updatedAt: Date.now(),
  });

  return {
    publicId: path,
    secureUrl: `firestore://${path}`,
    bytes: JSON.stringify(chunksMetadata).length,
  };
}

/**
 * Fetch a chunk from the server via Socket.IO request.
 * Returns base64-encoded encrypted chunk data.
 */
export async function fetchChunkFromServer(
  fileId: string,
  chunkIndex: number
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsub();
      reject(new Error(`Chunk fetch timeout for ${fileId}/${chunkIndex}`));
    }, 15000);

    const unsub = socketService.on('chunk-relay-data', (data: any) => {
      if (data.fileId === fileId && data.chunkIndex === chunkIndex) {
        clearTimeout(timeout);
        unsub();
        resolve(data.data);
      }
    });

    socketService.emit('chunk-relay-request', {
      fileId,
      chunkIndex,
    });
  });
}

/**
 * Fetch chunk metadata from Firestore.
 * Returns the full metadata array for all chunks.
 */
export async function fetchMetadataFromServer(
  fileId: string
): Promise<ChunkMetadata[]> {
  const path = `${FIRESTORE_PATH}/${sanitizePathComponent(fileId)}`;
  const snap = await getDoc(doc(db, path));

  if (!snap.exists()) {
    throw new Error(`Metadata not found for ${fileId}`);
  }

  const data = snap.data();
  return JSON.parse(data.metadata);
}

/**
 * Check if the Socket.IO chunk relay is available.
 */
export function isChunkRelayConfigured(): boolean {
  return socketService.isConnected();
}

/**
 * Delete chunks from server (fire-and-forget after local cache confirmed).
 */
export async function deleteChunksFromServer(fileId: string): Promise<void> {
  socketService.emit('chunk-relay-delete', { fileId });
}

/**
 * Delete multiple file chunks from server.
 */
export async function deleteMultipleFileChunks(fileIds: string[]): Promise<void> {
  for (const fileId of fileIds) {
    socketService.emit('chunk-relay-delete', { fileId });
  }
}

/**
 * Get the server path for a chunk (for logging/debugging).
 */
export function getChunkServerPath(fileId: string, chunkIndex: number): string {
  return `${FIRESTORE_PATH}/${sanitizePathComponent(fileId)}/chunk_${chunkIndex}`;
}
