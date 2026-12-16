import type { EmotionTone, SpeakerGender } from '../utils/voiceAi';

export type AppTab = 'browser' | 'reader' | 'saved' | 'settings';

export type ComicOrigin = 'manhwa' | 'manga' | 'manhua' | 'custom';
export type ReadingDirection = 'vertical' | 'rtl' | 'ltr';
export type OcrLanguage = 'rus' | 'eng' | 'kor' | 'jpn' | 'chi_sim';
export type VoiceMode = 'auto' | 'female' | 'male';
export type PipelineMode = 'fixed' | 'legacy';
export type ContrastMode = 'normal' | 'legacy178' | 'adaptive';

export interface BubbleOverlay {
  id: string;
  /** Normalized coordinates (0..1) relative to rendered page width/height */
  x: number;
  y: number;
  w: number;
  h: number;
  speaker: string;
  gender: 'female' | 'male' | 'neutral';
  style?: 'dialogue' | 'narration' | 'shout';
  textByLang: Partial<Record<OcrLanguage, string>>;
  defaultText: string;
  tailDirection?: 'bottom-left' | 'bottom-right' | 'top-left' | 'none';
}

export interface ComicPage {
  id: string;
  title: string;
  imageSrc: string;
  /** Optional normalized crop region for panel close-ups */
  crop?: { x: number; y: number; w: number; h: number };
  bubbles?: BubbleOverlay[];
  caption: string;
}

export interface ComicSeries {
  id: string;
  title: string;
  nativeTitle: string;
  origin: ComicOrigin;
  originLabel: string;
  direction: ReadingDirection;
  defaultLang: OcrLanguage;
  description: string;
  pages: ComicPage[];
}

export interface OcrLineBox {
  id: string;
  order: number;
  bubbleGroup: number;
  text: string;
  confidence: number;
  bbox: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  };
  inferredGender: SpeakerGender;
}

export interface OcrGroupedBlock {
  id: number;
  text: string;
  gender: SpeakerGender;
  emotion: EmotionTone;
  genderReason: string;
  aiConfidence: number;
  confidence: number;
  bbox?: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  };
}

export interface BrowserBookmark {
  id: string;
  title: string;
  url: string;
  category: 'manga' | 'site';
  createdAt: number;
}

export interface OcrRunResult {
  lines: OcrLineBox[];
  groupedBlocks: OcrGroupedBlock[];
  elapsedMs: number;
  warnings: string[];
  modeUsed: PipelineMode;
}

export interface AiAuditFinding {
  id: string;
  number: string;
  title: string;
  category: 'OCR и языки' | 'Порядок чтения' | 'Piper TTS' | 'Потоки и UI';
  severity: 'Критическая' | 'Высокая' | 'Средняя';
  location: string;
  summary: string;
  impactOnComics: string;
  brokenCode: string;
  fixedCode: string;
}

export type SavedMediaKind = 'image' | 'audio' | 'video';

export interface SavedMediaItem {
  id: string;
  kind: SavedMediaKind;
  title: string;
  sourceUrl?: string;
  createdAt: number;
  sizeBytes: number;
  durationSec?: number;
  blocksCount?: number;
  transcriptText?: string;
  mimeType: string;
  blob: Blob;
  thumbnailDataUrl?: string;
}

export interface AppSettings {
  defaultOcrLang: OcrLanguage;
  defaultDirection: ReadingDirection;
  pipelineMode: PipelineMode;
  contrastMode: ContrastMode;
  voiceMode: VoiceMode;
  speechRate: number;
  expressiveMode: boolean;
  autoSpeakOnCapture: boolean;
  autoSaveCapturedImages: boolean;
  videoQuality: '720p' | '1080p';
  burnSubtitlesInVideo: boolean;
  highlightBubbleInVideo: boolean;
}

export interface ModelReadinessItem {
  id: string;
  label: string;
  group: string;
  ready: boolean;
  sizeMb: number;
}
