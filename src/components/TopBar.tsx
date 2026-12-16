import React from 'react';
import { Moon, Sun, Upload } from 'lucide-react';
import type { AppTab } from '../types/manga';

interface TopBarProps {
  activeTab: AppTab;
  contextLabel: string;
  isDark: boolean;
  onToggleDark: () => void;
  onSelectTab: (tab: AppTab) => void;
  onTriggerUpload: () => void;
}

const TAB_LABELS: Record<AppTab, string> = {
  browser: 'Браузерный режим',
  reader: 'Загруженная манга',
  saved: 'Сохранённые',
  settings: 'Настройки',
};

export const TopBar: React.FC<TopBarProps> = ({
  activeTab,
  contextLabel,
  isDark,
  onToggleDark,
  onSelectTab,
  onTriggerUpload,
}) => {
  return (
    <header className="sticky top-0 z-30 border-b border-[#E5E0D8] bg-[#FAF8F5]/95 backdrop-blur-sm dark:border-[#23262F] dark:bg-[#0D0E12]/95">
      <div className="mx-auto flex max-w-[1480px] items-center justify-between gap-6 px-5 py-3 lg:px-7">
        <button
          type="button"
          onClick={() => onSelectTab('reader')}
          className="font-editorial text-2xl font-semibold tracking-tight text-[#181615] whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#D9381E] dark:text-[#F2EFE9]"
        >
          MangaReader
        </button>

        <div className="hidden min-w-0 items-center gap-2 text-xs text-[#6B655E] sm:flex dark:text-[#9CA3AF]">
          <span className="font-medium text-[#181615] whitespace-nowrap dark:text-[#F2EFE9]">
            {TAB_LABELS[activeTab]}
          </span>
          {contextLabel && (
            <>
              <span aria-hidden="true">/</span>
              <span className="truncate max-w-[360px]">{contextLabel}</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onToggleDark}
            aria-label={isDark ? 'Включить светлую тему' : 'Включить тёмную тему'}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] text-[#181615] transition-colors hover:bg-[#E5E0D8] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9] dark:hover:bg-[#1E212B]"
          >
            {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={onTriggerUpload}
            className="flex items-center gap-2 rounded-lg bg-[#D9381E] px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-[#B82D17] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D9381E]"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Загрузить мангу</span>
          </button>
        </div>
      </div>
    </header>
  );
};
