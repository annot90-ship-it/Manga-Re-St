import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  FolderHeart,
  Globe,
  SlidersHorizontal,
  Trash2,
  Volume2,
} from 'lucide-react';
import { BrowserWorkspace } from './components/BrowserWorkspace';
import { ReaderWorkspace } from './components/ReaderWorkspace';
import { SavedMediaView } from './components/SavedMediaView';
import { SettingsView } from './components/SettingsView';
import { TopBar } from './components/TopBar';
import { DEMO_SERIES } from './data/demoSeries';
import type {
  AppSettings,
  AppTab,
  BubbleOverlay,
  ComicPage,
  ComicSeries,
  SavedMediaItem,
  SavedMediaKind,
} from './types/manga';
import { loadAppSettings, saveAppSettings } from './utils/appSettings';
import { getLowMemoryMode, setLowMemoryMode } from './utils/piperOffline';
import { warmUpOcrWorker } from './utils/ocrEngine';
import {
  addSavedItem,
  clearAllSavedItems,
  deleteSavedItem,
  listSavedItems,
  renameSavedItem,
} from './utils/savedStore';
import { speakBlocks, stopAllSpeech, warmUpAllVoices } from './utils/ttsEngine';
import type { SpeakerGender } from './utils/voiceAi';
import {
  DEFAULT_VOICE_PROFILES,
  VOICE_ROLE_META,
  loadVoiceProfiles,
  saveVoiceProfiles,
  type VoiceProfilesMap,
  type VoiceRoleProfile,
} from './utils/voiceProfiles';

const PROGRESS_STORAGE_KEY = 'mangareader_progress_v1';
const THEME_STORAGE_KEY = 'mangareader_theme_v1';

const RIGHT_NAV_ITEMS: {
  id: AppTab;
  label: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  {
    id: 'browser',
    label: 'Браузерный режим',
    subtitle: 'Веб-манга, видео и захват',
    icon: Globe,
  },
  {
    id: 'reader',
    label: 'Загруженная манга',
    subtitle: 'Читалка и главы',
    icon: BookOpen,
  },
  {
    id: 'saved',
    label: 'Сохранённые',
    subtitle: 'Снимки, аудио и видео',
    icon: FolderHeart,
  },
  {
    id: 'settings',
    label: 'Настройки',
    subtitle: 'Голоса, OCR и экспорт',
    icon: SlidersHorizontal,
  },
];

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('reader');
  const [seriesList, setSeriesList] = useState<ComicSeries[]>(DEMO_SERIES);
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>(DEMO_SERIES[0].id);
  const [pageIndex, setPageIndex] = useState<number>(0);

  const [isDark, setIsDark] = useState<boolean>(() => {
    try {
      return localStorage.getItem(THEME_STORAGE_KEY) === 'dark';
    } catch {
      return false;
    }
  });

  const [progressMap, setProgressMap] = useState<Record<string, number>>(() => {
    try {
      const raw = localStorage.getItem(PROGRESS_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as Record<string, number>) : {};
    } catch {
      return {};
    }
  });

  const [settings, setSettings] = useState<AppSettings>(() => loadAppSettings());
  const [voiceProfiles, setVoiceProfiles] = useState<VoiceProfilesMap>(() =>
    loadVoiceProfiles()
  );
  const [lowRamMode, setLowRamMode] = useState<boolean>(() => getLowMemoryMode());
  const [activeTestGender, setActiveTestGender] = useState<SpeakerGender | null>(null);

  const [savedItems, setSavedItems] = useState<SavedMediaItem[]>([]);
  const [savedFilter, setSavedFilter] = useState<'all' | SavedMediaKind>('all');
  const [confirmClearSaved, setConfirmClearSaved] = useState(false);

  const [sidebarSlot, setSidebarSlot] = useState<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [warmupStatus, setWarmupStatus] = useState<{
    label: string;
    percent: number;
    ready: boolean;
  }>({
    label: 'Подготовка голосов и OCR...',
    percent: 5,
    ready: false,
  });

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) root.classList.add('dark');
    else root.classList.remove('dark');
    try {
      localStorage.setItem(THEME_STORAGE_KEY, isDark ? 'dark' : 'light');
    } catch {
      // Ignore storage quota errors
    }
  }, [isDark]);

  useEffect(() => {
    void listSavedItems()
      .then((items) => setSavedItems(items))
      .catch(() => {});
  }, []);

  // Preload all active neural voices + OCR worker right at startup
  const voiceSourcesSignature = `${voiceProfiles.female.source}|${voiceProfiles.male.source}|${voiceProfiles.neutral.source}`;
  const voiceProfilesRef = useRef(voiceProfiles);
  voiceProfilesRef.current = voiceProfiles;

  useEffect(() => {
    let cancelled = false;
    const runWarmup = async () => {
      try {
        await Promise.all([
          warmUpOcrWorker(settings.defaultOcrLang).catch(() => {}),
          warmUpAllVoices({
            voiceProfiles: voiceProfilesRef.current,
            onProgress: (label, percent) => {
              if (!cancelled) {
                setWarmupStatus({
                  label,
                  percent,
                  ready: percent >= 100,
                });
              }
            },
          }),
        ]);
        if (!cancelled) {
          setWarmupStatus({
            label: 'Голоса и OCR готовы в памяти',
            percent: 100,
            ready: true,
          });
        }
      } catch {
        if (!cancelled) {
          setWarmupStatus({
            label: 'Голоса подгрузятся при чтении',
            percent: 100,
            ready: true,
          });
        }
      }
    };
    const timer = window.setTimeout(() => void runWarmup(), 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [settings.defaultOcrLang, voiceSourcesSignature]);

  const handleUpdateSettings = (next: AppSettings) => {
    setSettings(next);
    saveAppSettings(next);
  };

  const handleUpdateVoiceProfile = (gender: SpeakerGender, next: VoiceRoleProfile) => {
    setVoiceProfiles((prev) => {
      const updated = { ...prev, [gender]: next };
      saveVoiceProfiles(updated);
      return updated;
    });
  };

  const handleResetVoiceProfile = (gender: SpeakerGender) => {
    handleUpdateVoiceProfile(gender, { ...DEFAULT_VOICE_PROFILES[gender] });
  };

  const handleResetAllVoiceProfiles = () => {
    const fresh: VoiceProfilesMap = {
      female: { ...DEFAULT_VOICE_PROFILES.female },
      male: { ...DEFAULT_VOICE_PROFILES.male },
      neutral: { ...DEFAULT_VOICE_PROFILES.neutral },
    };
    setVoiceProfiles(fresh);
    saveVoiceProfiles(fresh);
  };

  const handleTestRole = (gender: SpeakerGender, customText?: string) => {
    const meta = VOICE_ROLE_META.find((m) => m.gender === gender)!;
    const text = customText || meta.sampleText;
    setActiveTestGender(gender);
    speakBlocks({
      blocks: [{ id: 1, text, gender, emotion: 'calm' }],
      lang: 'rus',
      voiceMode: 'auto',
      rate: settings.speechRate,
      voiceProfiles,
      expressiveMode: settings.expressiveMode,
      onFinish: () => setActiveTestGender(null),
      onError: () => setActiveTestGender(null),
    });
  };

  const handleTestAllThree = () => {
    setActiveTestGender('female');
    speakBlocks({
      blocks: VOICE_ROLE_META.map((m, idx) => ({
        id: idx + 1,
        text: m.sampleText,
        gender: m.gender,
        emotion: m.gender === 'neutral' ? 'narration' : 'calm',
      })),
      lang: 'rus',
      voiceMode: 'auto',
      rate: settings.speechRate,
      voiceProfiles,
      expressiveMode: settings.expressiveMode,
      onBlockStart: (id) => {
        const g = VOICE_ROLE_META[id - 1]?.gender ?? null;
        setActiveTestGender(g);
      },
      onFinish: () => setActiveTestGender(null),
      onError: () => setActiveTestGender(null),
    });
  };

  const updateProgress = (seriesId: string, nextPage: number) => {
    setPageIndex(nextPage);
    setProgressMap((prev) => {
      const updated = { ...prev, [seriesId]: nextPage };
      try {
        localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // Ignore storage quota errors
      }
      return updated;
    });
  };

  const handleUpdatePageBubbles = (
    seriesId: string,
    pageId: string,
    bubbles: BubbleOverlay[]
  ) => {
    setSeriesList((prev) =>
      prev.map((series) =>
        series.id !== seriesId
          ? series
          : {
              ...series,
              pages: series.pages.map((p) =>
                p.id === pageId ? { ...p, bubbles } : p
              ),
            }
      )
    );
  };

  const handleUploadFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const newPages: ComicPage[] = Array.from(files).map((file, idx) => ({
      id: `upload-${Date.now()}-${idx}`,
      title: file.name,
      imageSrc: URL.createObjectURL(file),
      caption: 'Загруженная пользователем страница',
    }));

    const customId = `custom-${Date.now()}`;
    const customSeries: ComicSeries = {
      id: customId,
      title:
        files.length === 1
          ? files[0].name.replace(/\.[^.]+$/, '')
          : `Загруженная глава (${files.length} стр.)`,
      nativeTitle: 'Локальные файлы',
      origin: 'custom',
      originLabel: 'Загружено с устройства',
      direction: settings.defaultDirection,
      defaultLang: settings.defaultOcrLang,
      description: 'Страницы, загруженные с устройства для распознавания и озвучивания.',
      pages: newPages,
    };

    setSeriesList((prev) => [customSeries, ...prev]);
    setSelectedSeriesId(customId);
    updateProgress(customId, 0);
    setActiveTab('reader');
    e.target.value = '';
  };

  const handleDeleteSeries = (seriesId: string) => {
    const target = seriesList.find((s) => s.id === seriesId);
    if (target) {
      for (const p of target.pages) {
        if (p.imageSrc.startsWith('blob:')) {
          URL.revokeObjectURL(p.imageSrc);
        }
      }
    }

    const remaining = seriesList.filter((s) => s.id !== seriesId);
    setSeriesList(remaining);

    setProgressMap((prev) => {
      const next = { ...prev };
      delete next[seriesId];
      try {
        localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });

    if (selectedSeriesId === seriesId) {
      const nextSeries = remaining[0];
      if (nextSeries) {
        setSelectedSeriesId(nextSeries.id);
        setPageIndex(progressMap[nextSeries.id] ?? 0);
      } else {
        setSelectedSeriesId('');
        setPageIndex(0);
      }
    }
  };

  const handleRestoreDemoSeries = () => {
    setSeriesList((prev) => {
      const existingIds = new Set(prev.map((s) => s.id));
      const toAdd = DEMO_SERIES.filter((d) => !existingIds.has(d.id));
      const merged = [...prev, ...toAdd];
      if (!selectedSeriesId && merged[0]) {
        setSelectedSeriesId(merged[0].id);
        setPageIndex(0);
      }
      return merged;
    });
  };

  const handleSaveMediaItem = async (item: SavedMediaItem) => {
    await addSavedItem(item);
    setSavedItems((prev) => [item, ...prev.filter((p) => p.id !== item.id)]);
  };

  const handleDeleteSavedItem = async (id: string) => {
    await deleteSavedItem(id);
    setSavedItems((prev) => prev.filter((item) => item.id !== id));
  };

  const handleRenameSavedItem = async (id: string, nextTitle: string) => {
    await renameSavedItem(id, nextTitle);
    setSavedItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, title: nextTitle } : item))
    );
  };

  const handleAddCapturedPageToLibrary = (params: {
    title: string;
    imageSrc: string;
    sourceUrl?: string;
  }) => {
    const id = `captured-series-${Date.now()}`;
    const series: ComicSeries = {
      id,
      title: params.title,
      nativeTitle: params.sourceUrl || 'Захват из браузера',
      origin: 'custom',
      originLabel: 'Браузерный захват',
      direction: settings.defaultDirection,
      defaultLang: settings.defaultOcrLang,
      description: 'Кадр манги, захваченный через встроенный браузер.',
      pages: [
        {
          id: `page-${Date.now()}`,
          title: params.title,
          imageSrc: params.imageSrc,
          caption: params.sourceUrl || 'Захвачено из браузерного режима',
        },
      ],
    };
    setSeriesList((prev) => [series, ...prev]);
    setSelectedSeriesId(id);
    updateProgress(id, 0);
    setActiveTab('reader');
  };

  const handleOpenSavedImageInReader = (item: SavedMediaItem) => {
    const url = URL.createObjectURL(item.blob);
    handleAddCapturedPageToLibrary({
      title: item.title,
      imageSrc: url,
      sourceUrl: item.sourceUrl,
    });
  };

  const applyVoicePreset = (preset: 'cinema' | 'clear' | 'fast') => {
    if (preset === 'cinema') {
      handleResetAllVoiceProfiles();
    } else if (preset === 'clear') {
      const next: VoiceProfilesMap = {
        female: { ...DEFAULT_VOICE_PROFILES.female, speed: 0.96, roomMixPct: 2, airDb: 2.0 },
        male: { ...DEFAULT_VOICE_PROFILES.male, speed: 0.96, roomMixPct: 2, airDb: 1.5 },
        neutral: { ...DEFAULT_VOICE_PROFILES.neutral, speed: 0.92, roomMixPct: 3 },
      };
      setVoiceProfiles(next);
      saveVoiceProfiles(next);
    } else {
      const next: VoiceProfilesMap = {
        female: { ...DEFAULT_VOICE_PROFILES.female, speed: 1.15, pauseMs: 120 },
        male: { ...DEFAULT_VOICE_PROFILES.male, speed: 1.15, pauseMs: 120 },
        neutral: { ...DEFAULT_VOICE_PROFILES.neutral, speed: 1.08, pauseMs: 160 },
      };
      setVoiceProfiles(next);
      saveVoiceProfiles(next);
    }
  };

  const activeSeries =
    seriesList.find((s) => s.id === selectedSeriesId) || seriesList[0] || null;

  const contextLabel =
    activeTab === 'reader'
      ? activeSeries?.title || 'Библиотека пуста'
      : activeTab === 'browser'
        ? 'Чтение и захват манги с веб-страниц'
        : activeTab === 'saved'
          ? `${savedItems.length} записей`
          : 'Голоса, OCR и экспорт';

  const totalSavedMb = (
    savedItems.reduce((acc, i) => acc + i.sizeBytes, 0) /
    (1024 * 1024)
  ).toFixed(1);

  return (
    <div className="min-h-screen bg-[#FAF8F5] text-[#181615] dark:bg-[#0D0E12] dark:text-[#F2EFE9]">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp"
        multiple
        onChange={handleUploadFiles}
        className="hidden"
      />

      <TopBar
        activeTab={activeTab}
        contextLabel={contextLabel}
        isDark={isDark}
        onToggleDark={() => setIsDark((d) => !d)}
        onSelectTab={setActiveTab}
        onTriggerUpload={() => fileInputRef.current?.click()}
      />

      <div className="mx-auto flex max-w-[1480px] flex-col lg:flex-row">
        {/* Main Viewport (Left/Center) */}
        <main className="min-w-0 flex-1 px-5 py-6 lg:px-7">
          {activeTab === 'browser' && (
            <BrowserWorkspace
              sidebarSlot={sidebarSlot}
              settings={settings}
              voiceProfiles={voiceProfiles}
              onSaveMediaItem={handleSaveMediaItem}
              onAddCapturedPageToLibrary={handleAddCapturedPageToLibrary}
            />
          )}

          {activeTab === 'reader' && (
            <ReaderWorkspace
              sidebarSlot={sidebarSlot}
              seriesList={seriesList}
              selectedSeriesId={selectedSeriesId}
              onSelectSeries={(id) => {
                setSelectedSeriesId(id);
                setPageIndex(progressMap[id] ?? 0);
              }}
              onDeleteSeries={handleDeleteSeries}
              onRestoreDemoSeries={handleRestoreDemoSeries}
              pageIndex={pageIndex}
              onChangePage={(idx) => updateProgress(selectedSeriesId, idx)}
              progressMap={progressMap}
              onUpdatePageBubbles={handleUpdatePageBubbles}
              onTriggerUpload={() => fileInputRef.current?.click()}
              settings={settings}
              voiceProfiles={voiceProfiles}
              onSaveMediaItem={handleSaveMediaItem}
            />
          )}

          {activeTab === 'saved' && (
            <SavedMediaView
              items={savedItems}
              filter={savedFilter}
              onChangeFilter={setSavedFilter}
              onDeleteItem={(id) => void handleDeleteSavedItem(id)}
              onRenameItem={(id, title) => void handleRenameSavedItem(id, title)}
              onOpenImageInReader={handleOpenSavedImageInReader}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              settings={settings}
              onUpdateSettings={handleUpdateSettings}
              voiceProfiles={voiceProfiles}
              activeTestGender={activeTestGender}
              onUpdateVoiceProfile={handleUpdateVoiceProfile}
              onResetVoiceProfile={handleResetVoiceProfile}
              onResetAllVoiceProfiles={handleResetAllVoiceProfiles}
              onTestRole={handleTestRole}
              onTestAllThree={handleTestAllThree}
              onStopSpeech={() => {
                stopAllSpeech();
                setActiveTestGender(null);
              }}
              isDark={isDark}
              onToggleDark={() => setIsDark((d) => !d)}
              lowRamMode={lowRamMode}
              onToggleLowRam={(v) => {
                setLowMemoryMode(v);
                setLowRamMode(v);
              }}
            />
          )}
        </main>

        {/* Neat Docked Right Sidebar */}
        <aside className="w-full shrink-0 border-t border-[#E5E0D8] bg-[#F3EFE8]/45 p-4 lg:w-[350px] lg:border-t-0 lg:border-l dark:border-[#23262F] dark:bg-[#111319]">
          <nav aria-label="Разделы студии" className="space-y-1.5">
            <div className="px-1 pb-1 text-[11px] font-semibold text-[#6B655E] dark:text-[#9CA3AF]">
              Режимы и разделы
            </div>
            {RIGHT_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                    active
                      ? 'border-[#D9381E] bg-[#FAF8F5] text-[#181615] dark:bg-[#15171E] dark:text-[#F2EFE9]'
                      : 'border-transparent bg-transparent text-[#4A453F] hover:bg-[#FAF8F5]/70 hover:text-[#181615] dark:text-[#9CA3AF] dark:hover:bg-[#15171E]/60 dark:hover:text-[#F2EFE9]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? 'text-[#D9381E]' : 'text-[#6B655E] dark:text-[#9CA3AF]'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">{item.label}</div>
                      <div className="truncate text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                        {item.subtitle}
                      </div>
                    </div>
                  </div>

                  {item.id === 'saved' && (
                    <span className="font-mono-tabular text-xs font-semibold text-[#6B655E] dark:text-[#9CA3AF]">
                      {savedItems.length}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Background Voice & OCR Preload Bar (hides cleanly once cached in RAM) */}
          {!warmupStatus.ready && (
            <div className="mt-3 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-2.5 dark:border-[#23262F] dark:bg-[#15171E]">
              <div className="flex items-center justify-between text-[11px] font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                <span className="truncate">{warmupStatus.label}</span>
                <span className="font-mono-tabular font-semibold text-[#D9381E]">
                  {warmupStatus.percent}%
                </span>
              </div>
              <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[#E5E0D8] dark:bg-[#23262F]">
                <div
                  className="h-full bg-[#D9381E] transition-all duration-200"
                  style={{ width: `${warmupStatus.percent}%` }}
                />
              </div>
            </div>
          )}

          {/* Portal Slot for Browser & Reader Contextual Panels */}
          <div ref={setSidebarSlot} className="mt-4 space-y-4" />

          {/* Contextual Sidebar Summary for Saved */}
          {activeTab === 'saved' && (
            <div className="mt-4 space-y-4 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
              <div className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
                Сводка хранилища
              </div>
              <div className="space-y-1.5 text-xs text-[#4A453F] dark:text-[#D1D5DB]">
                <div className="flex justify-between">
                  <span>Картинок манги</span>
                  <span className="font-mono-tabular font-semibold">
                    {savedItems.filter((i) => i.kind === 'image').length}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Аудиозаписей WAV</span>
                  <span className="font-mono-tabular font-semibold">
                    {savedItems.filter((i) => i.kind === 'audio').length}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Видеозаписей WEBM</span>
                  <span className="font-mono-tabular font-semibold">
                    {savedItems.filter((i) => i.kind === 'video').length}
                  </span>
                </div>
                <div className="flex justify-between border-t border-[#E5E0D8] pt-2 dark:border-[#23262F]">
                  <span>Занято локально</span>
                  <span className="font-mono-tabular font-semibold">{totalSavedMb} МБ</span>
                </div>
              </div>

              {savedItems.length > 0 && (
                <div className="border-t border-[#E5E0D8] pt-3 dark:border-[#23262F]">
                  {confirmClearSaved ? (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={async () => {
                          await clearAllSavedItems();
                          setSavedItems([]);
                          setConfirmClearSaved(false);
                        }}
                        className="flex-1 rounded-lg bg-[#D9381E] px-2.5 py-1.5 text-xs font-semibold text-white"
                      >
                        Подтвердить
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClearSaved(false)}
                        className="rounded-lg border border-[#E5E0D8] px-2.5 py-1.5 text-xs font-medium dark:border-[#23262F]"
                      >
                        Отмена
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmClearSaved(true)}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-1.5 text-xs font-medium text-[#6B655E] hover:text-[#D9381E] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#9CA3AF]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Очистить архив</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Contextual Sidebar Quick Presets for Settings */}
          {activeTab === 'settings' && (
            <div className="mt-4 space-y-3 rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 dark:border-[#23262F] dark:bg-[#15171E]">
              <div className="text-xs font-semibold text-[#181615] dark:text-[#F2EFE9]">
                Быстрые профили голоса
              </div>
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => applyVoicePreset('cinema')}
                  className="w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-left text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  Кинематографичный баланс
                </button>
                <button
                  type="button"
                  onClick={() => applyVoicePreset('clear')}
                  className="w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-left text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  Чёткое студийное чтение
                </button>
                <button
                  type="button"
                  onClick={() => applyVoicePreset('fast')}
                  className="w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-left text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  Динамичный темп (1.15x)
                </button>
              </div>
              <button
                type="button"
                onClick={handleTestAllThree}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-2 text-xs font-semibold text-white hover:bg-[#B82D17]"
              >
                <Volume2 className="h-3.5 w-3.5" />
                <span>Проверить все 3 голоса</span>
              </button>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

export default App;
