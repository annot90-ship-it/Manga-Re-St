import { createWorker, PSM, type Worker } from 'tesseract.js';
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
import {
  analyzeDialogueLine,
  type BubbleFrameKind,
  type SpeakerGender,
} from './voiceAi';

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
const activeProgressCallbacks = new Map<string, ((status: string, progress: number) => void) | null>();

async function getHotOcrWorker(lang: string): Promise<Worker> {
  const existing = workerPool.get(lang);
  if (existing) return existing;

  const isBundledLang = lang === 'rus';
  const task = createWorker(lang, 1, {
    ...(isBundledLang ? { langPath: '/tessdata' } : {}),
    logger: (m) => {
      const progressCb = activeProgressCallbacks.get(lang);
      if (!progressCb) return;
      if (m.status === 'recognizing text') {
        progressCb(
          'Распознавание текста в облачках...',
          0.35 + m.progress * 0.55
        );
      } else if (m.status.includes('loading')) {
        progressCb('Загрузка языковой модели OCR...', 0.2);
      }
    },
  }).catch((err) => {
    workerPool.delete(lang);
    throw err;
  });

  workerPool.set(lang, task);
  return task;
}

function enqueueOcrTask<T>(
  lang: string,
  fn: (worker: Worker) => Promise<T>,
  onProgress?: (status: string, progress: number) => void
): Promise<T> {
  const prev = workerQueue.get(lang) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      activeProgressCallbacks.set(lang, onProgress ?? null);
      try {
        const worker = await getHotOcrWorker(lang);
        try {
          return await fn(worker);
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (/terminate|worker|crash|memory|timeout/i.test(msg)) {
            workerPool.delete(lang);
            void worker.terminate().catch(() => {});
          }
          throw err;
        }
      } finally {
        activeProgressCallbacks.delete(lang);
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
  const alphanumeric = trimmed.match(/[\p{L}\p{N}]/gu) ?? [];
  if (alphanumeric.length < 2 && !/^[SAА][+＋]$/i.test(trimmed)) return false;

  // Strip normal punctuation so short bubbles like "АХ..." or "ДА?!" are NOT rejected
  const nonSpace = trimmed.replace(/\s+/g, '');
  const withoutPunct = nonSpace.replace(/[.,!?;:…—–\-'"«»„“”()[\]]/g, '');
  if (!withoutPunct) return false;
  const alphanumericRatio = alphanumeric.length / Math.max(1, withoutPunct.length);
  if (alphanumericRatio < 0.45) return false;

  // Reject pure vertical line / screentone artifacts like "III", "lll", "|||"
  if (
    letters.length <= 4 &&
    /^[Il|!.;:,_-]+$/i.test(nonSpace) &&
    !/^(иль|или|ли)$/i.test(nonSpace)
  ) {
    return false;
  }
  return true;
}

function rejoinSpacedCharacters(text: string): string {
  const standaloneWords = new Set(['я', 'и', 'а', 'в', 'к', 'с', 'о', 'у']);
  return text.replace(
    /(?<!\p{L})(?:\p{L}\s+){1,}\p{L}(?!\p{L})/gu,
    (sequence) => {
      const letters = sequence.match(/\p{L}/gu) ?? [];
      if (letters.every((letter) => standaloneWords.has(letter.toLowerCase()))) {
        return sequence;
      }
      return letters.join('');
    }
  );
}

function cleanLine(raw: string, mode: PipelineMode): string {
  let s = rejoinSpacedCharacters(raw.replace(/\s+/g, ' ').trim());
  s = s.replace(/^(?:[БВГДЖЗЙКЛМНПРСТФХЦЧШЩЪЬ]{4,}|[АЕЁИОУЫЭЮЯ][БВГДЖЗЙКЛМНПРСТФХЦЧШЩЪЬ]{3,})\s+(?=\p{L})/u, '');

  const meaningfulShortTokens = new Set([
    'я', 'и', 'а', 'в', 'к', 'с', 'о', 'у', 'не', 'ни', 'но', 'на', 'по',
    'за', 'из', 'от', 'до', 'то', 'ли', 'же', 'он', 'мы', 'ты', 'вы',
    'да', 'нет', 'ну', 'ах', 'ох', 'эх', 'ух', 'ой', 'ай',
  ]);
  const stripShortNoise = (value: string) =>
    value
      .split(/\s+/)
      .filter((token) => {
        const normalized = token.toLowerCase().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
        const letterCount = (normalized.match(/\p{L}/gu) ?? []).length;
        const digitCount = (normalized.match(/\p{N}/gu) ?? []).length;
        return letterCount > 2 || digitCount > 0 || /^[saа][+＋]$/i.test(token) || meaningfulShortTokens.has(normalized);
      })
      .join(' ');

  if (mode === 'legacy') {
    s = s.replace(/[|_~*=/\\^]/g, '');
    s = s.replace(/\.{2,}/g, '.').replace(/!{2,}/g, '!');
    const allowed = new Set(['я', 'и', 'а', 'в', 'к', 'с', 'о', 'у']);
    s = s
      .split(/\s+/)
      .filter((w) => !(w.length === 1 && !allowed.has(w.toLowerCase())))
      .join(' ');
    return stripShortNoise(s.trim());
  }
  return stripShortNoise(s.replace(/[|_~^]/g, '').replace(/\s+/g, ' ').trim());
}

interface RawBox {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  speakerName?: string;
  isNarrationBox?: boolean;
  frameKind?: BubbleFrameKind;
  roiGroupId?: string;
  isHeaderCandidate?: boolean;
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
      const existingLetters = (existing.text.match(/\p{L}/gu) ?? []).length;
      const candLetters = (cand.text.match(/\p{L}/gu) ?? []).length;
      const candScore = cand.confidence + Math.min(20, candLetters * 1.6);
      const existScore = existing.confidence + Math.min(20, existingLetters * 1.6);
      if (candScore > existScore + 5) {
        merged[overlapIdx] = {
          ...cand,
          isNarrationBox: existing.isNarrationBox || (!existing.frameKind && cand.isNarrationBox),
          frameKind: existing.frameKind ?? cand.frameKind,
          roiGroupId: existing.roiGroupId ?? cand.roiGroupId,
          isHeaderCandidate: existing.isHeaderCandidate || cand.isHeaderCandidate,
        };
      }
    }
  }
  return merged;
}

function joinClusterLines(items: RawBox[]): string {
  let out = '';
  for (const item of items) {
    const t = item.text.trim();
    if (!t) continue;
    // Join Russian/Latin hyphenated line wraps cleanly: "НЕЗНАКОМЫЙ ПО-" + "ТОЛОК" -> "НЕЗНАКОМЫЙ ПОТОЛОК"
    if (
      out.endsWith('-') &&
      !out.endsWith(' -') &&
      !out.endsWith('—') &&
      /^\p{L}/u.test(t)
    ) {
      out = out.slice(0, -1) + t;
    } else {
      out += (out ? ' ' : '') + t;
    }
  }
  return rejoinSpacedCharacters(out.replace(/\s+/g, ' ').trim());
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
      const nextText = box.text.trim();
      if (accText.endsWith('-') && !accText.endsWith(' -') && /^\p{L}/u.test(nextText)) {
        accText = accText.slice(0, -1) + nextText;
      } else {
        accText += (accText ? ' ' : '') + nextText;
      }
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

        // Lines from the exact same isolated comic bubble ROI belong together
        if (curr.roiGroupId && cand.roiGroupId && curr.roiGroupId === cand.roiGroupId) {
          used.add(j);
          queue.push(j);
          continue;
        }
        // Separate distinct ROI bubbles if they are clearly separated
        if (curr.roiGroupId && cand.roiGroupId && curr.roiGroupId !== cand.roiGroupId) {
          continue;
        }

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
      const avgH = (a.bbox.y1 - a.bbox.y0 + (b.bbox.y1 - b.bbox.y0)) / 2;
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
    const text = joinClusterLines(bubble.items);
    if (!isValidComicText(text)) return;

    const avgConf = Math.round(
      bubble.items.reduce((acc, i) => acc + i.confidence, 0) / bubble.items.length
    );

    const speakerName = bubble.items.find((i) => i.speakerName)?.speakerName;
    const isNarrationBox = bubble.items.some((i) => i.isNarrationBox);
    const isHeaderCandidate = bubble.items.some((i) => i.isHeaderCandidate);
    const frameKind: BubbleFrameKind =
      bubble.items.find((i) => i.frameKind)?.frameKind ??
      (isNarrationBox ? 'dark_box' : 'speech');

    const analysis = analyzeDialogueLine({
      text,
      mode: 'fixed',
      speakerName,
      previousGender: prevSpeakerGender,
      isNarrationBox,
      frameKind,
      isHeaderCandidate,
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

  // Ensure sequential block IDs starting from 1
  const idRemap = new Map<number, number>();
  groupedBlocks.forEach((blk, idx) => {
    idRemap.set(blk.id, idx + 1);
    blk.id = idx + 1;
  });
  lines.forEach((ln) => {
    ln.bubbleGroup = idRemap.get(ln.bubbleGroup) ?? ln.bubbleGroup;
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
  const pad = 14;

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

interface TextRoiCandidate {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  isDarkBox: boolean;
}

function isLikelyIllustrationRegion(
  canvas: HTMLCanvasElement,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): boolean {
  const width = Math.max(1, x1 - x0);
  const height = Math.max(1, y1 - y0);
  const padding = Math.max(8, Math.round(Math.min(width, height) * 0.2));
  const left = Math.max(0, Math.floor(x0 - padding));
  const top = Math.max(0, Math.floor(y0 - padding));
  const right = Math.min(canvas.width, Math.ceil(x1 + padding));
  const bottom = Math.min(canvas.height, Math.ceil(y1 + padding));
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  if (cropWidth < 12 || cropHeight < 12) return false;

  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const pixels = ctx.getImageData(left, top, cropWidth, cropHeight).data;
  const step = Math.max(2, Math.floor(Math.min(cropWidth, cropHeight) / 32));
  const palette = new Set<number>();
  let colorfulPixels = 0;
  let samples = 0;

  for (let y = 0; y < cropHeight; y += step) {
    for (let x = 0; x < cropWidth; x += step) {
      const offset = (y * cropWidth + x) * 4;
      const red = pixels[offset];
      const green = pixels[offset + 1];
      const blue = pixels[offset + 2];
      const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
      if (chroma >= 48) colorfulPixels++;
      palette.add(((red >> 5) << 6) | ((green >> 5) << 3) | (blue >> 5));
      samples++;
    }
  }

  return samples >= 18 && colorfulPixels / samples >= 0.28 && palette.size >= 24;
}

/**
 * Scans the upscaled slice on an 8x8 grid for text-stroke clusters inside
 * speech bubbles (light interiors), starbursts, and dark narration boxes.
 */
function detectTextRoiCandidates(
  imgData: ImageData,
  outW: number,
  outH: number
): { lightRois: TextRoiCandidate[]; darkCellMask: Uint8Array; darkCellHits: number; cols: number; rows: number } {
  const d = imgData.data;
  const cell = 8;
  const cols = Math.ceil(outW / cell);
  const rows = Math.ceil(outH / cell);

  const lightTextMask = new Uint8Array(cols * rows);
  const darkBoxMask = new Uint8Array(cols * rows);
  let darkCellHits = 0;

  for (let cy = 0; cy < rows; cy++) {
    const pyStart = cy * cell;
    const pyEnd = Math.min(outH, pyStart + cell);
    for (let cx = 0; cx < cols; cx++) {
      const pxStart = cx * cell;
      const pxEnd = Math.min(outW, pxStart + cell);

      let darkPx = 0;
      let textInkPx = 0;
      let brightPx = 0;
      let veryBrightPx = 0;
      let minLum = 255;
      let maxLum = 0;
      let samples = 0;

      for (let y = pyStart; y < pyEnd; y += 2) {
        const rowOff = y * outW * 4;
        for (let x = pxStart; x < pxEnd; x += 2) {
          const idx = rowOff + x * 4;
          const lum = d[idx] * 0.3 + d[idx + 1] * 0.59 + d[idx + 2] * 0.11;
          if (lum < minLum) minLum = lum;
          if (lum > maxLum) maxLum = lum;
          if (lum < 120) darkPx++;
          if (lum < 175) textInkPx++;
          if (lum > 175) brightPx++;
          if (lum > 205) veryBrightPx++;
          samples++;
        }
      }

      if (samples === 0) continue;
      const darkFrac = darkPx / samples;
      const textInkFrac = textInkPx / samples;
      const brightFrac = brightPx / samples;

      // Light-paper text stroke cell (dark ink on bright paper, excluding solid black fills)
      if (
        brightFrac >= 0.22 &&
        veryBrightPx >= 1 &&
        textInkFrac >= 0.06 &&
        textInkFrac <= 0.72 &&
        maxLum - minLum >= 70
      ) {
        lightTextMask[cy * cols + cx] = 1;
      }

      // Dark caption box cell (white lettering on black/dark fill)
      if (darkFrac >= 0.25 && brightPx >= 1 && maxLum - minLum >= 70) {
        darkBoxMask[cy * cols + cx] = 1;
        darkCellHits++;
      }
    }
  }

  // Group nearby light text cells into cohesive bubble/caption ROIs via horizontal/vertical gap bridging
  const visited = new Uint8Array(cols * rows);
  const lightRois: TextRoiCandidate[] = [];

  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const startIdx = cy * cols + cx;
      if (!lightTextMask[startIdx] || visited[startIdx]) continue;

      const queueX: number[] = [cx];
      const queueY: number[] = [cy];
      visited[startIdx] = 1;

      let minCx = cx;
      let maxCx = cx;
      let minCy = cy;
      let maxCy = cy;
      let activeCells = 0;

      let qHead = 0;
      while (qHead < queueX.length) {
        const x = queueX[qHead];
        const y = queueY[qHead];
        qHead++;
        activeCells++;

        if (x < minCx) minCx = x;
        if (x > maxCx) maxCx = x;
        if (y < minCy) minCy = y;
        if (y > maxCy) maxCy = y;

        // Bridge up to 4 cells horizontally (32px) and 3 cells vertically (24px)
        const ny0 = Math.max(0, y - 3);
        const ny1 = Math.min(rows - 1, y + 3);
        const nx0 = Math.max(0, x - 4);
        const nx1 = Math.min(cols - 1, x + 4);

        for (let ny = ny0; ny <= ny1; ny++) {
          for (let nx = nx0; nx <= nx1; nx++) {
            const nIdx = ny * cols + nx;
            if (lightTextMask[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queueX.push(nx);
              queueY.push(ny);
            }
          }
        }
      }

      if (activeCells < 2) continue;

      const padPx = 14;
      const x0 = Math.max(0, minCx * cell - padPx);
      const y0 = Math.max(0, minCy * cell - padPx);
      const x1 = Math.min(outW, (maxCx + 1) * cell + padPx);
      const y1 = Math.min(outH, (maxCy + 1) * cell + padPx);
      const w = x1 - x0;
      const h = y1 - y0;

      if (w < 24 || h < 16) continue;
      // Skip huge sparse full-page artwork meshes
      const gridArea = (maxCx - minCx + 1) * (maxCy - minCy + 1);
      if (w > outW * 0.94 && h > outH * 0.65 && activeCells / Math.max(1, gridArea) < 0.14) {
        continue;
      }

      lightRois.push({ x0, y0, x1, y1, isDarkBox: false });
    }
  }

  // Merge ROIs that overlap closely (e.g. thick bubble ring wrapping an inner block)
  const mergedRois: TextRoiCandidate[] = [];
  for (const r of lightRois.sort((a, b) => a.y0 - b.y0)) {
    const overlap = mergedRois.find((m) => {
      const ix = Math.max(0, Math.min(m.x1, r.x1) - Math.max(m.x0, r.x0));
      const iy = Math.max(0, Math.min(m.y1, r.y1) - Math.max(m.y0, r.y0));
      if (ix <= 0 || iy <= 0) return false;
      const inter = ix * iy;
      const minA = Math.min((m.x1 - m.x0) * (m.y1 - m.y0), (r.x1 - r.x0) * (r.y1 - r.y0));
      return inter / Math.max(1, minA) > 0.35;
    });
    if (overlap) {
      overlap.x0 = Math.min(overlap.x0, r.x0);
      overlap.y0 = Math.min(overlap.y0, r.y0);
      overlap.x1 = Math.max(overlap.x1, r.x1);
      overlap.y1 = Math.max(overlap.y1, r.y1);
    } else {
      mergedRois.push({ ...r });
    }
  }

  return {
    lightRois: mergedRois.slice(0, 28),
    darkCellMask: darkBoxMask,
    darkCellHits,
    cols,
    rows,
  };
}

/**
 * Extracts a clean bubble crop, classifies its frame (speech / spiky / rect_box / title_banner),
 * removes surrounding circular/starburst border strokes, pads generously with white paper,
 * and upscales small bubbles for optimal Tesseract single-block accuracy.
 */
function prepareCleanBubbleCrop(
  normalCanvas: HTMLCanvasElement,
  roi: TextRoiCandidate,
  sliceWidth: number,
  sliceHeight: number,
  offsetY: number,
  totalDocH: number
): {
  canvas: HTMLCanvasElement;
  cropX0: number;
  cropY0: number;
  cropScale: number;
  frameKind: BubbleFrameKind;
  isHeaderCandidate: boolean;
} {
  const nCtx = normalCanvas.getContext('2d');
  const w = Math.max(16, roi.x1 - roi.x0);
  const h = Math.max(16, roi.y1 - roi.y0);

  const rawCrop = document.createElement('canvas');
  rawCrop.width = w;
  rawCrop.height = h;
  const rCtx = rawCrop.getContext('2d');
  if (!nCtx || !rCtx) {
    return {
      canvas: rawCrop,
      cropX0: roi.x0,
      cropY0: roi.y0,
      cropScale: 1,
      frameKind: 'speech',
      isHeaderCandidate: false,
    };
  }

  rCtx.drawImage(normalCanvas, roi.x0, roi.y0, w, h, 0, 0, w, h);
  const imgData = rCtx.getImageData(0, 0, w, h);
  const d = imgData.data;

  // Binary ink mask (lum < 145)
  const totalPx = w * h;
  const ink = new Uint8Array(totalPx);
  for (let i = 0; i < totalPx; i++) {
    const idx = i * 4;
    const lum = d[idx] * 0.3 + d[idx + 1] * 0.59 + d[idx + 2] * 0.11;
    if (lum < 145) ink[i] = 1;
  }

  // Find connected ink components to identify outer circular/starburst/rectangular borders
  const compIds = new Int32Array(totalPx).fill(-1);
  const comps: {
    id: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    area: number;
    touchesEdge: boolean;
    horizEdgeRun: number;
    vertEdgeRun: number;
  }[] = [];

  const q = new Int32Array(totalPx);
  let nextCompId = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const start = y * w + x;
      if (!ink[start] || compIds[start] !== -1) continue;

      const cid = nextCompId++;
      let qHead = 0;
      let qTail = 0;
      q[qTail++] = start;
      compIds[start] = cid;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let area = 0;
      let touchesEdge = false;
      let topRowHits = 0;
      let botRowHits = 0;
      let leftColHits = 0;
      let rightColHits = 0;

      while (qHead < qTail) {
        const p = q[qHead++];
        const px = p % w;
        const py = (p - px) / w;
        area++;

        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if (px <= 2 || py <= 2 || px >= w - 3 || py >= h - 3) {
          touchesEdge = true;
        }
        if (py <= 6) topRowHits++;
        if (py >= h - 7) botRowHits++;
        if (px <= 6) leftColHits++;
        if (px >= w - 7) rightColHits++;

        if (px > 0 && ink[p - 1] && compIds[p - 1] === -1) {
          compIds[p - 1] = cid;
          q[qTail++] = p - 1;
        }
        if (px + 1 < w && ink[p + 1] && compIds[p + 1] === -1) {
          compIds[p + 1] = cid;
          q[qTail++] = p + 1;
        }
        if (py > 0 && ink[p - w] && compIds[p - w] === -1) {
          compIds[p - w] = cid;
          q[qTail++] = p - w;
        }
        if (py + 1 < h && ink[p + w] && compIds[p + w] === -1) {
          compIds[p + w] = cid;
          q[qTail++] = p + w;
        }
      }

      comps.push({
        id: cid,
        minX,
        maxX,
        minY,
        maxY,
        area,
        touchesEdge,
        horizEdgeRun: Math.max(topRowHits, botRowHits) / Math.max(1, w),
        vertEdgeRun: Math.max(leftColHits, rightColHits) / Math.max(1, h),
      });
    }
  }

  // Classify bubble frame geometry & strip outer border rings / starburst spikes
  const roiCenterX = (roi.x0 + roi.x1) / 2;
  const isLargeCenteredHeader =
    w > sliceWidth * 0.28 &&
    h < sliceHeight * 0.18 &&
    Math.abs(roiCenterX - sliceWidth / 2) <= sliceWidth * 0.18;
  let frameKind: BubbleFrameKind = isLargeCenteredHeader ? 'title_banner' : 'speech';
  const eraseCompIds = new Set<number>();

  if (!isLargeCenteredHeader) {
    for (const c of comps) {
    const cw = c.maxX - c.minX + 1;
    const ch = c.maxY - c.minY + 1;
    const fillRatio = c.area / Math.max(1, cw * ch);

    const edgeMargin = Math.max(4, Math.round(Math.min(w, h) * 0.06));
    const nearOuterEdge =
      c.minX <= edgeMargin ||
      c.minY <= edgeMargin ||
      c.maxX >= w - edgeMargin - 1 ||
      c.maxY >= h - edgeMargin - 1;
    const strokeThickness = c.area / Math.max(1, 2 * (cw + ch));
    const isThinEdgeComponent =
      c.touchesEdge && nearOuterEdge && fillRatio < 0.34 && strokeThickness <= 4.5;

    const isEnclosingRing =
      isThinEdgeComponent &&
      w > 42 &&
      h > 32 &&
      cw >= w * 0.58 &&
      ch >= h * 0.58;

    const isEdgeFrameOrSpikeWall =
      isThinEdgeComponent &&
      w > 42 &&
      h > 32 &&
      ((ch >= h * 0.48 && cw <= w * 0.35) ||
        (cw >= w * 0.72 && ch >= h * 0.35));

    if (isEnclosingRing || isEdgeFrameOrSpikeWall) {
      eraseCompIds.add(c.id);
      if (c.horizEdgeRun > 0.45 && c.vertEdgeRun > 0.35) {
        frameKind = 'rect_box';
      } else if (c.area / Math.max(1, cw + ch) > 5.2 && isEnclosingRing) {
        frameKind = 'spiky';
      }
    }
    }
  }

  // Also check if top of ROI has a straight rectangular caption frame in source
  if (frameKind === 'speech' && eraseCompIds.size === 0) {
    const absY = offsetY + roi.y0;
    const nearPageTop = absY < Math.min(240, totalDocH * 0.14);
    const wideFlatBanner = w > sliceWidth * 0.36 && h < sliceHeight * 0.18;
    if (nearPageTop && wideFlatBanner) {
      frameKind = 'title_banner';
    }
  }

  // Paint only thin border components at the ROI edge; preserve central glyphs.
  let remainingInkPixels = 0;
  for (let i = 0; i < totalPx; i++) {
    const idx = i * 4;
    if (eraseCompIds.has(compIds[i])) {
      d[idx] = 255;
      d[idx + 1] = 255;
      d[idx + 2] = 255;
    } else {
      const lum = d[idx] * 0.3 + d[idx + 1] * 0.59 + d[idx + 2] * 0.11;
      if (lum > 188) {
        d[idx] = 255;
        d[idx + 1] = 255;
        d[idx + 2] = 255;
      } else {
        remainingInkPixels++;
      }
    }
  }
  // If cleanup would erase all ink, keep the untouched original crop.
  if (remainingInkPixels > 0) rCtx.putImageData(imgData, 0, 0);

  // Upscale small bubbles (< 120px height) and add generous white margin for Tesseract PSM 6
  const pad = 26;
  const requestedScale = h < 120 ? Math.min(2.2, 130 / Math.max(20, h)) : 1.0;
  const cropScale = Math.min(requestedScale, (1500 - pad * 2) / Math.max(1, w));
  const outCrop = document.createElement('canvas');
  outCrop.width = Math.round(w * cropScale) + pad * 2;
  outCrop.height = Math.round(h * cropScale) + pad * 2;
  const oCtx = outCrop.getContext('2d');
  if (oCtx) {
    oCtx.fillStyle = '#FFFFFF';
    oCtx.fillRect(0, 0, outCrop.width, outCrop.height);
    oCtx.imageSmoothingEnabled = true;
    oCtx.imageSmoothingQuality = 'high';
    oCtx.drawImage(
      rawCrop,
      0,
      0,
      w,
      h,
      pad,
      pad,
      Math.round(w * cropScale),
      Math.round(h * cropScale)
    );
  }

  return {
    canvas: outCrop,
    cropX0: roi.x0 - pad / cropScale,
    cropY0: roi.y0 - pad / cropScale,
    cropScale,
    frameKind,
    isHeaderCandidate: frameKind === 'rect_box' || frameKind === 'title_banner',
  };
}

/**
 * Prepares an upscaled high-contrast canvas, detects bubble ROIs, AND detects
 * dark narration/caption boxes (white text on black background).
 */
function prepareUpscaledSliceForOcr(
  source: OcrCanvasSource,
  ry0: number,
  ry1: number
): {
  normalCanvas: HTMLCanvasElement;
  invertedDarkBoxCanvas: HTMLCanvasElement | null;
  lightRois: TextRoiCandidate[];
  scale: number;
  offsetY: number;
} {
  const { width, height } = getSourceDims(source);
  const clampedY0 = Math.max(0, Math.floor(ry0));
  const clampedY1 = Math.min(height, Math.ceil(ry1));
  const sliceH = Math.max(32, clampedY1 - clampedY0);

  // Keep OCR slices at or below 1500px while retaining upscaling for smaller images.
  const scale = Math.min(1.4, 1500 / Math.max(1, width));
  const outW = Math.min(1500, Math.round(width * scale));
  const outH = Math.round(sliceH * scale);

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = outW;
  normalCanvas.height = outH;
  const nCtx = normalCanvas.getContext('2d');
  if (!nCtx) {
    return {
      normalCanvas,
      invertedDarkBoxCanvas: null,
      lightRois: [],
      scale,
      offsetY: clampedY0,
    };
  }

  nCtx.imageSmoothingEnabled = true;
  nCtx.imageSmoothingQuality = 'high';
  drawSourceRegion(source, 0, clampedY0, width, sliceH, nCtx, 0, 0, outW, outH);

  const imgData = nCtx.getImageData(0, 0, outW, outH);
  const d = imgData.data;

  const { lightRois, darkCellMask, darkCellHits, cols, rows } = detectTextRoiCandidates(
    imgData,
    outW,
    outH
  );

  let invertedDarkBoxCanvas: HTMLCanvasElement | null = null;
  if (darkCellHits >= 6) {
    const cell = 8;
    const dilated = new Uint8Array(cols * rows);
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        if (!darkCellMask[cy * cols + cx]) continue;
        for (let dy = -6; dy <= 6; dy++) {
          for (let dx = -5; dx <= 5; dx++) {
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

  return {
    normalCanvas,
    invertedDarkBoxCanvas,
    lightRois,
    scale,
    offsetY: clampedY0,
  };
}

function constrainCanvasForOcr(
  source: HTMLCanvasElement,
  maxWidth = 1500
): { canvas: HTMLCanvasElement; scale: number } {
  if (source.width <= maxWidth) return { canvas: source, scale: 1 };
  const scale = maxWidth / source.width;
  const canvas = document.createElement('canvas');
  canvas.width = maxWidth;
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return { canvas: source, scale: 1 };
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return { canvas, scale };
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

  let rawBoxes: RawBox[] = [];
  const hasKnownBubbles = Boolean(page.bubbles && page.bubbles.length > 0);
  const activeLang: OcrLanguage = 'rus';

  try {
    onProgress?.('Подготовка OCR движка...', 0.15);

    const extracted = await enqueueOcrTask(activeLang, async (worker) => {
        const timeoutPromise = (ms: number) =>
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('OCR timeout')), ms)
          );

        if (hasKnownBubbles && page.bubbles) {
          await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
          const collected: RawBox[] = [];
          for (let i = 0; i < page.bubbles.length; i++) {
            const bubble = page.bubbles[i];
            onProgress?.(
              `Чтение облачка ${i + 1} из ${page.bubbles.length}...`,
              0.3 + ((i + 1) / page.bubbles.length) * 0.6
            );
            const { crop, offsetX, offsetY } = cropBubbleCanvas(source, bubble);
            const { canvas: ocrCrop, scale: cropOcrScale } = constrainCanvasForOcr(crop);
            const result = await Promise.race([
              worker.recognize(ocrCrop, {}, { blocks: true }),
              timeoutPromise(18000),
            ]);

            const bubbleLines: RawBox[] = [];
            for (const block of result.data.blocks ?? []) {
              for (const para of block.paragraphs) {
                for (const line of para.lines) {
                  const cleaned = cleanLine(line.text, mode);
                  if (!isValidComicText(cleaned)) continue;
                  if (line.confidence < 35) continue;
                  bubbleLines.push({
                    text: cleaned,
                    confidence: line.confidence,
                    bbox: {
                      x0: Math.max(0, offsetX + Math.round(line.bbox.x0 / cropOcrScale)),
                      y0: Math.max(0, offsetY + Math.round(line.bbox.y0 / cropOcrScale)),
                      x1: Math.min(srcW, offsetX + Math.round(line.bbox.x1 / cropOcrScale)),
                      y1: Math.min(srcH, offsetY + Math.round(line.bbox.y1 / cropOcrScale)),
                    },
                    speakerName: bubble.speaker,
                    isNarrationBox: bubble.style === 'narration',
                    frameKind: bubble.style === 'narration' ? 'rect_box' : bubble.style === 'shout' ? 'spiky' : 'speech',
                    roiGroupId: `known-${bubble.id}`,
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
                frameKind: bubble.style === 'narration' ? 'rect_box' : bubble.style === 'shout' ? 'spiky' : 'speech',
                roiGroupId: `known-${bubble.id}`,
              });
            }
          }
          await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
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

          const {
            normalCanvas,
            invertedDarkBoxCanvas,
            lightRois,
            scale,
            offsetY,
          } = prepareUpscaledSliceForOcr(source, reg.y0, reg.y1);

          // Pass 1: Targeted single-block OCR on each cleaned comic bubble ROI
          const roiBoxes: RawBox[] = [];
          if (lightRois.length > 0) {
            await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
            for (let k = 0; k < lightRois.length; k++) {
              const roi = lightRois[k];
              const prepared = prepareCleanBubbleCrop(
                normalCanvas,
                roi,
                normalCanvas.width,
                normalCanvas.height,
                offsetY,
                srcH
              );

              if (
                prepared.frameKind === 'speech' &&
                isLikelyIllustrationRegion(normalCanvas, roi.x0, roi.y0, roi.x1, roi.y1)
              ) {
                continue;
              }

              // Cropped speech bubbles and title/header regions use single-block recognition.
              await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
              const roiRes = await Promise.race([
                worker.recognize(prepared.canvas, {}, { blocks: true }),
                timeoutPromise(12000),
              ]);

              const roiGroupId = `roi-${rIdx}-${k}`;
              const roiCenterX = (roi.x0 + roi.x1) / 2;
              const roiCenterY = (roi.y0 + roi.y1) / 2;
              const centeredHeaderCandidate =
                lightRois.length === 1 &&
                roi.x1 - roi.x0 >= normalCanvas.width * 0.28 &&
                roi.y1 - roi.y0 <= normalCanvas.height * 0.18 &&
                Math.abs(roiCenterX - normalCanvas.width / 2) <= normalCanvas.width * 0.18 &&
                roiCenterY >= normalCanvas.height * 0.12 &&
                roiCenterY <= normalCanvas.height * 0.88;
              for (const block of roiRes.data.blocks ?? []) {
                for (const para of block.paragraphs) {
                  for (const line of para.lines) {
                    const cleaned = cleanLine(line.text, mode);
                    if (!isValidComicText(cleaned)) continue;
                    if (line.confidence < 32) continue;
                    roiBoxes.push({
                      text: cleaned,
                      confidence: line.confidence,
                      frameKind: prepared.frameKind,
                      isHeaderCandidate: prepared.isHeaderCandidate || centeredHeaderCandidate,
                      isNarrationBox: prepared.frameKind === 'rect_box',
                      roiGroupId,
                      bbox: {
                        x0: Math.max(
                          0,
                          Math.round(
                            (prepared.cropX0 + line.bbox.x0 / prepared.cropScale) / scale
                          )
                        ),
                        y0: Math.max(
                          0,
                          offsetY +
                            Math.round(
                              (prepared.cropY0 + line.bbox.y0 / prepared.cropScale) / scale
                            )
                        ),
                        x1: Math.min(
                          srcW,
                          Math.round(
                            (prepared.cropX0 + line.bbox.x1 / prepared.cropScale) / scale
                          )
                        ),
                        y1: Math.min(
                          srcH,
                          offsetY +
                            Math.round(
                              (prepared.cropY0 + line.bbox.y1 / prepared.cropScale) / scale
                            )
                        ),
                      },
                    });
                  }
                }
              }
            }
          }

          // Full-slice OCR supplements bubble ROIs so standalone captions/chat text is found too.
          const passA: RawBox[] = [];
          await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
          const sparseRes = await Promise.race([
            worker.recognize(normalCanvas, {}, { blocks: true }),
            timeoutPromise(12000),
          ]);
          for (const block of sparseRes.data.blocks ?? []) {
            for (const para of block.paragraphs) {
              for (const line of para.lines) {
                const cleaned = cleanLine(line.text, mode);
                if (!isValidComicText(cleaned)) continue;
                if (line.confidence < 34) continue;
                if (
                  isLikelyIllustrationRegion(
                    normalCanvas,
                    line.bbox.x0,
                    line.bbox.y0,
                    line.bbox.x1,
                    line.bbox.y1
                  )
                ) continue;
                const y0Doc = Math.max(0, offsetY + Math.round(line.bbox.y0 / scale));
                passA.push({
                  text: cleaned,
                  confidence: line.confidence,
                  isNarrationBox: true,
                  frameKind: 'rect_box',
                  isHeaderCandidate: y0Doc < Math.min(220, srcH * 0.12),
                  bbox: {
                    x0: Math.max(0, Math.round(line.bbox.x0 / scale)),
                    y0: y0Doc,
                    x1: Math.min(srcW, Math.round(line.bbox.x1 / scale)),
                    y1: Math.min(srcH, offsetY + Math.round(line.bbox.y1 / scale)),
                  },
                });
              }
            }
          }

          let combined = mergeDualPassBoxes(roiBoxes, passA);

          // Pass 3: Dark narration boxes (white lettering on black rectangles)
          if (invertedDarkBoxCanvas) {
            await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
            const invRes = await Promise.race([
              worker.recognize(invertedDarkBoxCanvas, {}, { blocks: true }),
              timeoutPromise(18000),
            ]);
            const passB: RawBox[] = [];
            for (const block of invRes.data.blocks ?? []) {
              for (const para of block.paragraphs) {
                for (const line of para.lines) {
                  const cleaned = cleanLine(line.text, mode);
                  if (!isValidComicText(cleaned)) continue;
                  if (line.confidence < 36) continue;
                  passB.push({
                    text: cleaned,
                    confidence: line.confidence,
                    isNarrationBox: true,
                    frameKind: 'dark_box',
                    roiGroupId: `dark-${rIdx}`,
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
            combined = mergeDualPassBoxes(combined, passB);
          }

          allBoxes = mergeDualPassBoxes(allBoxes, combined);
        }

        await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
        return allBoxes;
    }, onProgress);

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
        frameKind: b.style === 'narration' ? 'rect_box' : b.style === 'shout' ? 'spiky' : 'speech',
        roiGroupId: `known-${b.id}`,
      }));
    } else {
      warnings.push(
        'Не удалось загрузить языковой пакет Tesseract для пользовательского файла.'
      );
    }
  }

  onProgress?.('Анализ ролей диктора и эмоций реплик...', 0.95);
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
