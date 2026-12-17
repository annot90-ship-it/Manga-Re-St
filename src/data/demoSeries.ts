import type { ComicSeries } from '../types/manga';

export const DEMO_SERIES: ComicSeries[] = [
  {
    id: 'user-manga-1',
    title: 'Загруженная манхва',
    nativeTitle: '1.jpg',
    origin: 'manhwa',
    originLabel: 'Манхва',
    direction: 'vertical',
    defaultLang: 'rus',
    description:
      'Исходная длинная страница из файла 1.jpg. Распознавание и озвучка выполняются по фактическому изображению; демонстрационные реплики не подставляются.',
    pages: [
      {
        id: 'user-manga-page-1',
        title: 'Страница 1',
        imageSrc: new URL('../../1.jpg', import.meta.url).href,
        caption: 'Исходное изображение 1.jpg',
      },
    ],
  },
];
