import type {
  OcrGroupedBlock,
  OcrLanguage,
  OcrLineBox,
  VoiceMode,
} from '../types/manga';
import { drawTileSetRegion, type CanvasTileSet } from './canvasCompositor';
import { synthesizeBlockWav, type TtsProgressInfo } from './ttsEngine';
import type { SpeakerGender } from './voiceAi';
import {
  DEFAULT_VOICE_PROFILES,
  type VoiceProfilesMap,
  type VoiceRoleProfile,
} from './voiceProfiles';

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function captureImageElementToPngBlob(
  imageSrc: string,
  crop?: { x: number; y: number; w: number; h: number }
): Promise<{ blob: Blob; thumbnailDataUrl: string; width: number; height: number }> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Не удалось загрузить изображение для захвата.'));
    img.src = imageSrc;
  });

  const natW = img.naturalWidth || 900;
  const natH = img.naturalHeight || 1200;
  const sx = crop ? Math.max(0, Math.round(crop.x * natW)) : 0;
  const sy = crop ? Math.max(0, Math.round(crop.y * natH)) : 0;
  const sw = crop ? Math.max(16, Math.round(crop.w * natW)) : natW;
  const sh = crop ? Math.max(16, Math.round(crop.h * natH)) : natH;

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Не удалось создать Canvas для захвата.');
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Ошибка кодирования PNG.'))),
      'image/png'
    );
  });

  // Compact thumbnail for gallery preview
  const thumbCanvas = document.createElement('canvas');
  const thumbW = 360;
  const thumbH = Math.max(160, Math.round((sh / sw) * thumbW));
  thumbCanvas.width = thumbW;
  thumbCanvas.height = thumbH;
  const tCtx = thumbCanvas.getContext('2d');
  tCtx?.drawImage(canvas, 0, 0, thumbW, thumbH);
  const thumbnailDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.82);

  return { blob, thumbnailDataUrl, width: sw, height: sh };
}

export function captureVideoFrameToPngBlob(
  video: HTMLVideoElement,
  crop?: { x: number; y: number; w: number; h: number }
): Promise<{ blob: Blob; thumbnailDataUrl: string; width: number; height: number }> {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const sx = crop ? Math.max(0, Math.round(crop.x * vw)) : 0;
  const sy = crop ? Math.max(0, Math.round(crop.y * vh)) : 0;
  const sw = crop ? Math.max(16, Math.round(crop.w * vw)) : vw;
  const sh = crop ? Math.max(16, Math.round(crop.h * vh)) : vh;

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas недоступен для захвата кадра видео.');
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Не удалось сохранить кадр видео.'));
        return;
      }
      const thumbnailDataUrl = canvas.toDataURL('image/jpeg', 0.8);
      resolve({ blob, thumbnailDataUrl, width: sw, height: sh });
    }, 'image/png');
  });
}

function encodeWavMonoPcm16(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

interface RenderedSpeechSegment {
  block: OcrGroupedBlock;
  buffer: AudioBuffer;
  pauseMs: number;
}

async function renderOfflineSegmentBuffer(params: {
  wavBuffer: ArrayBuffer;
  gender: SpeakerGender;
  rate: number;
  profile: VoiceRoleProfile;
  isSilero: boolean;
  targetSampleRate: number;
}): Promise<AudioBuffer> {
  const { wavBuffer, gender, rate, profile, isSilero, targetSampleRate } = params;
  const tempCtx = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await tempCtx.decodeAudioData(wavBuffer.slice(0));
  } finally {
    await tempCtx.close().catch(() => {});
  }

  const combinedRate = isSilero ? 1.0 : Math.max(0.65, Math.min(1.65, rate * profile.speed * profile.pitch));
  const renderedDuration = decoded.duration / combinedRate + 0.06;
  const frameCount = Math.max(1, Math.ceil(renderedDuration * targetSampleRate));

  const offline = new OfflineAudioContext(1, frameCount, targetSampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.playbackRate.value = combinedRate;

  const deHarsh = offline.createBiquadFilter();
  deHarsh.type = 'peaking';
  deHarsh.frequency.value = 3150;
  deHarsh.Q.value = 1.4;
  deHarsh.gain.value = isSilero ? -0.8 : -2.4;

  const bodyEq = offline.createBiquadFilter();
  bodyEq.type = 'lowshelf';
  bodyEq.frequency.value = gender === 'female' ? 210 : 155;
  bodyEq.gain.value = profile.bassDb;

  const airEq = offline.createBiquadFilter();
  airEq.type = 'highshelf';
  airEq.frequency.value = gender === 'neutral' ? 4800 : 6200;
  airEq.gain.value = profile.airDb;

  const compressor = offline.createDynamicsCompressor();
  compressor.threshold.value = -16;
  compressor.knee.value = 14;
  compressor.ratio.value = 2.5;
  compressor.attack.value = 0.008;
  compressor.release.value = 0.16;

  source.connect(deHarsh);
  deHarsh.connect(bodyEq);
  bodyEq.connect(airEq);
  airEq.connect(compressor);
  compressor.connect(offline.destination);

  source.start(0);
  return offline.startRendering();
}

async function prepareSpeechSegments(params: {
  blocks: OcrGroupedBlock[];
  lang: OcrLanguage;
  voiceMode: VoiceMode;
  speechRate: number;
  voiceProfiles: VoiceProfilesMap;
  expressiveMode: boolean;
  onStatus?: (msg: string, pct: number) => void;
  onDownloadProgress?: (info: TtsProgressInfo) => void;
  signal?: AbortSignal;
}): Promise<RenderedSpeechSegment[]> {
  const {
    blocks,
    lang,
    voiceMode,
    speechRate,
    voiceProfiles,
    expressiveMode,
    onStatus,
    onDownloadProgress,
    signal,
  } = params;

  const resolveGender = (g: SpeakerGender): SpeakerGender =>
    voiceMode === 'female' ? 'female' : voiceMode === 'male' ? 'male' : g;

  const segments: RenderedSpeechSegment[] = [];
  const sampleRate = 24000;

  for (let i = 0; i < blocks.length; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const block = blocks[i];
    const targetGender = resolveGender(block.gender);
    const profile = voiceProfiles[targetGender] || DEFAULT_VOICE_PROFILES[targetGender];

    onStatus?.(
      `Синтез реплики ${i + 1} из ${blocks.length} для экспорта...`,
      Math.round(((i + 0.2) / blocks.length) * 60)
    );

    const { route, wavBuffer } = await synthesizeBlockWav({
      text: block.text,
      gender: targetGender,
      emotion: block.emotion,
      lang,
      rate: speechRate,
      profile,
      expressiveMode,
      signal,
      onDownloadProgress,
    });

    const buffer = await renderOfflineSegmentBuffer({
      wavBuffer,
      gender: targetGender,
      rate: speechRate,
      profile,
      isSilero: route.kind === 'silero',
      targetSampleRate: sampleRate,
    });

    segments.push({ block, buffer, pauseMs: profile.pauseMs });
  }

  return segments;
}

export async function exportNarratedAudioWav(params: {
  blocks: OcrGroupedBlock[];
  lang: OcrLanguage;
  voiceMode: VoiceMode;
  speechRate: number;
  voiceProfiles: VoiceProfilesMap;
  expressiveMode: boolean;
  onStatus?: (msg: string, pct: number) => void;
  onDownloadProgress?: (info: TtsProgressInfo) => void;
  signal?: AbortSignal;
}): Promise<{ blob: Blob; durationSec: number; transcriptText: string }> {
  const segments = await prepareSpeechSegments(params);
  if (segments.length === 0) {
    throw new Error('Нет реплик для записи аудиофайла.');
  }

  const sampleRate = segments[0].buffer.sampleRate;
  let totalSamples = 0;
  for (const seg of segments) {
    totalSamples += seg.buffer.length + Math.round((seg.pauseMs / 1000) * sampleRate);
  }

  const stitched = new Float32Array(totalSamples);
  let cursor = 0;
  for (const seg of segments) {
    const ch = seg.buffer.getChannelData(0);
    stitched.set(ch, cursor);
    cursor += seg.buffer.length + Math.round((seg.pauseMs / 1000) * sampleRate);
  }

  params.onStatus?.('Упаковка студийного WAV-файла...', 95);
  const blob = encodeWavMonoPcm16(stitched, sampleRate);
  const durationSec = Number((totalSamples / sampleRate).toFixed(1));
  const transcriptText = segments.map((s) => s.block.text).join('\n');

  return { blob, durationSec, transcriptText };
}

export async function exportNarratedVideoWebm(params: {
  pageCanvas: HTMLCanvasElement | CanvasTileSet;
  blocks: OcrGroupedBlock[];
  lines?: OcrLineBox[];
  lang: OcrLanguage;
  voiceMode: VoiceMode;
  speechRate: number;
  voiceProfiles: VoiceProfilesMap;
  expressiveMode: boolean;
  videoQuality: '720p' | '1080p';
  burnSubtitles: boolean;
  highlightBubble: boolean;
  onStatus?: (msg: string, pct: number) => void;
  onDownloadProgress?: (info: TtsProgressInfo) => void;
  signal?: AbortSignal;
}): Promise<{
  blob: Blob;
  durationSec: number;
  thumbnailDataUrl: string;
  transcriptText: string;
}> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder не поддерживается в этом браузере.');
  }

  const segments = await prepareSpeechSegments(params);
  if (segments.length === 0) {
    throw new Error('Нет распознанных реплик для записи видео.');
  }

  const targetW = params.videoQuality === '1080p' ? 1920 : 1280;
  const targetH = params.videoQuality === '1080p' ? 1080 : 720;

  const videoCanvas = document.createElement('canvas');
  videoCanvas.width = targetW;
  videoCanvas.height = targetH;
  const vCtx = videoCanvas.getContext('2d');
  if (!vCtx) throw new Error('Не удалось создать видео-контекст Canvas.');

  const isTiles = 'tiles' in params.pageCanvas;
  const srcW = isTiles
    ? (params.pageCanvas as CanvasTileSet).width
    : (params.pageCanvas as HTMLCanvasElement).width;
  const srcH = isTiles
    ? (params.pageCanvas as CanvasTileSet).totalHeight
    : (params.pageCanvas as HTMLCanvasElement).height;

  const pageAspect = srcW / Math.max(1, srcH);
  const padY = 28;
  const availH = targetH - padY * 2;
  const drawH = availH;
  const drawW = Math.min(targetW - 80, Math.round(drawH * pageAspect));
  const drawX = Math.round((targetW - drawW) / 2);
  const drawY = Math.round((targetH - drawH) / 2);

  // Compute bounding rectangle per bubble group
  const groupRectMap = new Map<number, { x: number; y: number; w: number; h: number }>();
  if (params.lines && params.lines.length > 0) {
    const scaleX = drawW / Math.max(1, srcW);
    const scaleY = drawH / Math.max(1, srcH);
    for (const ln of params.lines) {
      const prev = groupRectMap.get(ln.bubbleGroup);
      const rx = drawX + ln.bbox.x0 * scaleX;
      const ry = drawY + ln.bbox.y0 * scaleY;
      const rw = (ln.bbox.x1 - ln.bbox.x0) * scaleX;
      const rh = (ln.bbox.y1 - ln.bbox.y0) * scaleY;
      if (!prev) {
        groupRectMap.set(ln.bubbleGroup, { x: rx, y: ry, w: rw, h: rh });
      } else {
        const minX = Math.min(prev.x, rx);
        const minY = Math.min(prev.y, ry);
        const maxX = Math.max(prev.x + prev.w, rx + rw);
        const maxY = Math.max(prev.y + prev.h, ry + rh);
        groupRectMap.set(ln.bubbleGroup, {
          x: minX,
          y: minY,
          w: maxX - minX,
          h: maxY - minY,
        });
      }
    }
  }

  const drawFrame = (activeBlock: OcrGroupedBlock | null) => {
    vCtx.fillStyle = '#0D0E12';
    vCtx.fillRect(0, 0, targetW, targetH);

    // Subtle radial backdrop
    const grad = vCtx.createRadialGradient(
      targetW / 2,
      targetH / 2,
      120,
      targetW / 2,
      targetH / 2,
      targetW * 0.65
    );
    grad.addColorStop(0, '#1B1E28');
    grad.addColorStop(1, '#0D0E12');
    vCtx.fillStyle = grad;
    vCtx.fillRect(0, 0, targetW, targetH);

    // Draw manga page
    vCtx.save();
    vCtx.shadowColor = 'rgba(0,0,0,0.55)';
    vCtx.shadowBlur = 24;
    if (isTiles) {
      drawTileSetRegion(
        params.pageCanvas as CanvasTileSet,
        0,
        0,
        srcW,
        srcH,
        vCtx,
        drawX,
        drawY,
        drawW,
        drawH
      );
    } else {
      vCtx.drawImage(params.pageCanvas as HTMLCanvasElement, drawX, drawY, drawW, drawH);
    }
    vCtx.restore();

    // Highlight active bubble region
    if (params.highlightBubble && activeBlock) {
      const rect = groupRectMap.get(activeBlock.id);
      if (rect) {
        vCtx.save();
        vCtx.strokeStyle = '#D9381E';
        vCtx.lineWidth = 4;
        vCtx.fillStyle = 'rgba(217, 56, 30, 0.10)';
        vCtx.beginPath();
        vCtx.roundRect(rect.x - 8, rect.y - 8, rect.w + 16, rect.h + 16, 10);
        vCtx.fill();
        vCtx.stroke();
        vCtx.restore();
      }
    }

    // Burn clean subtitle scrim at bottom
    if (params.burnSubtitles && activeBlock) {
      const scrimH = 128;
      const scrimGrad = vCtx.createLinearGradient(0, targetH - scrimH, 0, targetH);
      scrimGrad.addColorStop(0, 'rgba(13, 14, 18, 0)');
      scrimGrad.addColorStop(0.35, 'rgba(13, 14, 18, 0.82)');
      scrimGrad.addColorStop(1, 'rgba(13, 14, 18, 0.94)');
      vCtx.fillStyle = scrimGrad;
      vCtx.fillRect(0, targetH - scrimH, targetW, scrimH);

      const speakerLabel =
        activeBlock.gender === 'female'
          ? 'Женский голос'
          : activeBlock.gender === 'male'
            ? 'Мужской голос'
            : 'Рассказчик';

      vCtx.font = '600 18px "Plus Jakarta Sans", sans-serif';
      vCtx.fillStyle = '#F59E0B';
      vCtx.textAlign = 'center';
      vCtx.fillText(speakerLabel, targetW / 2, targetH - 76);

      vCtx.font = '600 26px "Plus Jakarta Sans", sans-serif';
      vCtx.fillStyle = '#FAF8F5';
      const maxSubW = targetW - 140;
      const words = activeBlock.text.split(/\s+/);
      const lines: string[] = [];
      let line = '';
      for (const w of words) {
        const cand = line ? `${line} ${w}` : w;
        if (vCtx.measureText(cand).width > maxSubW && line) {
          lines.push(line);
          line = w;
        } else {
          line = cand;
        }
      }
      if (line) lines.push(line);

      const visibleLines = lines.slice(0, 2);
      visibleLines.forEach((ln, idx) => {
        vCtx.fillText(ln, targetW / 2, targetH - 42 + idx * 30);
      });
    }
  };

  drawFrame(segments[0]?.block ?? null);
  const thumbnailDataUrl = videoCanvas.toDataURL('image/jpeg', 0.82);

  const audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
  const dest = audioCtx.createMediaStreamDestination();
  const canvasStream = videoCanvas.captureStream(24);
  const combinedStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...dest.stream.getAudioTracks(),
  ]);

  const preferredMimes = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  const mimeType =
    preferredMimes.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';

  const recorder = new MediaRecorder(combinedStream, {
    mimeType,
    videoBitsPerSecond: params.videoQuality === '1080p' ? 4_200_000 : 2_400_000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stoppedPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
    recorder.onerror = () => reject(new Error('Ошибка записи видео WEBM.'));
  });
  void stoppedPromise.catch(() => {});

  const startTimeMs = performance.now();
  let currentBlock: OcrGroupedBlock | null = segments[0]?.block ?? null;
  let rafId = 0;
  let activeSource: AudioBufferSourceNode | null = null;

  const paintLoop = () => {
    drawFrame(currentBlock);
    rafId = window.requestAnimationFrame(paintLoop);
  };

  try {
    recorder.start(250);
    paintLoop();
    for (let i = 0; i < segments.length; i++) {
      if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const seg = segments[i];
      currentBlock = seg.block;
      params.onStatus?.(
        `Запись видео: реплика ${i + 1} из ${segments.length}...`,
        60 + Math.round((i / segments.length) * 38)
      );

      const src = audioCtx.createBufferSource();
      activeSource = src;
      src.buffer = seg.buffer;
      src.connect(dest);
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => params.signal?.removeEventListener('abort', onAbort);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          try { src.stop(); } catch { /* already stopped */ }
          reject(new DOMException('Aborted', 'AbortError'));
        };
        params.signal?.addEventListener('abort', onAbort, { once: true });
        src.onended = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        if (params.signal?.aborted) onAbort();
        else src.start();
      });
      activeSource = null;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          params.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, seg.pauseMs);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          params.signal?.removeEventListener('abort', onAbort);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        params.signal?.addEventListener('abort', onAbort, { once: true });
        if (params.signal?.aborted) onAbort();
      });
    }
  } finally {
    window.cancelAnimationFrame(rafId);
    if (activeSource) {
      try { activeSource.stop(); } catch { /* already stopped */ }
    }
    if (recorder.state !== 'inactive') recorder.stop();
    combinedStream.getTracks().forEach((track) => track.stop());
    await audioCtx.close().catch(() => {});
  }

  const blob = await stoppedPromise;
  const durationSec = Number(((performance.now() - startTimeMs) / 1000).toFixed(1));
  const transcriptText = segments.map((s) => s.block.text).join('\n');

  return { blob, durationSec, thumbnailDataUrl, transcriptText };
}
