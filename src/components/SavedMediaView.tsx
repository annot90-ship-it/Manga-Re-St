import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  Download,
  Film,
  Image as ImageIcon,
  Pencil,
  Search,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import type { SavedMediaItem, SavedMediaKind } from '../types/manga';
import { triggerBlobDownload } from '../utils/mediaExporter';

interface SavedMediaViewProps {
  items: SavedMediaItem[];
  filter: 'all' | SavedMediaKind;
  onChangeFilter: (f: 'all' | SavedMediaKind) => void;
  onDeleteItem: (id: string) => void;
  onRenameItem: (id: string, nextTitle: string) => void;
  onOpenImageInReader: (item: SavedMediaItem) => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const SavedMediaView: React.FC<SavedMediaViewProps> = ({
  items,
  filter,
  onChangeFilter,
  onDeleteItem,
  onRenameItem,
  onOpenImageInReader,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [lightboxUrl, setLightboxUrl] = useState<{ url: string; title: string } | null>(
    null
  );

  // Create and revoke object URLs cleanly
  const objectUrls = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      map.set(item.id, URL.createObjectURL(item.blob));
    }
    return map;
  }, [items]);

  useEffect(() => {
    return () => {
      for (const url of objectUrls.values()) {
        URL.revokeObjectURL(url);
      }
    };
  }, [objectUrls]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (filter !== 'all' && item.kind !== filter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.transcriptText?.toLowerCase().includes(q) ?? false) ||
        (item.sourceUrl?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [items, filter, searchQuery]);

  const getDownloadExtension = (item: SavedMediaItem) => {
    if (item.kind === 'image') {
      const subtype = item.blob.type.split('/')[1]?.toLowerCase();
      if (subtype === 'jpeg') return 'jpg';
      if (subtype && ['png', 'webp', 'avif'].includes(subtype)) return subtype;
      return 'png';
    }
    if (item.kind === 'audio') return 'wav';
    return 'webm';
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E0D8] pb-5 dark:border-[#23262F]">
        <div>
          <p className="text-xs font-medium text-[#6B655E] dark:text-[#9CA3AF]">
            Локальный архив · картинки манги, озвученные аудиодорожки и видеоролики
          </p>
          <h1 className="mt-1 font-editorial text-3xl font-semibold tracking-tight text-[#181615] dark:text-[#F2EFE9]">
            Сохранённые манги и записи
          </h1>
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6B655E]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Поиск по названию или тексту..."
            className="w-full rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] py-2 pl-8 pr-3 text-xs text-[#181615] placeholder:text-[#9CA3AF] focus-visible:outline-2 focus-visible:outline-[#D9381E] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#F2EFE9]"
          />
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            { id: 'all', label: `Все (${items.length})` },
            {
              id: 'image',
              label: `Картинки (${items.filter((i) => i.kind === 'image').length})`,
            },
            {
              id: 'audio',
              label: `Аудио WAV (${items.filter((i) => i.kind === 'audio').length})`,
            },
            {
              id: 'video',
              label: `Видео WEBM (${items.filter((i) => i.kind === 'video').length})`,
            },
          ] as const
        ).map((tab) => {
          const active = filter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeFilter(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                active
                  ? 'bg-[#181615] text-white dark:bg-[#D9381E]'
                  : 'border border-[#E5E0D8] bg-[#FAF8F5] text-[#4A453F] hover:bg-[#EBE6DC] dark:border-[#23262F] dark:bg-[#15171E] dark:text-[#D1D5DB] dark:hover:bg-[#1E212B]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {filteredItems.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#E5E0D8] bg-[#F3EFE8]/40 px-6 py-14 text-center dark:border-[#23262F] dark:bg-[#15171E]/60">
          <p className="text-sm font-medium text-[#181615] dark:text-[#F2EFE9]">
            Здесь пока нет сохранённых записей
          </p>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-[#6B655E] dark:text-[#9CA3AF]">
            Захватите кадр манги в «Браузерном режиме» или запишите аудио (.wav) и видео
            (.webm) прочитанной главы в «Загруженной манге» — всё появится здесь.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {filteredItems.map((item) => {
            const mediaUrl = objectUrls.get(item.id) || '';
            const isEditing = editingId === item.id;
            const kindLabel =
              item.kind === 'image'
                ? 'Снимок манги'
                : item.kind === 'audio'
                  ? 'Аудиозапись WAV'
                  : 'Видео манги WEBM';

            return (
              <article
                key={item.id}
                className="flex flex-col justify-between overflow-hidden rounded-xl border border-[#E5E0D8] bg-[#FAF8F5] dark:border-[#23262F] dark:bg-[#15171E]"
              >
                {/* Media Preview Area */}
                <div className="border-b border-[#E5E0D8] bg-[#121318] dark:border-[#23262F]">
                  {item.kind === 'image' && (
                    <button
                      type="button"
                      onClick={() => setLightboxUrl({ url: mediaUrl, title: item.title })}
                      className="block w-full overflow-hidden focus-visible:outline-2 focus-visible:outline-[#D9381E]"
                    >
                      <img
                        src={mediaUrl}
                        alt={item.title}
                        referrerPolicy="no-referrer"
                        className="h-52 w-full object-contain bg-[#121318]"
                      />
                    </button>
                  )}

                  {item.kind === 'video' && (
                    <video
                      src={mediaUrl}
                      poster={item.thumbnailDataUrl}
                      controls
                      preload="metadata"
                      className="h-52 w-full bg-black object-contain"
                    />
                  )}

                  {item.kind === 'audio' && (
                    <div className="flex h-36 flex-col justify-between bg-[#F3EFE8] p-4 dark:bg-[#0D0E12]">
                      <div className="flex items-center gap-2 text-xs font-medium text-[#4A453F] dark:text-[#D1D5DB]">
                        <Volume2 className="h-4 w-4 text-[#D9381E]" />
                        <span>Студийная озвучка · {item.blocksCount ?? 0} реплик</span>
                      </div>
                      <audio src={mediaUrl} controls className="w-full" />
                    </div>
                  )}
                </div>

                {/* Details & Actions */}
                <div className="flex flex-1 flex-col justify-between p-4">
                  <div>
                    <div className="flex items-center gap-2 text-[11px] text-[#6B655E] dark:text-[#9CA3AF]">
                      {item.kind === 'image' ? (
                        <ImageIcon className="h-3.5 w-3.5 text-[#D9381E]" />
                      ) : item.kind === 'video' ? (
                        <Film className="h-3.5 w-3.5 text-[#D9381E]" />
                      ) : (
                        <Volume2 className="h-3.5 w-3.5 text-[#D9381E]" />
                      )}
                      <span>{kindLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{formatSize(item.sizeBytes)}</span>
                      {item.durationSec !== undefined && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">{item.durationSec} с</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{formatDate(item.createdAt)}</span>
                    </div>

                    {isEditing ? (
                      <div className="mt-2 flex items-center gap-1.5">
                        <input
                          type="text"
                          value={editingValue}
                          onChange={(e) => setEditingValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && editingValue.trim()) {
                              onRenameItem(item.id, editingValue.trim());
                              setEditingId(null);
                            } else if (e.key === 'Escape') {
                              setEditingId(null);
                            }
                          }}
                          autoFocus
                          className="flex-1 rounded-md border border-[#D9381E] bg-[#F3EFE8] px-2.5 py-1 text-xs font-medium text-[#181615] dark:bg-[#0D0E12] dark:text-[#F2EFE9]"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (editingValue.trim()) {
                              onRenameItem(item.id, editingValue.trim());
                            }
                            setEditingId(null);
                          }}
                          className="rounded-md bg-[#D9381E] p-1.5 text-white"
                          aria-label="Сохранить название"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="mt-1.5 flex items-center justify-between gap-2">
                        <h2 className="truncate text-sm font-semibold text-[#181615] dark:text-[#F2EFE9]">
                          {item.title}
                        </h2>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(item.id);
                            setEditingValue(item.title);
                          }}
                          title="Переименовать"
                          className="rounded p-1 text-[#6B655E] hover:bg-[#EBE6DC] hover:text-[#181615] dark:text-[#9CA3AF] dark:hover:bg-[#1E212B]"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      </div>
                    )}

                    {item.transcriptText && (
                      <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-[#4A453F] dark:text-[#D1D5DB]">
                        {item.transcriptText}
                      </p>
                    )}
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E0D8] pt-3 dark:border-[#23262F]">
                    <div className="flex flex-wrap items-center gap-2">
                      {item.kind === 'image' && (
                        <button
                          type="button"
                          onClick={() => onOpenImageInReader(item)}
                          className="flex items-center gap-1.5 rounded-lg bg-[#D9381E] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#B82D17]"
                        >
                          <BookOpen className="h-3.5 w-3.5" />
                          <span>Открыть в читалке</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          triggerBlobDownload(
                            item.blob,
                            `${item.title.replace(/[^\p{L}\p{N}_-]+/gu, '_')}.${getDownloadExtension(item)}`
                          )
                        }
                        className="flex items-center gap-1.5 rounded-lg border border-[#E5E0D8] bg-[#F3EFE8] px-3 py-1.5 text-xs font-medium text-[#181615] transition-colors hover:bg-[#E5E0D8] dark:border-[#23262F] dark:bg-[#0D0E12] dark:text-[#F2EFE9] dark:hover:bg-[#1E212B]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>Скачать</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => onDeleteItem(item.id)}
                      aria-label={`Удалить ${item.title}`}
                      className="rounded-lg p-1.5 text-[#6B655E] transition-colors hover:bg-[#D9381E]/10 hover:text-[#D9381E] dark:text-[#9CA3AF]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Lightbox for Full-Size Image Preview */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
          onClick={() => setLightboxUrl(null)}
        >
          <div
            className="relative max-h-[90vh] max-w-[90vw] overflow-hidden rounded-xl border border-[#23262F] bg-[#0D0E12]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#23262F] px-4 py-2.5 text-xs text-[#F2EFE9]">
              <span className="truncate font-medium">{lightboxUrl.title}</span>
              <button
                type="button"
                onClick={() => setLightboxUrl(null)}
                className="rounded p-1 hover:bg-[#1E212B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <img
              src={lightboxUrl.url}
              alt={lightboxUrl.title}
              className="max-h-[82vh] w-auto object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
};
