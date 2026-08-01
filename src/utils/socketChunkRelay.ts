/**
 * Socket.IO .veill File Relay
 * Replaces the old chunk relay system.
 * Sends encrypted .veill files via Socket.IO.
 * Server stores .veill blobs on disk — never sees plaintext.
 *
 * Uses Socket.IO ack callback (not event) for upload confirmation.
 */

import { socketService } from './socketService';

/**
 * Upload a .veill file to the server via Socket.IO.
 * The .veill file is already encrypted client-side.
 * Server responds via ack callback — no separate event needed.
 */
export async function uploadVeillToServer(
  veillDataBase64: string,
  fileId: string,
  recipientUid: string,
  mimeType: string,
  fileName: string,
  fileSize: number
): Promise<{ success: boolean; fileId: string }> {
  const response = await socketService.request('veill-upload', {
    fileId,
    recipientUid,
    mimeType,
    fileName,
    fileSize,
    data: veillDataBase64,
  }, 30_000) as { success: boolean; fileId: string; error?: string };

  if (!response.success) {
    throw new Error(response.error || 'veill-upload failed');
  }

  return response;
}

/**
 * Request a .veill file from the server.
 * Returns the base64-encoded .veill data.
 */
export async function fetchVeillFromServer(fileId: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsub();
      reject(new Error(`veill-request timeout for ${fileId}`));
    }, 15000);

    const unsub = socketService.on('veill-receive', (data: unknown) => {
      const d = data as Record<string, unknown>;
      if (d.fileId === fileId) {
        clearTimeout(timeout);
        unsub();
        resolve(d.data as string);
      }
    });

    socketService.emit('veill-request', { fileId });
  });
}

/**
 * Delete a .veill file from the server after local cache confirmed.
 */
export function deleteVeillFromServer(fileId: string): void {
  socketService.emit('veill-delete', { fileId });
}

/**
 * Check if the Socket.IO relay is available.
 */
export function isVeillRelayConfigured(): boolean {
  return socketService.connected ?? false;
}
