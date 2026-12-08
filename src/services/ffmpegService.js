import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config/env.js';

/**
 * Executes a command and captures stdout/stderr JSON or text safely.
 */
function execAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true, ...options });
    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to execute ${cmd}: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Process ${cmd} exited with code ${code}. Stderr: ${stderr.slice(-500)}`));
      }
    });

    if (options.abortSignal) {
      options.abortSignal.addEventListener('abort', () => {
        try {
          proc.kill('SIGTERM');
        } catch (_) {}
      });
    }
  });
}

/**
 * Parses a rational frame rate string (e.g. '30000/1001', '60/1') into numeric FPS.
 */
function parseStreamFps(videoStream) {
  const candidates = [videoStream?.avg_frame_rate, videoStream?.r_frame_rate].filter(Boolean);
  for (const raw of candidates) {
    if (raw === '0/0') continue;
    const parts = raw.split('/');
    let val = 0;
    if (parts.length === 2 && Number(parts[1]) > 0) {
      val = Number(parts[0]) / Number(parts[1]);
    } else {
      val = Number(raw) || 0;
    }
    if (Number.isFinite(val) && val > 0 && val <= 240) {
      return { fps: Math.round(val * 1000) / 1000, fpsRational: raw };
    }
  }
  return { fps: 0, fpsRational: '' };
}

/**
 * Inspects a video file using ffprobe.
 * @param {string} filePath 
 * @returns {Promise<{
 *   duration: number,
 *   width: number,
 *   height: number,
 *   videoCodec: string,
 *   videoProfile: string,
 *   videoTimeBase: string,
 *   sar: string,
 *   fpsRational: string,
 *   audioCodec: string,
 *   audioSampleRate: number,
 *   audioChannels: number,
 *   audioChannelLayout: string,
 *   audioTimeBase: string,
 *   fps: number,
 *   pixFmt: string,
 *   hasAudio: boolean,
 *   fileSize: number,
 *   isValid: boolean,
 *   probeError?: string
 * }>}
 */
/**
 * Extracts normalized rotation angle (0, 90, 180, 270) from FFprobe stream tags or side data.
 */
function parseStreamRotation(videoStream) {
  let rawRotate = videoStream?.tags?.rotate;
  if (rawRotate === undefined && Array.isArray(videoStream?.side_data_list)) {
    const dm = videoStream.side_data_list.find((sd) => sd && sd.rotation !== undefined);
    if (dm) rawRotate = dm.rotation;
  }
  const num = Math.round(Number(rawRotate) || 0);
  if (!Number.isFinite(num)) return 0;
  return ((num % 360) + 360) % 360;
}

export async function probeVideo(filePath) {
  const stat = await fs.promises.stat(filePath);
  const args = [
    '-v', 'error',
    '-analyzeduration', '1000000',
    '-probesize', '1000000',
    '-show_entries', 'stream=codec_name,codec_type,width,height,r_frame_rate,avg_frame_rate,pix_fmt,sample_rate,channels,channel_layout,time_base,sample_aspect_ratio,profile:stream_tags=rotate:stream_side_data=rotation',
    '-show_entries', 'format=duration,size',
    '-of', 'json',
    filePath
  ];

  try {
    const { stdout } = await execAsync(config.ffprobePath, args);
    const data = JSON.parse(stdout);

    const streams = data.streams || [];
    const format = data.format || {};

    const videoStream = streams.find(s => s.codec_type === 'video');
    const audioStream = streams.find(s => s.codec_type === 'audio');

    const { fps, fpsRational } = parseStreamFps(videoStream);
    const duration = parseFloat(format.duration || '0') || 0;
    const audioSampleRate = parseInt(audioStream?.sample_rate || '0', 10) || 0;
    const audioChannels = parseInt(audioStream?.channels || '0', 10) || 0;
    const rawWidth = videoStream?.width || 0;
    const rawHeight = videoStream?.height || 0;
    const rotation = parseStreamRotation(videoStream);
    const isSwappedOrientation = rotation === 90 || rotation === 270;
    const width = isSwappedOrientation ? rawHeight : rawWidth;
    const height = isSwappedOrientation ? rawWidth : rawHeight;
    const videoCodec = videoStream?.codec_name || 'unknown';
    const isValid = Boolean(videoStream && videoCodec !== 'unknown' && width > 0 && height > 0 && duration > 0 && stat.size > 0);

    return {
      duration,
      width,
      height,
      rawWidth,
      rawHeight,
      rotation,
      videoCodec,
      videoProfile: videoStream?.profile || '',
      videoTimeBase: videoStream?.time_base || '',
      sar: videoStream?.sample_aspect_ratio || '1:1',
      fpsRational,
      audioCodec: audioStream?.codec_name || 'none',
      audioSampleRate,
      audioChannels,
      audioChannelLayout: audioStream?.channel_layout || (audioChannels === 1 ? 'mono' : audioChannels === 2 ? 'stereo' : ''),
      audioTimeBase: audioStream?.time_base || '',
      fps: fps || 30,
      pixFmt: videoStream?.pix_fmt || 'yuv420p',
      hasAudio: !!audioStream,
      fileSize: stat.size,
      isValid
    };
  } catch (err) {
    console.warn(`[FFprobe Warning] Could not probe ${filePath}: ${err.message}`);
    return {
      duration: 0,
      width: 0,
      height: 0,
      rawWidth: 0,
      rawHeight: 0,
      rotation: 0,
      videoCodec: 'unknown',
      videoProfile: '',
      videoTimeBase: '',
      sar: '1:1',
      fpsRational: '',
      audioCodec: 'none',
      audioSampleRate: 0,
      audioChannels: 0,
      audioChannelLayout: '',
      audioTimeBase: '',
      fps: 30,
      pixFmt: 'yuv420p',
      hasAudio: false,
      fileSize: stat.size,
      isValid: false,
      probeError: err.message
    };
  }
}

/**
 * Helper normalizers to avoid false negatives when comparing codecs and pixel formats.
 */
function normalizeVideoCodec(codec) {
  if (!codec) return 'unknown';
  const c = codec.toLowerCase().trim();
  if (c === 'avc1' || c === 'h264') return 'h264';
  if (c === 'hev1' || c === 'hvc1' || c === 'hevc') return 'hevc';
  return c;
}

function normalizeAudioCodec(codec) {
  if (!codec) return 'none';
  const c = codec.toLowerCase().trim();
  if (c.includes('mp4a') || c.includes('aac')) return 'aac';
  return c;
}

function normalizePixFmt(pixFmt) {
  if (!pixFmt) return 'yuv420p';
  const p = pixFmt.toLowerCase().trim();
  if (p === 'yuvj420p') return 'yuv420p';
  return p;
}

function normalizeFps(fps) {
  const num = Number(fps);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num;
}

/**
 * Selects a common even output resolution for Mode B smart transcoding.
 * Preserves high-definition detail (e.g. 1918x990 + 1906x986 -> 1918x990) instead of downscaling to 720p.
 */
export function selectCommonResolution(probedList) {
  const valid = (probedList || []).filter((p) => p && p.width > 0 && p.height > 0);
  if (valid.length === 0) {
    return { width: 1280, height: 720, allSameDimensions: false };
  }

  const first = valid[0];
  const allSameDimensions = valid.every((p) => p.width === first.width && p.height === first.height);
  if (allSameDimensions) {
    return {
      width: Math.max(2, Math.floor(first.width / 2) * 2),
      height: Math.max(2, Math.floor(first.height / 2) * 2),
      allSameDimensions: true
    };
  }

  // Pick the dominant (highest pixel-area) stream resolution, capped at 4K (3840x2160)
  let best = valid[0];
  let bestArea = best.width * best.height;
  for (let i = 1; i < valid.length; i++) {
    const area = valid[i].width * valid[i].height;
    if (area > bestArea) {
      best = valid[i];
      bestArea = area;
    }
  }

  const targetW = Math.min(best.width, 3840);
  const targetH = Math.min(best.height, 2160);
  return {
    width: Math.max(2, Math.floor(targetW / 2) * 2),
    height: Math.max(2, Math.floor(targetH / 2) * 2),
    allSameDimensions: false
  };
}

/**
 * Selects the frame rate strategy for Mode B smart transcoding.
 * Preserves original frame rates whenever compatible; never forces 30 FPS unnecessarily.
 */
export function selectCommonFrameRate(probedList) {
  const validFps = (probedList || [])
    .map((p) => normalizeFps(p?.fps))
    .filter((f) => f > 0 && f <= 240);

  if (validFps.length === 0) {
    return { fps: null, needsFpsFilter: false };
  }

  const first = validFps[0];
  const allCompatible = validFps.every((f) => Math.abs(f - first) <= 0.5);
  if (allCompatible) {
    return { fps: first, needsFpsFilter: false };
  }

  const highest = Math.max(...validFps);
  return {
    fps: Math.min(60, Math.round(highest * 1000) / 1000),
    needsFpsFilter: true
  };
}

/**
 * Checks whether all parts in a series have compatible stream parameters
 * so we can use lossless fast concat copy (-c copy).
 * Inspects codec, resolution, frame rate, pixel format, time base, audio codec, sample rate, channels & layout.
 */
export function checkConcatCompatibility(probedList) {
  if (!probedList || probedList.length <= 1) {
    return {
      compatible: true,
      videoCompatible: true,
      fpsCompatible: true,
      timeBaseCompatible: true,
      audioCompatible: true
    };
  }

  const first = probedList[0];
  const firstVCodec = normalizeVideoCodec(first.videoCodec);
  const firstACodec = normalizeAudioCodec(first.audioCodec);
  const firstPix = normalizePixFmt(first.pixFmt);
  const firstFps = normalizeFps(first.fps);

  let videoCompatible = firstVCodec !== 'unknown';
  let fpsCompatible = true;
  let timeBaseCompatible = true;
  let audioCompatible = true;
  const reasons = [];

  if (!videoCompatible) {
    reasons.push(`Unknown or unreadable video codec in part 1 (${first.videoCodec})`);
  }

  for (let i = 1; i < probedList.length; i++) {
    const cur = probedList[i];
    const curVCodec = normalizeVideoCodec(cur.videoCodec);
    const curACodec = normalizeAudioCodec(cur.audioCodec);
    const curPix = normalizePixFmt(cur.pixFmt);
    const curFps = normalizeFps(cur.fps);

    if (curVCodec !== firstVCodec || curVCodec === 'unknown') {
      videoCompatible = false;
      reasons.push(`Video codec mismatch across parts (${first.videoCodec} vs ${cur.videoCodec})`);
    }
    if (cur.width !== first.width || cur.height !== first.height) {
      videoCompatible = false;
      reasons.push(`Resolution mismatch across parts (${first.width}x${first.height} vs ${cur.width}x${cur.height})`);
    }
    if ((cur.rotation || 0) !== (first.rotation || 0)) {
      videoCompatible = false;
      reasons.push(`Video orientation/rotation mismatch across parts (${first.rotation || 0}° vs ${cur.rotation || 0}°)`);
    }
    if (curPix !== firstPix) {
      videoCompatible = false;
      reasons.push(`Pixel format mismatch across parts (${first.pixFmt} vs ${cur.pixFmt})`);
    }
    if (firstFps > 0 && curFps > 0 && Math.abs(curFps - firstFps) > 0.5) {
      videoCompatible = false;
      fpsCompatible = false;
      reasons.push(`Frame rate mismatch across parts (${firstFps}fps vs ${curFps}fps)`);
    }
    if (first.videoTimeBase && cur.videoTimeBase && first.videoTimeBase !== cur.videoTimeBase) {
      timeBaseCompatible = false;
      reasons.push(`Time base mismatch (${first.videoTimeBase} vs ${cur.videoTimeBase})`);
    }

    if (cur.hasAudio !== first.hasAudio) {
      audioCompatible = false;
      reasons.push('Audio stream layout difference (some clips have audio, others are silent)');
    } else if (first.hasAudio) {
      if (curACodec !== firstACodec) {
        audioCompatible = false;
        reasons.push(`Audio codec mismatch across parts (${first.audioCodec} vs ${cur.audioCodec})`);
      } else if (first.audioSampleRate && cur.audioSampleRate && first.audioSampleRate !== cur.audioSampleRate) {
        audioCompatible = false;
        reasons.push(`Audio sample rate mismatch (${first.audioSampleRate}Hz vs ${cur.audioSampleRate}Hz)`);
      } else if (first.audioChannels && cur.audioChannels && first.audioChannels !== cur.audioChannels) {
        audioCompatible = false;
        reasons.push(`Audio channel mismatch (${first.audioChannels}ch vs ${cur.audioChannels}ch)`);
      } else if (
        first.audioChannelLayout &&
        cur.audioChannelLayout &&
        first.audioChannelLayout !== cur.audioChannelLayout
      ) {
        audioCompatible = false;
        reasons.push(`Audio channel layout mismatch (${first.audioChannelLayout} vs ${cur.audioChannelLayout})`);
      }
    }
  }

  const compatible = videoCompatible && fpsCompatible && timeBaseCompatible && audioCompatible;
  return {
    compatible,
    videoCompatible,
    fpsCompatible,
    timeBaseCompatible,
    audioCompatible,
    reason: compatible ? undefined : reasons[0]
  };
}

/**
 * Backward-compatible helper for boolean concat capability.
 */
export function canFastConcat(probedList) {
  return checkConcatCompatibility(probedList).compatible;
}

/**
 * Parse FFmpeg stderr time output (e.g. time=00:01:23.45) into seconds.
 */
function parseTimeInSeconds(timeStr) {
  const parts = timeStr.trim().split(':');
  if (parts.length === 3) {
    const hours = parseFloat(parts[0]) || 0;
    const mins = parseFloat(parts[1]) || 0;
    const secs = parseFloat(parts[2]) || 0;
    return hours * 3600 + mins * 60 + secs;
  }
  return 0;
}

/**
 * Verifies that the merged output file exists, is non-empty, has valid resolution/duration,
 * and contains expected video/audio streams.
 * @param {string} outputPath
 * @param {Object} [options]
 * @param {boolean} [options.expectAudio]
 * @param {number} [options.expectedWidth]
 * @param {number} [options.expectedHeight]
 * @returns {Promise<{ probed: Object, fileSize: number }>}
 */
export async function verifyOutputFile(outputPath, options = {}) {
  if (!fs.existsSync(outputPath)) {
    throw new Error('Merged output file was not created on disk.');
  }
  const stat = await fs.promises.stat(outputPath);
  if (stat.size === 0) {
    throw new Error('Merged output file is 0 bytes (empty).');
  }
  const probed = await probeVideo(outputPath);
  if (probed.probeError || !probed.videoCodec || probed.videoCodec === 'unknown') {
    throw new Error('Merged output file has no valid playable video stream.');
  }
  if (!probed.width || !probed.height) {
    throw new Error('Merged output file has invalid resolution dimensions.');
  }
  if (probed.duration <= 0) {
    throw new Error('Merged output file duration is 0 seconds.');
  }
  if (options.expectedWidth && options.expectedHeight) {
    if (probed.width !== options.expectedWidth || probed.height !== options.expectedHeight) {
      throw new Error(
        `Merged output resolution mismatch: expected ${options.expectedWidth}x${options.expectedHeight}, got ${probed.width}x${probed.height}.`
      );
    }
  }
  if (options.expectAudio === true && !probed.hasAudio) {
    throw new Error('Merged output file is missing the expected audio stream.');
  }
  return { probed, fileSize: stat.size };
}

/**
 * Cache for dynamically detected optimal video encoder.
 */
let cachedEncoder = null;

/**
 * Dynamically detects the best working video encoder (hardware accelerated or high-speed CPU).
 */
export async function detectBestEncoder() {
  if (cachedEncoder) return cachedEncoder;

  if (config.ffmpegVideoEncoder && config.ffmpegVideoEncoder !== 'auto') {
    cachedEncoder = { name: config.ffmpegVideoEncoder, isHardware: config.ffmpegVideoEncoder !== 'libx264' };
    return cachedEncoder;
  }

  // Candidate encoders to test in order of speed + quality priority
  const candidates = [
    { name: 'h264_nvenc', testArgs: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '19', '-b:v', '0'], isHardware: true },
    { name: 'h264_qsv', testArgs: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '20'], isHardware: true },
    { name: 'h264_amf', testArgs: ['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', '18', '-qp_p', '20'], isHardware: true },
    { name: 'h264_videotoolbox', testArgs: ['-c:v', 'h264_videotoolbox', '-q:v', '75'], isHardware: true },
    { name: 'h264_mf', testArgs: ['-c:v', 'h264_mf', '-b:v', '5000k'], isHardware: true },
    { name: 'libx264', testArgs: ['-c:v', 'libx264', '-preset', config.ffmpegPreset || 'veryfast', '-crf', String(config.ffmpegCrf || 18)], isHardware: false }
  ];

  for (const cand of candidates) {
    try {
      const testArgs = [
        '-v', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=64x64:d=0.05',
        ...cand.testArgs,
        '-f', 'null',
        '-'
      ];
      await execAsync(config.ffmpegPath, testArgs);
      console.log(`[FFmpeg Engine] Selected video encoder: ${cand.name} (Hardware acceleration: ${cand.isHardware})`);
      cachedEncoder = cand;
      return cachedEncoder;
    } catch (_) {}
  }

  cachedEncoder = { name: 'libx264', isHardware: false };
  return cachedEncoder;
}

/**
 * Returns optimal high-quality + high-speed encoder command-line parameters.
 */
function getEncoderFlags(encoderName) {
  const crf = String(config.ffmpegCrf || 18);
  const preset = config.ffmpegPreset || 'veryfast';

  switch (encoderName) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '0', '-pix_fmt', 'yuv420p'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '20', '-pix_fmt', 'yuv420p'];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '18', '-qp_p', '20', '-pix_fmt', 'yuv420p'];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-q:v', '75', '-pix_fmt', 'yuv420p'];
    case 'h264_mf':
      return ['-c:v', 'h264_mf', '-b:v', '6000k', '-pix_fmt', 'yuv420p'];
    case 'libx264':
    default:
      return [
        '-c:v', 'libx264',
        '-preset', preset,
        '-crf', crf,
        '-pix_fmt', 'yuv420p',
        '-threads', '0'
      ];
  }
}

/**
 * Merges video files using FFmpeg via multi-tier high-speed pipeline:
 * Tier 1: Lossless Concat Demuxer with Stream Copy (-c copy) -> ~1 to 2 seconds
 * Tier 2: Lossless MPEG-TS Stream Remux & Concat (-c copy)   -> ~2 to 3 seconds
 * Tier 3: Hybrid Fast Path (Lossless Video Copy + Audio Fix) -> ~2 to 4 seconds
 * Tier 4: Ultra-Speed Transcode (Only when resolutions or codecs completely differ)
 *
 * @param {Object} options
 * @param {Array<{ filePath: string, metadata?: Object }>} options.files
 * @param {string} options.outputPath
 * @param {string} options.tempDir
 * @param {Function} [options.onProgress] (progressPercent: number, stage: string) => void
 * @param {AbortSignal} [options.abortSignal]
 * @returns {Promise<{ isTranscoded: boolean, transcodeReason?: string, duration: number, fileSize: number }>}
 */
export async function mergeVideoSeries({ files, outputPath, tempDir, onProgress, abortSignal }) {
  if (!files || files.length === 0) {
    throw new Error('No input files provided for merge.');
  }

  // 1. Probe all files once in parallel (avoid duplicate FFprobe calls)
  if (onProgress) onProgress(5, 'Analyzing videos');
  const probedList = await Promise.all(files.map((f) => probeVideo(f.filePath)));

  // Fast-fail on corrupted or unreadable input files
  for (let i = 0; i < probedList.length; i++) {
    const p = probedList[i];
    const fileName = path.basename(files[i].filePath || `part_${i + 1}`);
    if (p.probeError || !p.videoCodec || p.videoCodec === 'unknown' || p.width <= 0 || p.height <= 0 || p.duration <= 0) {
      throw new Error(
        `Input video "${fileName}" is corrupted, unreadable, or lacks a valid video stream.${p.probeError ? ` (${p.probeError})` : ''}`
      );
    }
  }

  const totalDuration = probedList.reduce((acc, p) => acc + (p.duration || 0), 0);
  const anyHasAudio = probedList.some((p) => p.hasAudio);

  // Single file handling: instantaneous file copy
  if (files.length === 1) {
    if (onProgress) onProgress(50, 'Direct merge in progress');
    await fs.promises.copyFile(files[0].filePath, outputPath);
    if (onProgress) onProgress(96, 'Validating output');
    const verified = await verifyOutputFile(outputPath, {
      expectAudio: anyHasAudio,
      expectedWidth: probedList[0].width,
      expectedHeight: probedList[0].height
    });
    if (onProgress) onProgress(100, 'Merge completed');
    return {
      isTranscoded: false,
      duration: verified.probed.duration || probedList[0].duration,
      fileSize: verified.fileSize
    };
  }

  const compatResult = checkConcatCompatibility(probedList);
  const firstCodec = normalizeVideoCodec(probedList[0].videoCodec);
  const hasRotationMetadata = probedList.some((p) => (p.rotation || 0) !== 0);
  // MPEG-TS remux strips MP4 displaymatrix rotation metadata, so skip TS remux for rotated vertical clips
  const supportsTsRemux = (firstCodec === 'h264' || firstCodec === 'hevc') && !hasRotationMetadata;

  // MODE A - TIER 1: Direct Concat Demuxer with Stream Copy (-c copy)
  if (compatResult.compatible) {
    try {
      return await executeFastConcat({
        files,
        outputPath,
        tempDir,
        totalDuration,
        expectAudio: anyHasAudio,
        expectedWidth: probedList[0].width,
        expectedHeight: probedList[0].height,
        onProgress,
        abortSignal
      });
    } catch (fastErr) {
      if (abortSignal?.aborted) throw fastErr;
      console.warn(`[Fast Concat Warning] Direct stream copy demuxer failed (${fastErr.message}).`);
      try {
        if (fs.existsSync(outputPath)) await fs.promises.unlink(outputPath);
      } catch (_) {}
    }
  }

  // MODE A - TIER 2: Lossless MPEG-TS Remux & Concat (-c copy)
  // Handles H.264/HEVC streams with matching resolution/FPS/audio when time base differs or MP4 demuxer failed
  if (compatResult.videoCompatible && compatResult.fpsCompatible && compatResult.audioCompatible && supportsTsRemux) {
    try {
      return await executeTsLosslessConcat({
        files,
        probedList,
        outputPath,
        tempDir,
        totalDuration,
        expectAudio: anyHasAudio,
        onProgress,
        abortSignal
      });
    } catch (tsErr) {
      if (abortSignal?.aborted) throw tsErr;
      console.warn(`[TS Concat Warning] TS stream copy failed (${tsErr.message}). Falling back to next tier...`);
      try {
        if (fs.existsSync(outputPath)) await fs.promises.unlink(outputPath);
      } catch (_) {}
    }
  }

  // TIER 3: Hybrid Fast Path (100% Video Stream Copy -c:v copy + Audio Normalization Only)
  // Triggers when video codec, resolution, pixel format, and FPS match, and ONLY audio parameters differ
  if (compatResult.videoCompatible && compatResult.fpsCompatible && anyHasAudio) {
    try {
      if (onProgress) onProgress(15, 'Direct merge in progress (stream-copying video, normalizing audio)');
      return await executeHybridConcat({
        files,
        probedList,
        outputPath,
        tempDir,
        totalDuration,
        supportsTsRemux,
        timeBaseCompatible: compatResult.timeBaseCompatible,
        onProgress,
        abortSignal
      });
    } catch (hybridErr) {
      if (abortSignal?.aborted) throw hybridErr;
      console.warn(`[Hybrid Concat Warning] Hybrid copy failed (${hybridErr.message}). Falling back to smart transcoding...`);
      try {
        if (fs.existsSync(outputPath)) await fs.promises.unlink(outputPath);
      } catch (_) {}
    }
  }

  // MODE B: Smart Transcoding (Fallback when resolutions, codecs, or frame rates differ)
  if (onProgress) onProgress(15, 'Smart transcoding in progress');
  return await executeTranscodeConcat({
    files,
    probedList,
    outputPath,
    totalDuration,
    transcodeReason: compatResult.reason || 'Streams require resolution/codec/fps normalization',
    onProgress,
    abortSignal
  });
}

/**
 * Tier 2: Lossless MPEG-TS Stream Copy Concat.
 * Remuxes H.264/HEVC inputs into lightweight temporary .ts files without re-encoding video frames,
 * unifying time bases cleanly and concatenating losslessly.
 */
async function executeTsLosslessConcat({ files, probedList, outputPath, tempDir, totalDuration, expectAudio, onProgress, abortSignal }) {
  if (onProgress) onProgress(20, 'Direct merge in progress');

  const tsFiles = [];
  const runId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const firstCodec = normalizeVideoCodec(probedList[0]?.videoCodec);
  const bsfV = firstCodec === 'hevc' ? 'hevc_mp4toannexb' : 'h264_mp4toannexb';
  const hasAacAudio = expectAudio && normalizeAudioCodec(probedList[0]?.audioCodec) === 'aac';

  try {
    for (let i = 0; i < files.length; i++) {
      if (abortSignal?.aborted) throw new Error('Merge cancelled by user.');
      const tsPath = path.join(tempDir, `stream_${runId}_part${i}.ts`);
      tsFiles.push(tsPath);

      const remuxArgs = [
        '-y',
        '-i', files[i].filePath,
        '-c', 'copy',
        '-bsf:v', bsfV,
        '-f', 'mpegts',
        tsPath
      ];

      await execAsync(config.ffmpegPath, remuxArgs, { abortSignal });
      if (onProgress) {
        const pct = Math.round(20 + ((i + 1) / files.length) * 35);
        onProgress(pct, `Direct merge in progress (stream ${i + 1}/${files.length})`);
      }
    }

    if (onProgress) onProgress(60, 'Direct merge in progress');

    const concatInput = `concat:${tsFiles.map((f) => f.replace(/\\/g, '/')).join('|')}`;
    const mergeArgs = [
      '-y',
      '-i', concatInput,
      '-c', 'copy',
      ...(hasAacAudio ? ['-bsf:a', 'aac_adtstoasc'] : []),
      '-fflags', '+genpts',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      outputPath
    ];

    await execAsync(config.ffmpegPath, mergeArgs, { abortSignal });

    if (onProgress) onProgress(96, 'Validating output');
    const verified = await verifyOutputFile(outputPath, {
      expectAudio,
      expectedWidth: probedList[0]?.width,
      expectedHeight: probedList[0]?.height
    });
    if (onProgress) onProgress(100, 'Merge completed');

    return {
      isTranscoded: false,
      duration: verified.probed.duration || totalDuration,
      fileSize: verified.fileSize
    };
  } finally {
    for (const ts of tsFiles) {
      try {
        if (fs.existsSync(ts)) await fs.promises.unlink(ts);
      } catch (_) {}
    }
  }
}

/**
 * Tier 3: Hybrid Fast Path.
 * When video streams are identical in codec, dimensions, pixel format & FPS, but audio differs (sample rate, channels, codec, or silence):
 * Normalizes ONLY the audio track into temporary clips with -c:v copy (0% video quality loss),
 * then stream-copies the entire batch together losslessly!
 */
async function executeHybridConcat({
  files,
  probedList,
  outputPath,
  tempDir,
  totalDuration,
  supportsTsRemux = true,
  timeBaseCompatible = true,
  onProgress,
  abortSignal
}) {
  if (onProgress) onProgress(15, 'Direct merge in progress (normalizing audio with lossless video copy)');

  const firstAudio = probedList.find((p) => p.hasAudio);
  const targetSampleRate = (firstAudio?.audioSampleRate && [44100, 48000].includes(firstAudio.audioSampleRate))
    ? firstAudio.audioSampleRate
    : 48000;
  const targetChannels = firstAudio?.audioChannels === 1 && probedList.every((p) => !p.hasAudio || p.audioChannels === 1) ? 1 : 2;
  const targetLayout = targetChannels === 1 ? 'mono' : 'stereo';

  const normalizedFiles = [];
  const tempFilesToClean = [];
  const runId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  try {
    for (let i = 0; i < files.length; i++) {
      if (abortSignal?.aborted) throw new Error('Merge cancelled by user.');
      const p = probedList[i];
      const needsAudioFix =
        !p.hasAudio ||
        p.audioSampleRate !== targetSampleRate ||
        p.audioChannels !== targetChannels ||
        normalizeAudioCodec(p.audioCodec) !== 'aac';

      if (!needsAudioFix) {
        normalizedFiles.push(files[i]);
      } else {
        const normPath = path.join(tempDir, `hybrid_norm_${runId}_part${i}.mp4`);
        tempFilesToClean.push(normPath);

        let args;
        if (p.hasAudio) {
          args = [
            '-y',
            '-i', files[i].filePath,
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-ar', String(targetSampleRate),
            '-ac', String(targetChannels),
            '-b:a', '192k',
            '-movflags', '+faststart',
            normPath
          ];
        } else {
          const dur = (p.duration && p.duration > 0) ? p.duration : 1;
          args = [
            '-y',
            '-i', files[i].filePath,
            '-f', 'lavfi',
            '-i', `anullsrc=channel_layout=${targetLayout}:sample_rate=${targetSampleRate}`,
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-b:a', '192k',
            '-t', dur.toString(),
            '-shortest',
            '-movflags', '+faststart',
            normPath
          ];
        }

        await execAsync(config.ffmpegPath, args, { abortSignal });
        normalizedFiles.push({ filePath: normPath });
      }

      if (onProgress) {
        const pct = Math.round(15 + ((i + 1) / files.length) * 20);
        onProgress(pct, `Direct merge in progress (audio normalized ${i + 1}/${files.length})`);
      }
    }

    if (!timeBaseCompatible && supportsTsRemux) {
      const normalizedProbes = probedList.map((p) => ({
        ...p,
        hasAudio: true,
        audioCodec: 'aac',
        audioSampleRate: targetSampleRate,
        audioChannels: targetChannels
      }));
      return await executeTsLosslessConcat({
        files: normalizedFiles,
        probedList: normalizedProbes,
        outputPath,
        tempDir,
        totalDuration,
        expectAudio: true,
        onProgress,
        abortSignal
      });
    }

    return await executeFastConcat({
      files: normalizedFiles,
      outputPath,
      tempDir,
      totalDuration,
      expectAudio: true,
      expectedWidth: probedList[0]?.width,
      expectedHeight: probedList[0]?.height,
      onProgress,
      abortSignal
    });
  } finally {
    for (const f of tempFilesToClean) {
      try {
        if (fs.existsSync(f)) await fs.promises.unlink(f);
      } catch (_) {}
    }
  }
}

/**
 * Fast path: Concat Demuxer with Stream Copy (-c copy)
 */
async function executeFastConcat({
  files,
  outputPath,
  tempDir,
  totalDuration,
  expectAudio = false,
  expectedWidth = 0,
  expectedHeight = 0,
  onProgress,
  abortSignal
}) {
  if (onProgress) onProgress(15, 'Direct merge in progress');

  // Create manifest file with safe escaped paths
  const manifestPath = path.join(tempDir, `manifest_${Date.now()}_${Math.random().toString(36).substring(2, 9)}.txt`);
  const manifestLines = files.map(f => {
    const normalized = f.filePath.replace(/\\/g, '/');
    const escaped = normalized.replace(/'/g, "'\\''");
    return `file '${escaped}'`;
  });

  await fs.promises.writeFile(manifestPath, manifestLines.join('\n'), 'utf8');

  try {
    if (onProgress) onProgress(25, 'Direct merge in progress');

    const args = [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', manifestPath,
      '-c', 'copy',
      '-fflags', '+genpts',
      '-avoid_negative_ts', 'make_zero',
      '-max_muxing_queue_size', '4096',
      '-movflags', '+faststart',
      outputPath
    ];

    await runFfmpegWithProgress({
      args,
      totalDuration,
      onProgress,
      abortSignal,
      baseProgress: 25,
      maxProgress: 95,
      stageName: 'Direct merge in progress'
    });

    // Verify output integrity
    if (onProgress) onProgress(96, 'Validating output');
    const verified = await verifyOutputFile(outputPath, {
      expectAudio,
      expectedWidth,
      expectedHeight
    });
    if (onProgress) onProgress(100, 'Merge completed');

    return {
      isTranscoded: false,
      duration: verified.probed.duration || totalDuration,
      fileSize: verified.fileSize
    };
  } finally {
    // Clean up manifest file
    try {
      if (fs.existsSync(manifestPath)) {
        await fs.promises.unlink(manifestPath);
      }
    } catch (_) {}
  }
}

/**
 * Mode B: Smart Transcoding fallback.
 * Normalizes disparate resolutions (preserving aspect ratio with even padding),
 * frame rates (only when mismatched), codecs, pixel formats, and audio streams
 * using single-pass filter_complex with CRF 18 / veryfast (or hardware acceleration).
 */
async function executeTranscodeConcat({ files, probedList, outputPath, totalDuration, transcodeReason, onProgress, abortSignal }) {
  if (onProgress) onProgress(15, 'Smart transcoding in progress');

  const { width: targetWidth, height: targetHeight, allSameDimensions } = selectCommonResolution(probedList);
  const fpsSelection = selectCommonFrameRate(probedList);
  const anyHasAudio = probedList.some((p) => p.hasAudio);

  // Pick optimal sample rate (keep 44100 if all audio parts already use 44100, otherwise 48000)
  const audioRates = probedList.filter((p) => p.hasAudio && p.audioSampleRate > 0).map((p) => p.audioSampleRate);
  const targetSampleRate = (audioRates.length > 0 && audioRates.every((r) => r === 44100)) ? 44100 : 48000;

  // Build inputs and filter_complex in a single encoding pass (zero intermediate video files)
  const baseInputArgs = ['-y', '-threads', '0'];
  for (const f of files) {
    baseInputArgs.push('-i', f.filePath);
  }

  const filterParts = [];
  const concatInputs = [];

  for (let i = 0; i < files.length; i++) {
    const p = probedList[i];
    const videoChain = ['setpts=PTS-STARTPTS'];

    // Normalize FPS only when inputs have mismatched frame rates; otherwise preserve original FPS
    if (fpsSelection.needsFpsFilter && fpsSelection.fps) {
      videoChain.push(`fps=${fpsSelection.fps}:round=near`);
    }

    // Scale & pad only when resolution differs from common target; preserve aspect ratio without stretching
    if (!(allSameDimensions && p.width === targetWidth && p.height === targetHeight)) {
      videoChain.push(
        `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:flags=bicubic`,
        `pad=${targetWidth}:${targetHeight}:trunc((ow-iw)/4)*2:trunc((oh-ih)/4)*2:color=black`
      );
    }

    videoChain.push('setsar=1', 'format=yuv420p');
    filterParts.push(`[${i}:v]${videoChain.join(',')}[v${i}]`);

    if (anyHasAudio) {
      if (p.hasAudio) {
        filterParts.push(
          `[${i}:a]asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=${targetSampleRate}:channel_layouts=stereo,aresample=async=1:first_pts=0[a${i}]`
        );
      } else {
        const dur = (p.duration && p.duration > 0) ? p.duration : 1;
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=${targetSampleRate},atrim=end=${dur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`
        );
      }
      concatInputs.push(`[v${i}][a${i}]`);
    } else {
      concatInputs.push(`[v${i}]`);
    }
  }

  if (anyHasAudio) {
    filterParts.push(`${concatInputs.join('')}concat=n=${files.length}:v=1:a=1[outv][outa]`);
  } else {
    filterParts.push(`${concatInputs.join('')}concat=n=${files.length}:v=1:a=0[outv]`);
  }

  // Detect optimal encoder (hardware NVENC/QSV/AMF/etc. when available, else CPU libx264)
  const selectedEncoder = await detectBestEncoder();
  const encoderFlags = getEncoderFlags(selectedEncoder.name);

  const audioOutputFlags = anyHasAudio ? ['-map', '[outa]', '-c:a', 'aac', '-b:a', '192k'] : [];

  const primaryArgs = [
    ...baseInputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[outv]',
    ...audioOutputFlags,
    ...encoderFlags,
    '-max_muxing_queue_size', '4096',
    '-movflags', '+faststart',
    outputPath
  ];

  try {
    await runFfmpegWithProgress({
      args: primaryArgs,
      totalDuration,
      onProgress,
      abortSignal,
      baseProgress: 15,
      maxProgress: 95,
      stageName: selectedEncoder.isHardware
        ? `Smart transcoding in progress (${selectedEncoder.name})`
        : 'Smart transcoding in progress'
    });
  } catch (encErr) {
    if (abortSignal?.aborted) throw encErr;

    // If a hardware encoder failed mid-run, automatically fall back to CPU libx264 CRF 18 veryfast
    if (selectedEncoder.name !== 'libx264') {
      console.warn(`[Hardware Encoder Warning] ${selectedEncoder.name} failed (${encErr.message}). Falling back to CPU libx264...`);
      try {
        if (fs.existsSync(outputPath)) {
          await fs.promises.unlink(outputPath);
        }
      } catch (_) {}

      const cpuFallbackArgs = [
        ...baseInputArgs,
        '-filter_complex', filterParts.join(';'),
        '-map', '[outv]',
        ...audioOutputFlags,
        ...getEncoderFlags('libx264'),
        '-max_muxing_queue_size', '4096',
        '-movflags', '+faststart',
        outputPath
      ];

      await runFfmpegWithProgress({
        args: cpuFallbackArgs,
        totalDuration,
        onProgress,
        abortSignal,
        baseProgress: 15,
        maxProgress: 95,
        stageName: 'Smart transcoding in progress (CPU fallback)'
      });
    } else {
      throw encErr;
    }
  }

  // Verify transcoded output completely
  if (onProgress) onProgress(96, 'Validating output');
  const verified = await verifyOutputFile(outputPath, {
    expectAudio: anyHasAudio,
    expectedWidth: targetWidth,
    expectedHeight: targetHeight
  });
  if (onProgress) onProgress(100, 'Merge completed');

  return {
    isTranscoded: true,
    transcodeReason: transcodeReason || 'Incompatible stream parameters normalized',
    duration: verified.probed.duration || totalDuration,
    fileSize: verified.fileSize
  };
}

/**
 * Runs FFmpeg and extracts actual progress from stderr time output.
 */
function runFfmpegWithProgress({ args, totalDuration, onProgress, abortSignal, baseProgress = 10, maxProgress = 95, stageName = 'Processing' }) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      return reject(new Error('Merge job was cancelled by user.'));
    }

    const proc = spawn(config.ffmpegPath, args, { windowsHide: true });
    let stderr = '';
    let settled = false;
    let lastProgress = -1;

    const cleanup = () => {
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        proc.kill('SIGTERM');
      } catch (_) {}
      reject(new Error('Merge job was cancelled by user.'));
    };

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 16000) {
        stderr = stderr.slice(-8000);
      }

      // Match time=HH:MM:SS.xx
      const timeMatch = text.match(/time=(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/);
      if (timeMatch && totalDuration > 0) {
        const curSec = parseTimeInSeconds(timeMatch[1]);
        const ratio = Math.min(1, Math.max(0, curSec / totalDuration));
        const currentProgress = Math.round(baseProgress + ratio * (maxProgress - baseProgress));
        if (onProgress && currentProgress !== lastProgress) {
          lastProgress = currentProgress;
          onProgress(currentProgress, `${stageName} (${Math.round(ratio * 100)}%)`);
        }
      }
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to spawn FFmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve();
      } else {
        const errSnippet = stderr.slice(-600).trim();
        reject(new Error(`FFmpeg failed with exit code ${code}. Details: ${errSnippet}`));
      }
    });
  });
}

