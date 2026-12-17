import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  BookmarkCheck,
  BookmarkPlus,
  Camera,
  Check,
  Crop,
  Download,
  Film,
  Globe,
  Images,
  Monitor,
  MousePointerClick,
  Pencil,
  Plus,
  RefreshCw,
  ScanText,
  Search,
  Square,
  Trash2,
  Upload,
  Video,
  Volume2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BrowserBookmark,
  OcrGroupedBlock,
  OcrLanguage,
  OcrRunResult,
  ReadingDirection,
  SavedMediaItem,
} from '../types/manga';
import { loadBookmarks, saveBookmarks } from '../utils/bookmarksStore';
import {
  captureImageElementToPngBlob,
  captureVideoFrameToPngBlob,
  exportNarratedAudioWav,
  exportNarratedVideoWebm,
} from '../utils/mediaExporter';
import { runComicOcr } from '../utils/ocrEngine';
import { speakBlocks, stopAllSpeech, type TtsProgressInfo } from '../utils/ttsEngine';
import type { SpeakerGender } from '../utils/voiceAi';
import type { VoiceProfilesMap } from '../utils/voiceProfiles';

interface ExtractedImageItem {
  url: string;
  proxiedUrl: string;
  alt: string;
}

interface ExtractedVideoItem {
  url: string;
  proxiedUrl: string;
}

interface BrowserWorkspaceProps {
  sidebarSlot: HTMLDivElement | null;
  settings: AppSettings;
  voiceProfiles: VoiceProfilesMap;
  onSaveMediaItem: (item: SavedMediaItem) => Promise<void>;
  onAddCapturedPageToLibrary: (params: {
    title: string;
    blob: Blob;
    sourceUrl?: string;
  }) => void;
}

type BrowserSubMode = 'webpage' | 'images' | 'video' | 'bookmarks';

interface BrowserWebviewElement extends HTMLElement {
  getWebContentsId(): number;
  getURL(): string;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  loadURL(url: string): Promise<void>;
  reload(): void;
}

interface SelectionRect {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

const BrowserWorkspaceContent: React.FC<BrowserWorkspaceProps> = ({
  sidebarSlot,
  settings,
  voiceProfiles,
  onSaveMediaItem,
  onAddCapturedPageToLibrary,
}) => {
  const [subMode, setSubMode] = useState<BrowserSubMode>('webpage');
  const [urlInput, setUrlInput] = useState('https://mangalib.me');
  const [activeUrl, setActiveUrl] = useState('https://mangalib.me');
  const [history, setHistory] = useState<string[]>(['https://mangalib.me']);
  const [historyIdx, setHistoryIdx] = useState(0);
  const historyRef = useRef(history);
  const historyIdxRef = useRef(historyIdx);
  const [pageTitle, setPageTitle] = useState('MangaLib');

  // Persistent Bookmarks state
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>(() => loadBookmarks());
  const [bookmarkSearch, setBookmarkSearch] = useState('');
  const [bookmarkFilter, setBookmarkFilter] = useState<'all' | 'manga' | 'site'>('all');
  const [bookmarkEditorOpen, setBookmarkEditorOpen] = useState(false);
  const [editingBmId, setEditingBmId] = useState<string | null>(null);
  const [editingBmTitle, setEditingBmTitle] = useState('');
  const [manualBmTitle, setManualBmTitle] = useState('');
  const [manualBmUrl, setManualBmUrl] = useState('');
  const [manualBmCategory, setManualBmCategory] = useState<'manga' | 'site'>('manga');

  const [isLoadingPage, setIsLoadingPage] = useState(false);
  const [webviewLoading, setWebviewLoading] = useState(true);
  const [webviewReady, setWebviewReady] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [extractedImages, setExtractedImages] = useState<ExtractedImageItem[]>([]);
  const [extractedVideos, setExtractedVideos] = useState<ExtractedVideoItem[]>([]);
  const [isSavingChapterImages, setIsSavingChapterImages] = useState(false);

  // Capture & crop tools
  const [snippingActive, setSnippingActive] = useState(false);
  const [selectionRect, setSelectionRect] = useState<SelectionRect | null>(null);
  const [cropModalImage, setCropModalImage] = useState<{
    src: string;
    alt: string;
  } | null>(null);
  const [modalSelection, setModalSelection] = useState<SelectionRect | null>(null);

  // Video / Screen capture state
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [localVideoUrl, setLocalVideoUrl] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);

  // Last captured manga image & OCR/TTS state
  const [capturedPreviewUrl, setCapturedPreviewUrl] = useState<string | null>(null);
  const [capturedBlob, setCapturedBlob] = useState<Blob | null>(null);
  const [capturedTitle, setCapturedTitle] = useState<string>('Захваченная страница');
  const [capturedCanvas, setCapturedCanvas] = useState<HTMLCanvasElement | null>(null);

  const [ocrLang, setOcrLang] = useState<OcrLanguage>(settings.defaultOcrLang);
  const [direction, setDirection] = useState<ReadingDirection>(settings.defaultDirection);
  const [ocrResult, setOcrResult] = useState<OcrRunResult | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState(
    'Нажмите на картинку или выделите область для захвата манги'
  );
  const [speakingBlockId, setSpeakingBlockId] = useState<number | null>(null);
  const [synthesizingBlockId, setSynthesizingBlockId] = useState<number | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<TtsProgressInfo | null>(null);
  const [exportProgress, setExportProgress] = useState<{
    label: string;
    pct: number;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const webviewRef = useRef<BrowserWebviewElement | null>(null);
  const snipOverlayRef = useRef<HTMLDivElement | null>(null);
  const modalImgRef = useRef<HTMLImageElement | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const assetAbortRef = useRef<AbortController | null>(null);
  const assetRequestIdRef = useRef(0);
  const capturedPreviewUrlRef = useRef<string | null>(null);
  const localVideoUrlRef = useRef<string | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const captureSessionRef = useRef(0);
  const [liveCaptureActive, setLiveCaptureActive] = useState(false);
  const liveCaptureActiveRef = useRef(false);
  const liveCaptureRunIdRef = useRef(0);
  const liveCaptureInFlightRef = useRef(false);
  const liveFrameHashRef = useRef('');
  const liveReadPhrasesRef = useRef<Set<string>>(new Set());
  const liveSpeechQueueRef = useRef<OcrGroupedBlock[]>([]);
  const liveSpeakingRef = useRef(false);
  const livePrefsRef = useRef({
    settings, voiceProfiles, activeUrl, pageTitle, subMode, webviewReady, webviewLoading, direction,
  });
  livePrefsRef.current = {
    settings, voiceProfiles, activeUrl, pageTitle, subMode, webviewReady, webviewLoading, direction,
  };

  const handleWebviewDomReady = useCallback(() => {
    setWebviewReady(true);
  }, []);

  const attachWebviewRef = useCallback((element: HTMLElement | null) => {
    const previous = webviewRef.current;
    if (previous && previous !== element) {
      previous.removeEventListener('dom-ready', handleWebviewDomReady);
    }
    if (!element) {
      webviewRef.current = null;
      setWebviewReady(false);
      return;
    }
    const view = element as BrowserWebviewElement;
    webviewRef.current = view;
    setWebviewReady(false);
    view.addEventListener('dom-ready', handleWebviewDomReady);
  }, [handleWebviewDomReady]);

  const resetCapturedState = () => {
    captureSessionRef.current += 1;
    liveCaptureRunIdRef.current += 1;
    liveFrameHashRef.current = '';
    liveReadPhrasesRef.current.clear();
    liveSpeechQueueRef.current = [];
    liveSpeakingRef.current = false;
    stopAllSpeech();
    setOcrResult(null);
    setSpeakingBlockId(null);
    setSynthesizingBlockId(null);
    setDownloadProgress(null);
    setIsScanning(false);
    setScanProgress(0);
    setCapturedCanvas(null);
    setCapturedBlob(null);
    if (capturedPreviewUrlRef.current) {
      URL.revokeObjectURL(capturedPreviewUrlRef.current);
      capturedPreviewUrlRef.current = null;
    }
    setCapturedPreviewUrl(null);
  };

  useEffect(() => {
    setOcrLang(settings.defaultOcrLang);
    setDirection(settings.defaultDirection);
  }, [settings.defaultOcrLang, settings.defaultDirection]);

  // Attach screen stream or local video to video element
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (screenStream) {
      v.srcObject = screenStream;
      void v.play().catch(() => {});
    } else {
      v.srcObject = null;
    }
  }, [screenStream, subMode]);

  useEffect(() => {
    return () => {
      stopAllSpeech();
      exportAbortRef.current?.abort();
      assetAbortRef.current?.abort();
      if (capturedPreviewUrlRef.current) {
        URL.revokeObjectURL(capturedPreviewUrlRef.current);
        capturedPreviewUrlRef.current = null;
      }
      if (localVideoUrlRef.current) {
        URL.revokeObjectURL(localVideoUrlRef.current);
        localVideoUrlRef.current = null;
      }
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    };
  }, []);

  const fetchExtractedAssets = async (targetUrl: string) => {
    const requestId = ++assetRequestIdRef.current;
    assetAbortRef.current?.abort();
    const controller = new AbortController();
    assetAbortRef.current = controller;
    setIsLoadingPage(true);
    setPageError(null);
    try {
      const res = await fetch(
        `/api/browser/fetch?url=${encodeURIComponent(targetUrl)}`,
        { signal: controller.signal }
      );
      const data = (await res.json()) as {
        title?: string;
        images?: ExtractedImageItem[];
        videos?: ExtractedVideoItem[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Не удалось извлечь содержимое страницы.');
      if (requestId !== assetRequestIdRef.current) return;
      setPageTitle(data.title || targetUrl);
      setExtractedImages(data.images || []);
      setExtractedVideos(data.videos || []);
    } catch (err: unknown) {
      if (controller.signal.aborted || requestId !== assetRequestIdRef.current) return;
      setPageError(err instanceof Error ? err.message : 'Ошибка загрузки веб-страницы.');
    } finally {
      if (requestId === assetRequestIdRef.current) {
        setIsLoadingPage(false);
        if (assetAbortRef.current === controller) assetAbortRef.current = null;
      }
    }
  };

  const navigateTo = (rawUrl: string, pushHistory = true) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;
    const normalized =
      trimmed === 'demo://manga' || /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;

    resetCapturedState();
    setUrlInput(normalized);
    setActiveUrl(normalized);
    setWebviewLoading(true);
    setBookmarkEditorOpen(false);
    if (subMode !== 'webpage') setSubMode('webpage');
    if (pushHistory) {
      const next = [...historyRef.current.slice(0, historyIdxRef.current + 1), normalized];
      historyRef.current = next;
      historyIdxRef.current = next.length - 1;
      setHistory(next);
      setHistoryIdx(next.length - 1);
    }
  };

  useEffect(() => {
    void fetchExtractedAssets(activeUrl);
  }, [activeUrl]);

  useEffect(() => {
    if (!webviewLoading) return;
    const timer = window.setTimeout(() => setWebviewLoading(false), 30000);
    return () => window.clearTimeout(timer);
  }, [webviewLoading, activeUrl]);

  const persistBookmarks = (next: BrowserBookmark[]) => {
    setBookmarks(next);
    saveBookmarks(next);
  };

  const currentBookmark = bookmarks.find((b) => b.url === activeUrl) || null;

  const handleToggleCurrentBookmark = () => {
    if (currentBookmark) {
      setBookmarkEditorOpen((v) => !v);
      return;
    }
    const created: BrowserBookmark = {
      id: `bm-${Date.now()}`,
      title: pageTitle || activeUrl,
      url: activeUrl,
      category: 'manga',
      createdAt: Date.now(),
    };
    persistBookmarks([created, ...bookmarks]);
    setBookmarkEditorOpen(true);
  };

  const handleUpdateBookmark = (
    id: string,
    patch: Partial<Pick<BrowserBookmark, 'title' | 'category'>>
  ) => {
    persistBookmarks(bookmarks.map((b) => (b.id === id ? { ...b, ...patch } : b)));
  };

  const handleDeleteBookmark = (id: string) => {
    const next = bookmarks.filter((b) => b.id !== id);
    persistBookmarks(next);
    if (currentBookmark?.id === id) {
      setBookmarkEditorOpen(false);
    }
  };

  const handleAddManualBookmark = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = manualBmUrl.trim();
    if (!raw) return;
    const normalized =
      raw === 'demo://manga' || /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const existing = bookmarks.find((b) => b.url === normalized);
    if (existing) {
      handleUpdateBookmark(existing.id, {
        title: manualBmTitle.trim() || existing.title,
        category: manualBmCategory,
      });
    } else {
      const item: BrowserBookmark = {
        id: `bm-${Date.now()}`,
        title: manualBmTitle.trim() || normalized,
        url: normalized,
        category: manualBmCategory,
        createdAt: Date.now(),
      };
      persistBookmarks([item, ...bookmarks]);
    }
    setManualBmTitle('');
    setManualBmUrl('');
  };

  const loadImageToCanvas = async (blob: Blob): Promise<HTMLCanvasElement> => {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Не удалось декодировать кадр.'));
        img.src = objUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || 900;
      canvas.height = img.naturalHeight || 1200;
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(img, 0, 0);
      return canvas;
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  };

  const handleCapturedResult = async (params: {
    blob: Blob;
    thumbnailDataUrl: string;
    title: string;
    sourceUrl?: string;
  }) => {
    const captureSessionId = captureSessionRef.current;
    const { blob, thumbnailDataUrl, title, sourceUrl } = params;
    setErrorMsg(null);
    setOcrResult(null);

    if (capturedPreviewUrlRef.current) {
      URL.revokeObjectURL(capturedPreviewUrlRef.current);
    }
    const nextUrl = URL.createObjectURL(blob);
    capturedPreviewUrlRef.current = nextUrl;
    setCapturedPreviewUrl(nextUrl);
    setCapturedBlob(blob);
    setCapturedTitle(title);

    const canvas = await loadImageToCanvas(blob);
    if (captureSessionId !== captureSessionRef.current) return;
    setCapturedCanvas(canvas);
    setStatusMessage('Кадр манги захвачен. Готово к OCR и озвучиванию.');

    if (settings.autoSaveCapturedImages) {
      await onSaveMediaItem({
        id: `img-${Date.now()}`,
        kind: 'image',
        title,
        sourceUrl,
        createdAt: Date.now(),
        sizeBytes: blob.size,
        mimeType: 'image/png',
        blob,
        thumbnailDataUrl,
      });
    }

    if (settings.autoSpeakOnCapture) {
      await runOcrAndSpeak(canvas, title, true);
    }
  };

  const captureFromImageSrc = async (
    src: string,
    title: string,
    crop?: { x: number; y: number; w: number; h: number }
  ) => {
    try {
      setStatusMessage('Захват картинки манги...');
      const { blob, thumbnailDataUrl } = await captureImageElementToPngBlob(src, crop);
      await handleCapturedResult({
        blob,
        thumbnailDataUrl,
        title,
        sourceUrl: activeUrl,
      });
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Не удалось захватить изображение.'
      );
    }
  };

  const handleSaveChapterImages = async () => {
    if (isSavingChapterImages) return;
    const view = webviewRef.current;
    if (!view || !webviewReady) {
      setErrorMsg('Дождитесь загрузки страницы манги перед сохранением главы.');
      return;
    }

    setIsSavingChapterImages(true);
    setErrorMsg(null);
    let savedCount = 0;
    try {
      const currentUrl = view.getURL() || activeUrl;
      const domImages = await view.executeJavaScript("(() => {\n  const seen = new Set();\n  return Array.from(document.querySelectorAll('img')).map((img) => {\n    const raw = img.currentSrc ||\n      img.getAttribute('data-src') ||\n      img.getAttribute('data-original') ||\n      img.getAttribute('data-lazy-src') ||\n      img.getAttribute('data-url') ||\n      img.getAttribute('src') || '';\n    if (!raw || /^(data:|blob:)/i.test(raw)) return null;\n    let url;\n    try { url = new URL(raw, location.href).href; } catch { return null; }\n    const width = Math.max(img.naturalWidth || 0, Number(img.getAttribute('width')) || 0, img.clientWidth || 0);\n    const height = Math.max(img.naturalHeight || 0, Number(img.getAttribute('height')) || 0, img.clientHeight || 0);\n    const hint = [img.className || '', img.id || '', img.alt || '', url].join(' ').toLowerCase();\n    const pageHint = /reader[-_ ]?(image|page)|chapter[-_ ]?(image|page)|manga[-_ ]?(image|page)|comic[-_ ]?(image|page)|\\/(chapter|page|pages)\\//i.test(hint);\n    return { url, alt: img.alt || '', width, height, pageHint };\n  }).filter((item) => {\n    if (!item || !/^https?:\\/\\//i.test(item.url)) return false;\n    if (/\\.(svg|gif|ico)(?:$|\\?)/i.test(item.url)) return false;\n    return (item.width >= 180 && item.height >= 220) || item.pageHint;\n  }).filter((item) => {\n    if (seen.has(item.url)) return false;\n    seen.add(item.url);\n    return true;\n  }).map(({ url, alt }) => ({ url, alt }));\n})()");
      const domList = Array.isArray(domImages)
        ? domImages as { url: string; alt?: string }[]
        : [];
      const candidates = domList.length > 0
        ? domList
        : extractedImages.map((item) => ({
            url: new URL(item.url, currentUrl).href,
            alt: item.alt,
          }));
      if (candidates.length === 0) {
        throw new Error('На странице не найдены изображения главы. Прокрутите главу, чтобы загрузить изображения, и повторите сохранение.');
      }

      setStatusMessage('Сохранение изображений главы: 0 из ' + candidates.length + '...');
      for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index];
        try {
          const assetUrl = '/api/browser/asset?url=' +
            encodeURIComponent(candidate.url) +
            '&ref=' + encodeURIComponent(currentUrl);
          const response = await fetch(assetUrl);
          if (!response.ok) continue;
          const blob = await response.blob();
          if (!blob.type.startsWith('image/') || blob.size < 1024) continue;

          await onSaveMediaItem({
            id: 'chapter-page-' + Date.now() + '-' + index,
            kind: 'image',
            title: (pageTitle || 'Манга') + ' · Страница ' + (index + 1),
            sourceUrl: candidate.url,
            createdAt: Date.now(),
            sizeBytes: blob.size,
            mimeType: blob.type,
            blob,
          });
          savedCount++;
          setStatusMessage('Сохранение изображений главы: ' + savedCount + ' из ' + candidates.length + '...');
        } catch {
          // Continue saving the remaining chapter pages if one CDN asset is unavailable.
        }
      }

      if (savedCount === 0) {
        throw new Error('Не удалось сохранить изображения главы. Сайт мог заблокировать загрузку изображений.');
      }
      setStatusMessage('Сохранено страниц главы: ' + savedCount + ' из ' + candidates.length + '. Они находятся в разделе «Сохранённые».');
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Не удалось сохранить изображения главы.');
    } finally {
      setIsSavingChapterImages(false);
    }
  };

  useEffect(() => {
    if (subMode !== 'webpage') return;
    const view = webviewRef.current;
    if (!view) return;
    const onStart = () => setWebviewLoading(true);
    const onStop = () => setWebviewLoading(false);
    const onNavigate = (event: Event) => {
      const nextUrl = (event as Event & { url?: string }).url || '';
      if (!nextUrl.startsWith('http://') && !nextUrl.startsWith('https://')) return;
      resetCapturedState();
      setActiveUrl(nextUrl);
      setUrlInput(nextUrl);
      const currentHistory = historyRef.current;
      const currentIndex = historyIdxRef.current;
      if (currentHistory[currentIndex] !== nextUrl) {
        const next = [...currentHistory.slice(0, currentIndex + 1), nextUrl];
        historyRef.current = next;
        historyIdxRef.current = next.length - 1;
        setHistory(next);
        setHistoryIdx(next.length - 1);
      }
      void fetchExtractedAssets(nextUrl);
    };
    const onTitle = (event: Event) => {
      const title = (event as Event & { title?: string }).title;
      if (title) setPageTitle(title);
    };
    const onFailure = (event: Event) => {
      const failure = event as Event & { errorCode?: number; errorDescription?: string };
      if (failure.errorCode !== -3) setPageError(failure.errorDescription || 'Не удалось загрузить страницу в браузере.');
    };
    view.addEventListener('did-start-loading', onStart);
    view.addEventListener('did-stop-loading', onStop);
    view.addEventListener('did-navigate', onNavigate);
    view.addEventListener('did-navigate-in-page', onNavigate);
    view.addEventListener('page-title-updated', onTitle);
    view.addEventListener('did-fail-load', onFailure);
    return () => {
      view.removeEventListener('did-start-loading', onStart);
      view.removeEventListener('did-stop-loading', onStop);
      view.removeEventListener('did-navigate', onNavigate);
      view.removeEventListener('did-navigate-in-page', onNavigate);
      view.removeEventListener('page-title-updated', onTitle);
      view.removeEventListener('did-fail-load', onFailure);
    };
  }, [subMode]);

  useEffect(() => {
    if (subMode !== 'webpage' || !webviewReady) return;
    const view = webviewRef.current;
    if (
      !view ||
      !webviewReady ||
      typeof view.getURL !== 'function' ||
      typeof view.loadURL !== 'function'
    ) return;
    const targetUrl = activeUrl === 'demo://manga'
      ? new URL('/api/browser/demo-manga', window.location.href).href
      : activeUrl;
    try {
      if (view.getURL() !== targetUrl) {
        void view.loadURL(targetUrl).catch((err: unknown) => {
          setPageError(err instanceof Error ? err.message : 'Не удалось открыть страницу.');
        });
      }
    } catch (err: unknown) {
      setPageError(err instanceof Error ? err.message : 'Встроенный браузер ещё не готов.');
    }
  }, [subMode, webviewReady, activeUrl]);

  const drainLiveSpeechQueue = useCallback(() => {
    if (!liveCaptureActiveRef.current || liveSpeakingRef.current) return;
    const blocks = liveSpeechQueueRef.current.splice(0, 10);
    if (blocks.length === 0) return;

    const runId = liveCaptureRunIdRef.current;
    const prefs = livePrefsRef.current;
    liveSpeakingRef.current = true;
    speakBlocks({
      blocks,
      lang: 'rus',
      voiceMode: prefs.settings.voiceMode,
      rate: prefs.settings.speechRate,
      voiceProfiles: prefs.voiceProfiles,
      expressiveMode: prefs.settings.expressiveMode,
      onBlockStart: (id) => {
        if (runId === liveCaptureRunIdRef.current) setSpeakingBlockId(id);
      },
      onSynthesizing: (id) => {
        if (runId === liveCaptureRunIdRef.current) setSynthesizingBlockId(id);
      },
      onDownloadProgress: (info) => {
        if (runId === liveCaptureRunIdRef.current) setDownloadProgress(info);
      },
      onError: (message) => {
        if (runId === liveCaptureRunIdRef.current) setErrorMsg(message);
      },
      onFinish: () => {
        if (runId !== liveCaptureRunIdRef.current) return;
        liveSpeakingRef.current = false;
        setSpeakingBlockId(null);
        setSynthesizingBlockId(null);
        setDownloadProgress(null);
        if (liveSpeechQueueRef.current.length > 0) {
          drainLiveSpeechQueue();
        } else {
          setStatusMessage('Live: ожидаю следующий кадр со страницы.');
        }
      },
    });
  }, []);

  const captureLiveFrame = useCallback(async () => {
    const runId = liveCaptureRunIdRef.current;
    const prefs = livePrefsRef.current;
    if (
      !liveCaptureActiveRef.current ||
      prefs.subMode !== 'webpage' ||
      !prefs.webviewReady ||
      prefs.webviewLoading ||
      liveCaptureInFlightRef.current
    ) return;

    const view = webviewRef.current;
    if (!view || !window.mangaReader) return;
    liveCaptureInFlightRef.current = true;
    try {
      const dataUrl = await window.mangaReader.captureWebview(view.getWebContentsId());
      if (runId !== liveCaptureRunIdRef.current || !liveCaptureActiveRef.current) return;

      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const loaded = new Image();
        loaded.onload = () => resolve(loaded);
        loaded.onerror = () => reject(new Error('Не удалось декодировать кадр браузера.'));
        loaded.src = dataUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context || !canvas.width || !canvas.height) return;
      context.drawImage(image, 0, 0);

      const thumbnail = document.createElement('canvas');
      thumbnail.width = 48;
      thumbnail.height = 48;
      const thumbnailContext = thumbnail.getContext('2d');
      if (!thumbnailContext) return;
      thumbnailContext.drawImage(canvas, 0, 0, 48, 48);
      const pixels = thumbnailContext.getImageData(0, 0, 48, 48).data;
      let hash = 2166136261;
      for (let i = 0; i < pixels.length; i += 16) {
        hash = Math.imul(hash ^ pixels[i], 16777619);
        hash = Math.imul(hash ^ pixels[i + 1], 16777619);
        hash = Math.imul(hash ^ pixels[i + 2], 16777619);
      }
      const frameHash = `${canvas.width}x${canvas.height}:${hash >>> 0}`;
      if (frameHash === liveFrameHashRef.current) return;
      liveFrameHashRef.current = frameHash;

      setStatusMessage('Live: экран изменился, распознавание текста...');
      setIsScanning(true);
      setScanProgress(0.1);
      const result = await runComicOcr({
        canvas,
        page: {
          id: `live-${runId}-${Date.now()}`,
          title: prefs.pageTitle || prefs.activeUrl,
          imageSrc: '',
          caption: 'Живой захват из браузера',
        },
        lang: 'rus',
        direction: prefs.direction,
        mode: prefs.settings.pipelineMode,
        onProgress: (status, progress) => {
          if (runId !== liveCaptureRunIdRef.current) return;
          setStatusMessage(`Live: ${status}`);
          setScanProgress(progress);
        },
      });
      if (runId !== liveCaptureRunIdRef.current || !liveCaptureActiveRef.current) return;

      setOcrResult(result);
      const unseenBlocks: OcrGroupedBlock[] = [];
      for (const block of result.groupedBlocks) {
        const phraseKey = block.text
          .toLocaleLowerCase('ru-RU')
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim();
        if (!phraseKey || liveReadPhrasesRef.current.has(phraseKey)) continue;
        liveReadPhrasesRef.current.add(phraseKey);
        unseenBlocks.push(block);
        if (liveReadPhrasesRef.current.size > 1200) {
          const oldest = liveReadPhrasesRef.current.values().next().value;
          if (oldest) liveReadPhrasesRef.current.delete(oldest);
        }
      }

      if (unseenBlocks.length > 0) {
        liveSpeechQueueRef.current.push(...unseenBlocks);
        if (liveSpeechQueueRef.current.length > 120) {
          liveSpeechQueueRef.current.splice(0, liveSpeechQueueRef.current.length - 120);
        }
        setStatusMessage(`Live: добавлено новых реплик — ${unseenBlocks.length}.`);
        drainLiveSpeechQueue();
      } else {
        setStatusMessage('Live: новых реплик нет, повторы пропущены.');
      }
    } catch (err: unknown) {
      if (runId === liveCaptureRunIdRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Ошибка живого захвата экрана.');
      }
    } finally {
      liveCaptureInFlightRef.current = false;
      if (runId === liveCaptureRunIdRef.current) setIsScanning(false);
    }
  }, [drainLiveSpeechQueue]);

  const handleToggleLiveCapture = () => {
    if (liveCaptureActiveRef.current) {
      liveCaptureActiveRef.current = false;
      liveCaptureRunIdRef.current += 1;
      liveSpeechQueueRef.current = [];
      liveSpeakingRef.current = false;
      setLiveCaptureActive(false);
      stopAllSpeech();
      setSpeakingBlockId(null);
      setSynthesizingBlockId(null);
      setDownloadProgress(null);
      setIsScanning(false);
      setStatusMessage('Live: пауза.');
      return;
    }

    liveCaptureRunIdRef.current += 1;
    liveCaptureActiveRef.current = true;
    liveFrameHashRef.current = '';
    setLiveCaptureActive(true);
    setErrorMsg(null);
    setStatusMessage('Live: запуск автоматического чтения...');
    if (subMode !== 'webpage') setSubMode('webpage');
  };

  useEffect(() => {
    if (!liveCaptureActive || subMode !== 'webpage' || !webviewReady) return;
    const view = webviewRef.current;
    if (!view) return;
    const wakeCapture = () => { void captureLiveFrame(); };
    view.addEventListener('scroll', wakeCapture, { passive: true });
    view.addEventListener('did-navigate', wakeCapture);
    view.addEventListener('did-navigate-in-page', wakeCapture);
    view.addEventListener('did-stop-loading', wakeCapture);
    const intervalId = window.setInterval(wakeCapture, 1500);
    wakeCapture();
    return () => {
      view.removeEventListener('scroll', wakeCapture);
      view.removeEventListener('did-navigate', wakeCapture);
      view.removeEventListener('did-navigate-in-page', wakeCapture);
      view.removeEventListener('did-stop-loading', wakeCapture);
      window.clearInterval(intervalId);
    };
  }, [liveCaptureActive, subMode, webviewReady, webviewLoading, captureLiveFrame]);

  const runOcrAndSpeak = async (
    canvasOverride?: HTMLCanvasElement,
    titleOverride?: string,
    speakAfter = true
  ) => {
    const captureSessionId = captureSessionRef.current;
    const targetCanvas = canvasOverride || capturedCanvas;
    if (!targetCanvas) return;

    stopAllSpeech();
    setSpeakingBlockId(null);
    setErrorMsg(null);
    setIsScanning(true);
    setScanProgress(0.05);

    try {
      const result = await runComicOcr({
        canvas: targetCanvas,
        page: {
          id: `captured-${Date.now()}`,
          title: titleOverride || capturedTitle,
          imageSrc: capturedPreviewUrl || '',
          caption: 'Захват из браузера',
        },
        lang: ocrLang,
        direction,
        mode: settings.pipelineMode,
        onProgress: (st, pct) => {
          if (captureSessionId !== captureSessionRef.current) return;
          setStatusMessage(st);
          setScanProgress(pct);
        },
      });
      if (captureSessionId !== captureSessionRef.current) return;
      setOcrResult(result);
      setIsScanning(false);

      if (result.groupedBlocks.length === 0) {
        setStatusMessage('Текст на захваченном фрагменте не найден.');
        return;
      }

      setStatusMessage(
        `Найдено ${result.groupedBlocks.length} реплик (${result.elapsedMs} мс)`
      );

      if (speakAfter) {
        speakBlocks({
          blocks: result.groupedBlocks,
          lang: ocrLang,
          voiceMode: settings.voiceMode,
          rate: settings.speechRate,
          voiceProfiles,
          expressiveMode: settings.expressiveMode,
          onSynthesizing: (id) => {
            if (captureSessionId === captureSessionRef.current) setSynthesizingBlockId(id);
          },
          onDownloadProgress: (info) => {
            if (captureSessionId === captureSessionRef.current) setDownloadProgress(info);
          },
          onBlockStart: (id) => {
            if (captureSessionId === captureSessionRef.current) setSpeakingBlockId(id);
          },
          onError: (msg) => {
            if (captureSessionId === captureSessionRef.current) setErrorMsg(msg);
          },
          onFinish: () => {
            if (captureSessionId !== captureSessionRef.current) return;
            setSpeakingBlockId(null);
            setSynthesizingBlockId(null);
            setDownloadProgress(null);
          },
        });
      }
    } catch (err: unknown) {
      if (captureSessionId !== captureSessionRef.current) return;
      setIsScanning(false);
      setErrorMsg(err instanceof Error ? err.message : 'Ошибка OCR.');
    }
  };

  const handleRecordAudio = async () => {
    if (!ocrResult || ocrResult.groupedBlocks.length === 0) {
      setErrorMsg('Сначала нажмите «Распознать и озвучить», чтобы получить реплики.');
      return;
    }
    setErrorMsg(null);
    exportAbortRef.current?.abort();
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;

    try {
      const res = await exportNarratedAudioWav({
        blocks: ocrResult.groupedBlocks,
        lang: ocrLang,
        voiceMode: settings.voiceMode,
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
        title: `${capturedTitle} · аудио`,
        sourceUrl: activeUrl,
        createdAt: Date.now(),
        sizeBytes: res.blob.size,
        durationSec: res.durationSec,
        blocksCount: ocrResult.groupedBlocks.length,
        transcriptText: res.transcriptText,
        mimeType: 'audio/wav',
        blob: res.blob,
      });

      setStatusMessage(
        `Аудиофайл WAV (${res.durationSec} с) сохранён в «Сохранённые»`
      );
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setErrorMsg(err instanceof Error ? err.message : 'Ошибка записи аудио.');
      }
    } finally {
      setExportProgress(null);
      setDownloadProgress(null);
    }
  };

  const handleRecordVideo = async () => {
    if (!capturedCanvas || !ocrResult || ocrResult.groupedBlocks.length === 0) {
      setErrorMsg('Сначала захватите кадр и распознайте реплики.');
      return;
    }
    setErrorMsg(null);
    exportAbortRef.current?.abort();
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;

    try {
      const res = await exportNarratedVideoWebm({
        pageCanvas: capturedCanvas,
        blocks: ocrResult.groupedBlocks,
        lines: ocrResult.lines,
        lang: ocrLang,
        voiceMode: settings.voiceMode,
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
        title: `${capturedTitle} · видео`,
        sourceUrl: activeUrl,
        createdAt: Date.now(),
        sizeBytes: res.blob.size,
        durationSec: res.durationSec,
        blocksCount: ocrResult.groupedBlocks.length,
        transcriptText: res.transcriptText,
        mimeType: 'video/webm',
        blob: res.blob,
        thumbnailDataUrl: res.thumbnailDataUrl,
      });

      setStatusMessage(
        `Видеоролик WEBM (${res.durationSec} с) сохранён в «Сохранённые»`
      );
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setErrorMsg(err instanceof Error ? err.message : 'Ошибка записи видео.');
      }
    } finally {
      setExportProgress(null);
      setDownloadProgress(null);
    }
  };

  const handleStartScreenCapture = async () => {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      screenStreamRef.current?.getTracks().forEach((track) => track.stop());
      screenStreamRef.current = stream;
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (screenStreamRef.current === stream) screenStreamRef.current = null;
        setScreenStream(null);
      });
      setScreenStream(stream);
      setSubMode('video');
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Захват экрана отменён или не разрешён браузером.'
      );
    }
  };

  const handleCaptureVisibleWebview = async (crop?: {
    x: number;
    y: number;
    w: number;
    h: number;
  }) => {
    try {
      const view = webviewRef.current;
      if (!view || !webviewReady || typeof view.getWebContentsId !== 'function') {
        throw new Error('Дождитесь полной загрузки страницы во встроенном браузере.');
      }
      if (!window.mangaReader) {
        throw new Error('Захват веб-страницы доступен в настольной сборке Electron.');
      }
      setStatusMessage('Захват видимой области страницы...');
      let guestId: number;
      try {
        guestId = view.getWebContentsId();
      } catch (err: unknown) {
        throw new Error(err instanceof Error ? err.message : 'Встроенный браузер ещё не готов.');
      }
      const dataUrl = await window.mangaReader.captureWebview(guestId);
      const title = `${pageTitle || activeUrl} · видимая область`;
      if (crop) {
        const result = await captureImageElementToPngBlob(dataUrl, crop);
        await handleCapturedResult({ blob: result.blob, thumbnailDataUrl: result.thumbnailDataUrl, title: `${title} · фрагмент`, sourceUrl: activeUrl });
      } else {
        const blob = await (await fetch(dataUrl)).blob();
        await handleCapturedResult({ blob, thumbnailDataUrl: dataUrl, title, sourceUrl: activeUrl });
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Не удалось захватить видимую область страницы.');
    }
  };

  const handleCaptureVideoFrame = async (crop?: {
    x: number;
    y: number;
    w: number;
    h: number;
  }) => {
    const v = videoRef.current;
    if (!v || v.readyState < 2) {
      setErrorMsg('Видео ещё не запущено или кадр не готов.');
      return;
    }
    try {
      const { blob, thumbnailDataUrl } = await captureVideoFrameToPngBlob(v, crop);
      await handleCapturedResult({
        blob,
        thumbnailDataUrl,
        title: `Кадр видео-манги (${new Date().toLocaleTimeString('ru-RU')})`,
        sourceUrl: activeUrl,
      });
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Ошибка захвата кадра.');
    }
  };

  const handleOverrideGender = (blockId: number, gender: SpeakerGender) => {
    if (!ocrResult) return;
    setOcrResult({
      ...ocrResult,
      groupedBlocks: ocrResult.groupedBlocks.map((b) =>
        b.id === blockId ? { ...b, gender } : b
      ),
    });
  };

  const finishSnipSelection = async () => {
    if (!selectionRect || !snipOverlayRef.current) {
      setSelectionRect(null);
      return;
    }
    const overlayBounds = snipOverlayRef.current.getBoundingClientRect();
    const x = Math.min(selectionRect.startX, selectionRect.endX);
    const y = Math.min(selectionRect.startY, selectionRect.endY);
    const w = Math.abs(selectionRect.endX - selectionRect.startX);
    const h = Math.abs(selectionRect.endY - selectionRect.startY);
    setSelectionRect(null);
    setSnippingActive(false);

    if (w < 24 || h < 24) return;

    if (subMode === 'webpage') {
      await handleCaptureVisibleWebview({
        x: x / Math.max(1, overlayBounds.width),
        y: y / Math.max(1, overlayBounds.height),
        w: w / Math.max(1, overlayBounds.width),
        h: h / Math.max(1, overlayBounds.height),
      });
    } else if (subMode === 'video' && videoRef.current) {
      const nx = x / Math.max(1, overlayBounds.width);
      const ny = y / Math.max(1, overlayBounds.height);
      const nw = w / Math.max(1, overlayBounds.width);
      const nh = h / Math.max(1, overlayBounds.height);
      await handleCaptureVideoFrame({ x: nx, y: ny, w: nw, h: nh });
    }
  };

  const rightSidebarControls = (
    <div className="space-y-4">
      {/* Capture Tools */}
      <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
          Захват манги со страницы
        </div>
        <div className="mt-2.5 grid grid-cols-1 gap-2">
          <button
            type="button"
            onClick={() => {
              if (subMode !== 'webpage') {
                setSubMode('webpage');
                setSnippingActive(false);
                return;
              }
              setSnippingActive(false);
              void handleCaptureVisibleWebview();
            }}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
              subMode === 'webpage' && !snippingActive
                ? 'border-[#D9381E] bg-[#D9381E]/10 text-[#D9381E]'
                : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
            }`}
          >
            <MousePointerClick className="h-3.5 w-3.5 shrink-0" />
            <span>Снять и прочитать видимый экран</span>
          </button>

          <button
            type="button"
            aria-pressed={liveCaptureActive}
            onClick={handleToggleLiveCapture}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
              liveCaptureActive
                ? 'border-[#D9381E] bg-[#D9381E] text-white'
                : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
            }`}
          >
            {liveCaptureActive ? <Square className="h-3.5 w-3.5 shrink-0" /> : <ScanText className="h-3.5 w-3.5 shrink-0" />}
            <span>Авточтение экрана (Live) · {liveCaptureActive ? 'Пауза' : 'Старт'}</span>
          </button>

          <button
            type="button"
            disabled={isSavingChapterImages || !webviewReady}
            onClick={() => void handleSaveChapterImages()}
            className="flex items-center gap-2 rounded-lg bg-[#D9381E] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#B82D17] disabled:cursor-wait disabled:opacity-60"
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            <span>{isSavingChapterImages ? 'Сохранение страниц главы...' : 'Сохранить изображения главы'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSnippingActive((v) => !v);
            }}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
              snippingActive
                ? 'border-[#D9381E] bg-[#D9381E] text-white'
                : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
            }`}
          >
            <Crop className="h-3.5 w-3.5 shrink-0" />
            <span>
              {snippingActive ? 'Выделите область на странице...' : 'Выделить область (ножницы)'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleStartScreenCapture}
            className="flex items-center gap-2 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-medium text-[#181615] transition-colors hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
          >
            <Monitor className="h-3.5 w-3.5 shrink-0" />
            <span>Захват вкладки / видео с экрана</span>
          </button>
        </div>
      </div>

      {/* Captured Frame Preview & Actions */}
      <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
            Захваченный кадр
          </span>
          {capturedBlob && (
            <span className="font-mono-tabular text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
              {Math.round(capturedBlob.size / 1024)} КБ
            </span>
          )}
        </div>

        {capturedPreviewUrl ? (
          <div className="mt-2.5 space-y-2.5">
            <img
              src={capturedPreviewUrl}
              alt={capturedTitle}
              className="max-h-44 w-full rounded-lg border border-[#E5E0D8] bg-[#121318] object-contain dark:border-[#23262F]"
            />

            <div className="grid grid-cols-2 gap-2">
              <select
                value={ocrLang}
                onChange={(e) => setOcrLang(e.target.value as OcrLanguage)}
                aria-label="Язык OCR"
                className="rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <option value="rus">Русский</option>
              </select>

              <select
                value={direction}
                onChange={(e) => setDirection(e.target.value as ReadingDirection)}
                aria-label="Направление чтения"
                className="rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <option value="vertical">Сверху вниз</option>
                <option value="rtl">Справа налево</option>
                <option value="ltr">Слева направо</option>
              </select>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => runOcrAndSpeak()}
                disabled={isScanning}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#B82D17] disabled:opacity-60"
              >
                <ScanText className="h-3.5 w-3.5" />
                <span>{isScanning ? 'Читаю...' : 'Озвучить кадр'}</span>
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

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={handleRecordAudio}
                disabled={Boolean(exportProgress)}
                className="flex items-center justify-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] hover:bg-[#EBE6DC] disabled:opacity-50 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <Volume2 className="h-3 w-3 text-[#D9381E]" />
                <span>Аудио WAV</span>
              </button>
              <button
                type="button"
                onClick={handleRecordVideo}
                disabled={Boolean(exportProgress)}
                className="flex items-center justify-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2 py-1.5 text-[11px] font-medium text-[#181615] hover:bg-[#EBE6DC] disabled:opacity-50 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <Film className="h-3 w-3 text-[#D9381E]" />
                <span>Видео WEBM</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                if (capturedPreviewUrl) {
                  if (capturedBlob) {
                    onAddCapturedPageToLibrary({
                      title: capturedTitle,
                      blob: capturedBlob,
                      sourceUrl: activeUrl,
                    });
                  }
                }
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-1.5 text-[11px] font-medium text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              <span>Добавить в «Загруженную мангу»</span>
            </button>
          </div>
        ) : (
          <p className="mt-2 text-xs leading-relaxed text-[#6B655E] dark:text-[#9CA3AF]">
            Выберите любую картинку на странице кликом или выделите панель ножницами.
          </p>
        )}

        {(isScanning || downloadProgress || exportProgress) && (
          <div className="mt-3">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E5E0D8] dark:bg-[#23262F]">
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
          </div>
        )}

        <div className="mt-2 font-mono-tabular text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
          {exportProgress
            ? exportProgress.label
            : downloadProgress
              ? `Подготовка встроенного голоса ${downloadProgress.voiceId} (локально): ${downloadProgress.percent}%`
              : synthesizingBlockId !== null
                ? 'Синтез речи (Silero)...'
                : statusMessage}
        </div>

        {errorMsg && (
          <div className="mt-2 rounded-lg border border-[#D9381E]/40 bg-[#D9381E]/10 p-2 text-[11px] text-[#D9381E]">
            {errorMsg}
          </div>
        )}
      </div>

      {/* Extracted Dialogue Queue */}
      {ocrResult && ocrResult.groupedBlocks.length > 0 && (
        <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
          <div className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
            Реплики кадра ({ocrResult.groupedBlocks.length})
          </div>
          <div className="mt-2.5 max-h-60 space-y-2 overflow-y-auto pr-1">
            {ocrResult.groupedBlocks.map((b: OcrGroupedBlock) => (
              <div
                key={b.id}
                className={`rounded-lg border p-2.5 text-xs ${
                  speakingBlockId === b.id
                    ? 'border-[#D9381E] bg-[#D9381E]/5'
                    : 'border-[#E5E0D8] bg-[#F3EFE8]/40 dark:border-[#23262F] dark:bg-[#0D0E12]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tabular font-semibold">#{b.id}</span>
                  <div className="flex items-center gap-1">
                    {(['female', 'male', 'neutral'] as const).map((g) => (
                      <button
                        key={g}
                        type="button"
                        onClick={() => handleOverrideGender(b.id, g)}
                        className={`h-5 w-5 rounded text-[10px] font-semibold ${
                          b.gender === g
                            ? 'bg-[#181615] text-white dark:bg-[#D9381E]'
                            : 'bg-[#E5E0D8]/60 text-[#4A453F] dark:bg-[#1E212B] dark:text-[#D1D5DB]'
                        }`}
                      >
                        {g === 'female' ? 'Ж' : g === 'male' ? 'М' : 'Д'}
                      </button>
                    ))}
                  </div>
                </div>
                <p className="mt-1 leading-relaxed text-[#181615] dark:text-[#F2EFE9]">
                  {b.text}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {sidebarSlot && createPortal(rightSidebarControls, sidebarSlot)}

      {/* Browser Address & Navigation Toolbar */}
      <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3 dark:border-[#23262F] dark:bg-[#15171E]">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(urlInput);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={historyIdx <= 0}
              onClick={() => {
                const nextIdx = historyIdx - 1;
                historyIdxRef.current = nextIdx;
                setHistoryIdx(nextIdx);
                const target = historyRef.current[nextIdx];
                navigateTo(target, false);
              }}
              aria-label="Назад"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] disabled:opacity-40 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              disabled={historyIdx >= history.length - 1}
              onClick={() => {
                const nextIdx = historyIdx + 1;
                historyIdxRef.current = nextIdx;
                setHistoryIdx(nextIdx);
                const target = historyRef.current[nextIdx];
                navigateTo(target, false);
              }}
              aria-label="Вперёд"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] disabled:opacity-40 dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              <ArrowRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                const view = webviewRef.current;
                setWebviewLoading(true);
                if (view && webviewReady && typeof view.reload === 'function') {
                  try {
                    view.reload();
                  } catch (err: unknown) {
                    setPageError(err instanceof Error ? err.message : 'Не удалось обновить страницу.');
                  }
                }
                void fetchExtractedAssets(activeUrl);
              }}
              aria-label="Обновить страницу"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              <RefreshCw className={`h-4 w-4 ${isLoadingPage ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="relative flex-1 min-w-[220px]">
            <Globe className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6B655E]" />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="Вставьте URL веб-страницы или видео с мангой..."
              className="w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] py-2 pl-8 pr-3 font-mono-tabular text-xs text-[#181615] focus-visible:outline-2 focus-visible:outline-[#D9381E] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            />
          </div>

          <button
            type="button"
            onClick={handleToggleCurrentBookmark}
            title={currentBookmark ? 'Редактировать или удалить закладку' : 'Сохранить страницу в закладки'}
            className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              currentBookmark
                ? 'border-[#D9381E] bg-[#D9381E]/10 text-[#D9381E]'
                : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]'
            }`}
          >
            {currentBookmark ? (
              <BookmarkCheck className="h-3.5 w-3.5" />
            ) : (
              <Bookmark className="h-3.5 w-3.5" />
            )}
            <span>{currentBookmark ? 'В закладках' : 'В закладки'}</span>
          </button>

          <button
            type="submit"
            className="rounded-lg bg-[#181615] px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 hover:bg-[#2A2826] dark:bg-[#D9381E] dark:hover:bg-[#B82D17]"
          >
            Открыть
          </button>
        </form>

        {bookmarkEditorOpen && currentBookmark && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8]/70 px-3 py-2 text-xs dark:border-[#23262F] dark:bg-[#0D0E12]">
            <span className="font-medium text-[#6B655E] dark:text-[#9CA3AF]">Закладка:</span>
            <input
              type="text"
              value={currentBookmark.title}
              onChange={(e) =>
                handleUpdateBookmark(currentBookmark.id, { title: e.target.value })
              }
              aria-label="Название закладки"
              className="min-w-[180px] flex-1 rounded-md border border-[#E5E0D8] bg-[#FAF8F5] px-2.5 py-1 text-xs text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
            />
            <select
              value={currentBookmark.category}
              onChange={(e) =>
                handleUpdateBookmark(currentBookmark.id, {
                  category: e.target.value as 'manga' | 'site',
                })
              }
              aria-label="Тип закладки"
              className="rounded-md border border-[#E5E0D8] bg-[#FAF8F5] px-2 py-1 text-xs text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
            >
              <option value="manga">Манга / глава</option>
              <option value="site">Сайт</option>
            </select>
            <button
              type="button"
              onClick={() => handleDeleteBookmark(currentBookmark.id)}
              className="flex items-center gap-1 rounded-md border border-[#E5E0D8] bg-[#FAF8F5] px-2.5 py-1 text-xs text-[#D9381E] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#15171E]"
            >
              <Trash2 className="h-3 w-3" />
              <span>Удалить</span>
            </button>
            <button
              type="button"
              onClick={() => setBookmarkEditorOpen(false)}
              aria-label="Закрыть редактор закладки"
              className="rounded-md p-1 text-[#6B655E] hover:text-[#181615] dark:text-[#9CA3AF]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Sub-mode switcher & quick links */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E0D8] pt-2.5 dark:border-[#23262F]">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-[#F3EFE8] p-1 dark:bg-[#0D0E12]">
            {(
              [
                { id: 'webpage', label: 'Веб-страница', icon: Globe },
                {
                  id: 'images',
                  label: `Лента картинок (${extractedImages.length})`,
                  icon: Images,
                },
                { id: 'video', label: 'Видео / Экран', icon: Video },
                { id: 'bookmarks', label: `Закладки (${bookmarks.length})`, icon: Bookmark },
              ] as const
            ).map((m) => {
              const Icon = m.icon;
              const active = subMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSubMode(m.id)}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-[#FAF8F5] text-[#181615] shadow-xs dark:bg-[#1E212B] dark:text-[#F2EFE9]'
                      : 'text-[#6B655E] hover:text-[#181615] dark:text-[#9CA3AF] dark:hover:text-[#F2EFE9]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-[#6B655E] dark:text-[#9CA3AF]">
            {bookmarks.slice(0, 3).map((bm) => (
              <button
                key={bm.id}
                type="button"
                onClick={() => navigateTo(bm.url)}
                className="max-w-[180px] truncate underline-offset-4 hover:text-[#181615] hover:underline dark:hover:text-[#F2EFE9]"
              >
                {bm.title}
              </button>
            ))}
          </div>
        </div>
      </div>

      {pageError && (
        <div className="rounded-xl border border-[#D97706]/40 bg-[#D97706]/10 px-4 py-3 text-xs text-[#92400E] dark:text-[#FCD34D]">
          {pageError}. Если сайт блокирует проксирование, откройте его в соседней вкладке и
          используйте «Захват вкладки / видео с экрана».
        </div>
      )}

      {/* Viewport Area */}
      {subMode === 'webpage' && (
        <div className="relative overflow-hidden rounded-xl border border-[#E5E0D8] bg-[#121318] dark:border-[#23262F]">
          {webviewLoading && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center gap-2 bg-[#121318]/90 px-4 py-2 text-xs text-[#F2EFE9]">
              <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#D9381E]" />
              <span>Загрузка страницы манги...</span>
            </div>
          )}
          {React.createElement('webview' as any, {
            ref: attachWebviewRef,
            src: activeUrl === 'demo://manga' ? '/api/browser/demo-manga' : activeUrl,
            useragent: (typeof navigator !== 'undefined' ? navigator.userAgent : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.8195.19 Safari/537.36').replace(/\sElectron\/[^\s]+/i, ''),
            partition: 'persist:mangareader',
            title: pageTitle,
            className: 'h-[660px] w-full bg-[#121318]',
            style: { width: '100%', height: '100%', minHeight: '600px', display: 'flex' },
          })}

          {snippingActive && (
            <div
              ref={snipOverlayRef}
              onMouseDown={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                setSelectionRect({
                  startX: e.clientX - box.left,
                  startY: e.clientY - box.top,
                  endX: e.clientX - box.left,
                  endY: e.clientY - box.top,
                });
              }}
              onMouseMove={(e) => {
                if (!selectionRect) return;
                const box = e.currentTarget.getBoundingClientRect();
                setSelectionRect({
                  ...selectionRect,
                  endX: e.clientX - box.left,
                  endY: e.clientY - box.top,
                });
              }}
              onMouseUp={() => void finishSnipSelection()}
              className="absolute inset-0 z-20 cursor-crosshair bg-black/25"
            >
              <div className="pointer-events-none absolute left-4 top-4 rounded-lg bg-[#181615]/90 px-3 py-1.5 text-xs font-medium text-white">
                Протяните рамку вокруг нужной картинки манги
              </div>
              {selectionRect && (
                <div
                  className="pointer-events-none absolute border-2 border-[#D9381E] bg-[#D9381E]/15"
                  style={{
                    left: Math.min(selectionRect.startX, selectionRect.endX),
                    top: Math.min(selectionRect.startY, selectionRect.endY),
                    width: Math.abs(selectionRect.endX - selectionRect.startX),
                    height: Math.abs(selectionRect.endY - selectionRect.startY),
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}

      {subMode === 'images' && (
        <div className="space-y-4">
          {extractedVideos.length > 0 && (
            <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-4 dark:border-[#23262F] dark:bg-[#15171E]">
              <h3 className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
                Найденные видео на странице ({extractedVideos.length})
              </h3>
              <div className="mt-3 grid grid-cols-1 gap-4">
                {extractedVideos.map((v) => (
                  <div key={v.url} className="space-y-2">
                    <video
                      src={v.proxiedUrl}
                      controls
                      crossOrigin="anonymous"
                      className="max-h-[420px] w-full rounded-lg bg-black"
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {extractedImages.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#E5E0D8] bg-[#F3EFE8]/40 px-6 py-12 text-center text-xs text-[#6B655E] dark:border-[#23262F] dark:text-[#9CA3AF]">
              На этой странице не найдено крупных иллюстраций. Попробуйте режим «Веб-страница»
              или «Видео / Экран».
            </div>
          ) : (
            <div className="mx-auto flex max-w-[780px] flex-col gap-5">
              {extractedImages.map((img, idx) => (
                <div
                  key={`${img.url}-${idx}`}
                  className="overflow-hidden rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] dark:border-[#23262F] dark:bg-[#15171E]"
                >
                  <img
                    src={img.proxiedUrl}
                    alt={img.alt}
                    loading="lazy"
                    className="w-full h-auto bg-[#121318] object-contain"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E0D8] px-4 py-2.5 dark:border-[#23262F]">
                    <span className="truncate text-xs text-[#6B655E] dark:text-[#9CA3AF]">
                      {img.alt || `Кадр #${idx + 1}`}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setCropModalImage({ src: img.proxiedUrl, alt: img.alt });
                          setModalSelection(null);
                        }}
                        className="flex items-center gap-1 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-2.5 py-1.5 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                      >
                        <Crop className="h-3.5 w-3.5" />
                        <span>Выделить фрагмент</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void captureFromImageSrc(
                            img.proxiedUrl,
                            img.alt || `Кадр ${idx + 1}`
                          )
                        }
                        className="flex items-center gap-1 rounded-lg bg-[#D9381E] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#B82D17]"
                      >
                        <Camera className="h-3.5 w-3.5" />
                        <span>Захватить</span>
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subMode === 'video' && (
        <div className="space-y-3 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-4 dark:border-[#23262F] dark:bg-[#15171E]">
          <input
            ref={videoFileInputRef}
            type="file"
            accept="video/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              if (localVideoUrlRef.current) URL.revokeObjectURL(localVideoUrlRef.current);
              screenStreamRef.current?.getTracks().forEach((track) => track.stop());
              screenStreamRef.current = null;
              setScreenStream(null);
              const nextVideoUrl = URL.createObjectURL(f);
              localVideoUrlRef.current = nextVideoUrl;
              setLocalVideoUrl(nextVideoUrl);
              e.target.value = '';
            }}
            className="hidden"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleStartScreenCapture}
                className="flex items-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-2 text-xs font-semibold text-white hover:bg-[#B82D17]"
              >
                <Monitor className="h-3.5 w-3.5" />
                <span>Захватить вкладку браузера / экран</span>
              </button>
              <button
                type="button"
                onClick={() => videoFileInputRef.current?.click()}
                className="flex items-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>Открыть видеофайл</span>
              </button>
            </div>

            {(screenStream || localVideoUrl || extractedVideos[0]) && (
              <button
                type="button"
                onClick={() => void handleCaptureVideoFrame()}
                className="flex items-center gap-1.5 rounded-lg bg-[#181615] px-3 py-2 text-xs font-semibold text-white dark:bg-[#23262F]"
              >
                <Camera className="h-3.5 w-3.5" />
                <span>Снять кадр манги сейчас</span>
              </button>
            )}
          </div>

          <div className="relative overflow-hidden rounded-xl border border-[#E5E0D8] bg-black dark:border-[#23262F]">
            {screenStream || localVideoUrl || extractedVideos[0] ? (
              <video
                ref={videoRef}
                src={screenStream ? undefined : localVideoUrl || extractedVideos[0]?.proxiedUrl}
                controls={!screenStream}
                autoPlay={Boolean(screenStream)}
                muted={Boolean(screenStream)}
                crossOrigin="anonymous"
                className="max-h-[560px] w-full object-contain"
              />
            ) : (
              <div className="flex h-[420px] flex-col items-center justify-center gap-2 px-6 text-center text-xs text-[#9CA3AF]">
                <Video className="h-8 w-8 text-[#D9381E]" />
                <p className="max-w-md leading-relaxed">
                  Захватите любую открытую вкладку браузера с веб-мангой или загрузите видео
                  манги. Затем нажмите «Снять кадр манги сейчас» или «Выделить область».
                </p>
              </div>
            )}

            {snippingActive && (screenStream || localVideoUrl || extractedVideos[0]) && (
              <div
                ref={snipOverlayRef}
                onMouseDown={(e) => {
                  const box = e.currentTarget.getBoundingClientRect();
                  setSelectionRect({
                    startX: e.clientX - box.left,
                    startY: e.clientY - box.top,
                    endX: e.clientX - box.left,
                    endY: e.clientY - box.top,
                  });
                }}
                onMouseMove={(e) => {
                  if (!selectionRect) return;
                  const box = e.currentTarget.getBoundingClientRect();
                  setSelectionRect({
                    ...selectionRect,
                    endX: e.clientX - box.left,
                    endY: e.clientY - box.top,
                  });
                }}
                onMouseUp={() => void finishSnipSelection()}
                className="absolute inset-0 z-20 cursor-crosshair bg-black/20"
              >
                {selectionRect && (
                  <div
                    className="pointer-events-none absolute border-2 border-[#D9381E] bg-[#D9381E]/15"
                    style={{
                      left: Math.min(selectionRect.startX, selectionRect.endX),
                      top: Math.min(selectionRect.startY, selectionRect.endY),
                      width: Math.abs(selectionRect.endX - selectionRect.startX),
                      height: Math.abs(selectionRect.endY - selectionRect.startY),
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {subMode === 'bookmarks' && (
        <div className="space-y-4 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-5 dark:border-[#23262F] dark:bg-[#15171E]">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E0D8] pb-4 dark:border-[#23262F]">
            <div>
              <h2 className="font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
                Закладки сайтов и манхв
              </h2>
              <p className="mt-1 text-xs text-[#6B655E] dark:text-[#9CA3AF]">
                Сохраняйте нужные сайты и отдельные главы, чтобы быстро возвращаться к чтению и озвучке.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-lg bg-[#F3EFE8] p-1 dark:bg-[#0D0E12]">
                {(
                  [
                    { id: 'all', label: 'Все' },
                    { id: 'manga', label: 'Манга / главы' },
                    { id: 'site', label: 'Сайты' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setBookmarkFilter(f.id)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                      bookmarkFilter === f.id
                        ? 'bg-[#FAF8F5] text-[#181615] shadow-xs dark:bg-[#1E212B] dark:text-[#F2EFE9]'
                        : 'text-[#6B655E] hover:text-[#181615] dark:text-[#9CA3AF]'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6B655E]" />
                <input
                  type="text"
                  value={bookmarkSearch}
                  onChange={(e) => setBookmarkSearch(e.target.value)}
                  placeholder="Поиск закладок..."
                  className="w-48 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] py-1.5 pl-8 pr-3 text-xs text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                />
              </div>
            </div>
          </div>

          {/* Add manual bookmark form */}
          <form
            onSubmit={handleAddManualBookmark}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8]/60 p-3 dark:border-[#23262F] dark:bg-[#0D0E12]"
          >
            <input
              type="text"
              value={manualBmTitle}
              onChange={(e) => setManualBmTitle(e.target.value)}
              placeholder="Название (например, Поднятие уровня — гл. 12)"
              className="min-w-[200px] flex-1 rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-1.5 text-xs text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
            />
            <input
              type="text"
              value={manualBmUrl}
              onChange={(e) => setManualBmUrl(e.target.value)}
              placeholder="https://..."
              required
              className="min-w-[200px] flex-1 rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-1.5 font-mono-tabular text-xs text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
            />
            <select
              value={manualBmCategory}
              onChange={(e) => setManualBmCategory(e.target.value as 'manga' | 'site')}
              aria-label="Категория закладки"
              className="rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] px-2.5 py-1.5 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
            >
              <option value="manga">Манга / глава</option>
              <option value="site">Сайт</option>
            </select>
            <button
              type="submit"
              className="flex items-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-[#B82D17]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Добавить</span>
            </button>
          </form>

          {(() => {
            const q = bookmarkSearch.trim().toLowerCase();
            const visibleBookmarks = bookmarks.filter((b) => {
              if (bookmarkFilter !== 'all' && b.category !== bookmarkFilter) return false;
              if (!q) return true;
              return (
                b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q)
              );
            });

            if (visibleBookmarks.length === 0) {
              return (
                <div className="rounded-xl border border-dashed border-[#E5E0D8] px-6 py-10 text-center text-xs text-[#6B655E] dark:border-[#23262F] dark:text-[#9CA3AF]">
                  Закладок по текущему фильтру не найдено. Нажмите «В закладки» рядом с адресной строкой на любой странице.
                </div>
              );
            }

            return (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {visibleBookmarks.map((bm) => {
                  const isEditing = editingBmId === bm.id;
                  const isCurrent = bm.url === activeUrl;
                  return (
                    <div
                      key={bm.id}
                      className={`flex flex-col justify-between rounded-xl border p-4 transition-colors ${
                        isCurrent
                          ? 'border-[#D9381E] bg-[#D9381E]/5'
                          : 'border-[#E5E0D8] bg-[#F3EFE8]/45 dark:border-[#23262F] dark:bg-[#0D0E12]'
                      }`}
                    >
                      <div>
                        <div className="text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                          {bm.category === 'manga' ? 'Манга / глава' : 'Сайт'} ·{' '}
                          {new Date(bm.createdAt).toLocaleDateString('ru-RU')}
                        </div>
                        {isEditing ? (
                          <div className="mt-1.5 flex items-center gap-1.5">
                            <input
                              type="text"
                              value={editingBmTitle}
                              onChange={(e) => setEditingBmTitle(e.target.value)}
                              className="w-full rounded-md border border-[#E5E0D8] bg-[#FAF8F5] px-2.5 py-1 text-xs text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                if (editingBmTitle.trim()) {
                                  handleUpdateBookmark(bm.id, {
                                    title: editingBmTitle.trim(),
                                  });
                                }
                                setEditingBmId(null);
                              }}
                              aria-label="Сохранить название"
                              className="rounded-md bg-[#181615] p-1.5 text-white dark:bg-[#D9381E]"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ) : (
                          <h3 className="mt-1 truncate text-sm font-semibold text-[#181615] dark:text-[#F2EFE9]">
                            {bm.title}
                          </h3>
                        )}
                        <div className="mt-1 truncate font-mono-tabular text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                          {bm.url}
                        </div>
                      </div>

                      <div className="mt-3 flex items-center justify-between border-t border-[#E5E0D8] pt-2.5 dark:border-[#23262F]">
                        <button
                          type="button"
                          onClick={() => {
                            setSubMode('webpage');
                            navigateTo(bm.url);
                          }}
                          className="flex items-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#B82D17]"
                        >
                          <Globe className="h-3.5 w-3.5" />
                          <span>Открыть</span>
                        </button>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingBmId(bm.id);
                              setEditingBmTitle(bm.title);
                            }}
                            aria-label="Переименовать закладку"
                            className="rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] p-1.5 text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#D1D5DB]"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteBookmark(bm.id)}
                            aria-label="Удалить закладку"
                            className="rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] p-1.5 text-[#6B655E] hover:text-[#D9381E] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#9CA3AF]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}

      {/* Modal for precise cropping of extracted image */}
      {cropModalImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-5"
          onClick={() => setCropModalImage(null)}
        >
          <div
            className="max-h-[92vh] max-w-[90vw] overflow-hidden rounded-xl border border-[#23262F] bg-[#15171E]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#23262F] px-4 py-2.5 text-xs text-[#F2EFE9]">
              <span>Выделите нужную область картинки манги мышью</span>
              <button
                type="button"
                onClick={() => setCropModalImage(null)}
                className="rounded p-1 hover:bg-[#23262F]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div
              className="relative inline-block cursor-crosshair select-none bg-black"
              onMouseDown={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                setModalSelection({
                  startX: e.clientX - box.left,
                  startY: e.clientY - box.top,
                  endX: e.clientX - box.left,
                  endY: e.clientY - box.top,
                });
              }}
              onMouseMove={(e) => {
                if (!modalSelection) return;
                const box = e.currentTarget.getBoundingClientRect();
                setModalSelection({
                  ...modalSelection,
                  endX: e.clientX - box.left,
                  endY: e.clientY - box.top,
                });
              }}
              onMouseUp={async () => {
                if (!modalSelection || !modalImgRef.current) return;
                const box = modalImgRef.current.getBoundingClientRect();
                const x = Math.min(modalSelection.startX, modalSelection.endX);
                const y = Math.min(modalSelection.startY, modalSelection.endY);
                const w = Math.abs(modalSelection.endX - modalSelection.startX);
                const h = Math.abs(modalSelection.endY - modalSelection.startY);
                if (w > 20 && h > 20) {
                  await captureFromImageSrc(
                    cropModalImage.src,
                    `${cropModalImage.alt} · фрагмент`,
                    {
                      x: Math.max(0, x / box.width),
                      y: Math.max(0, y / box.height),
                      w: Math.min(1, w / box.width),
                      h: Math.min(1, h / box.height),
                    }
                  );
                  setCropModalImage(null);
                }
                setModalSelection(null);
              }}
            >
              <img
                ref={modalImgRef}
                src={cropModalImage.src}
                alt={cropModalImage.alt}
                draggable={false}
                className="max-h-[80vh] w-auto object-contain"
              />
              {modalSelection && (
                <div
                  className="pointer-events-none absolute border-2 border-[#D9381E] bg-[#D9381E]/15"
                  style={{
                    left: Math.min(modalSelection.startX, modalSelection.endX),
                    top: Math.min(modalSelection.startY, modalSelection.endY),
                    width: Math.abs(modalSelection.endX - modalSelection.startX),
                    height: Math.abs(modalSelection.endY - modalSelection.startY),
                  }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};


class BrowserWorkspaceErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  private handleReload = () => {
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-6 text-[#181615] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]">
          <p className="text-sm font-semibold">Браузерный режим столкнулся с ошибкой.</p>
          <button
            type="button"
            onClick={this.handleReload}
            className="mt-3 rounded-lg bg-[#D9381E] px-4 py-2 text-xs font-semibold text-white"
          >
            Перезагрузить браузерный режим
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export const BrowserWorkspace: React.FC<BrowserWorkspaceProps> = (props) => (
  <BrowserWorkspaceErrorBoundary>
    <BrowserWorkspaceContent {...props} />
  </BrowserWorkspaceErrorBoundary>
);
