import type { AppSettings } from '../types/manga';

const SETTINGS_STORAGE_KEY = 'mangareader_app_settings_v1';

export const DEFAULT_APP_SETTINGS: AppSettings = {
  defaultOcrLang: 'rus',
  defaultDirection: 'vertical',
  pipelineMode: 'fixed',
  contrastMode: 'normal',
  voiceMode: 'auto',
  speechRate: 1.0,
  expressiveMode: true,
  autoSpeakOnCapture: false,
  autoSaveCapturedImages: true,
  videoQuality: '720p',
  burnSubtitlesInVideo: true,
  highlightBubbleInVideo: true,
};

export function loadAppSettings(): AppSettings {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_APP_SETTINGS };
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APP_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_APP_SETTINGS,
      ...parsed,
      speechRate:
        typeof parsed.speechRate === 'number' && Number.isFinite(parsed.speechRate)
          ? Math.max(0.75, Math.min(1.4, parsed.speechRate))
          : DEFAULT_APP_SETTINGS.speechRate,
    };
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export function saveAppSettings(settings: AppSettings): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}
