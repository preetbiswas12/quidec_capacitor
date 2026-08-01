/**
 * Media Chunk Service
 * ────────────────────
 * Handles splitting files into 64KB chunks, sending them via Socket.IO,
 * and reassembling incoming chunks from the server relay.
 *
 * Flow:
 *   Sender → socket.emit('media-start') → server acknowledges
 *   Sender → socket.emit('media-chunk') × N → server relays each chunk
 *   Server → socket.emit('media-chunk-received') → progress updates
 *   Server → socket.emit('media-ready') → file assembled on server
 *   Receiver → stores locally in SQLite via sqliteMessageStore
 */

import { v4 as uuid } from 'uuid';
import { socketService } from './socketService';
import logger from './logger';

const CHUNK_SIZE = 64 * 1024; // 64KB — matches server config

export interface MediaUploadOptions {
  file: File | Blob;
  receiverId: string;
  conversationId?: string;
  onProgress?: (progress: number) => void;
  onStarted?: (serverFileId: string, messageId: string) => void;
  onComplete?: (fileId: string) => void;
  onError?: (error: string) => void;
}

export interface IncomingMedia {
  fileId: string;
  clientFileId?: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  chunkCount: number;
  senderId: string;
  senderUsername: string;
  messageId: string;
  thumbnail?: string;
}

class MediaChunkService {
  private uploadQueue: Map<string, {
    abort: () => void;
    progress: number;
  }> = new Map();

  private incomingBuffers: Map<string, {
    chunks: ArrayBuffer[];
    received: number;
    total: number;
    meta: IncomingMedia;
  }> = new Map();

  private incomingHandlers: Set<(media: IncomingMedia) => void> = new Set();
  private progressHandlers: Set<(fileId: string, progress: number) => void> = new Set();
  private completeHandlers: Set<(fileId: string, data: Record<string, unknown>) => void> = new Set();

  constructor() {
    this.setupListeners();
  }

  private setupListeners() {
    // ─── Incoming media announcement ────────────────────────────────────────
    socketService.onEvent<IncomingMedia>('media-incoming', (data) => {
      logger.info('MediaChunkService', `Incoming: ${data.fileName} from ${data.senderUsername}`);

      this.incomingBuffers.set(data.fileId, {
        chunks: new Array(data.chunkCount),
        received: 0,
        total: data.chunkCount,
        meta: data,
      });

      // Notify UI
      for (const handler of this.incomingHandlers) {
        handler(data);
      }
    });

    // ─── Chunk received from server relay ───────────────────────────────────
    socketService.onEvent<{ fileId: string; index: number; total: number; received: number }>('media-chunk-received', (data) => {
      const buffer = this.incomingBuffers.get(data.fileId);
      if (!buffer) return;

      const progress = data.received / data.total;
      for (const handler of this.progressHandlers) {
        handler(data.fileId, progress);
      }
    });

    // ─── File fully assembled on server ─────────────────────────────────────
    socketService.onEvent<{ fileId: string; fileName: string; mimeType: string; fileSize: number; senderId: string; storagePath: string }>('media-ready', (data) => {
      logger.info('MediaChunkService', `Ready: ${data.fileName}`);

      const buffer = this.incomingBuffers.get(data.fileId);
      if (buffer) {
        this.incomingBuffers.delete(data.fileId);
      }

      for (const handler of this.completeHandlers) {
        handler(data.fileId, data);
      }
    });

    // ─── Server requesting a missing chunk (re-send) ───────────────────────
    socketService.onEvent<{ fileId: string; index: number }>('media-chunk-request', (data) => {
      // If we have the original file data cached, re-send the chunk
      // Otherwise, the upload is already completed and this shouldn't happen
      logger.warn('MediaChunkService', `Chunk re-request for ${data.fileId} index ${data.index}`);
    });
  }

  /**
   * Register handler for incoming media announcements.
   */
  onIncoming(handler: (media: IncomingMedia) => void): () => void {
    this.incomingHandlers.add(handler);
    return () => this.incomingHandlers.delete(handler);
  }

  /**
   * Register handler for upload/download progress.
   */
  onProgress(handler: (fileId: string, progress: number) => void): () => void {
    this.progressHandlers.add(handler);
    return () => this.progressHandlers.delete(handler);
  }

  /**
   * Register handler for completed media.
   */
  onComplete(handler: (fileId: string, data: Record<string, unknown>) => void): () => void {
    this.completeHandlers.add(handler);
    return () => this.completeHandlers.delete(handler);
  }

  /**
   * Upload a file by splitting into chunks and sending via Socket.IO.
   * Returns an abort function.
   */
  async upload(options: MediaUploadOptions): Promise<string> {
    const clientFileId = uuid();
    const file = options.file;
    const chunkCount = Math.ceil(file.size / CHUNK_SIZE);

    logger.info('MediaChunkService', `Uploading ${(file as File).name || 'unknown'} (${file.size} bytes, ${chunkCount} chunks)`);

    // Generate thumbnail for images/videos
    let thumbnail: string | undefined;
    if (file.type.startsWith('image/')) {
      thumbnail = await this.generateThumbnail(file as File);
    }

    // Get duration for audio/video
    let duration: number | undefined;
    if (file.type.startsWith('audio/') || file.type.startsWith('video/')) {
      duration = await this.getMediaDuration(file as File);
    }

    // Get dimensions for images/video
    let width: number | undefined;
    let height: number | undefined;
    if (file.type.startsWith('image/') || file.type.startsWith('video/')) {
      const dims = await this.getMediaDimensions(file as File);
      width = dims?.width;
      height = dims?.height;
    }

    return new Promise<string>((resolve, reject) => {
      let _aborted = false;

      const abort = () => {
        _aborted = true;
        this.uploadQueue.delete(clientFileId);
        socketService.emit('media-cancel', { fileId: clientFileId });
      };

      this.uploadQueue.set(clientFileId, { abort, progress: 0 });

      // Wait for server acknowledgment
      const unsubStarted = socketService.onEvent<{ clientFileId: string; serverFileId: string; messageId: string }>('media-started', (data) => {
        if (data.clientFileId !== clientFileId) return;
        unsubStarted();
        unsubError();

        options.onStarted?.(data.serverFileId, data.messageId);
        this.sendChunks(clientFileId, file, chunkCount, abort, options, resolve, reject);
      });

      const unsubError = socketService.onEvent<{ fileId: string; error: string }>('media-error', (err) => {
        if (err.fileId !== clientFileId) return;
        unsubStarted();
        unsubError();
        options.onError?.(err.error || 'Upload failed');
        reject(new Error(err.error || 'Upload failed'));
      });

      // Start the upload
      socketService.emit('media-start', {
        fileId: clientFileId,
        fileName: (file as File).name || 'unknown',
        mimeType: file.type,
        fileSize: file.size,
        chunkCount,
        receiverId: options.receiverId,
        conversationId: options.conversationId,
        thumbnail,
        duration,
        width,
        height,
      });
    });
  }

  private async sendChunks(
    clientFileId: string,
    file: File | Blob,
    chunkCount: number,
    abort: () => void,
    options: MediaUploadOptions,
    resolve: (id: string) => void,
    reject: (err: Error) => void
  ) {
    try {
      for (let i = 0; i < chunkCount; i++) {
        if (!this.uploadQueue.has(clientFileId)) return;

        const start = i * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, file.size);
        const chunk = file.slice(start, end);

        // Convert to ArrayBuffer for binary emission
        const buffer = await chunk.arrayBuffer();

        socketService.emit('media-chunk', {
          fileId: clientFileId,
          index: i,
          total: chunkCount,
          chunk: buffer,
        });

        const progress = (i + 1) / chunkCount;
        this.uploadQueue.get(clientFileId)!.progress = progress;
        options.onProgress?.(progress);

        // Small delay to avoid overwhelming the socket (throttle to ~10 chunks/sec)
        if (i % 10 === 0) {
          await new Promise(r => setTimeout(r, 50));
        }
      }

      options.onComplete?.(clientFileId);
      resolve(clientFileId);
    } catch (err: unknown) {
      options.onError?.(err instanceof Error ? err.message : 'Unknown error');
      reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.uploadQueue.delete(clientFileId);
    }
  }

  /**
   * Cancel an in-progress upload.
   */
  cancelUpload(fileId: string) {
    const entry = this.uploadQueue.get(fileId);
    if (entry) {
      entry.abort();
    }
  }

  /**
   * Request missing chunks for an incoming file.
   */
  requestMissingChunks(fileId: string) {
    socketService.emit('media-request-chunks', { fileId });
  }

  /**
   * Generate a base64 thumbnail for an image file.
   */
  private async generateThumbnail(file: File): Promise<string | undefined> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const MAX_SIZE = 128;
          const ratio = Math.min(MAX_SIZE / img.width, MAX_SIZE / img.height);
          canvas.width = img.width * ratio;
          canvas.height = img.height * ratio;
          const ctx = canvas.getContext('2d');
          ctx?.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.7));
        };
        img.onerror = () => resolve(undefined);
        img.src = e.target?.result as string;
      };
      reader.onerror = () => resolve(undefined);
      reader.readAsDataURL(file);
    });
  }

  /**
   * Get duration for audio/video files.
   */
  private async getMediaDuration(file: File): Promise<number | undefined> {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const el = file.type.startsWith('video/')
        ? document.createElement('video')
        : document.createElement('audio');
      el.onloadedmetadata = () => {
        resolve(el.duration);
        URL.revokeObjectURL(url);
      };
      el.onerror = () => {
        resolve(undefined);
        URL.revokeObjectURL(url);
      };
      el.src = url;
    });
  }

  /**
   * Get width/height for image/video files.
   */
  private async getMediaDimensions(file: File): Promise<{ width: number; height: number } | undefined> {
    return new Promise((resolve) => {
      if (file.type.startsWith('image/')) {
        const img = new Image();
        img.onload = () => {
          resolve({ width: img.naturalWidth, height: img.naturalHeight });
          URL.revokeObjectURL(img.src);
        };
        img.onerror = () => resolve(undefined);
        img.src = URL.createObjectURL(file);
      } else if (file.type.startsWith('video/')) {
        const video = document.createElement('video');
        video.onloadedmetadata = () => {
          resolve({ width: video.videoWidth, height: video.videoHeight });
          URL.revokeObjectURL(video.src);
        };
        video.onerror = () => resolve(undefined);
        video.src = URL.createObjectURL(file);
      } else {
        resolve(undefined);
      }
    });
  }
}

export const mediaChunkService = new MediaChunkService();
export default mediaChunkService;
