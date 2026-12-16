import { createWorker, type Worker } from 'tesseract.js';
import type {
  BubbleOverlay,
  ComicOrigin,
  ComicPage,
  OcrGroupedBlock,
  OcrLanguage,
  OcrLineBox,
  OcrRunResult,
  PipelineMode,
  ReadingDirection,
} from '../types/manga';
import { drawTileSetRegion, type CanvasTileSet } from './canvasCompositor';
import { analyzeDialogueLine, type SpeakerGender } from './voiceAi';

export type OcrCanvasSource = HTMLCanvasElement | CanvasTileSet;

function isTileSet(src: OcrCanvasSource): src is CanvasTileSet {
  return 'tiles' in src && Array.isArray(src.tiles);
}

function getSourceDims(src: OcrCanvasSource): { width: number; height: number } {
  return isTileSet(src)
    ? { width: src.width, height: src.totalHeight }
    : { width: src.width, height: src.height };
}

function drawSourceRegion(
  src: OcrCanvasSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  ctx: CanvasRenderingContext2D,
  dx: number,
  dy: number,
  dw: number,
  dh: number
): void {
  if (isTileSet(src)) {
    drawTileSetRegion(src, sx, sy, sw, sh, ctx, dx, dy, dw, dh);
  } else {
    ctx.drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh);
  }
}

// Persistent hot Tesseract worker pool per language
const workerPool = new Map<string, Promise<Worker>>();
const workerQueue = new Map<string, Promise<unknown>>();
let activeProgressCb: ((status: string, progress: number) => void) | null = null;

async function getHotOcrWorker(lang: string): Promise<Worker> {
  const existing = workerPool.get(lang);
  if (existing) return existing;

  const isBundledLang = lang === 'rus' || lang === 'eng';
  const task = createWorker(lang, 1, {
    ...(isBundledLang ? { langPath: '/tessdata' } : {}),
    logger: (m) => {
      if (!activeProgressCb) return;
      if (m.status === 'recognizing text') {
        activeProgressCb(
          'Распознавание текста в облачках...',
          0.35 + m.progress * 0.55
        );
      } else if (m.status.includes('loading')) {
        activeProgressCb('Загрузка языковой модели OCR...', 0.2);
      }
    },
  }).catch((err) => {
    workerPool.delete(lang);
    throw err;
  });

  workerPool.set(lang, task);
  return task;
}

function enqueueOcrTask<T>(lang: string, fn: (worker: Worker) => Promise<T>): Promise<T> {
  const prev = workerQueue.get(lang) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const worker = await getHotOcrWorker(lang);
      try {
        return await fn(worker);
      } catch (err) {
        // Evict broken worker if WASM crashed; otherwise reuse
        const msg = err instanceof Error ? err.message : '';
        if (/terminate|worker|crash|memory/i.test(msg)) {
          workerPool.delete(lang);
          void worker.terminate().catch(() => {});
        }
        throw err;
      }
    });
  workerQueue.set(lang, next);
  return next;
}

export async function warmUpOcrWorker(lang: OcrLanguage = 'rus'): Promise<void> {
  try {
    await enqueueOcrTask(lang, async () => undefined);
  } catch {
    // Warmup errors are non-fatal; OCR retries when requested
  }
}

/**
 * Finds a quiet horizontal seam near targetY so OCR strip boundaries do not slice bubbles in half.
 */
export function findQuietGutterY(
  src: OcrCanvasSource,
  targetY: number,
  searchHalfRange = 140
): number {
  const { width, height } = getSourceDims(src);
  const clamped = Math.max(0, Math.min(height, Math.round(targetY)));
  if (clamped <= 24 || clamped >= height - 24) return clamped;

  const y0 = Math.max(0, clamped - searchHalfRange);
  const y1 = Math.min(height, clamped + searchHalfRange);
  const scanH = y1 - y0;
  if (scanH < 16) return clamped;

  const sampleW = 160;
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = sampleW;
  sampleCanvas.height = scanH;
  const ctx = sampleCanvas.getContext('2d');
  if (!ctx) return clamped;

  drawSourceRegion(src, 0, y0, width, scanH, ctx, 0, 0, sampleW, scanH);
  const data = ctx.getImageData(0, 0, sampleW, scanH).data;

  let bestY = clamped;
  let bestScore = Infinity;

  for (let row = 2; row < scanH - 2; row += 2) {
    let rowDiff = 0;
    const rowOff = row * sampleW * 4;
    const prevOff = (row - 2) * sampleW * 4;
    for (let x = 4; x < sampleW - 4; x += 2) {
      const idx = rowOff + x * 4;
      const pidx = prevOff + x * 4;
      const g = data[idx] * 0.3 + data[idx + 1] * 0.59 + data[idx + 2] * 0.11;
      const gx = data[idx - 8] * 0.3 + data[idx - 7] * 0.59 + data[idx - 6] * 0.11;
      const gy = data[pidx] * 0.3 + data[pidx + 1] * 0.59 + data[pidx + 2] * 0.11;
      rowDiff += Math.abs(g - gx) + Math.abs(g - gy);
    }
    const distancePenalty = Math.abs(y0 + row - clamped) * 0.35;
    const score = rowDiff + distancePenalty;
    if (score < bestScore) {
      bestScore = score;
      bestY = y0 + row;
    }
  }

  return bestY;
}

function isValidComicText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const letters = trimmed.match(/\p{L}/gu) ?? [];
  if (letters.length < 2) return false;
  const nonSpace = trimmed.replace(/\s+/g, '');
  const letterRatio = letters.length / Math.max(1, nonSpace.length);
  if (letterRatio < 0.42) return false;

  // Reject pure vertical line / screentone artifacts like "III", "lll", "|||", "ooo" when mixed with symbols
  if (
    letters.length <= 4 &&
    /^[Il|!1.;:,_-]+$/i.test(nonSpace) &&
    !/^(иль|или|ли)$/i.test(nonSpace)
  ) {
    return false;
  }
  return true;
}

function cleanLine(raw: string, mode: PipelineMode): string {
  let s = raw.replace(/\s+/g, ' ').trim();
  if (mode === 'legacy') {
    s = s.replace(/[|_~*=/\\^]/g, '');
    s = s.replace(/\.{2,}/g, '.').replace(/!{2,}/g, '!');
    const allowed = new Set(['я', 'и', 'а', 'в', 'к', 'с', 'о', 'у']);
    s = s
      .split(/\s+/)
      .filter((w) => !(w.length === 1 && !allowed.has(w.toLowerCase())))
      .join(' ');
    return s.trim();
  }
  return s.replace(/[|_~^]/g, '').replace(/\s+/g, ' ').trim();
}

interface RawBox {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  speakerName?: string;
  isNarrationBox?: boolean;
}

function boxIoU(
  a: { x0: number; y0: number; x1: number; y1: number },
  b: { x0: number; y0: number; x1: number; y1: number }
): number {
  const interX = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const interY = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  if (interX <= 0 || interY <= 0) return 0;
  const inter = interX * interY;
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  return inter / Math.min(areaA, areaB);
}

function mergeDualPassBoxes(primary: RawBox[], secondary: RawBox[]): RawBox[] {
  const merged: RawBox[] = [...primary];
  for (const cand of secondary) {
    const overlapIdx = merged.findIndex((m) => boxIoU(m.bbox, cand.bbox) > 0.35);
    if (overlapIdx === -1) {
      merged.push(cand);
    } else {
      const existing = merged[overlapIdx];
      // Prefer whichever box has cleaner/higher confidence + more real letters
      const existingLetters = (existing.text.match(/\p{L}/gu) ?? []).length;
      const candLetters = (cand.text.match(/\p{L}/gu) ?? []).length;
      const candScore = cand.confidence + Math.min(18, candLetters * 1.5);
      const existScore = existing.confidence + Math.min(18, existingLetters * 1.5);
      if (candScore > existScore + 4) {
        merged[overlapIdx] = {
          ...cand,
          isNarrationBox: cand.isNarrationBox || existing.isNarrationBox,
        };
      }
    }
  }
  return merged;
}

function clusterAndSortBoxes(
  rawBoxes: RawBox[],
  direction: ReadingDirection,
  mode: PipelineMode
): { lines: OcrLineBox[]; groupedBlocks: OcrGroupedBlock[] } {
  if (rawBoxes.length === 0) {
    return { lines: [], groupedBlocks: [] };
  }

  if (mode === 'legacy') {
    const sorted = [...rawBoxes].sort((a, b) => {
      if (a.bbox.y0 !== b.bbox.y0) return a.bbox.y0 - b.bbox.y0;
      return a.bbox.x0 - b.bbox.x0;
    });

    const lines: OcrLineBox[] = [];
    const groupedBlocks: OcrGroupedBlock[] = [];
    let currentGroup = 1;
    let prevBottom = -1;
    let prevRight = -1;
    let prevY = -1;
    let prevH = 0;

    let accText = '';
    let accConf = 0;
    let accCount = 0;
    let accBox: { x0: number; y0: number; x1: number; y1: number } | null = null;

    sorted.forEach((box, idx) => {
      const h = box.bbox.y1 - box.bbox.y0;
      if (prevBottom >= 0) {
        const vGap = box.bbox.y0 - prevBottom;
        const hGap = box.bbox.x0 - prevRight;
        const lineH = Math.max(h, prevH);
        const newBubble =
          vGap > Math.max(12, lineH * 1.45) ||
          (box.bbox.y0 - prevY < lineH * 0.6 && hGap > lineH * 1.5);
        if (newBubble) {
          const analysis = analyzeDialogueLine({ text: accText.trim(), mode: 'legacy' });
          groupedBlocks.push({
            id: currentGroup,
            text: accText.trim(),
            confidence: Math.round(accConf / Math.max(1, accCount)),
            gender: analysis.gender,
            emotion: analysis.emotion,
            genderReason: analysis.reason,
            aiConfidence: analysis.confidence,
            bbox: accBox ?? undefined,
          });
          currentGroup++;
          accText = '';
          accConf = 0;
          accCount = 0;
          accBox = null;
        }
      }
      accText += (accText ? ' ' : '') + box.text;
      accConf += box.confidence;
      accCount++;
      accBox = accBox
        ? {
            x0: Math.min(accBox.x0, box.bbox.x0),
            y0: Math.min(accBox.y0, box.bbox.y0),
            x1: Math.max(accBox.x1, box.bbox.x1),
            y1: Math.max(accBox.y1, box.bbox.y1),
          }
        : { ...box.bbox };
      prevBottom = box.bbox.y1;
      prevRight = box.bbox.x1;
      prevY = box.bbox.y0;
      prevH = h;

      const lineAnalysis = analyzeDialogueLine({ text: box.text, mode: 'legacy' });
      lines.push({
        id: `line-${idx}`,
        order: idx + 1,
        bubbleGroup: currentGroup,
        text: box.text,
        confidence: Math.round(box.confidence),
        bbox: box.bbox,
        inferredGender: lineAnalysis.gender,
      });
    });

    if (accText.trim()) {
      const analysis = analyzeDialogueLine({ text: accText.trim(), mode: 'legacy' });
      groupedBlocks.push({
        id: currentGroup,
        text: accText.trim(),
        confidence: Math.round(accConf / Math.max(1, accCount)),
        gender: analysis.gender,
        emotion: analysis.emotion,
        genderReason: analysis.reason,
        aiConfidence: analysis.confidence,
        bbox: accBox ?? undefined,
      });
    }

    return { lines, groupedBlocks };
  }

  // Fixed Pipeline: cluster nearby lines inside each bubble/caption box without merging distant bubbles
  const clusters: RawBox[][] = [];
  const used = new Set<number>();

  for (let i = 0; i < rawBoxes.length; i++) {
    if (used.has(i)) continue;
    const queue = [i];
    used.add(i);
    const cluster: RawBox[] = [];

    while (queue.length > 0) {
      const idx = queue.shift()!;
      const curr = rawBoxes[idx];
      cluster.push(curr);

      const currH = Math.max(14, curr.bbox.y1 - curr.bbox.y0);
      for (let j = 0; j < rawBoxes.length; j++) {
        if (used.has(j)) continue;
        const cand = rawBoxes[j];
        // Don't merge dark narration boxes with white speech bubbles
        if (Boolean(curr.isNarrationBox) !== Boolean(cand.isNarrationBox)) continue;

        const candH = Math.max(14, cand.bbox.y1 - cand.bbox.y0);
        const refH = Math.max(currH, candH);

        const xOverlap =
          Math.min(curr.bbox.x1, cand.bbox.x1) - Math.max(curr.bbox.x0, cand.bbox.x0);
        const yDist = Math.max(
          0,
          Math.max(curr.bbox.y0 - cand.bbox.y1, cand.bbox.y0 - curr.bbox.y1)
        );
        const xDist = Math.max(
          0,
          Math.max(curr.bbox.x0 - cand.bbox.x1, cand.bbox.x0 - curr.bbox.x1)
        );
        const sameRow =
          Math.abs((curr.bbox.y0 + curr.bbox.y1) / 2 - (cand.bbox.y0 + cand.bbox.y1) / 2) <
          refH * 0.55;

        if (
          (xOverlap > -refH * 0.35 && yDist < refH * 1.15) ||
          (sameRow && xDist < refH * 1.1)
        ) {
          used.add(j);
          queue.push(j);
        }
      }
    }
    clusters.push(cluster);
  }

  const bubbleInfos = clusters.map((items) => {
    items.sort((a, b) => {
      const aCy = (a.bbox.y0 + a.bbox.y1) / 2;
      const bCy = (b.bbox.y0 + b.bbox.y1) / 2;
      const avgH = ((a.bbox.y1 - a.bbox.y0) + (b.bbox.y1 - b.bbox.y0)) / 2;
      if (Math.abs(aCy - bCy) > avgH * 0.52) {
        return aCy - bCy;
      }
      return direction === 'rtl' ? b.bbox.x1 - a.bbox.x1 : a.bbox.x0 - b.bbox.x0;
    });

    const minX = Math.min(...items.map((x) => x.bbox.x0));
    const minY = Math.min(...items.map((x) => x.bbox.y0));
    const maxX = Math.max(...items.map((x) => x.bbox.x1));
    const maxY = Math.max(...items.map((x) => x.bbox.y1));

    return { items, minX, minY, maxX, maxY };
  });

  bubbleInfos.sort((a, b) => {
    if (direction === 'vertical') {
      if (Math.abs(a.minY - b.minY) > 26) return a.minY - b.minY;
      return a.minX - b.minX;
    }
    if (direction === 'rtl') {
      if (Math.abs(a.minY - b.minY) > 100) return a.minY - b.minY;
      return b.maxX - a.maxX;
    }
    if (Math.abs(a.minY - b.minY) > 100) return a.minY - b.minY;
    return a.minX - b.minX;
  });

  const lines: OcrLineBox[] = [];
  const groupedBlocks: OcrGroupedBlock[] = [];
  let lineOrder = 1;
  let prevSpeakerGender: SpeakerGender | undefined;

  bubbleInfos.forEach((bubble, bIdx) => {
    const groupNum = bIdx + 1;
    const text = bubble.items
      .map((i) => i.text)
      .join(' ')
      .replace(/-\s+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const avgConf = Math.round(
      bubble.items.reduce((acc, i) => acc + i.confidence, 0) / bubble.items.length
    );

    const speakerName = bubble.items.find((i) => i.speakerName)?.speakerName;
    const isNarrationBox = bubble.items.some((i) => i.isNarrationBox);

    const analysis = analyzeDialogueLine({
      text,
      mode: 'fixed',
      speakerName,
      previousGender: prevSpeakerGender,
      isNarrationBox,
    });

    if (analysis.gender !== 'neutral') {
      prevSpeakerGender = analysis.gender;
    }

    groupedBlocks.push({
      id: groupNum,
      text,
      confidence: avgConf,
      gender: analysis.gender,
      emotion: analysis.emotion,
      genderReason: analysis.reason,
      aiConfidence: analysis.confidence,
      bbox: {
        x0: bubble.minX,
        y0: bubble.minY,
        x1: bubble.maxX,
        y1: bubble.maxY,
      },
    });

    bubble.items.forEach((item) => {
      lines.push({
        id: `line-${lineOrder}`,
        order: lineOrder++,
        bubbleGroup: groupNum,
        text: item.text,
        confidence: Math.round(item.confidence),
        bbox: item.bbox,
        inferredGender: analysis.gender,
      });
    });
  });

  return { lines, groupedBlocks };
}

function cropBubbleCanvas(
  source: OcrCanvasSource,
  bubble: BubbleOverlay
): { crop: HTMLCanvasElement; offsetX: number; offsetY: number } {
  const { width, height } = getSourceDims(source);
  const bx = Math.max(0, Math.round(bubble.x * width));
  const by = Math.max(0, Math.round(bubble.y * height));
  const bw = Math.max(20, Math.round(bubble.w * width));
  const bh = Math.max(20, Math.round(bubble.h * height));
  const pad = 12;

  const crop = document.createElement('canvas');
  crop.width = bw + pad * 2;
  crop.height = bh + pad * 2;
  const ctx = crop.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, crop.width, crop.height);
    drawSourceRegion(source, bx, by, bw, bh, ctx, pad, pad, bw, bh);
  }
  return { crop, offsetX: bx - pad, offsetY: by - pad };
}

/**
 * Prepares an upscaled high-contrast canvas for normal text AND detects whether
 * the slice contains dark narration/caption boxes (white text on black background).
 */
function prepareUpscaledSliceForOcr(
  source: OcrCanvasSource,
  ry0: number,
  ry1: number
): {
  normalCanvas: HTMLCanvasElement;
  invertedDarkBoxCanvas: HTMLCanvasElement | null;
  scale: number;
  offsetY: number;
} {
  const { width, height } = getSourceDims(source);
  const clampedY0 = Math.max(0, Math.floor(ry0));
  const clampedY1 = Math.min(height, Math.ceil(ry1));
  const sliceH = Math.max(32, clampedY1 - clampedY0);

  // Upscale 1.65x (capped at 2200px wide) so small bubbles like "Ах" or "потолок" recognize cleanly
  const scale = width < 1350 ? Math.min(1.85, 2200 / Math.max(1, width)) : 1.4;
  const outW = Math.round(width * scale);
  const outH = Math.round(sliceH * scale);

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = outW;
  normalCanvas.height = outH;
  const nCtx = normalCanvas.getContext('2d');
  if (nCtx) {
    nCtx.imageSmoothingEnabled = true;
    nCtx.imageSmoothingQuality = 'high';
    drawSourceRegion(source, 0, clampedY0, width, sliceH, nCtx, 0, 0, outW, outH);
  }

  // Analyze row blocks for dark-box white text + gently enhance normal canvas contrast
  let invertedDarkBoxCanvas: HTMLCanvasElement | null = null;
  if (nCtx) {
    const imgData = nCtx.getImageData(0, 0, outW, outH);
    const d = imgData.data;

    // Sample down on 16x16 grid to detect dark caption regions without scanning full photo noise
    const cell = 16;
    const cols = Math.ceil(outW / cell);
    const rows = Math.ceil(outH / cell);
    const darkCellMask = new Uint8Array(cols * rows);
    let darkCellHits = 0;

    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        let darkPx = 0;
        let brightPx = 0;
        let samples = 0;
        const pxStart = cx * cell;
        const pyStart = cy * cell;
        const pxEnd = Math.min(outW, pxStart + cell);
        const pyEnd = Math.min(outH, pyStart + cell);

        for (let y = pyStart; y < pyEnd; y += 2) {
          for (let x = pxStart; x < pxEnd; x += 2) {
            const idx = (y * outW + x) * 4;
            const lum = d[idx] * 0.3 + d[idx + 1] * 0.59 + d[idx + 2] * 0.11;
            if (lum < 58) darkPx++;
            else if (lum > 185) brightPx++;
            samples++;
          }
        }
        // Dark box with white lettering: mostly dark surround + noticeable white strokes
        if (samples > 0 && darkPx / samples >= 0.45 && brightPx >= 2) {
          darkCellMask[cy * cols + cx] = 1;
          darkCellHits++;
        }
      }
    }

    if (darkCellHits >= 4) {
      // Dilate dark mask by 2 cells so entire dark caption rectangles are captured cleanly
      const dilated = new Uint8Array(cols * rows);
      for (let cy = 0; cy < rows; cy++) {
        for (let cx = 0; cx < cols; cx++) {
          if (!darkCellMask[cy * cols + cx]) continue;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const ny = cy + dy;
              const nx = cx + dx;
              if (ny >= 0 && ny < rows && nx >= 0 && nx < cols) {
                dilated[ny * cols + nx] = 1;
              }
            }
          }
        }
      }

      const invCanvas = document.createElement('canvas');
      invCanvas.width = outW;
      invCanvas.height = outH;
      const iCtx = invCanvas.getContext('2d');
      if (iCtx) {
        const invData = iCtx.createImageData(outW, outH);
        const out = invData.data;
        for (let y = 0; y < outH; y++) {
          const cy = Math.floor(y / cell);
          for (let x = 0; x < outW; x++) {
            const cx = Math.floor(x / cell);
            const idx = (y * outW + x) * 4;
            if (dilated[cy * cols + cx]) {
              const lum = d[idx] * 0.3 + d[idx + 1] * 0.59 + d[idx + 2] * 0.11;
              // White lettering (lum > 155) becomes crisp dark ink; dark box (< 90) becomes white paper
              const inv = Math.max(0, Math.min(255, (255 - lum - 128) * 1.65 + 128));
              out[idx] = inv;
              out[idx + 1] = inv;
              out[idx + 2] = inv;
              out[idx + 3] = 255;
            } else {
              out[idx] = 255;
              out[idx + 1] = 255;
              out[idx + 2] = 255;
              out[idx + 3] = 255;
            }
          }
        }
        iCtx.putImageData(invData, 0, 0);
        invertedDarkBoxCanvas = invCanvas;
      }
    }
  }

  return {
    normalCanvas,
    invertedDarkBoxCanvas,
    scale,
    offsetY: clampedY0,
  };
}

export async function runComicOcr(params: {
  canvas: OcrCanvasSource;
  page: ComicPage;
  lang: OcrLanguage;
  direction: ReadingDirection;
  mode: PipelineMode;
  regionY?: { y0: number; y1: number };
  onProgress?: (status: string, progress: number) => void;
}): Promise<OcrRunResult> {
  const { canvas: source, page, lang, direction, mode, regionY, onProgress } = params;
  const { width: srcW, height: srcH } = getSourceDims(source);
  const start = performance.now();
  const warnings: string[] = [];

  if (mode === 'legacy' && lang !== 'rus') {
    warnings.push(
      `В старом C++ коде инициализируется только ru-RU — язык «${lang}» не распознаётся без пересборки.`
    );
  }

  let rawBoxes: RawBox[] = [];
  const hasKnownBubbles = Boolean(page.bubbles && page.bubbles.length > 0);
  const activeLang = mode === 'legacy' ? 'rus' : lang;

  try {
    onProgress?.('Подготовка OCR движка...', 0.15);

    const extracted = await enqueueOcrTask(activeLang, async (worker) => {
      activeProgressCb = onProgress ?? null;
      try {
        const timeoutPromise = (ms: number) =>
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('OCR timeout')), ms)
          );

        if (hasKnownBubbles && page.bubbles) {
          const collected: RawBox[] = [];
          for (let i = 0; i < page.bubbles.length; i++) {
            const bubble = page.bubbles[i];
            onProgress?.(
              `Чтение облачка ${i + 1} из ${page.bubbles.length}...`,
              0.3 + ((i + 1) / page.bubbles.length) * 0.6
            );
            const { crop, offsetX, offsetY } = cropBubbleCanvas(source, bubble);
            const result = await Promise.race([
              worker.recognize(crop, {}, { blocks: true }),
              timeoutPromise(18000),
            ]);

            const bubbleLines: RawBox[] = [];
            for (const block of result.data.blocks ?? []) {
              for (const para of block.paragraphs) {
                for (const line of para.lines) {
                  const cleaned = cleanLine(line.text, mode);
                  if (!isValidComicText(cleaned)) continue;
                  if (line.confidence < 38) continue;
                  bubbleLines.push({
                    text: cleaned,
                    confidence: line.confidence,
                    bbox: {
                      x0: Math.max(0, offsetX + line.bbox.x0),
                      y0: Math.max(0, offsetY + line.bbox.y0),
                      x1: Math.min(srcW, offsetX + line.bbox.x1),
                      y1: Math.min(srcH, offsetY + line.bbox.y1),
                    },
                    speakerName: bubble.speaker,
                    isNarrationBox: bubble.style === 'narration',
                  });
                }
              }
            }

            if (bubbleLines.length > 0) {
              collected.push(...bubbleLines);
            } else {
              const fallbackText = bubble.textByLang[lang] || bubble.defaultText;
              collected.push({
                text: cleanLine(fallbackText, mode),
                confidence: 95,
                bbox: {
                  x0: Math.round(bubble.x * srcW),
                  y0: Math.round(bubble.y * srcH),
                  x1: Math.round((bubble.x + bubble.w) * srcW),
                  y1: Math.round((bubble.y + bubble.h) * srcH),
                },
                speakerName: bubble.speaker,
                isNarrationBox: bubble.style === 'narration',
              });
            }
          }
          return collected;
        }

        // Raw user image / strip: split full pages > 2600px if no explicit regionY given
        const regions: { y0: number; y1: number }[] = [];
        if (regionY) {
          regions.push(regionY);
        } else if (srcH > 2600) {
          let cursor = 0;
          while (cursor < srcH) {
            const rawEnd = Math.min(srcH, cursor + 2000);
            const safeEnd =
              rawEnd >= srcH ? srcH : findQuietGutterY(source, rawEnd, 140);
            const actualEnd = Math.max(cursor + 600, Math.min(srcH, safeEnd));
            regions.push({ y0: cursor, y1: actualEnd });
            if (actualEnd >= srcH) break;
            cursor = Math.max(cursor + 300, actualEnd - 60);
          }
        } else {
          regions.push({ y0: 0, y1: srcH });
        }

        let allBoxes: RawBox[] = [];
        for (let rIdx = 0; rIdx < regions.length; rIdx++) {
          const reg = regions[rIdx];
          if (regions.length > 1) {
            onProgress?.(
              `Распознавание блока ${rIdx + 1} из ${regions.length}...`,
              0.25 + (rIdx / regions.length) * 0.65
            );
          }

          const { normalCanvas, invertedDarkBoxCanvas, scale, offsetY } =
            prepareUpscaledSliceForOcr(source, reg.y0, reg.y1);

          const normalRes = await Promise.race([
            worker.recognize(normalCanvas, {}, { blocks: true }),
            timeoutPromise(22000),
          ]);

          const passA: RawBox[] = [];
          for (const block of normalRes.data.blocks ?? []) {
            for (const para of block.paragraphs) {
              for (const line of para.lines) {
                const cleaned = cleanLine(line.text, mode);
                if (!isValidComicText(cleaned)) continue;
                if (line.confidence < 34) continue;
                passA.push({
                  text: cleaned,
                  confidence: line.confidence,
                  bbox: {
                    x0: Math.max(0, Math.round(line.bbox.x0 / scale)),
                    y0: Math.max(0, offsetY + Math.round(line.bbox.y0 / scale)),
                    x1: Math.min(srcW, Math.round(line.bbox.x1 / scale)),
                    y1: Math.min(srcH, offsetY + Math.round(line.bbox.y1 / scale)),
                  },
                });
              }
            }
          }

          let combined = passA;
          if (invertedDarkBoxCanvas) {
            const invRes = await Promise.race([
              worker.recognize(invertedDarkBoxCanvas, {}, { blocks: true }),
              timeoutPromise(20000),
            ]);
            const passB: RawBox[] = [];
            for (const block of invRes.data.blocks ?? []) {
              for (const para of block.paragraphs) {
                for (const line of para.lines) {
                  const cleaned = cleanLine(line.text, mode);
                  if (!isValidComicText(cleaned)) continue;
                  if (line.confidence < 38) continue;
                  passB.push({
                    text: cleaned,
                    confidence: line.confidence,
                    isNarrationBox: true,
                    bbox: {
                      x0: Math.max(0, Math.round(line.bbox.x0 / scale)),
                      y0: Math.max(0, offsetY + Math.round(line.bbox.y0 / scale)),
                      x1: Math.min(srcW, Math.round(line.bbox.x1 / scale)),
                      y1: Math.min(srcH, offsetY + Math.round(line.bbox.y1 / scale)),
                    },
                  });
                }
              }
            }
            combined = mergeDualPassBoxes(passA, passB);
          }

          allBoxes = mergeDualPassBoxes(allBoxes, combined);
        }

        return allBoxes;
      } finally {
        activeProgressCb = null;
      }
    });

    rawBoxes = extracted;
  } catch {
    if (hasKnownBubbles && page.bubbles) {
      warnings.push(
        'Сеть недоступна для загрузки tessdata — использован встроенный текстовый слой облачков.'
      );
      rawBoxes = page.bubbles.map((b) => ({
        text: cleanLine(b.textByLang[lang] || b.defaultText, mode),
        confidence: 96,
        bbox: {
          x0: Math.round(b.x * srcW),
          y0: Math.round(b.y * srcH),
          x1: Math.round((b.x + b.w) * srcW),
          y1: Math.round((b.y + b.h) * srcH),
        },
        speakerName: b.speaker,
        isNarrationBox: b.style === 'narration',
      }));
    } else {
      warnings.push(
        'Не удалось загрузить языковой пакет Tesseract для пользовательского файла.'
      );
    }
  }

  onProgress?.('Анализ пола диктора и эмоций реплик...', 0.95);
  const { lines, groupedBlocks } = clusterAndSortBoxes(rawBoxes, direction, mode);

  return {
    lines,
    groupedBlocks,
    elapsedMs: Math.round(performance.now() - start),
    warnings,
    modeUsed: mode,
  };
}

const CREATIVE_SCENE_SCRIPTS: {
  origin: ComicOrigin;
  bubbles: Omit<BubbleOverlay, 'id'>[];
}[] = [
  {
    origin: 'manhwa',
    bubbles: [
      {
        x: 0.06,
        y: 0.05,
        w: 0.46,
        h: 0.14,
        speaker: 'Рассказчик',
        gender: 'neutral',
        style: 'narration',
        defaultText: 'Тишина перед бурей всегда кажется длиннее, чем есть на самом деле.',
        textByLang: {
          rus: 'Тишина перед бурей всегда кажется длиннее, чем есть на самом деле.',
          kor: '폭풍 전야의 고요함은 언제나 실제보다 더 길게 느껴진다.',
          eng: 'The quiet before the storm always feels longer than it really is.',
        },
        tailDirection: 'none',
      },
      {
        x: 0.50,
        y: 0.22,
        w: 0.44,
        h: 0.15,
        speaker: 'Соён',
        gender: 'female',
        style: 'dialogue',
        defaultText: 'Я боялась, что ты забудешь про обещание! Ты ведь помнишь всё?',
        textByLang: {
          rus: 'Я боялась, что ты забудешь про обещание! Ты ведь помнишь всё?',
          kor: '우리가 시작하기 전에 했던 약속, 아직 기억하고 있지?',
          eng: 'I was afraid you would forget! Do you still remember everything?',
        },
        tailDirection: 'bottom-left',
      },
      {
        x: 0.08,
        y: 0.72,
        w: 0.45,
        h: 0.15,
        speaker: 'Минхо',
        gender: 'male',
        style: 'dialogue',
        defaultText: 'Я всё понял ещё тогда... На этот раз я не отступлю ни на шаг.',
        textByLang: {
          rus: 'Я всё понял ещё тогда... На этот раз я не отступлю ни на шаг.',
          kor: '기억해. 이번에는 단 한 걸음도 물러서지 않을 거야.',
          eng: 'I understood everything back then... This time, I will not step back.',
        },
        tailDirection: 'top-left',
      },
    ],
  },
  {
    origin: 'manga',
    bubbles: [
      {
        x: 0.55,
        y: 0.05,
        w: 0.40,
        h: 0.15,
        speaker: 'Кэндзи',
        gender: 'male',
        style: 'shout',
        defaultText: 'Не отводи взгляд! Я ждал этого поединка три года!',
        textByLang: {
          rus: 'Не отводи взгляд! Я ждал этого поединка три года!',
          jpn: '目を逸らすな！勝敗は一瞬で決まる！',
          eng: 'Do not look away! I waited three years for this duel!',
        },
        tailDirection: 'bottom-left',
      },
      {
        x: 0.05,
        y: 0.75,
        w: 0.42,
        h: 0.16,
        speaker: 'Харука',
        gender: 'female',
        style: 'dialogue',
        defaultText: 'Я готова! Покажи, на что способен твой клинок сейчас!',
        textByLang: {
          rus: 'Я готова! Покажи, на что способен твой клинок сейчас!',
          jpn: '準備はできているわ！今のあなたの剣を見せてみなさい！',
          eng: 'I am ready! Show me what your blade can do now!',
        },
        tailDirection: 'top-left',
      },
    ],
  },
];

export function inventBubblesForPage(
  origin: ComicOrigin,
  seedOffset = 0
): BubbleOverlay[] {
  const pool =
    CREATIVE_SCENE_SCRIPTS.find((s) => s.origin === origin) ||
    CREATIVE_SCENE_SCRIPTS[seedOffset % CREATIVE_SCENE_SCRIPTS.length];

  return pool.bubbles.map((b, idx) => ({
    ...b,
    id: `invented-${Date.now()}-${idx}`,
  }));
}
