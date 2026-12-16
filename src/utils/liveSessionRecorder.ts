import type { OcrGroupedBlock } from '../types/manga';
import { drawTileSetRegion, type CanvasTileSet } from './canvasCompositor';
import { acquireTtsAudioTap } from './ttsEngine';

export interface LiveRecorderFrameState {
  canvas?: HTMLCanvasElement | null;
  tileSet?: CanvasTileSet | null;
  visibleNorm: { x: number; y: number; w: number; h: number };
  pageLabel: string;
  activeBlock: OcrGroupedBlock | null;
  highlightBubble: boolean;
  burnSubtitles: boolean;
}

export interface LiveSessionRecordingResult {
  blob: Blob;
  durationSec: number;
  thumbnailDataUrl: string;
  transcriptText: string;
}

export class LiveSessionRecorder {
  private videoCanvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private recorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private rafId = 0;
  private audioTap: { stream: MediaStream; release: () => void } | null = null;
  private canvasStream: MediaStream | null = null;
  private startTime = 0;
  private thumbnailDataUrl = '';
  private transcriptLines: string[] = [];
  private seenTranscript = new Set<string>();
  private getFrameState: () => LiveRecorderFrameState | null;
  private stoppedPromise: Promise<LiveSessionRecordingResult> | null = null;

  constructor(
    quality: '720p' | '1080p',
    getFrameState: () => LiveRecorderFrameState | null
  ) {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('MediaRecorder не поддерживается в этом браузере.');
    }
    const targetW = quality === '1080p' ? 1920 : 1280;
    const targetH = quality === '1080p' ? 1080 : 720;

    this.videoCanvas = document.createElement('canvas');
    this.videoCanvas.width = targetW;
    this.videoCanvas.height = targetH;
    const ctx = this.videoCanvas.getContext('2d');
    if (!ctx) {
      throw new Error('Не удалось инициализировать видео-холст для записи.');
    }
    this.ctx = ctx;
    this.getFrameState = getFrameState;
  }

  start(): void {
    const targetW = this.videoCanvas.width;

    this.drawCurrentFrame();
    this.thumbnailDataUrl = this.videoCanvas.toDataURL('image/jpeg', 0.82);

    this.audioTap = acquireTtsAudioTap();
    this.canvasStream = this.videoCanvas.captureStream(24);
    const combinedStream = new MediaStream([
      ...this.canvasStream.getVideoTracks(),
      ...this.audioTap.stream.getAudioTracks(),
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
      videoBitsPerSecond: targetW >= 1920 ? 4_200_000 : 2_600_000,
    });
    this.recorder = recorder;
    this.chunks = [];
    this.startTime = performance.now();

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    this.stoppedPromise = new Promise<LiveSessionRecordingResult>((resolve) => {
      recorder.onstop = () => {
        const blob = new Blob(this.chunks, { type: mimeType });
        const durationSec = Number(
          ((performance.now() - this.startTime) / 1000).toFixed(1)
        );
        resolve({
          blob,
          durationSec,
          thumbnailDataUrl:
            this.thumbnailDataUrl || this.videoCanvas.toDataURL('image/jpeg', 0.82),
          transcriptText: this.transcriptLines.join('\n'),
        });
      };
    });

    recorder.start(250);
    const loop = () => {
      this.drawCurrentFrame();
      this.rafId = window.requestAnimationFrame(loop);
    };
    this.rafId = window.requestAnimationFrame(loop);
  }

  private drawCurrentFrame(): void {
    const vCtx = this.ctx;
    const targetW = this.videoCanvas.width;
    const targetH = this.videoCanvas.height;

    vCtx.fillStyle = '#0D0E12';
    vCtx.fillRect(0, 0, targetW, targetH);

    const grad = vCtx.createRadialGradient(
      targetW / 2,
      targetH / 2,
      100,
      targetW / 2,
      targetH / 2,
      targetW * 0.65
    );
    grad.addColorStop(0, '#1B1E28');
    grad.addColorStop(1, '#0D0E12');
    vCtx.fillStyle = grad;
    vCtx.fillRect(0, 0, targetW, targetH);

    const state = this.getFrameState();
    if (!state) return;

    const tileSet = state.tileSet ?? null;
    const srcCanvas = state.canvas ?? null;
    const srcW = tileSet ? tileSet.width : srcCanvas?.width ?? 0;
    const srcH = tileSet ? tileSet.totalHeight : srcCanvas?.height ?? 0;
    if (srcW === 0 || srcH === 0) return;

    const sx = Math.max(0, Math.min(srcW - 1, state.visibleNorm.x * srcW));
    const sy = Math.max(0, Math.min(srcH - 1, state.visibleNorm.y * srcH));
    const sw = Math.max(16, Math.min(srcW - sx, state.visibleNorm.w * srcW));
    const sh = Math.max(16, Math.min(srcH - sy, state.visibleNorm.h * srcH));

    const padX = 36;
    const padY = 24;
    const availW = targetW - padX * 2;
    const availH = targetH - padY * 2;
    const viewAspect = sw / Math.max(1, sh);

    let drawW = availW;
    let drawH = Math.round(drawW / Math.max(0.05, viewAspect));
    if (drawH > availH) {
      drawH = availH;
      drawW = Math.round(drawH * viewAspect);
    }
    const drawX = Math.round((targetW - drawW) / 2);
    const drawY = Math.round((targetH - drawH) / 2);

    vCtx.save();
    vCtx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    vCtx.shadowBlur = 22;
    if (tileSet) {
      drawTileSetRegion(tileSet, sx, sy, sw, sh, vCtx, drawX, drawY, drawW, drawH);
    } else if (srcCanvas) {
      vCtx.drawImage(srcCanvas, sx, sy, sw, sh, drawX, drawY, drawW, drawH);
    }
    vCtx.restore();

    if (state.highlightBubble && state.activeBlock?.bbox) {
      const b = state.activeBlock.bbox;
      const scaleX = drawW / sw;
      const scaleY = drawH / sh;
      const rx = drawX + (b.x0 - sx) * scaleX;
      const ry = drawY + (b.y0 - sy) * scaleY;
      const rw = (b.x1 - b.x0) * scaleX;
      const rh = (b.y1 - b.y0) * scaleY;
      if (
        rx + rw > drawX &&
        rx < drawX + drawW &&
        ry + rh > drawY &&
        ry < drawY + drawH
      ) {
        vCtx.save();
        vCtx.strokeStyle = '#D9381E';
        vCtx.lineWidth = 4;
        vCtx.fillStyle = 'rgba(217, 56, 30, 0.12)';
        vCtx.beginPath();
        vCtx.roundRect(rx - 6, ry - 6, rw + 12, rh + 12, 8);
        vCtx.fill();
        vCtx.stroke();
        vCtx.restore();
      }
    }

    if (state.pageLabel) {
      vCtx.save();
      vCtx.font = '600 15px "Plus Jakarta Sans", sans-serif';
      const tw = vCtx.measureText(state.pageLabel).width;
      vCtx.fillStyle = 'rgba(13, 14, 18, 0.72)';
      vCtx.beginPath();
      vCtx.roundRect(20, 18, tw + 22, 30, 8);
      vCtx.fill();
      vCtx.fillStyle = '#F2EFE9';
      vCtx.textAlign = 'left';
      vCtx.textBaseline = 'middle';
      vCtx.fillText(state.pageLabel, 31, 33);
      vCtx.restore();
    }

    if (state.burnSubtitles && state.activeBlock) {
      const text = state.activeBlock.text.trim();
      if (text && !this.seenTranscript.has(text)) {
        this.seenTranscript.add(text);
        this.transcriptLines.push(text);
      }

      const scrimH = 122;
      const scrimGrad = vCtx.createLinearGradient(0, targetH - scrimH, 0, targetH);
      scrimGrad.addColorStop(0, 'rgba(13, 14, 18, 0)');
      scrimGrad.addColorStop(0.35, 'rgba(13, 14, 18, 0.84)');
      scrimGrad.addColorStop(1, 'rgba(13, 14, 18, 0.95)');
      vCtx.fillStyle = scrimGrad;
      vCtx.fillRect(0, targetH - scrimH, targetW, scrimH);

      const speakerLabel =
        state.activeBlock.gender === 'female'
          ? 'Женский голос'
          : state.activeBlock.gender === 'male'
            ? 'Мужской голос'
            : 'Рассказчик';

      vCtx.font = '600 17px "Plus Jakarta Sans", sans-serif';
      vCtx.fillStyle = '#F59E0B';
      vCtx.textAlign = 'center';
      vCtx.fillText(speakerLabel, targetW / 2, targetH - 72);

      vCtx.font = '600 24px "Plus Jakarta Sans", sans-serif';
      vCtx.fillStyle = '#FAF8F5';
      const maxSubW = targetW - 140;
      const words = text.split(/\s+/);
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
      lines.slice(0, 2).forEach((ln, idx) => {
        vCtx.fillText(ln, targetW / 2, targetH - 40 + idx * 28);
      });
    } else if (state.activeBlock?.text) {
      const text = state.activeBlock.text.trim();
      if (text && !this.seenTranscript.has(text)) {
        this.seenTranscript.add(text);
        this.transcriptLines.push(text);
      }
    }
  }

  async stop(): Promise<LiveSessionRecordingResult> {
    window.cancelAnimationFrame(this.rafId);
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    const result = this.stoppedPromise
      ? await this.stoppedPromise
      : {
          blob: new Blob(this.chunks, { type: 'video/webm' }),
          durationSec: 0,
          thumbnailDataUrl: this.thumbnailDataUrl,
          transcriptText: this.transcriptLines.join('\n'),
        };

    this.canvasStream?.getTracks().forEach((t) => t.stop());
    this.audioTap?.release();
    this.recorder = null;
    this.canvasStream = null;
    this.audioTap = null;
    return result;
  }

  abort(): void {
    window.cancelAnimationFrame(this.rafId);
    try {
      if (this.recorder && this.recorder.state !== 'inactive') {
        this.recorder.stop();
      }
    } catch {
      // ignore
    }
    this.canvasStream?.getTracks().forEach((t) => t.stop());
    this.audioTap?.release();
    this.recorder = null;
    this.canvasStream = null;
    this.audioTap = null;
  }
}
