import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownToLine,
  BookOpen,
  Camera,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Crop,
  Eye,
  EyeOff,
  Film,
  Library,
  Pause,
  Play,
  RotateCcw,
  ScanText,
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AppSettings,
  BubbleOverlay,
  ComicPage,
  ComicSeries,
  ContrastMode,
  OcrGroupedBlock,
  OcrLanguage,
  OcrLineBox,
  OcrRunResult,
  ReadingDirection,
  SavedMediaItem,
  VoiceMode,
} from '../types/manga';
import { renderPageToCanvas } from '../utils/canvasCompositor';
import { LiveSessionRecorder } from '../utils/liveSessionRecorder';
import {
  exportNarratedAudioWav,
  exportNarratedVideoWebm,
} from '../utils/mediaExporter';
import { inventBubblesForPage, runComicOcr } from '../utils/ocrEngine';
import {
  speakBlocks,
  speakSingleBlockAwaitable,
  stopAllSpeech,
  type TtsProgressInfo,
} from '../utils/ttsEngine';
import type { EmotionTone, SpeakerGender } from '../utils/voiceAi';
import type { VoiceProfilesMap } from '../utils/voiceProfiles';

interface ReaderWorkspaceProps {
  sidebarSlot: HTMLDivElement | null;
  seriesList: ComicSeries[];
  selectedSeriesId: string;
  onSelectSeries: (id: string) => void;
  onDeleteSeries: (id: string) => void;
  onRestoreDemoSeries: () => void;
  pageIndex: number;
  onChangePage: (idx: number) => void;
  progressMap: Record<string, number>;
  onUpdatePageBubbles: (
    seriesId: string,
    pageId: string,
    bubbles: BubbleOverlay[]
  ) => void;
  onTriggerUpload: () => void;
  settings: AppSettings;
  voiceProfiles: VoiceProfilesMap;
  onSaveMediaItem: (item: SavedMediaItem) => Promise<void>;
}

const LANG_OPTIONS: { value: OcrLanguage; label: string }[] = [
  { value: 'rus', label: 'Русский (rus)' },
  { value: 'eng', label: 'English (eng)' },
  { value: 'kor', label: 'Корейский (한국어)' },
  { value: 'jpn', label: 'Японский (日本語)' },
  { value: 'chi_sim', label: 'Китайский (中文)' },
];

const DIRECTION_OPTIONS: { value: ReadingDirection; label: string }[] = [
  { value: 'vertical', label: 'Манхва · Сверху вниз' },
  { value: 'rtl', label: 'Манга · Справа налево' },
  { value: 'ltr', label: 'Маньхуа · Слева направо' },
];

const EMOTION_LABELS: Record<EmotionTone, string> = {
  calm: 'Спокойно',
  intense: 'Напор / крик',
  question: 'Вопрос',
  suspense: 'Напряжение',
  narration: 'Рассказчик',
};

const SCROLL_SPEED_PX_PER_SEC: Record<'slow' | 'medium' | 'fast', number> = {
  slow: 32,
  medium: 64,
  fast: 112,
};

interface CropSelection {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

function makeBlockKey(pageId: string, block: OcrGroupedBlock): string {
  const yBucket = block.bbox ? Math.round(block.bbox.y0 / 28) : block.id;
  const cleanSnippet = block.text.trim().toLowerCase().slice(0, 36);
  return `${pageId}::${yBucket}::${cleanSnippet}`;
}

function formatDurationClock(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function boxesOverlapVertical(
  a: { x0: number; y0: number; x1: number; y1: number },
  b: { x0: number; y0: number; x1: number; y1: number }
): boolean {
  const interX = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const interY = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  if (interX <= 0 || interY <= 0) return false;
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  const inter = interX * interY;
  return inter / Math.min(areaA, areaB) > 0.45;
}

export const ReaderWorkspace: React.FC<ReaderWorkspaceProps> = ({
  sidebarSlot,
  seriesList,
  selectedSeriesId,
  onSelectSeries,
  onDeleteSeries,
  onRestoreDemoSeries,
  pageIndex,
  onChangePage,
  progressMap,
  onUpdatePageBubbles,
  onTriggerUpload,
  settings,
  voiceProfiles,
  onSaveMediaItem,
}) => {
  const activeSeries =
    seriesList.find((s) => s.id === selectedSeriesId) || seriesList[0] || null;
  const safePageIdx = activeSeries
    ? Math.min(pageIndex, Math.max(0, activeSeries.pages.length - 1))
    : 0;
  const activePage = activeSeries?.pages[safePageIdx] ?? null;

  const [showLibraryGrid, setShowLibraryGrid] = useState(false);
  const [ocrLang, setOcrLang] = useState<OcrLanguage>(
    activeSeries?.defaultLang ?? settings.defaultOcrLang
  );
  const [direction, setDirection] = useState<ReadingDirection>(
    activeSeries?.direction ?? settings.defaultDirection
  );
  const [contrastPreview, setContrastPreview] = useState<ContrastMode>(
    settings.contrastMode
  );
  const [voiceMode, setVoiceMode] = useState<VoiceMode>(settings.voiceMode);
  const [showOverlay, setShowOverlay] = useState(true);

  // Zoom, pan & magnifier state
  const [zoomMode, setZoomMode] = useState<'fit' | 'zoom'>('fit');
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [viewportWidth, setViewportWidth] = useState<number>(920);
  const [canvasDims, setCanvasDims] = useState<{ w: number; h: number }>({
    w: 900,
    h: 1200,
  });
  const [magnifierActive, setMagnifierActive] = useState(false);
  const [magnifierPos, setMagnifierPos] = useState<{
    viewX: number;
    viewY: number;
    normX: number;
    normY: number;
  } | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  // Live Play/Pause auto-reading + Auto-scroll + Live Video+Audio recording
  const [liveReadingActive, setLiveReadingActive] = useState(false);
  const [readMemoryCount, setReadMemoryCount] = useState(0);
  const [autoScrollActive, setAutoScrollActive] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState<'slow' | 'medium' | 'fast'>(
    'medium'
  );
  const [isRecordingSession, setIsRecordingSession] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);

  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanStatus, setScanStatus] = useState('Готово к чтению и озвучке');
  const [ttsError, setTtsError] = useState<string | null>(null);
  const [synthesizingBlockId, setSynthesizingBlockId] = useState<number | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<TtsProgressInfo | null>(null);
  const [exportProgress, setExportProgress] = useState<{
    label: string;
    pct: number;
  } | null>(null);

  const [ocrResult, setOcrResult] = useState<OcrRunResult | null>(null);
  const [speakingBlockId, setSpeakingBlockId] = useState<number | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  // Snipping crop on page canvas
  const [snippingActive, setSnippingActive] = useState(false);
  const [cropRect, setCropRect] = useState<CropSelection | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasWrapperRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const magnifierCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  // Mutable refs for live reading, auto-scroll, and live session recorder loops
  const activeSeriesRef = useRef(activeSeries);
  activeSeriesRef.current = activeSeries;
  const activePageRef = useRef(activePage);
  activePageRef.current = activePage;
  const safePageIdxRef = useRef(safePageIdx);
  safePageIdxRef.current = safePageIdx;
  const ocrLangRef = useRef(ocrLang);
  ocrLangRef.current = ocrLang;
  const directionRef = useRef(direction);
  directionRef.current = direction;
  const contrastRef = useRef(contrastPreview);
  contrastRef.current = contrastPreview;
  const voiceModeRef = useRef(voiceMode);
  voiceModeRef.current = voiceMode;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const voiceProfilesRef = useRef(voiceProfiles);
  voiceProfilesRef.current = voiceProfiles;

  const liveReadingRef = useRef(liveReadingActive);
  liveReadingRef.current = liveReadingActive;
  const autoScrollRef = useRef(autoScrollActive);
  autoScrollRef.current = autoScrollActive;
  const autoScrollSpeedRef = useRef(autoScrollSpeed);
  autoScrollSpeedRef.current = autoScrollSpeed;
  const isSpeakingNowRef = useRef(false);
  const activeLiveBlockRef = useRef<OcrGroupedBlock | null>(null);
  const pageTurnCooldownRef = useRef<number>(0);

  const ocrCacheRef = useRef<Map<string, OcrRunResult>>(new Map());
  const scannedStripsRef = useRef<Map<string, Set<number>>>(new Map());
  const readBlockKeysRef = useRef<Set<string>>(new Set());
  const liveLoopRunningRef = useRef(false);
  const liveWakeupRef = useRef<(() => void) | null>(null);
  const liveRecorderRef = useRef<LiveSessionRecorder | null>(null);

  // Keep viewport width measured cleanly for crisp zoom scaling
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 120) {
        setViewportWidth(el.clientWidth);
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activePage?.id, showLibraryGrid]);

  useEffect(() => {
    if (!activeSeries) return;
    setOcrLang(activeSeries.defaultLang);
    setDirection(activeSeries.direction);
  }, [activeSeries?.id, activeSeries?.defaultLang, activeSeries?.direction]);

  useEffect(() => {
    setContrastPreview(settings.contrastMode);
    setVoiceMode(settings.voiceMode);
  }, [settings.contrastMode, settings.voiceMode]);

  useEffect(() => {
    return () => {
      liveReadingRef.current = false;
      autoScrollRef.current = false;
      liveWakeupRef.current?.();
      stopAllSpeech();
      exportAbortRef.current?.abort();
      liveRecorderRef.current?.abort();
    };
  }, []);

  // Live session recording timer
  useEffect(() => {
    if (!isRecordingSession) {
      setRecordingSec(0);
      return;
    }
    const id = window.setInterval(() => {
      setRecordingSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isRecordingSession]);

  // Repaint page canvas whenever page / OCR language / contrast changes
  useEffect(() => {
    if (!activePage) return;
    let cancelled = false;
    stopAllSpeech();
    setSpeakingBlockId(null);
    activeLiveBlockRef.current = null;
    isSpeakingNowRef.current = false;
    setSynthesizingBlockId(null);
    setDownloadProgress(null);
    setTtsError(null);
    setRenderError(null);

    const cacheKey = `${activePage.id}:${ocrLang}:${contrastPreview}`;
    const cached = ocrCacheRef.current.get(cacheKey) || null;
    setOcrResult(cached);
    setScanStatus(
      liveReadingRef.current
        ? 'Страница открыта — продолжаю живое чтение...'
        : 'Готово к чтению и озвучке'
    );

    async function paint() {
      if (!activePage) return;
      try {
        const offscreen = await renderPageToCanvas(
          activePage,
          ocrLang,
          contrastPreview
        );
        if (cancelled) return;
        renderedCanvasRef.current = offscreen;
        setCanvasDims({ w: offscreen.width, h: offscreen.height });

        // Automatically open tall webtoon/manhwa strips at 100% width for instant legibility
        const isTallStrip = !activePage.bubbles && offscreen.height / Math.max(1, offscreen.width) > 1.45;
        if (isTallStrip) {
          setZoomMode('zoom');
          setZoomPercent((prev) => (prev < 100 ? 100 : prev));
        }

        const target = previewCanvasRef.current;
        if (target) {
          target.width = offscreen.width;
          target.height = offscreen.height;
          const ctx = target.getContext('2d');
          ctx?.drawImage(offscreen, 0, 0);
        }

        if (viewportRef.current) {
          viewportRef.current.scrollTop = 0;
          viewportRef.current.scrollLeft = 0;
        }
        pageTurnCooldownRef.current = performance.now() + 350;
        liveWakeupRef.current?.();
      } catch (err) {
        if (!cancelled) {
          setRenderError(
            err instanceof Error ? err.message : 'Ошибка рендера страницы'
          );
        }
      }
    }

    void paint();
    return () => {
      cancelled = true;
    };
  }, [activePage?.id, activePage?.bubbles, ocrLang, contrastPreview]);

  // Draw Magnifier lens canvas whenever cursor moves
  useEffect(() => {
    if (!magnifierActive || !magnifierPos || !renderedCanvasRef.current) return;
    const magCanvas = magnifierCanvasRef.current;
    const srcCanvas = renderedCanvasRef.current;
    if (!magCanvas || !srcCanvas) return;

    const mCtx = magCanvas.getContext('2d');
    if (!mCtx) return;

    const lensSize = magCanvas.width;
    const zoomFactor = 2.8;
    const sampleW = Math.max(40, Math.round(lensSize / zoomFactor));
    const sampleH = Math.max(40, Math.round(lensSize / zoomFactor));
    const cx = magnifierPos.normX * srcCanvas.width;
    const cy = magnifierPos.normY * srcCanvas.height;
    const sx = Math.max(0, Math.min(srcCanvas.width - sampleW, cx - sampleW / 2));
    const sy = Math.max(0, Math.min(srcCanvas.height - sampleH, cy - sampleH / 2));

    mCtx.clearRect(0, 0, lensSize, lensSize);
    mCtx.fillStyle = '#121318';
    mCtx.fillRect(0, 0, lensSize, lensSize);
    mCtx.drawImage(srcCanvas, sx, sy, sampleW, sampleH, 0, 0, lensSize, lensSize);

    // Subtle center crosshair
    mCtx.strokeStyle = 'rgba(217, 56, 30, 0.45)';
    mCtx.lineWidth = 1;
    mCtx.beginPath();
    mCtx.moveTo(lensSize / 2 - 8, lensSize / 2);
    mCtx.lineTo(lensSize / 2 + 8, lensSize / 2);
    mCtx.moveTo(lensSize / 2, lensSize / 2 - 8);
    mCtx.lineTo(lensSize / 2, lensSize / 2 + 8);
    mCtx.stroke();
  }, [magnifierActive, magnifierPos]);

  // Compute visible range in offscreen canvas coordinates [visY0, visY1]
  const getVisibleCanvasYRange = useCallback((): { visY0: number; visY1: number } => {
    const vp = viewportRef.current;
    const canvasEl = previewCanvasRef.current;
    const offscreen = renderedCanvasRef.current;
    if (!vp || !canvasEl || !offscreen || canvasEl.clientHeight <= 0) {
      return { visY0: 0, visY1: offscreen?.height || 1600 };
    }
    const vpRect = vp.getBoundingClientRect();
    const cvRect = canvasEl.getBoundingClientRect();
    const scaleY = offscreen.height / Math.max(1, cvRect.height);

    const visTopInCanvasPx = Math.max(0, vpRect.top - cvRect.top);
    const visBotInCanvasPx = Math.max(
      visTopInCanvasPx + 40,
      vpRect.bottom - cvRect.top
    );
    return {
      visY0: Math.max(0, visTopInCanvasPx * scaleY),
      visY1: Math.min(offscreen.height, visBotInCanvasPx * scaleY),
    };
  }, []);

  // Ensure OCR blocks exist for current page (uses strip-by-strip scanning for huge manhwa strips)
  const ensureOcrForVisibleRange = useCallback(
    async (
      canvas: HTMLCanvasElement,
      page: ComicPage,
      visY0: number,
      visY1: number
    ): Promise<OcrGroupedBlock[]> => {
      const lang = ocrLangRef.current;
      const dir = directionRef.current;
      const cacheKey = `${page.id}:${lang}:${contrastRef.current}`;

      const isHugeStrip = !page.bubbles?.length && canvas.height > 3200;

      if (!isHugeStrip) {
        const cached = ocrCacheRef.current.get(cacheKey);
        if (cached) return cached.groupedBlocks;

        setIsScanning(true);
        setScanProgress(0.1);
        const result = await runComicOcr({
          canvas,
          page,
          lang,
          direction: dir,
          mode: settingsRef.current.pipelineMode,
          onProgress: (status, progress) => {
            setScanStatus(status);
            setScanProgress(progress);
          },
        });
        setIsScanning(false);
        ocrCacheRef.current.set(cacheKey, result);
        if (activePageRef.current?.id === page.id) {
          setOcrResult(result);
        }
        return result.groupedBlocks;
      }

      // Strip-by-strip scanning for tall webtoon/manhwa images
      const STRIP_H = 1800;
      const STEP_H = 1560;
      let scannedSet = scannedStripsRef.current.get(cacheKey);
      if (!scannedSet) {
        scannedSet = new Set<number>();
        scannedStripsRef.current.set(cacheKey, scannedSet);
      }

      const scanStart = Math.max(0, visY0 - 160);
      const scanEnd = Math.min(canvas.height, visY1 + 420);
      const startIdx = Math.floor(scanStart / STEP_H);
      const endIdx = Math.floor(Math.max(scanStart, scanEnd - 1) / STEP_H);

      let mergedResult = ocrCacheRef.current.get(cacheKey) || {
        lines: [] as OcrLineBox[],
        groupedBlocks: [] as OcrGroupedBlock[],
        elapsedMs: 0,
        warnings: [],
        modeUsed: settingsRef.current.pipelineMode,
      };

      for (let stripIdx = startIdx; stripIdx <= endIdx; stripIdx++) {
        if (scannedSet.has(stripIdx)) continue;
        if (!liveReadingRef.current) break;

        const y0 = stripIdx * STEP_H;
        const y1 = Math.min(canvas.height, y0 + STRIP_H);
        if (y1 - y0 < 40) {
          scannedSet.add(stripIdx);
          continue;
        }

        setIsScanning(true);
        setScanProgress(0.25);
        setScanStatus(`Чтение полосы ${stripIdx + 1}...`);
        const stripRes = await runComicOcr({
          canvas,
          page,
          lang,
          direction: dir,
          mode: settingsRef.current.pipelineMode,
          regionY: { y0, y1 },
          onProgress: (st, pct) => {
            setScanStatus(st);
            setScanProgress(pct);
          },
        });
        scannedSet.add(stripIdx);
        setIsScanning(false);

        const nextBlocks = [...mergedResult.groupedBlocks];
        for (const cand of stripRes.groupedBlocks) {
          const dup = nextBlocks.some((existing) => {
            if (existing.bbox && cand.bbox && boxesOverlapVertical(existing.bbox, cand.bbox)) {
              return true;
            }
            const yClose =
              existing.bbox &&
              cand.bbox &&
              Math.abs(existing.bbox.y0 - cand.bbox.y0) < 40;
            return Boolean(yClose && existing.text === cand.text);
          });
          if (!dup) {
            nextBlocks.push(cand);
          }
        }

        nextBlocks.sort((a, b) => {
          const ay = a.bbox?.y0 ?? 0;
          const by = b.bbox?.y0 ?? 0;
          if (Math.abs(ay - by) > 65) return ay - by;
          return (a.bbox?.x0 ?? 0) - (b.bbox?.x0 ?? 0);
        });

        const reindexedBlocks = nextBlocks.map((b, idx) => ({ ...b, id: idx + 1 }));
        const nextLines = [...mergedResult.lines, ...stripRes.lines];

        mergedResult = {
          ...mergedResult,
          lines: nextLines,
          groupedBlocks: reindexedBlocks,
          elapsedMs: mergedResult.elapsedMs + stripRes.elapsedMs,
        };
        ocrCacheRef.current.set(cacheKey, mergedResult);
        if (activePageRef.current?.id === page.id) {
          setOcrResult(mergedResult);
        }
      }

      return mergedResult.groupedBlocks;
    },
    []
  );

  // Continuous live reading loop (Play / Pause without re-reading past bubbles)
  const kickLiveReadingLoop = useCallback(() => {
    if (liveLoopRunningRef.current) {
      liveWakeupRef.current?.();
      return;
    }

    const runLoop = async () => {
      liveLoopRunningRef.current = true;
      try {
        while (liveReadingRef.current) {
          const canvas = renderedCanvasRef.current;
          const page = activePageRef.current;
          if (!canvas || !page) {
            await new Promise<void>((resolve) => {
              liveWakeupRef.current = resolve;
              window.setTimeout(resolve, 160);
            });
            liveWakeupRef.current = null;
            continue;
          }

          const { visY0, visY1 } = getVisibleCanvasYRange();
          let blocks: OcrGroupedBlock[] = [];
          try {
            blocks = await ensureOcrForVisibleRange(canvas, page, visY0, visY1);
          } catch (err) {
            setIsScanning(false);
            setTtsError(
              err instanceof Error ? err.message : 'Ошибка OCR во время чтения.'
            );
          }

          if (!liveReadingRef.current) break;
          if (activePageRef.current?.id !== page.id) continue;

          // Find first unread block visible on screen (or touching visible region)
          const nextBlock = blocks.find((b) => {
            const key = makeBlockKey(page.id, b);
            if (readBlockKeysRef.current.has(key)) return false;
            if (!b.bbox) return true;
            const centerY = (b.bbox.y0 + b.bbox.y1) / 2;
            const inWindow =
              b.bbox.y1 >= visY0 - 60 && b.bbox.y0 <= visY1 + 55;
            const centerVisible = centerY >= visY0 - 40 && centerY <= visY1 + 45;
            return inWindow || centerVisible;
          });

          if (!nextBlock) {
            setScanStatus(
              blocks.length === 0
                ? 'На видимом участке реплик нет — пролистайте вниз.'
                : 'Прочитано всё на экране — пролистайте вниз к новым репликам.'
            );
            // Wait until user scrolls, auto-scroll advances, or page changes
            await new Promise<void>((resolve) => {
              const timer = window.setTimeout(resolve, 450);
              liveWakeupRef.current = () => {
                window.clearTimeout(timer);
                resolve();
              };
            });
            liveWakeupRef.current = null;
            continue;
          }

          const blockKey = makeBlockKey(page.id, nextBlock);
          isSpeakingNowRef.current = true;
          activeLiveBlockRef.current = nextBlock;
          setSpeakingBlockId(nextBlock.id);
          setTtsError(null);
          setScanStatus(`Читаю реплику #${nextBlock.id}...`);

          try {
            const { completed } = await speakSingleBlockAwaitable({
              block: nextBlock,
              lang: ocrLangRef.current,
              voiceMode: voiceModeRef.current,
              rate: settingsRef.current.speechRate,
              voiceProfiles: voiceProfilesRef.current,
              expressiveMode: settingsRef.current.expressiveMode,
              onSynthesizing: (active) =>
                setSynthesizingBlockId(active ? nextBlock.id : null),
              onDownloadProgress: (info) => setDownloadProgress(info),
              onStartSpeaking: () => setSpeakingBlockId(nextBlock.id),
            });

            isSpeakingNowRef.current = false;
            setSynthesizingBlockId(null);
            setDownloadProgress(null);

            if (!liveReadingRef.current) {
              // Paused mid-block: keep block unread so resume continues cleanly
              setSpeakingBlockId(null);
              activeLiveBlockRef.current = null;
              break;
            }

            if (completed) {
              readBlockKeysRef.current.add(blockKey);
              setReadMemoryCount(readBlockKeysRef.current.size);
              setSpeakingBlockId(null);
              activeLiveBlockRef.current = null;

              const targetGender =
                voiceModeRef.current === 'female'
                  ? 'female'
                  : voiceModeRef.current === 'male'
                    ? 'male'
                    : nextBlock.gender;
              const pauseMs =
                voiceProfilesRef.current[targetGender]?.pauseMs ?? 180;
              await new Promise<void>((resolve) => {
                const timer = window.setTimeout(resolve, pauseMs);
                liveWakeupRef.current = () => {
                  window.clearTimeout(timer);
                  resolve();
                };
              });
              liveWakeupRef.current = null;
            }
          } catch (err) {
            isSpeakingNowRef.current = false;
            setSynthesizingBlockId(null);
            setDownloadProgress(null);
            setSpeakingBlockId(null);
            activeLiveBlockRef.current = null;
            setTtsError(
              err instanceof Error ? err.message : 'Ошибка озвучки реплики.'
            );
            setLiveReadingActive(false);
            liveReadingRef.current = false;
            break;
          }
        }
      } finally {
        liveLoopRunningRef.current = false;
        isSpeakingNowRef.current = false;
        setSynthesizingBlockId(null);
        setDownloadProgress(null);
      }
    };

    void runLoop();
  }, [ensureOcrForVisibleRange, getVisibleCanvasYRange]);

  const handleToggleLiveReading = () => {
    if (liveReadingActive) {
      setLiveReadingActive(false);
      liveReadingRef.current = false;
      liveWakeupRef.current?.();
      stopAllSpeech();
      setSpeakingBlockId(null);
      activeLiveBlockRef.current = null;
      isSpeakingNowRef.current = false;
      setScanStatus('Озвучка на паузе');
    } else {
      setTtsError(null);
      setLiveReadingActive(true);
      liveReadingRef.current = true;
      kickLiveReadingLoop();
    }
  };

  const handleResetReadMemory = () => {
    readBlockKeysRef.current.clear();
    setReadMemoryCount(0);
    setScanStatus('Память прочитанного сброшена — можно читать заново.');
    if (liveReadingRef.current) {
      liveWakeupRef.current?.();
    }
  };

  // Smooth Auto-Scroll down loop (with automatic page advance at bottom)
  useEffect(() => {
    if (!autoScrollActive) return;
    let rafId = 0;
    let lastTs = performance.now();
    let carry = 0;
    let bottomReachedAt: number | null = null;

    const tick = (now: number) => {
      const dt = Math.min(0.08, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      const vp = viewportRef.current;
      if (vp && now >= pageTurnCooldownRef.current) {
        const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
        if (vp.scrollTop < maxScroll - 1.5) {
          bottomReachedAt = null;
          const speed = SCROLL_SPEED_PX_PER_SEC[autoScrollSpeedRef.current];
          carry += speed * dt;
          const px = Math.floor(carry);
          if (px >= 1) {
            vp.scrollTop = Math.min(maxScroll, vp.scrollTop + px);
            carry -= px;
            liveWakeupRef.current?.();
          }
        } else {
          // Reached bottom of current page
          const series = activeSeriesRef.current;
          const idx = safePageIdxRef.current;
          if (series && idx < series.pages.length - 1) {
            if (!isSpeakingNowRef.current) {
              if (bottomReachedAt === null) {
                bottomReachedAt = now;
              } else if (now - bottomReachedAt >= 900) {
                bottomReachedAt = null;
                pageTurnCooldownRef.current = now + 700;
                onChangePage(idx + 1);
              }
            } else {
              bottomReachedAt = null;
            }
          } else if (!isSpeakingNowRef.current && maxScroll > 0) {
            // Last page bottom reached
            setAutoScrollActive(false);
            return;
          }
        }
      }

      if (autoScrollRef.current) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [autoScrollActive, onChangePage]);

  const handleToggleAutoScroll = () => {
    if (!autoScrollActive) {
      // Switch out of fit mode so vertical scroll can smoothly travel down the page
      if (zoomMode === 'fit') {
        setZoomMode('zoom');
        setZoomPercent(100);
      }
      setAutoScrollActive(true);
    } else {
      setAutoScrollActive(false);
    }
  };

  // Start / Stop real-time continuous video + audio recording of reading session
  const handleToggleLiveSessionRecording = async () => {
    if (isRecordingSession && liveRecorderRef.current) {
      const rec = liveRecorderRef.current;
      liveRecorderRef.current = null;
      setIsRecordingSession(false);
      setScanStatus('Сохранение записи чтения...');

      try {
        const res = await rec.stop();
        const title = `${activeSeries?.title || 'Манга'} · Живое чтение (${res.durationSec} с)`;
        await onSaveMediaItem({
          id: `live-video-${Date.now()}`,
          kind: 'video',
          title,
          createdAt: Date.now(),
          sizeBytes: res.blob.size,
          durationSec: res.durationSec,
          transcriptText: res.transcriptText,
          mimeType: 'video/webm',
          blob: res.blob,
          thumbnailDataUrl: res.thumbnailDataUrl,
        });
        setScanStatus(
          `Видеозапись чтения (${res.durationSec} с) сохранена в «Сохранённые»`
        );
      } catch (err) {
        setTtsError(
          err instanceof Error ? err.message : 'Не удалось сохранить видеозапись.'
        );
      }
      return;
    }

    try {
      setTtsError(null);
      const recorder = new LiveSessionRecorder(settingsRef.current.videoQuality, () => {
        const offscreen = renderedCanvasRef.current;
        const vp = viewportRef.current;
        const cvEl = previewCanvasRef.current;
        const series = activeSeriesRef.current;
        if (!offscreen) return null;

        let visibleNorm = { x: 0, y: 0, w: 1, h: 1 };
        if (vp && cvEl && cvEl.clientWidth > 0 && cvEl.clientHeight > 0) {
          const vpRect = vp.getBoundingClientRect();
          const cvRect = cvEl.getBoundingClientRect();
          const nx = Math.max(0, (vpRect.left - cvRect.left) / cvRect.width);
          const ny = Math.max(0, (vpRect.top - cvRect.top) / cvRect.height);
          const nw = Math.min(1 - nx, vpRect.width / cvRect.width);
          const nh = Math.min(1 - ny, vpRect.height / cvRect.height);
          if (nw > 0.02 && nh > 0.02) {
            visibleNorm = { x: nx, y: ny, w: nw, h: nh };
          }
        }

        const curIdx = safePageIdxRef.current + 1;
        const total = series?.pages.length ?? 1;
        return {
          canvas: offscreen,
          visibleNorm,
          pageLabel: `${series?.title || 'Манга'} · Стр. ${curIdx}/${total}`,
          activeBlock: activeLiveBlockRef.current,
          highlightBubble: settingsRef.current.highlightBubbleInVideo,
          burnSubtitles: settingsRef.current.burnSubtitlesInVideo,
        };
      });

      recorder.start();
      liveRecorderRef.current = recorder;
      setIsRecordingSession(true);
      setScanStatus(
        'Идёт запись экрана и звука чтения — листайте страницы и включайте озвучку.'
      );
    } catch (err) {
      setTtsError(
        err instanceof Error ? err.message : 'Не удалось запустить запись экрана и звука.'
      );
    }
  };

  // Manual full-page OCR + speak
  const handleRunOcrAndSpeak = async () => {
    if (!renderedCanvasRef.current || !activePage) return;
    setLiveReadingActive(false);
    liveReadingRef.current = false;
    stopAllSpeech();
    setSpeakingBlockId(null);
    activeLiveBlockRef.current = null;
    setSynthesizingBlockId(null);
    setTtsError(null);
    setIsScanning(true);
    setScanProgress(0.06);

    try {
      const result = await runComicOcr({
        canvas: renderedCanvasRef.current,
        page: activePage,
        lang: ocrLang,
        direction,
        mode: settings.pipelineMode,
        onProgress: (status, progress) => {
          setScanStatus(status);
          setScanProgress(progress);
        },
      });
      const cacheKey = `${activePage.id}:${ocrLang}:${contrastPreview}`;
      ocrCacheRef.current.set(cacheKey, result);
      setOcrResult(result);
      setIsScanning(false);

      if (result.groupedBlocks.length === 0) {
        setScanStatus('Реплики не найдены — можно сгенерировать текст для сцены.');
        return;
      }

      setScanStatus(
        `Распознано ${result.groupedBlocks.length} реплик за ${result.elapsedMs} мс`
      );

      speakBlocks({
        blocks: result.groupedBlocks,
        lang: ocrLang,
        voiceMode,
        rate: settings.speechRate,
        voiceProfiles,
        expressiveMode: settings.expressiveMode,
        onSynthesizing: (id) => setSynthesizingBlockId(id),
        onDownloadProgress: (info) => setDownloadProgress(info),
        onBlockStart: (id) => {
          setSpeakingBlockId(id);
          activeLiveBlockRef.current =
            result.groupedBlocks.find((b) => b.id === id) || null;
        },
        onBlockComplete: (id) => {
          const blk = result.groupedBlocks.find((b) => b.id === id);
          if (blk && activePage) {
            readBlockKeysRef.current.add(makeBlockKey(activePage.id, blk));
            setReadMemoryCount(readBlockKeysRef.current.size);
          }
        },
        onError: (msg) => setTtsError(msg),
        onFinish: () => {
          setSpeakingBlockId(null);
          activeLiveBlockRef.current = null;
          setSynthesizingBlockId(null);
          setDownloadProgress(null);
        },
      });
    } catch (err) {
      setIsScanning(false);
      setScanStatus(
        err instanceof Error ? err.message : 'Не удалось распознать страницу'
      );
    }
  };

  const handleSpeakSingleBlock = (block: OcrGroupedBlock) => {
    setLiveReadingActive(false);
    liveReadingRef.current = false;
    setTtsError(null);
    speakBlocks({
      blocks: [block],
      lang: ocrLang,
      voiceMode,
      rate: settings.speechRate,
      voiceProfiles,
      expressiveMode: settings.expressiveMode,
      onSynthesizing: (id) => setSynthesizingBlockId(id),
      onDownloadProgress: (info) => setDownloadProgress(info),
      onBlockStart: (id) => {
        setSpeakingBlockId(id);
        activeLiveBlockRef.current = block;
      },
      onError: (msg) => setTtsError(msg),
      onFinish: () => {
        setSpeakingBlockId(null);
        activeLiveBlockRef.current = null;
        setSynthesizingBlockId(null);
        setDownloadProgress(null);
      },
    });
  };

  const handleOverrideBlockGender = (blockId: number, nextGender: SpeakerGender) => {
    setOcrResult((prev) =>
      prev
        ? {
            ...prev,
            groupedBlocks: prev.groupedBlocks.map((b) =>
              b.id === blockId
                ? {
                    ...b,
                    gender: nextGender,
                    genderReason: 'Выбрано вручную',
                  }
                : b
            ),
          }
        : prev
    );
  };

  const handleInventSceneBubbles = () => {
    if (!activeSeries || !activePage) return;
    const invented = inventBubblesForPage(activeSeries.origin, safePageIdx);
    onUpdatePageBubbles(activeSeries.id, activePage.id, invented);
    const cacheKey = `${activePage.id}:${ocrLang}:${contrastPreview}`;
    ocrCacheRef.current.delete(cacheKey);
    setScanStatus('Добавлены реплики для сцены. Нажмите «Воспроизвести» или «Распознать и озвучить».');
  };

  const handleSaveSnapshot = async (subCrop?: {
    x: number;
    y: number;
    w: number;
    h: number;
  }) => {
    const srcCanvas = renderedCanvasRef.current;
    if (!srcCanvas || !activeSeries || !activePage) return;

    const sx = subCrop ? Math.max(0, Math.round(subCrop.x * srcCanvas.width)) : 0;
    const sy = subCrop ? Math.max(0, Math.round(subCrop.y * srcCanvas.height)) : 0;
    const sw = subCrop ? Math.max(16, Math.round(subCrop.w * srcCanvas.width)) : srcCanvas.width;
    const sh = subCrop ? Math.max(16, Math.round(subCrop.h * srcCanvas.height)) : srcCanvas.height;

    const out = document.createElement('canvas');
    out.width = sw;
    out.height = sh;
    out.getContext('2d')?.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    const blob = await new Promise<Blob | null>((resolve) =>
      out.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return;

    const thumb = out.toDataURL('image/jpeg', 0.8);
    await onSaveMediaItem({
      id: `snap-${Date.now()}`,
      kind: 'image',
      title: `${activeSeries.title} · ${activePage.title}${subCrop ? ' (фрагмент)' : ''}`,
      createdAt: Date.now(),
      sizeBytes: blob.size,
      mimeType: 'image/png',
      blob,
      thumbnailDataUrl: thumb,
    });
    setScanStatus('Картинка манги сохранена в «Сохранённые»');
  };

  const handleRecordAudio = async () => {
    if (!activeSeries || !activePage || !ocrResult || ocrResult.groupedBlocks.length === 0) {
      setTtsError('Сначала распознайте реплики (кнопка «Воспроизвести» или «Распознать»).');
      return;
    }
    setTtsError(null);
    exportAbortRef.current?.abort();
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;

    try {
      const res = await exportNarratedAudioWav({
        blocks: ocrResult.groupedBlocks,
        lang: ocrLang,
        voiceMode,
        speechRate: settings.speechRate,
        voiceProfiles,
        expressiveMode: settings.expressiveMode,
        signal: ctrl.signal,
        onStatus: (label, pct) => setExportProgress({ label, pct }),
        onDownloadProgress: (info) => setDownloadProgress(info),
      });

      await onSaveMediaItem({
        id: `audio-${Date.now()}`,
        kind: 'audio',
        title: `${activeSeries.title} · ${activePage.title}`,
        createdAt: Date.now(),
        sizeBytes: res.blob.size,
        durationSec: res.durationSec,
        blocksCount: ocrResult.groupedBlocks.length,
        transcriptText: res.transcriptText,
        mimeType: 'audio/wav',
        blob: res.blob,
      });

      setScanStatus(
        `Аудиофайл WAV (${res.durationSec} с) сохранён в «Сохранённые»`
      );
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setTtsError(err instanceof Error ? err.message : 'Ошибка записи аудио.');
      }
    } finally {
      setExportProgress(null);
      setDownloadProgress(null);
    }
  };

  const handleRecordVideo = async () => {
    if (
      !activeSeries ||
      !activePage ||
      !renderedCanvasRef.current ||
      !ocrResult ||
      ocrResult.groupedBlocks.length === 0
    ) {
      setTtsError('Сначала распознайте реплики (кнопка «Воспроизвести» или «Распознать»).');
      return;
    }
    setTtsError(null);
    exportAbortRef.current?.abort();
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;

    try {
      const res = await exportNarratedVideoWebm({
        pageCanvas: renderedCanvasRef.current,
        blocks: ocrResult.groupedBlocks,
        lines: ocrResult.lines,
        lang: ocrLang,
        voiceMode,
        speechRate: settings.speechRate,
        voiceProfiles,
        expressiveMode: settings.expressiveMode,
        videoQuality: settings.videoQuality,
        burnSubtitles: settings.burnSubtitlesInVideo,
        highlightBubble: settings.highlightBubbleInVideo,
        signal: ctrl.signal,
        onStatus: (label, pct) => setExportProgress({ label, pct }),
        onDownloadProgress: (info) => setDownloadProgress(info),
      });

      await onSaveMediaItem({
        id: `video-${Date.now()}`,
        kind: 'video',
        title: `${activeSeries.title} · ${activePage.title}`,
        createdAt: Date.now(),
        sizeBytes: res.blob.size,
        durationSec: res.durationSec,
        blocksCount: ocrResult.groupedBlocks.length,
        transcriptText: res.transcriptText,
        mimeType: 'video/webm',
        blob: res.blob,
        thumbnailDataUrl: res.thumbnailDataUrl,
      });

      setScanStatus(
        `Видеоролик WEBM (${res.durationSec} с) сохранён в «Сохранённые»`
      );
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setTtsError(err instanceof Error ? err.message : 'Ошибка записи видео.');
      }
    } finally {
      setExportProgress(null);
      setDownloadProgress(null);
    }
  };

  const stepZoom = (delta: number) => {
    if (zoomMode === 'fit') {
      if (delta > 0) {
        setZoomMode('zoom');
        setZoomPercent(125);
      } else {
        setZoomMode('zoom');
        setZoomPercent(75);
      }
      return;
    }
    const next = Math.max(50, Math.min(400, zoomPercent + delta));
    setZoomPercent(next);
  };

  const baseDisplayWidth = Math.max(680, viewportWidth - 32);
  const zoomedWidth = Math.round(baseDisplayWidth * (zoomPercent / 100));
  const zoomedHeight = Math.round(
    zoomedWidth * (canvasDims.h / Math.max(1, canvasDims.w))
  );

  const rightSidebarControls = activeSeries && activePage && (
    <div className="space-y-4">
      {/* Live Reading & Recording Quick Card */}
      <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
          Живое чтение и запись
        </div>

        <div className="mt-2.5 space-y-2">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleToggleLiveReading}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                liveReadingActive
                  ? 'bg-[#181615] text-white dark:bg-[#2A2D39]'
                  : 'bg-[#D9381E] text-white hover:bg-[#B82D17]'
              }`}
            >
              {liveReadingActive ? (
                <>
                  <Pause className="h-3.5 w-3.5" />
                  <span>Пауза озвучки</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" />
                  <span>{readMemoryCount > 0 ? 'Продолжить звук' : 'Начать озвучку'}</span>
                </>
              )}
            </button>

            {readMemoryCount > 0 && (
              <button
                type="button"
                onClick={handleResetReadMemory}
                title="Сбросить память прочитанных реплик"
                aria-label="Сбросить память прочитанного"
                className="flex items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-2 text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => void handleToggleLiveSessionRecording()}
            className={`flex w-full items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
              isRecordingSession
                ? 'border-[#D9381E] bg-[#D9381E] text-white'
                : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
            }`}
          >
            <CircleDot className="h-3.5 w-3.5" />
            <span>
              {isRecordingSession
                ? `Стоп и сохранить (${formatDurationClock(recordingSec)})`
                : 'Запись видео + звук чтения'}
            </span>
          </button>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleToggleAutoScroll}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                autoScrollActive
                  ? 'border-[#D9381E] bg-[#D9381E]/10 text-[#D9381E]'
                  : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
              }`}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              <span>{autoScrollActive ? 'Автоскролл: Вкл' : 'Автоскролл вниз'}</span>
            </button>
            <select
              aria-label="Скорость автопрокрутки"
              value={autoScrollSpeed}
              onChange={(e) =>
                setAutoScrollSpeed(e.target.value as 'slow' | 'medium' | 'fast')
              }
              className="rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              <option value="slow">Медл.</option>
              <option value="medium">Средн.</option>
              <option value="fast">Быстр.</option>
            </select>
          </div>
        </div>
      </div>

      {/* Chapter & Language Controls */}
      <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
          Параметры главы
        </div>

        <div className="mt-2.5 space-y-2.5">
          <div>
            <label className="block text-[11px] font-medium text-[#6B655E] dark:text-[#9CA3AF]">
              Язык текста (OCR)
            </label>
            <select
              value={ocrLang}
              onChange={(e) => setOcrLang(e.target.value as OcrLanguage)}
              className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              {LANG_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-[#6B655E] dark:text-[#9CA3AF]">
              Направление чтения
            </label>
            <select
              value={direction}
              onChange={(e) => setDirection(e.target.value as ReadingDirection)}
              className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              {DIRECTION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-[#6B655E] dark:text-[#9CA3AF]">
              Режим диктора
            </label>
            <select
              value={voiceMode}
              onChange={(e) => setVoiceMode(e.target.value as VoiceMode)}
              className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              <option value="auto">Авто (Ж / М / Рассказчик)</option>
              <option value="female">Только женский</option>
              <option value="male">Только мужской</option>
            </select>
          </div>
        </div>

        {/* Manual Full-Page Scan + Stop */}
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={handleRunOcrAndSpeak}
            disabled={isScanning}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-semibold text-[#181615] transition-colors hover:bg-[#EBE6DC] disabled:opacity-60 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <ScanText className="h-3.5 w-3.5 text-[#D9381E]" />
            <span>{isScanning ? 'Распознаю...' : 'Вся страница (OCR)'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setLiveReadingActive(false);
              liveReadingRef.current = false;
              liveWakeupRef.current?.();
              stopAllSpeech();
              setSpeakingBlockId(null);
              activeLiveBlockRef.current = null;
            }}
            aria-label="Остановить озвучку"
            className="flex items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-2 text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <Square className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Save Audio, Video, Image */}
        <div className="mt-2.5 grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={handleRecordAudio}
            disabled={Boolean(exportProgress)}
            className="flex items-center justify-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] hover:bg-[#EBE6DC] disabled:opacity-50 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <Volume2 className="h-3 w-3 text-[#D9381E]" />
            <span>WAV</span>
          </button>
          <button
            type="button"
            onClick={handleRecordVideo}
            disabled={Boolean(exportProgress)}
            className="flex items-center justify-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] hover:bg-[#EBE6DC] disabled:opacity-50 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <Film className="h-3 w-3 text-[#D9381E]" />
            <span>WEBM</span>
          </button>
          <button
            type="button"
            onClick={() => void handleSaveSnapshot()}
            className="flex items-center justify-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <Camera className="h-3 w-3 text-[#D9381E]" />
            <span>PNG</span>
          </button>
        </div>

        <button
          type="button"
          onClick={handleInventSceneBubbles}
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-1.5 text-[11px] font-medium text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]"
        >
          <Sparkles className="h-3 w-3 text-[#D9381E]" />
          <span>Придумать реплики для сцены</span>
        </button>

        {(isScanning || downloadProgress || exportProgress) && (
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[#E5E0D8] dark:bg-[#23262F]">
            <div
              className="h-full bg-[#D9381E] transition-all duration-150"
              style={{
                width: `${
                  exportProgress
                    ? exportProgress.pct
                    : downloadProgress
                      ? downloadProgress.percent
                      : Math.round(scanProgress * 100)
                }%`,
              }}
            />
          </div>
        )}

        <div className="mt-2 font-mono-tabular text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
          {exportProgress
            ? exportProgress.label
            : downloadProgress
              ? `Подготовка встроенного голоса ${downloadProgress.voiceId} (локально): ${downloadProgress.percent}%`
              : synthesizingBlockId !== null
                ? 'Синтез речи (Silero / Piper)...'
                : scanStatus}
        </div>

        {ttsError && (
          <div className="mt-2 rounded-lg border border-[#D9381E]/40 bg-[#D9381E]/10 p-2 text-[11px] text-[#D9381E]">
            {ttsError}
          </div>
        )}
      </div>

      {/* Speech Bubble Queue */}
      <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="flex items-center justify-between text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
          <span>Очередь реплик ({ocrResult?.groupedBlocks.length ?? 0})</span>
          {readMemoryCount > 0 && (
            <span className="font-mono-tabular text-[11px] font-normal text-[#6B655E] dark:text-[#9CA3AF]">
              Прочитано: {readMemoryCount}
            </span>
          )}
        </div>

        {!ocrResult || ocrResult.groupedBlocks.length === 0 ? (
          <p className="mt-2 text-xs leading-relaxed text-[#6B655E] dark:text-[#9CA3AF]">
            Нажмите «Начать озвучку» для живого чтения по мере пролистывания или «Вся страница (OCR)».
          </p>
        ) : (
          <div className="mt-2.5 max-h-[280px] space-y-2 overflow-y-auto pr-1">
            {ocrResult.groupedBlocks.map((block) => {
              const active = speakingBlockId === block.id;
              const alreadyRead =
                activePage &&
                readBlockKeysRef.current.has(makeBlockKey(activePage.id, block));
              return (
                <div
                  key={block.id}
                  className={`rounded-lg border p-2.5 text-xs transition-colors ${
                    active
                      ? 'border-[#D9381E] bg-[#D9381E]/5'
                      : alreadyRead
                        ? 'border-[#E5E0D8]/60 bg-[#F3EFE8]/25 opacity-70 dark:border-[#23262F]/60 dark:bg-[#0D0E12]/60'
                        : 'border-[#E5E0D8] bg-[#F3EFE8]/40 dark:border-[#23262F] dark:bg-[#0D0E12]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tabular font-semibold text-[#181615] dark:text-[#F2EFE9]">
                      #{block.id} · {EMOTION_LABELS[block.emotion]}
                      {alreadyRead ? ' · прочитано' : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleSpeakSingleBlock(block)}
                      className="flex items-center gap-1 text-[11px] font-semibold text-[#D9381E] hover:underline"
                    >
                      <Play className="h-3 w-3" />
                      <span>Озвучить</span>
                    </button>
                  </div>
                  <p className="mt-1 leading-relaxed text-[#181615] dark:text-[#F2EFE9]">
                    {block.text}
                  </p>
                  <div className="mt-2 flex items-center justify-between border-t border-[#E5E0D8]/70 pt-1.5 text-[10px] text-[#6B655E] dark:border-[#23262F] dark:text-[#9CA3AF]">
                    <span className="truncate">{block.genderReason}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {(['female', 'male', 'neutral'] as const).map((g) => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => handleOverrideBlockGender(block.id, g)}
                          className={`h-5 w-5 rounded text-[10px] font-semibold ${
                            block.gender === g
                              ? 'bg-[#181615] text-white dark:bg-[#D9381E]'
                              : 'bg-[#E5E0D8]/60 text-[#4A453F] dark:bg-[#1E212B] dark:text-[#D1D5DB]'
                          }`}
                        >
                          {g === 'female' ? 'Ж' : g === 'male' ? 'М' : 'Д'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  if (!activeSeries || !activePage) {
    return (
      <div className="rounded-xl border border-dashed border-[#E5E0D8] bg-[#FAF8F5] p-12 text-center dark:border-[#23262F] dark:bg-[#15171E]">
        <Library className="mx-auto h-9 w-9 text-[#D9381E]" />
        <h2 className="mt-3 font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
          Библиотека манги пуста
        </h2>
        <p className="mt-1.5 text-xs text-[#6B655E] dark:text-[#9CA3AF]">
          Загрузите файлы с устройства или восстановите встроенные демо-главы.
        </p>
        <div className="mt-5 flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={onTriggerUpload}
            className="flex items-center gap-1.5 rounded-lg bg-[#D9381E] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B82D17]"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Добавить файлы</span>
          </button>
          <button
            type="button"
            onClick={onRestoreDemoSeries}
            className="rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-4 py-2 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            Восстановить демо-главы
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {sidebarSlot && createPortal(rightSidebarControls, sidebarSlot)}

      {/* Series Selector & Reader Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] px-4 py-3 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {seriesList.map((series) => {
            const active = series.id === activeSeries.id && !showLibraryGrid;
            return (
              <div
                key={series.id}
                className={`flex items-center overflow-hidden rounded-lg border transition-colors ${
                  active
                    ? 'border-[#181615] bg-[#181615] text-white dark:border-[#D9381E] dark:bg-[#D9381E]'
                    : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setShowLibraryGrid(false);
                    onSelectSeries(series.id);
                  }}
                  className="px-3 py-1.5 text-xs font-medium whitespace-nowrap"
                >
                  {series.title}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteSeries(series.id);
                  }}
                  title={`Удалить «${series.title}»`}
                  aria-label={`Удалить ${series.title}`}
                  className={`flex h-full items-center px-1.5 py-1.5 transition-colors ${
                    active
                      ? 'border-l border-white/20 text-white/80 hover:bg-black/20 hover:text-white'
                      : 'border-l border-[#E5E0D8] text-[#6B655E] hover:text-[#D9381E] dark:border-[#23262F] dark:text-[#9CA3AF]'
                  }`}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowLibraryGrid((v) => !v)}
            className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
              showLibraryGrid
                ? 'border-[#D9381E] bg-[#D9381E]/10 text-[#D9381E]'
                : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
            }`}
          >
            <Library className="h-3.5 w-3.5" />
            <span>Все главы ({seriesList.length})</span>
          </button>

          <button
            type="button"
            onClick={onTriggerUpload}
            className="flex items-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-1.5 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Добавить файлы</span>
          </button>
        </div>
      </div>

      {showLibraryGrid ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {seriesList.map((series) => {
            const savedPage = progressMap[series.id] ?? 0;
            const safeSaved = Math.min(savedPage, Math.max(0, series.pages.length - 1));
            const cover = series.pages[0]?.imageSrc;
            return (
              <div
                key={series.id}
                className="flex flex-col overflow-hidden rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] dark:border-[#23262F] dark:bg-[#15171E]"
              >
                <div className="aspect-[4/3] w-full overflow-hidden bg-[#121318]">
                  {cover && (
                    <img
                      src={cover}
                      alt={series.title}
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                  )}
                </div>
                <div className="flex flex-1 flex-col justify-between p-4">
                  <div>
                    <div className="text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                      {series.originLabel} · {series.nativeTitle}
                    </div>
                    <h2 className="mt-1 text-base font-semibold text-[#181615] dark:text-[#F2EFE9]">
                      {series.title}
                    </h2>
                    <p className="mt-1.5 line-clamp-2 text-xs text-[#4A453F] dark:text-[#D1D5DB]">
                      {series.description}
                    </p>
                  </div>
                  <div className="mt-4 flex items-center justify-between border-t border-[#E5E0D8] pt-3 dark:border-[#23262F]">
                    <span className="font-mono-tabular text-xs text-[#6B655E]">
                      Стр. {safeSaved + 1} / {series.pages.length}
                    </span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => onDeleteSeries(series.id)}
                        aria-label={`Удалить ${series.title}`}
                        className="flex items-center gap-1 text-xs font-medium text-[#6B655E] hover:text-[#D9381E] dark:text-[#9CA3AF]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Удалить</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectSeries(series.id);
                          onChangePage(safeSaved);
                          setShowLibraryGrid(false);
                        }}
                        className="flex items-center gap-1.5 text-xs font-semibold text-[#D9381E] hover:underline"
                      >
                        <BookOpen className="h-3.5 w-3.5" />
                        <span>Читать</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-4 dark:border-[#23262F] dark:bg-[#15171E]">
          {/* Page Header & Direct Live Reading + Zoom Tools */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E0D8] pb-3 dark:border-[#23262F]">
            <div className="min-w-0">
              <div className="text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                {activeSeries.originLabel} · {activePage.caption}
              </div>
              <h1 className="truncate font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
                {activePage.title}
              </h1>
            </div>

            {/* Direct Live Play/Pause, Live Record, Auto-Scroll, Zoom & Magnifier */}
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Standalone Live Sound Play / Pause Button */}
              <button
                type="button"
                onClick={handleToggleLiveReading}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                  liveReadingActive
                    ? 'bg-[#181615] text-white dark:bg-[#2A2D39]'
                    : 'bg-[#D9381E] text-white hover:bg-[#B82D17]'
                }`}
              >
                {liveReadingActive ? (
                  <>
                    <Pause className="h-3.5 w-3.5" />
                    <span>Пауза</span>
                  </>
                ) : (
                  <>
                    <Play className="h-3.5 w-3.5" />
                    <span>{readMemoryCount > 0 ? 'Продолжить' : 'Озвучивать'}</span>
                  </>
                )}
              </button>

              {/* Continuous Live Session Recorder (Screen + Audio) */}
              <button
                type="button"
                onClick={() => void handleToggleLiveSessionRecording()}
                className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                  isRecordingSession
                    ? 'border-[#D9381E] bg-[#D9381E] text-white'
                    : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
                }`}
              >
                <CircleDot className="h-3.5 w-3.5" />
                <span className="font-mono-tabular">
                  {isRecordingSession
                    ? `Стоп ${formatDurationClock(recordingSec)}`
                    : 'Запись'}
                </span>
              </button>

              {/* Smooth Auto-Scroll Toggle */}
              <button
                type="button"
                onClick={handleToggleAutoScroll}
                title="Плавная автопрокрутка вниз"
                className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  autoScrollActive
                    ? 'border-[#D9381E] bg-[#D9381E]/10 text-[#D9381E]'
                    : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
                }`}
              >
                <ArrowDownToLine className="h-3.5 w-3.5" />
                <span>Автоскролл</span>
              </button>

              {/* Zoom Controls */}
              <div className="flex items-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] dark:border-[#23262F] dark:bg-[#0D0E12]">
                <button
                  type="button"
                  onClick={() => stepZoom(-25)}
                  aria-label="Уменьшить масштаб"
                  className="px-2 py-1.5 text-[#181615] hover:bg-[#EBE6DC] dark:text-[#F2EFE9] dark:hover:bg-[#1E212B]"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <select
                  aria-label="Масштаб страницы"
                  value={zoomMode === 'fit' ? 'fit' : String(zoomPercent)}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === 'fit') {
                      setZoomMode('fit');
                    } else {
                      setZoomMode('zoom');
                      setZoomPercent(Number(val));
                    }
                  }}
                  className="bg-transparent px-1 py-1 font-mono-tabular text-xs font-semibold text-[#181615] focus:outline-none dark:text-[#F2EFE9]"
                >
                  <option value="fit" className="bg-[#FAF8F5] dark:bg-[#15171E]">
                    По экрану
                  </option>
                  {[75, 100, 125, 150, 200, 250, 300, 400].map((pct) => (
                    <option
                      key={pct}
                      value={String(pct)}
                      className="bg-[#FAF8F5] dark:bg-[#15171E]"
                    >
                      {pct}%
                    </option>
                  ))}
                  {zoomMode === 'zoom' &&
                    ![75, 100, 125, 150, 200, 250, 300, 400].includes(zoomPercent) && (
                      <option
                        value={String(zoomPercent)}
                        className="bg-[#FAF8F5] dark:bg-[#15171E]"
                      >
                        {zoomPercent}%
                      </option>
                    )}
                </select>
                <button
                  type="button"
                  onClick={() => stepZoom(25)}
                  aria-label="Увеличить масштаб"
                  className="px-2 py-1.5 text-[#181615] hover:bg-[#EBE6DC] dark:text-[#F2EFE9] dark:hover:bg-[#1E212B]"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Magnifier Lens Toggle */}
              <button
                type="button"
                onClick={() => {
                  setMagnifierActive((v) => !v);
                  setMagnifierPos(null);
                }}
                className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  magnifierActive
                    ? 'border-[#D9381E] bg-[#D9381E] text-white'
                    : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
                }`}
              >
                <Search className="h-3.5 w-3.5" />
                <span>Лупа</span>
              </button>

              <button
                type="button"
                onClick={() => setSnippingActive((v) => !v)}
                className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  snippingActive
                    ? 'border-[#D9381E] bg-[#D9381E] text-white'
                    : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
                }`}
              >
                <Crop className="h-3.5 w-3.5" />
                <span>{snippingActive ? 'Выделите...' : 'Вырезать'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowOverlay((v) => !v)}
                aria-label="Показать или скрыть рамки текста"
                className="flex items-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                {showOverlay ? (
                  <Eye className="h-3.5 w-3.5" />
                ) : (
                  <EyeOff className="h-3.5 w-3.5" />
                )}
                <span>Рамки</span>
              </button>

              <select
                aria-label="Фильтр контраста"
                value={contrastPreview}
                onChange={(e) => setContrastPreview(e.target.value as ContrastMode)}
                className="rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <option value="normal">Оригинал</option>
                <option value="adaptive">Контраст</option>
                <option value="legacy178">Порог 178</option>
              </select>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={safePageIdx <= 0}
                  onClick={() => onChangePage(safePageIdx - 1)}
                  aria-label="Предыдущая страница"
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] disabled:opacity-40 dark:border-[#23262F] dark:bg-[#0D0E12]"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="px-1 font-mono-tabular text-xs font-semibold">
                  {safePageIdx + 1}/{activeSeries.pages.length}
                </span>
                <button
                  type="button"
                  disabled={safePageIdx >= activeSeries.pages.length - 1}
                  onClick={() => onChangePage(safePageIdx + 1)}
                  aria-label="Следующая страница"
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] disabled:opacity-40 dark:border-[#23262F] dark:bg-[#0D0E12]"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>

          {renderError && (
            <div className="mt-3 rounded-lg border border-[#D9381E]/40 bg-[#D9381E]/10 p-3 text-xs text-[#D9381E]">
              {renderError}
            </div>
          )}

          {/* Scrollable & Zoomable Comic Page Viewport */}
          <div className="relative mt-4">
            <div
              ref={viewportRef}
              onScroll={() => {
                if (liveReadingRef.current) {
                  liveWakeupRef.current?.();
                }
              }}
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  stepZoom(e.deltaY < 0 ? 25 : -25);
                }
              }}
              onMouseDown={(e) => {
                if (snippingActive || zoomMode !== 'zoom' || e.button !== 0) return;
                const vp = viewportRef.current;
                if (!vp) return;
                setIsPanning(true);
                panDragRef.current = {
                  startX: e.clientX,
                  startY: e.clientY,
                  scrollLeft: vp.scrollLeft,
                  scrollTop: vp.scrollTop,
                };
              }}
              onMouseMove={(e) => {
                if (panDragRef.current && viewportRef.current) {
                  const dx = e.clientX - panDragRef.current.startX;
                  const dy = e.clientY - panDragRef.current.startY;
                  viewportRef.current.scrollLeft = panDragRef.current.scrollLeft - dx;
                  viewportRef.current.scrollTop = panDragRef.current.scrollTop - dy;
                }
              }}
              onMouseUp={() => {
                panDragRef.current = null;
                setIsPanning(false);
              }}
              onMouseLeave={() => {
                panDragRef.current = null;
                setIsPanning(false);
                setMagnifierPos(null);
              }}
              className={`relative h-[74vh] w-full overflow-auto rounded-lg bg-[#EBE6DC]/55 p-3 dark:bg-[#090A0D] ${
                zoomMode === 'zoom' && !snippingActive
                  ? isPanning
                    ? 'cursor-grabbing select-none'
                    : 'cursor-grab'
                  : ''
              }`}
            >
              <div className="flex min-h-full min-w-full items-start justify-center">
                <div
                  ref={canvasWrapperRef}
                  onMouseMove={(e) => {
                    if (!magnifierActive || !canvasWrapperRef.current || !viewportRef.current) {
                      return;
                    }
                    const wrapRect = canvasWrapperRef.current.getBoundingClientRect();
                    const vpRect = viewportRef.current.getBoundingClientRect();
                    const normX = Math.max(
                      0,
                      Math.min(1, (e.clientX - wrapRect.left) / Math.max(1, wrapRect.width))
                    );
                    const normY = Math.max(
                      0,
                      Math.min(1, (e.clientY - wrapRect.top) / Math.max(1, wrapRect.height))
                    );
                    setMagnifierPos({
                      viewX: e.clientX - vpRect.left,
                      viewY: e.clientY - vpRect.top,
                      normX,
                      normY,
                    });
                  }}
                  onMouseLeave={() => setMagnifierPos(null)}
                  className="relative inline-block overflow-hidden rounded-lg shadow-sm"
                >
                  <canvas
                    ref={previewCanvasRef}
                    style={
                      zoomMode === 'zoom'
                        ? { width: `${zoomedWidth}px`, height: `${zoomedHeight}px` }
                        : undefined
                    }
                    className={
                      zoomMode === 'fit'
                        ? 'block max-h-[70vh] w-auto max-w-full rounded-lg'
                        : 'block max-w-none rounded-lg'
                    }
                  />

                  {/* OCR Speech Bubble Overlay */}
                  {showOverlay && ocrResult && previewCanvasRef.current && (
                    <svg
                      viewBox={`0 0 ${previewCanvasRef.current.width} ${previewCanvasRef.current.height}`}
                      className="pointer-events-none absolute inset-0 h-full w-full"
                    >
                      {ocrResult.lines.map((line) => {
                        const isSpeaking = speakingBlockId === line.bubbleGroup;
                        return (
                          <g key={line.id}>
                            <rect
                              x={line.bbox.x0}
                              y={line.bbox.y0}
                              width={Math.max(8, line.bbox.x1 - line.bbox.x0)}
                              height={Math.max(8, line.bbox.y1 - line.bbox.y0)}
                              rx={4}
                              fill={
                                isSpeaking
                                  ? 'rgba(217, 56, 30, 0.18)'
                                  : 'rgba(24, 22, 21, 0.04)'
                              }
                              stroke={isSpeaking ? '#D9381E' : '#2563EB'}
                              strokeWidth={isSpeaking ? 3 : 1.5}
                            />
                          </g>
                        );
                      })}
                    </svg>
                  )}

                  {/* Snipping Crop Overlay */}
                  {snippingActive && (
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        const box = e.currentTarget.getBoundingClientRect();
                        setCropRect({
                          startX: e.clientX - box.left,
                          startY: e.clientY - box.top,
                          endX: e.clientX - box.left,
                          endY: e.clientY - box.top,
                        });
                      }}
                      onMouseMove={(e) => {
                        if (!cropRect) return;
                        const box = e.currentTarget.getBoundingClientRect();
                        setCropRect({
                          ...cropRect,
                          endX: e.clientX - box.left,
                          endY: e.clientY - box.top,
                        });
                      }}
                      onMouseUp={async (e) => {
                        const box = e.currentTarget.getBoundingClientRect();
                        if (cropRect) {
                          const x = Math.min(cropRect.startX, cropRect.endX);
                          const y = Math.min(cropRect.startY, cropRect.endY);
                          const w = Math.abs(cropRect.endX - cropRect.startX);
                          const h = Math.abs(cropRect.endY - cropRect.startY);
                          if (w > 20 && h > 20) {
                            await handleSaveSnapshot({
                              x: Math.max(0, x / box.width),
                              y: Math.max(0, y / box.height),
                              w: Math.min(1, w / box.width),
                              h: Math.min(1, h / box.height),
                            });
                          }
                        }
                        setCropRect(null);
                        setSnippingActive(false);
                      }}
                      className="absolute inset-0 z-20 cursor-crosshair bg-black/20"
                    >
                      {cropRect && (
                        <div
                          className="pointer-events-none absolute border-2 border-[#D9381E] bg-[#D9381E]/15"
                          style={{
                            left: Math.min(cropRect.startX, cropRect.endX),
                            top: Math.min(cropRect.startY, cropRect.endY),
                            width: Math.abs(cropRect.endX - cropRect.startX),
                            height: Math.abs(cropRect.endY - cropRect.startY),
                          }}
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Magnifier Glass Overlay */}
            {magnifierActive && magnifierPos && (
              <div
                style={{
                  left: Math.max(12, Math.min((viewportRef.current?.clientWidth || 700) - 232, magnifierPos.viewX - 110)),
                  top: Math.max(12, Math.min((viewportRef.current?.clientHeight || 500) - 232, magnifierPos.viewY - 110)),
                }}
                className="pointer-events-none absolute z-30 h-[220px] w-[220px] overflow-hidden rounded-full border-2 border-[#D9381E] bg-[#121318] shadow-2xl"
              >
                <canvas
                  ref={magnifierCanvasRef}
                  width={220}
                  height={220}
                  className="h-full w-full"
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
