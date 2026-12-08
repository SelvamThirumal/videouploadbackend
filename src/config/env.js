import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from server directory
const envPath = path.resolve(__dirname, '../../.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

function canExecuteBinary(binPath) {
  try {
    const res = spawnSync(binPath, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 2000 });
    return res.status === 0;
  } catch (_) {
    return false;
  }
}

// Helper to auto-locate ffmpeg/ffprobe on Windows, Linux/Render, or bundled static packages
function resolveBinary(binaryName) {
  // 1. If explicitly set in environment as a valid path
  const envVal = process.env[binaryName.toUpperCase() + '_PATH'];
  if (envVal && fs.existsSync(envVal)) return envVal;

  // 2. Check WinGet / standard Windows installation folder
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) {
      const wingetDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
      if (fs.existsSync(wingetDir)) {
        try {
          const pkgs = fs.readdirSync(wingetDir);
          for (const pkg of pkgs) {
            if (pkg.toLowerCase().includes('ffmpeg')) {
              const pkgPath = path.join(wingetDir, pkg);
              const subdirs = fs.readdirSync(pkgPath);
              for (const sub of subdirs) {
                const binPath = path.join(pkgPath, sub, 'bin', `${binaryName}.exe`);
                if (fs.existsSync(binPath)) return binPath;
              }
            }
          }
        } catch (_) {}
      }
    }
    const standardC = `C:\\ffmpeg\\bin\\${binaryName}.exe`;
    if (fs.existsSync(standardC)) return standardC;
  }

  // 3. Check if binary is available on system PATH (e.g., Docker / local install)
  const candidate = envVal || binaryName;
  if (canExecuteBinary(candidate)) return candidate;

  // 4. Fallback to bundled ffmpeg-static / ffprobe-static (essential for Render/cloud deployments)
  try {
    if (binaryName === 'ffmpeg') {
      const ffmpegStatic = require('ffmpeg-static');
      if (ffmpegStatic && fs.existsSync(ffmpegStatic)) return ffmpegStatic;
    } else if (binaryName === 'ffprobe') {
      const ffprobeStatic = require('ffprobe-static');
      if (ffprobeStatic?.path && fs.existsSync(ffprobeStatic.path)) return ffprobeStatic.path;
    }
  } catch (_) {}

  // Final fallback
  return candidate;
}

function getOptimalConcurrency() {
  if (process.env.MAX_CONCURRENT_MERGES) {
    return parseInt(process.env.MAX_CONCURRENT_MERGES, 10);
  }
  const cpuCount = os.cpus()?.length || 2;
  const freeMemGB = (os.freemem() || 0) / (1024 * 1024 * 1024);
  const totalMemGB = (os.totalmem() || 0) / (1024 * 1024 * 1024);
  // Keep server responsive without exhausting CPU/RAM (e.g. Render 512MB-2GB containers):
  if (totalMemGB <= 2.5 || freeMemGB < 2 || cpuCount <= 2) return 1;
  if (cpuCount <= 4) return 2;
  if (cpuCount <= 8) return 3;
  return 4;
}

export const config = {
  port: parseInt(process.env.PORT || '5000', 10),
  mongoUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/video_merger',
  clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',
  // 1 TB = 1,048,576 MB (or from MAX_BATCH_SIZE_GB * 1024 or MAX_BATCH_SIZE_MB)
  maxBatchSizeMB: process.env.MAX_BATCH_SIZE_GB
    ? parseInt(process.env.MAX_BATCH_SIZE_GB, 10) * 1024
    : parseInt(process.env.MAX_BATCH_SIZE_MB || '1048576', 10), // 1 TB default
  maxFilesPerBatch: parseInt(process.env.MAX_FILES_PER_BATCH || '10000', 10),
  fileRetentionMinutes: parseInt(process.env.FILE_RETENTION_MINUTES || '10', 10), // 10 min after outputs ready
  tempFileRetentionMinutes: parseInt(process.env.TEMP_FILE_RETENTION_MINUTES || '60', 10), // 60 min for abandoned uploads
  tempDir: path.resolve(__dirname, '../../', process.env.TEMP_DIR || './temp'),
  ffmpegPath: resolveBinary('ffmpeg'),
  ffprobePath: resolveBinary('ffprobe'),
  maxConcurrentMerges: getOptimalConcurrency(),
  ffmpegVideoEncoder: process.env.FFMPEG_VIDEO_ENCODER || 'auto',
  ffmpegPreset: process.env.FFMPEG_PRESET || 'veryfast',
  ffmpegCrf: parseInt(process.env.FFMPEG_CRF || '18', 10),
  fiveMinuteTargetSeconds: parseInt(process.env.FIVE_MINUTE_TARGET_SECONDS || '300', 10),
  minFreeDiskSpaceMB: parseInt(process.env.MIN_FREE_DISK_SPACE_MB || '500', 10)
};

// Ensure tempDir exists
if (!fs.existsSync(config.tempDir)) {
  fs.mkdirSync(config.tempDir, { recursive: true });
}

export function validateEnv() {
  const sizeFormatted = config.maxBatchSizeMB >= 1048576
    ? `${(config.maxBatchSizeMB / 1048576).toFixed(1)} TB`
    : config.maxBatchSizeMB >= 1024
    ? `${(config.maxBatchSizeMB / 1024).toFixed(0)} GB`
    : `${config.maxBatchSizeMB} MB`;

  console.log('--- FASTBATCH Configuration ---');
  console.log(`Port: ${config.port}`);
  console.log(`MongoDB URI: ${config.mongoUri}`);
  console.log(`Client URL: ${config.clientUrl}`);
  console.log(`Max Batch Size: ${sizeFormatted} (${config.maxBatchSizeMB} MB)`);
  console.log(`Max Files Per Batch: ${config.maxFilesPerBatch}`);
  console.log(`Output Retention: ${config.fileRetentionMinutes} minutes after completion`);
  console.log(`Temp Directory: ${config.tempDir}`);
  console.log(`Max Concurrent Merges: ${config.maxConcurrentMerges} worker(s)`);
  console.log(`FFmpeg Video Encoder: ${config.ffmpegVideoEncoder}`);
  console.log(`FFmpeg CPU Preset: ${config.ffmpegPreset}`);
  console.log(`5-Minute Target: ${config.fiveMinuteTargetSeconds}s`);
  console.log('-------------------------------');
}
