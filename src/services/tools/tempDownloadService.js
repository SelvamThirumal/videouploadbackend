import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Memory map of generated files for secure token-based download
const downloadRegistry = new Map();

/**
 * Schedules automatic recursive directory deletion after delayMinutes (default 10m).
 */
export function scheduleDirectoryCleanup(dirPath, delayMinutes = 10) {
  const timer = setTimeout(async () => {
    try {
      if (fs.existsSync(dirPath)) {
        await fs.promises.rm(dirPath, { recursive: true, force: true });
      }
    } catch (_) {}
  }, delayMinutes * 60 * 1000);
  timer.unref?.();
}

/**
 * Registers a generated temporary file and returns a token-based download descriptor.
 */
export function registerDownload(filePath, customFileName = null) {
  const token = crypto.randomUUID();
  const fileName = customFileName || path.basename(filePath);
  downloadRegistry.set(token, {
    filePath,
    fileName,
    createdAt: Date.now()
  });

  // Auto remove registry entry after 15 minutes
  const timer = setTimeout(() => {
    downloadRegistry.delete(token);
  }, 15 * 60 * 1000);
  timer.unref?.();

  return {
    token,
    fileName,
    downloadUrl: `/api/tools/download/${token}/${encodeURIComponent(fileName)}`
  };
}

/**
 * Looks up a registered download record by token.
 */
export function getDownloadRecord(token) {
  return downloadRegistry.get(token) || null;
}
