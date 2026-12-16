import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  HardDrive,
  Moon,
  RefreshCw,
  Sun,
  Trash2,
} from 'lucide-react';
import type {
  AppSettings,
  ContrastMode,
  ModelReadinessItem,
  OcrLanguage,
  PipelineMode,
  ReadingDirection,
  VoiceMode,
} from '../types/manga';
import { clearPiperOpfsCache, setLowMemoryMode } from '../utils/piperOffline';
import { clearSileroOpfsCache } from '../utils/sileroOffline';
import type { SpeakerGender } from '../utils/voiceAi';
import type { VoiceProfilesMap, VoiceRoleProfile } from '../utils/voiceProfiles';
import { VoiceTuningPanels } from './VoiceTuningPanels';

interface SettingsViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  voiceProfiles: VoiceProfilesMap;
  activeTestGender: SpeakerGender | null;
  onUpdateVoiceProfile: (gender: SpeakerGender, next: VoiceRoleProfile) => void;
  onResetVoiceProfile: (gender: SpeakerGender) => void;
  onResetAllVoiceProfiles: () => void;
  onTestRole: (gender: SpeakerGender, customText?: string) => void;
  onTestAllThree: () => void;
  onStopSpeech: () => void;
  isDark: boolean;
  onToggleDark: () => void;
  lowRamMode: boolean;
  onToggleLowRam: (enabled: boolean) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  onUpdateSettings,
  voiceProfiles,
  activeTestGender,
  onUpdateVoiceProfile,
  onResetVoiceProfile,
  onResetAllVoiceProfiles,
  onTestRole,
  onTestAllThree,
  onStopSpeech,
  isDark,
  onToggleDark,
  lowRamMode,
  onToggleLowRam,
}) => {
  const [models, setModels] = useState<ModelReadinessItem[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);

  const fetchModelStatus = async () => {
    setLoadingModels(true);
    try {
      const res = await fetch('/api/models/status');
      if (res.ok) {
        const data = (await res.json()) as { items?: ModelReadinessItem[] };
        setModels(data.items ?? []);
      }
    } catch {
      // ignore fetch error
    } finally {
      setLoadingModels(false);
    }
  };

  useEffect(() => {
    void fetchModelStatus();
  }, []);

  const update = <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => {
    onUpdateSettings({ ...settings, [key]: val });
  };

  const handleClearOpfs = async () => {
    await Promise.all([clearPiperOpfsCache(), clearSileroOpfsCache()]);
    setCacheMessage('Локальный браузерный кэш OPFS очищен — модели подгрузятся повторно из встроенного хранилища при следующем озвучивании.');
  };

  const readyCount = models.filter((m) => m.ready).length;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E0D8] pb-5 dark:border-[#23262F]">
        <div>
          <p className="text-xs font-medium text-[#6B655E] dark:text-[#9CA3AF]">
            Конфигурация озвучки, OCR-распознавания, видеозаписи и встроенных офлайн-моделей
          </p>
          <h1 className="mt-1 font-editorial text-3xl font-semibold tracking-tight text-[#181615] dark:text-[#F2EFE9]">
            Настройки студии
          </h1>
        </div>

        <button
          type="button"
          onClick={onToggleDark}
          className="flex items-center gap-2 rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] px-3.5 py-2 text-xs font-medium text-[#181615] transition-colors hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9] dark:hover:bg-[#1E212B]"
        >
          {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          <span>{isDark ? 'Светлая тема' : 'Тёмная тема'}</span>
        </button>
      </div>

      {/* Section 1: Independent Voice Tuning */}
      <VoiceTuningPanels
        profiles={voiceProfiles}
        activeTestGender={activeTestGender}
        onUpdateProfile={onUpdateVoiceProfile}
        onResetProfile={onResetVoiceProfile}
        onResetAll={onResetAllVoiceProfiles}
        onTestRole={onTestRole}
        onTestAllThree={onTestAllThree}
        onStopSpeech={onStopSpeech}
      />

      {/* Section 2 & 3: OCR, Reading & Recording Settings */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-5 dark:border-[#23262F] dark:bg-[#15171E]">
          <h2 className="font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
            Распознавание (OCR) и чтение
          </h2>
          <p className="mt-1 text-xs text-[#6B655E] dark:text-[#9CA3AF]">
            Параметры по умолчанию для читалки и захваченных страниц из браузера.
          </p>

          <div className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                  Язык OCR по умолчанию
                </label>
                <select
                  value={settings.defaultOcrLang}
                  onChange={(e) =>
                    update('defaultOcrLang', e.target.value as OcrLanguage)
                  }
                  className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  <option value="rus">Русский (rus)</option>
                  <option value="eng">English (eng)</option>
                  <option value="kor">Корейский (한국어)</option>
                  <option value="jpn">Японский (日本語)</option>
                  <option value="chi_sim">Китайский (中文)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                  Направление чтения
                </label>
                <select
                  value={settings.defaultDirection}
                  onChange={(e) =>
                    update('defaultDirection', e.target.value as ReadingDirection)
                  }
                  className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  <option value="vertical">Манхва · Сверху вниз</option>
                  <option value="rtl">Манга · Справа налево</option>
                  <option value="ltr">Маньхуа · Слева направо</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                  Режим диктора
                </label>
                <select
                  value={settings.voiceMode}
                  onChange={(e) => update('voiceMode', e.target.value as VoiceMode)}
                  className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  <option value="auto">Авто (Ж / М / Рассказчик)</option>
                  <option value="female">Только женский голос</option>
                  <option value="male">Только мужской голос</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                  Предобработка контраста
                </label>
                <select
                  value={settings.contrastMode}
                  onChange={(e) => update('contrastMode', e.target.value as ContrastMode)}
                  className="mt-1 w-full rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-2 text-xs font-medium text-[#181615] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                >
                  <option value="normal">Оригинал страницы</option>
                  <option value="adaptive">Адаптивное усиление текста</option>
                  <option value="legacy178">Жёсткий порог 178</option>
                </select>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-xs text-[#4A453F] dark:text-[#D1D5DB]">
                <span>Общий темп речи</span>
                <span className="font-mono-tabular font-semibold">
                  {settings.speechRate.toFixed(2)}x
                </span>
              </div>
              <input
                type="range"
                min="0.75"
                max="1.4"
                step="0.05"
                value={settings.speechRate}
                onChange={(e) => update('speechRate', parseFloat(e.target.value))}
                className="mt-1.5 w-full accent-[#D9381E]"
              />
            </div>

            <div className="space-y-2.5 border-t border-[#E5E0D8] pt-3 dark:border-[#23262F]">
              <label className="flex items-center justify-between gap-3 text-xs text-[#181615] dark:text-[#F2EFE9]">
                <span>Эмоциональная окраска интонации (крик, вопрос, шёпот)</span>
                <input
                  type="checkbox"
                  checked={settings.expressiveMode}
                  onChange={(e) => update('expressiveMode', e.target.checked)}
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </label>

              <label className="flex items-center justify-between gap-3 text-xs text-[#181615] dark:text-[#F2EFE9]">
                <span>ИИ-группировка облачков (вместо устаревшего C++ алгоритма)</span>
                <input
                  type="checkbox"
                  checked={settings.pipelineMode === 'fixed'}
                  onChange={(e) =>
                    update('pipelineMode', (e.target.checked ? 'fixed' : 'legacy') as PipelineMode)
                  }
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </label>

              <label className="flex items-center justify-between gap-3 text-xs text-[#181615] dark:text-[#F2EFE9]">
                <span>Автоматически озвучивать после захвата картинки в браузере</span>
                <input
                  type="checkbox"
                  checked={settings.autoSpeakOnCapture}
                  onChange={(e) => update('autoSpeakOnCapture', e.target.checked)}
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </label>
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-5 dark:border-[#23262F] dark:bg-[#15171E]">
          <h2 className="font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
            Запись аудио и видео
          </h2>
          <p className="mt-1 text-xs text-[#6B655E] dark:text-[#9CA3AF]">
            Настройки экспорта озвученных глав в WAV-аудио и синхронное WEBM-видео.
          </p>

          <div className="mt-4 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                Разрешение видеозаписи
              </label>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                {(['720p', '1080p'] as const).map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => update('videoQuality', q)}
                    className={`rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
                      settings.videoQuality === q
                        ? 'border-[#D9381E] bg-[#D9381E]/10 text-[#D9381E]'
                        : 'border-[#E5E0D8] bg-[#F3EFE8] text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]'
                    }`}
                  >
                    {q === '720p' ? 'HD 1280×720 (быстрее)' : 'Full HD 1920×1080'}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2.5 border-t border-[#E5E0D8] pt-3 dark:border-[#23262F]">
              <label className="flex items-center justify-between gap-3 text-xs text-[#181615] dark:text-[#F2EFE9]">
                <span>Налагать субтитры с ролью диктора в видеофайле</span>
                <input
                  type="checkbox"
                  checked={settings.burnSubtitlesInVideo}
                  onChange={(e) => update('burnSubtitlesInVideo', e.target.checked)}
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </label>

              <label className="flex items-center justify-between gap-3 text-xs text-[#181615] dark:text-[#F2EFE9]">
                <span>Подсвечивать активное облачко речи на странице в видео</span>
                <input
                  type="checkbox"
                  checked={settings.highlightBubbleInVideo}
                  onChange={(e) => update('highlightBubbleInVideo', e.target.checked)}
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </label>

              <label className="flex items-center justify-between gap-3 text-xs text-[#181615] dark:text-[#F2EFE9]">
                <span>Автосохранять захваченные картинки манги в «Сохранённые»</span>
                <input
                  type="checkbox"
                  checked={settings.autoSaveCapturedImages}
                  onChange={(e) => update('autoSaveCapturedImages', e.target.checked)}
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </label>
            </div>

            <div className="border-t border-[#E5E0D8] pt-4 dark:border-[#23262F]">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs font-medium text-[#181615] dark:text-[#F2EFE9]">
                  <Cpu className="h-4 w-4 text-[#D9381E]" />
                  <span>Экономия оперативной памяти (Low-RAM WASM)</span>
                </div>
                <input
                  type="checkbox"
                  checked={lowRamMode}
                  onChange={(e) => {
                    setLowMemoryMode(e.target.checked);
                    onToggleLowRam(e.target.checked);
                  }}
                  className="h-4 w-4 accent-[#D9381E]"
                />
              </div>
              <p className="mt-1 text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                Держит в памяти только одну ONNX-сессию Piper за раз (рекомендуется при 4–8 ГБ ОЗУ).
              </p>
            </div>
          </div>
        </section>
      </div>

      {/* Section 4: Pre-bundled Offline Models */}
      <section className="rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] p-5 dark:border-[#23262F] dark:bg-[#15171E]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E0D8] pb-4 dark:border-[#23262F]">
          <div className="flex items-center gap-2.5">
            <HardDrive className="h-5 w-5 text-[#D9381E]" />
            <div>
              <h2 className="font-editorial text-2xl font-semibold text-[#181615] dark:text-[#F2EFE9]">
                Встроенные офлайн-модели (готовы внутри программы)
              </h2>
              <p className="text-xs text-[#6B655E] dark:text-[#9CA3AF]">
                Голосовые веса Silero/Piper и словари OCR упакованы в сборку и работают без интернета.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={fetchModelStatus}
              className="flex items-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-1.5 text-xs font-medium text-[#181615] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingModels ? 'animate-spin' : ''}`} />
              <span>Проверить ({readyCount}/{models.length})</span>
            </button>
            <button
              type="button"
              onClick={handleClearOpfs}
              className="flex items-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-1.5 text-xs font-medium text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#D1D5DB]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Сбросить кэш OPFS</span>
            </button>
          </div>
        </div>

        {cacheMessage && (
          <div className="mt-3 rounded-lg border border-[#16A34A]/30 bg-[#16A34A]/10 px-3 py-2 text-xs text-[#15803D] dark:text-[#4ADE80]">
            {cacheMessage}
          </div>
        )}

        <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {models.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8]/50 px-3 py-2.5 dark:border-[#23262F] dark:bg-[#0D0E12]"
            >
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-[#181615] dark:text-[#F2EFE9]">
                  {item.label}
                </div>
                <div className="mt-0.5 text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                  {item.group} · <span className="font-mono-tabular">{item.sizeMb} МБ</span>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0 text-xs font-semibold">
                {item.ready ? (
                  <span className="flex items-center gap-1 text-[#16A34A]">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Готова</span>
                  </span>
                ) : (
                  <span className="text-[#D97706]">Ожидает</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
