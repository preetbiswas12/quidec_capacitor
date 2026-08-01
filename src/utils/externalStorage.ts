/**
 * External Storage Plugin — native bridge
 * ─────────────────────────────────────────
 * Provides file I/O for the app's external files directory on Android.
 * Path: /storage/emulated/0/Android/data/<packageName>/media/
 *
 * On iOS/web: falls back to @capacitor/filesystem (Directory.Data).
 *
 * WHY THIS EXISTS:
 * Capacitor's Filesystem plugin only supports Directory.Data (internal) and
 * shared directories (Documents, Downloads). It has no constant for
 * context.getExternalFilesDir(), which maps to Android/data/<pkg>/.
 * This plugin fills that gap with direct Java file I/O.
 */

import { registerPlugin } from '@capacitor/core';

interface ExternalStorageNative {
  getExternalMediaPath(): Promise<{ path: string }>;
  writeFile(opts: { path: string; data: string; encoding?: string }): Promise<{ uri: string }>;
  readFile(opts: { path: string; encoding?: string }): Promise<{ data: string }>;
  deleteFile(opts: { path: string }): Promise<void>;
  mkdir(opts: { path: string }): Promise<void>;
  readdir(opts: { path: string }): Promise<{ files: string[] }>;
  stat(opts: { path: string }): Promise<{ exists: boolean; size?: number; isFile?: boolean; isDirectory?: boolean }>;
}

const Native = registerPlugin<ExternalStorageNative>('ExternalStorage');

// ─── Platform detection ──────────────────────────────────────────────────────

let _isAndroid: boolean | null = null;

function isAndroid(): boolean {
  if (_isAndroid !== null) return _isAndroid;
  _isAndroid =
    typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);
  return _isAndroid;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Get the external media directory path.
 * Android: /storage/emulated/0/Android/data/<pkg>/media/
 * iOS/web: Documents/media/ (via Capacitor Filesystem)
 */
export async function getExternalMediaPath(): Promise<string> {
  if (isAndroid()) {
    const result = await Native.getExternalMediaPath();
    return result.path;
  }
  // iOS/web fallback
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const dir = await Filesystem.getUri({ path: 'media', directory: Directory.Documents });
  return dir.uri;
}

/**
 * Write a file to external storage.
 * @param relativePath  Path relative to the media directory (e.g. "veill/abc.veill")
 * @param data          Base64-encoded data (default) or UTF-8 string
 * @param encoding      "base64" (default) or "utf8"
 */
export async function writeFile(
  relativePath: string,
  data: string,
  encoding: 'base64' | 'utf8' = 'base64'
): Promise<void> {
  if (isAndroid()) {
    await Native.writeFile({ path: relativePath, data, encoding });
    return;
  }
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  await Filesystem.writeFile({
    path: `media/${relativePath}`,
    data,
    directory: Directory.Data,
    recursive: true,
    encoding: encoding === 'utf8' ? Encoding.UTF8 : undefined,
  });
}

/**
 * Read a file from external storage.
 * @param relativePath  Path relative to the media directory
 * @param encoding      "base64" (default) or "utf8"
 */
export async function readFile(
  relativePath: string,
  encoding: 'base64' | 'utf8' = 'base64'
): Promise<string> {
  if (isAndroid()) {
    const result = await Native.readFile({ path: relativePath, encoding });
    return result.data;
  }
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  const file = await Filesystem.readFile({
    path: `media/${relativePath}`,
    directory: Directory.Data,
    encoding: encoding === 'utf8' ? Encoding.UTF8 : undefined,
  });
  return file.data as string;
}

/**
 * Delete a file from external storage.
 */
export async function deleteFile(relativePath: string): Promise<void> {
  if (isAndroid()) {
    await Native.deleteFile({ path: relativePath });
    return;
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  await Filesystem.deleteFile({
    path: `media/${relativePath}`,
    directory: Directory.Data,
  });
}

/**
 * Create a directory (recursive) in external storage.
 */
export async function mkdir(relativePath: string): Promise<void> {
  if (isAndroid()) {
    await Native.mkdir({ path: relativePath });
    return;
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  await Filesystem.mkdir({
    path: `media/${relativePath}`,
    directory: Directory.Data,
    recursive: true,
  });
}

/**
 * List files in a directory under external storage.
 */
export async function readdir(relativePath: string = '.'): Promise<string[]> {
  if (isAndroid()) {
    const result = await Native.readdir({ path: relativePath });
    return result.files;
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const dir = await Filesystem.readdir({
    path: relativePath === '.' ? 'media' : `media/${relativePath}`,
    directory: Directory.Data,
  });
  return dir.files.map((f: string | { name: string }) => (typeof f === 'string' ? f : f.name || ''));
}

/**
 * Check if a file exists and get its stats.
 */
export async function stat(
  relativePath: string
): Promise<{ exists: boolean; size?: number; isFile?: boolean; isDirectory?: boolean }> {
  if (isAndroid()) {
    return await Native.stat({ path: relativePath });
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  try {
    const info = await Filesystem.stat({
      path: `media/${relativePath}`,
      directory: Directory.Data,
    });
    return { exists: true, size: info.size, isFile: info.type === 'file', isDirectory: info.type === 'directory' };
  } catch {
    return { exists: false };
  }
}
