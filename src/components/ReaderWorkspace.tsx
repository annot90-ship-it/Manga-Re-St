import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen,
  Camera,
  ChevronLeft,
  ChevronRight,
  Crop,
  Eye,
  EyeOff,
  Film,
  Library,
  Play,
  ScanText,
  Sparkles,
  Square,
  Upload,
  Volume2,
} from 'lucide-react';
import type {
  AppSettings,
  BubbleOverlay,
  ComicSeries,
  ContrastMode,
  OcrGroupedBlock,
  OcrLanguage,
  OcrRunResult,
  ReadingDirection,
  SavedMediaItem,
  VoiceMode,
} from '../types/manga';
import { renderPageToCanvas } from '../utils/canvasCompositor';
import {
  exportNarratedAudioWav,
  exportNarratedVideoWebm,
} from '../utils/mediaExporter';
import { inventBubblesForPage, runComicOcr } from '../utils/ocrEngine';
import { speakBlocks, stopAllSpeech, type TtsProgressInfo } from '../utils/ttsEngine';
import type { EmotionTone, SpeakerGender } from '../utils/voiceAi';
import type { VoiceProfilesMap } from '../utils/voiceProfiles';

interface ReaderWorkspaceProps {
  sidebarSlot: HTMLDivElement | null;
  seriesList: ComicSeries[];
  selectedSeriesId: string;
  onSelectSeries: (id: string) => void;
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

interface CropSelection {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export const ReaderWorkspace: React.FC<ReaderWorkspaceProps> = ({
  sidebarSlot,
  seriesList,
  selectedSeriesId,
  onSelectSeries,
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
    seriesList.find((s) => s.id === selectedSeriesId) || seriesList[0];
  const safePageIdx = Math.min(pageIndex, Math.max(0, activeSeries.pages.length - 1));
  const activePage = activeSeries.pages[safePageIdx];

  const [showLibraryGrid, setShowLibraryGrid] = useState(false);
  const [ocrLang, setOcrLang] = useState<OcrLanguage>(activeSeries.defaultLang);
  const [direction, setDirection] = useState<ReadingDirection>(activeSeries.direction);
  const [contrastPreview, setContrastPreview] = useState<ContrastMode>(
    settings.contrastMode
  );
  const [voiceMode, setVoiceMode] = useState<VoiceMode>(settings.voiceMode);
  const [showOverlay, setShowOverlay] = useState(true);

  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanStatus, setScanStatus] = useState('Готово к распознаванию страницы');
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

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setOcrLang(activeSeries.defaultLang);
    setDirection(activeSeries.direction);
  }, [activeSeries.id, activeSeries.defaultLang, activeSeries.direction]);

  useEffect(() => {
    setContrastPreview(settings.contrastMode);
    setVoiceMode(settings.voiceMode);
  }, [settings.contrastMode, settings.voiceMode]);

  useEffect(() => {
    return () => {
      stopAllSpeech();
      exportAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    stopAllSpeech();
    setSpeakingBlockId(null);
    setSynthesizingBlockId(null);
    setDownloadProgress(null);
    setTtsError(null);
    setOcrResult(null);
    setRenderError(null);
    setScanStatus('Готово к распознаванию страницы');

    async function paint() {
      try {
        const offscreen = await renderPageToCanvas(
          activePage,
          ocrLang,
          contrastPreview
        );
        if (cancelled) return;
        renderedCanvasRef.current = offscreen;

        const target = previewCanvasRef.current;
        if (target) {
          target.width = offscreen.width;
          target.height = offscreen.height;
          const ctx = target.getContext('2d');
          ctx?.drawImage(offscreen, 0, 0);
        }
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
  }, [activePage, ocrLang, contrastPreview]);

  const handleRunOcrAndSpeak = async () => {
    if (!renderedCanvasRef.current) return;
    stopAllSpeech();
    setSpeakingBlockId(null);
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
        onBlockStart: (id) => setSpeakingBlockId(id),
        onError: (msg) => setTtsError(msg),
        onFinish: () => {
          setSpeakingBlockId(null);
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
      onBlockStart: (id) => setSpeakingBlockId(id),
      onError: (msg) => setTtsError(msg),
      onFinish: () => {
        setSpeakingBlockId(null);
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
    const invented = inventBubblesForPage(activeSeries.origin, safePageIdx);
    onUpdatePageBubbles(activeSeries.id, activePage.id, invented);
    setScanStatus('Добавлены реплики для сцены. Нажмите «Распознать и озвучить».');
  };

  const handleSaveSnapshot = async (subCrop?: {
    x: number;
    y: number;
    w: number;
    h: number;
  }) => {
    const srcCanvas = renderedCanvasRef.current;
    if (!srcCanvas) return;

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
    if (!ocrResult || ocrResult.groupedBlocks.length === 0) {
      setTtsError('Сначала нажмите «Распознать и озвучить», чтобы получить реплики.');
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
    if (!renderedCanvasRef.current || !ocrResult || ocrResult.groupedBlocks.length === 0) {
      setTtsError('Сначала нажмите «Распознать и озвучить», чтобы получить реплики.');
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

  const rightSidebarControls = (
    <div className="space-y-4">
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

        {/* Play / Stop */}
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={handleRunOcrAndSpeak}
            disabled={isScanning}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#B82D17] disabled:opacity-60"
          >
            <ScanText className="h-3.5 w-3.5" />
            <span>{isScanning ? 'Распознаю...' : 'Распознать и озвучить'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              stopAllSpeech();
              setSpeakingBlockId(null);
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
        </div>

        {!ocrResult || ocrResult.groupedBlocks.length === 0 ? (
          <p className="mt-2 text-xs leading-relaxed text-[#6B655E] dark:text-[#9CA3AF]">
            Нажмите «Распознать и озвучить», чтобы разбить облачка и услышать разные голоса.
          </p>
        ) : (
          <div className="mt-2.5 max-h-[300px] space-y-2 overflow-y-auto pr-1">
            {ocrResult.groupedBlocks.map((block) => {
              const active = speakingBlockId === block.id;
              return (
                <div
                  key={block.id}
                  className={`rounded-lg border p-2.5 text-xs transition-colors ${
                    active
                      ? 'border-[#D9381E] bg-[#D9381E]/5'
                      : 'border-[#E5E0D8] bg-[#F3EFE8]/40 dark:border-[#23262F] dark:bg-[#0D0E12]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tabular font-semibold text-[#181615] dark:text-[#F2EFE9]">
                      #{block.id} · {EMOTION_LABELS[block.emotion]}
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

  return (
    <div className="space-y-4">
      {sidebarSlot && createPortal(rightSidebarControls, sidebarSlot)}

      {/* Series Selector & Reader Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] px-4 py-3 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {seriesList.map((series) => {
            const active = series.id === activeSeries.id && !showLibraryGrid;
            return (
              <button
                key={series.id}
                type="button"
                onClick={() => {
                  setShowLibraryGrid(false);
                  onSelectSeries(series.id);
                }}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-[#181615] text-white dark:bg-[#D9381E]'
                    : 'border border-[#E5E0D8] bg-[#F3EFE8] text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]'
                }`}
              >
                {series.title}
              </button>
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
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-4 dark:border-[#23262F] dark:bg-[#15171E]">
          {/* Page Header & Canvas Tools */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E0D8] pb-3 dark:border-[#23262F]">
            <div className="min-w-0">
              <div className="text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                {activeSeries.originLabel} · {activePage.caption}
              </div>
              <h1 className="truncate font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
                {activePage.title}
              </h1>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setSnippingActive((v) => !v)}
                className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  snippingActive
                    ? 'border-[#D9381E] bg-[#D9381E] text-white'
                    : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
                }`}
              >
                <Crop className="h-3.5 w-3.5" />
                <span>{snippingActive ? 'Выделите фрагмент...' : 'Вырезать область'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowOverlay((v) => !v)}
                className="flex items-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                {showOverlay ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                <span>Рамки</span>
              </button>

              <select
                aria-label="Фильтр контраста"
                value={contrastPreview}
                onChange={(e) => setContrastPreview(e.target.value as ContrastMode)}
                className="rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <option value="normal">Оригинал</option>
                <option value="adaptive">Адаптивный контраст</option>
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
                <span className="px-1.5 font-mono-tabular text-xs font-semibold">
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

          {/* Comic Page Canvas Viewport */}
          <div className="mt-4 flex justify-center rounded-lg bg-[#EBE6DC]/55 p-3 dark:bg-[#090A0D]">
            <div className="relative inline-block max-w-full overflow-hidden rounded-lg">
              <canvas
                ref={previewCanvasRef}
                className="block max-h-[76vh] w-auto max-w-full rounded-lg"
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
                          fill={isSpeaking ? 'rgba(217, 56, 30, 0.16)' : 'rgba(24, 22, 21, 0.04)'}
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
      )}
    </div>
  );
};
