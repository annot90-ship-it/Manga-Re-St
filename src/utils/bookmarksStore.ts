import type { BrowserBookmark } from '../types/manga';

const BOOKMARKS_STORAGE_KEY = 'mangareader_browser_bookmarks_v1';

export const DEFAULT_BOOKMARKS: BrowserBookmark[] = [
  {
    id: 'bm-demo-manga',
    title: 'Демо-манга (встроенная, офлайн)',
    url: 'demo://manga',
    category: 'manga',
    createdAt: 1734000000000,
  },
  {
    id: 'bm-wiki-manga',
    title: 'Wikipedia: Manga',
    url: 'https://en.wikipedia.org/wiki/Manga',
    category: 'site',
    createdAt: 1734000001000,
  },
  {
    id: 'bm-wikimedia-manga',
    title: 'Wikimedia Commons: Manga',
    url: 'https://commons.wikimedia.org/wiki/Category:Manga',
    category: 'site',
    createdAt: 1734000002000,
  },
];

export function loadBookmarks(): BrowserBookmark[] {
  if (typeof window === 'undefined') return [...DEFAULT_BOOKMARKS];
  try {
    const raw = window.localStorage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_BOOKMARKS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_BOOKMARKS];
    return parsed.filter(
      (b): b is BrowserBookmark =>
        Boolean(b && typeof b.id === 'string' && typeof b.url === 'string' && typeof b.title === 'string')
    );
  } catch {
    return [...DEFAULT_BOOKMARKS];
  }
}

export function saveBookmarks(bookmarks: BrowserBookmark[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(bookmarks));
  } catch {
    // Ignore storage quota errors
  }
}
