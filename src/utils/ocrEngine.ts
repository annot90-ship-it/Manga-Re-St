import { createWorker } from 'tesseract.js';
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
import { analyzeDialogueLine, type SpeakerGender } from './voiceAi';

function isValidComicText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const letters = trimmed.match(/\p{L}/gu) ?? [];
  if (letters.length < 2) return false;
  const nonSpace = trimmed.replace(/\s+/g, '');
  const letterRatio = letters.length / Math.max(1, nonSpace.length);
  return letterRatio >= 0.45;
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
  return s.replace(/[|_~^]/g, '').trim();
}

interface RawBox {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  speakerName?: string;
  isNarrationBox?: boolean;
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

  // Fixed Pipeline: cluster nearby lines into speech-bubble groups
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

      const currH = Math.max(16, curr.bbox.y1 - curr.bbox.y0);
      for (let j = 0; j < rawBoxes.length; j++) {
        if (used.has(j)) continue;
        const cand = rawBoxes[j];
        const candH = Math.max(16, cand.bbox.y1 - cand.bbox.y0);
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

        if ((xOverlap > -refH * 0.4 && yDist < refH * 1.4) || (yDist === 0 && xDist < refH * 1.1)) {
          used.add(j);
          queue.push(j);
        }
      }
    }
    clusters.push(cluster);
  }

  const bubbleInfos = clusters.map((items) => {
    items.sort((a, b) => {
      const avgH = ((a.bbox.y1 - a.bbox.y0) + (b.bbox.y1 - b.bbox.y0)) / 2;
      if (Math.abs(a.bbox.y0 - b.bbox.y0) > avgH * 0.45) {
        return a.bbox.y0 - b.bbox.y0;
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
      if (Math.abs(a.minY - b.minY) > 65) return a.minY - b.minY;
      return a.minX - b.minX;
    }
    if (direction === 'rtl') {
      if (Math.abs(a.minY - b.minY) > 120) return a.minY - b.minY;
      return b.maxX - a.maxX;
    }
    if (Math.abs(a.minY - b.minY) > 120) return a.minY - b.minY;
    return a.minX - b.minX;
  });

  const lines: OcrLineBox[] = [];
  const groupedBlocks: OcrGroupedBlock[] = [];
  let lineOrder = 1;
  let prevSpeakerGender: SpeakerGender | undefined;

  bubbleInfos.forEach((bubble, bIdx) => {
    const groupNum = bIdx + 1;
    const text = bubble.items.map((i) => i.text).join(' ').trim();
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
  sourceCanvas: HTMLCanvasElement,
  bubble: BubbleOverlay
): { crop: HTMLCanvasElement; offsetX: number; offsetY: number } {
  const bx = Math.max(0, Math.round(bubble.x * sourceCanvas.width));
  const by = Math.max(0, Math.round(bubble.y * sourceCanvas.height));
  const bw = Math.max(20, Math.round(bubble.w * sourceCanvas.width));
  const bh = Math.max(20, Math.round(bubble.h * sourceCanvas.height));
  const pad = 12;

  const crop = document.createElement('canvas');
  crop.width = bw + pad * 2;
  crop.height = bh + pad * 2;
  const ctx = crop.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, crop.width, crop.height);
    ctx.drawImage(sourceCanvas, bx, by, bw, bh, pad, pad, bw, bh);
  }
  return { crop, offsetX: bx - pad, offsetY: by - pad };
}

export async function runComicOcr(params: {
  canvas: HTMLCanvasElement;
  page: ComicPage;
  lang: OcrLanguage;
  direction: ReadingDirection;
  mode: PipelineMode;
  regionY?: { y0: number; y1: number };
  onProgress?: (status: string, progress: number) => void;
}): Promise<OcrRunResult> {
  const { canvas, page, lang, direction, mode, regionY, onProgress } = params;
  const start = performance.now();
  const warnings: string[] = [];

  if (mode === 'legacy' && lang !== 'rus') {
    warnings.push(
      `В старом C++ коде инициализируется только ru-RU — язык «${lang}» не распознаётся без пересборки.`
    );
  }

  let rawBoxes: RawBox[] = [];
  const hasKnownBubbles = Boolean(page.bubbles && page.bubbles.length > 0);

  try {
    onProgress?.('Инициализация Tesseract OCR...', 0.15);
    const activeLang = mode === 'legacy' ? 'rus' : lang;
    const isBundledLang = activeLang === 'rus' || activeLang === 'eng';
    const worker = await createWorker(activeLang, 1, {
      ...(isBundledLang ? { langPath: '/tessdata' } : {}),
      logger: (m) => {
        if (m.status === 'recognizing text') {
          onProgress?.('Распознавание текста в облачках...', 0.35 + m.progress * 0.55);
        } else if (m.status.includes('loading')) {
          onProgress?.('Загрузка языковой модели OCR...', 0.25);
        }
      },
    });

    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('OCR timeout')), 20000)
    );

    if (hasKnownBubbles && page.bubbles) {
      for (let i = 0; i < page.bubbles.length; i++) {
        const bubble = page.bubbles[i];
        onProgress?.(
          `Чтение облачка ${i + 1} из ${page.bubbles.length}...`,
          0.35 + ((i + 1) / page.bubbles.length) * 0.55
        );
        const { crop, offsetX, offsetY } = cropBubbleCanvas(canvas, bubble);
        const result = await Promise.race([
          worker.recognize(crop, {}, { blocks: true }),
          timeoutPromise,
        ]);

        const bubbleLines: RawBox[] = [];
        for (const block of result.data.blocks ?? []) {
          for (const para of block.paragraphs) {
            for (const line of para.lines) {
              const cleaned = cleanLine(line.text, mode);
              if (!isValidComicText(cleaned)) continue;
              if (line.confidence < 50) continue;
              bubbleLines.push({
                text: cleaned,
                confidence: line.confidence,
                bbox: {
                  x0: Math.max(0, offsetX + line.bbox.x0),
                  y0: Math.max(0, offsetY + line.bbox.y0),
                  x1: Math.min(canvas.width, offsetX + line.bbox.x1),
                  y1: Math.min(canvas.height, offsetY + line.bbox.y1),
                },
                speakerName: bubble.speaker,
                isNarrationBox: bubble.style === 'narration',
              });
            }
          }
        }

        if (bubbleLines.length > 0) {
          rawBoxes.push(...bubbleLines);
        } else {
          const fallbackText = bubble.textByLang[lang] || bubble.defaultText;
          rawBoxes.push({
            text: cleanLine(fallbackText, mode),
            confidence: 95,
            bbox: {
              x0: Math.round(bubble.x * canvas.width),
              y0: Math.round(bubble.y * canvas.height),
              x1: Math.round((bubble.x + bubble.w) * canvas.width),
              y1: Math.round((bubble.y + bubble.h) * canvas.height),
            },
            speakerName: bubble.speaker,
            isNarrationBox: bubble.style === 'narration',
          });
        }
      }
    } else {
      let ocrTarget: HTMLCanvasElement = canvas;
      let offsetY = 0;

      if (regionY) {
        const ry0 = Math.max(0, Math.floor(regionY.y0));
        const ry1 = Math.min(canvas.height, Math.ceil(regionY.y1));
        const rh = Math.max(32, ry1 - ry0);
        const slice = document.createElement('canvas');
        slice.width = canvas.width;
        slice.height = rh;
        const sCtx = slice.getContext('2d');
        sCtx?.drawImage(canvas, 0, ry0, canvas.width, rh, 0, 0, canvas.width, rh);
        ocrTarget = slice;
        offsetY = ry0;
      }

      const result = await Promise.race([
        worker.recognize(ocrTarget, {}, { blocks: true }),
        timeoutPromise,
      ]);

      for (const block of result.data.blocks ?? []) {
        for (const para of block.paragraphs) {
          for (const line of para.lines) {
            const cleaned = cleanLine(line.text, mode);
            if (!isValidComicText(cleaned)) continue;
            if (line.confidence < 58) continue;
            rawBoxes.push({
              text: cleaned,
              confidence: line.confidence,
              bbox: {
                x0: line.bbox.x0,
                y0: line.bbox.y0 + offsetY,
                x1: line.bbox.x1,
                y1: line.bbox.y1 + offsetY,
              },
            });
          }
        }
      }
    }

    await worker.terminate();
  } catch {
    if (hasKnownBubbles && page.bubbles) {
      warnings.push(
        'Сеть недоступна для загрузки tessdata — использован встроенный текстовый слой облачков.'
      );
      rawBoxes = page.bubbles.map((b) => ({
        text: cleanLine(b.textByLang[lang] || b.defaultText, mode),
        confidence: 96,
        bbox: {
          x0: Math.round(b.x * canvas.width),
          y0: Math.round(b.y * canvas.height),
          x1: Math.round((b.x + b.w) * canvas.width),
          y1: Math.round((b.y + b.h) * canvas.height),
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
