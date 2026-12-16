import type { AiAuditFinding } from '../types/manga';

export const AI_AUDIT_FINDINGS: AiAuditFinding[] = [
  {
    id: 'bug-monolingual-ocr',
    number: '01',
    title: 'Жёсткая привязка OCR только к русскому языку (ru-RU)',
    category: 'OCR и языки',
    severity: 'Критическая',
    location: 'src/main.cpp · строки 726–730',
    summary:
      'Инициализация Windows.Media.Ocr захардкожена на один языковой пакет L"ru-RU". Если в системе нет русского OCR-пакета, g_ocr молча остаётся nullptr, а оригинальные страницы на корейском (한글), японском (日本語) и китайском (中文) вообще не распознаются.',
    impactOnComics:
      'Невозможно читать непереведённые главы манхвы, маньхуа и манги или звукоподражания (SFX) на языке оригинала.',
    brokenCode: `Language russianLanguage(L"ru-RU");
if(OcrEngine::IsLanguageSupported(russianLanguage))
    g_ocr = OcrEngine::TryCreateFromLanguage(russianLanguage);
else
    g_ocr = nullptr;`,
    fixedCode: `// Динамический выбор языка + fallback на доступные профили
const std::vector<std::wstring> preferred = { selectedLang, L"ko", L"ja", L"zh-Hans", L"ru-RU", L"en-US" };
for (const auto& tag : preferred) {
    Language lang(tag);
    if (OcrEngine::IsLanguageSupported(lang)) {
        g_ocr = OcrEngine::TryCreateFromLanguage(lang);
        break;
    }
}`,
  },
  {
    id: 'bug-reading-order',
    number: '02',
    title: 'Сломанный порядок чтения для японской манги и соседних облачков',
    category: 'Порядок чтения',
    severity: 'Критическая',
    location: 'src/main.cpp · строки 363–384',
    summary:
      'Строки сортируются строго по пиксельной координате a.top < b.top, затем a.left < b.left без допуска по Y-полосе и без учёта направления чтения (RTL vs LTR vs Webtoon). При разнице по вертикали в 1–2 px строки из левого и правого облачков перемешиваются через одну.',
    impactOnComics:
      'В японской манге диалоги зачитываются в обратном порядке (справа налево игнорируется), а два облачка на одной высоте сливаются в бессмысленную фразу.',
    brokenCode: `std::sort(ordered.begin(), ordered.end(), [](const auto& a, const auto& b) {
    if (a.top != b.top) return a.top < b.top;
    return a.left < b.left;
});`,
    fixedCode: `// 1. Кластеризация строк в облачка по X/Y дистанции
// 2. Сортировка облачков с учётом режима чтения:
//    Manga (RTL): сверху вниз, затем справа налево (right > other.right)
//    Manhwa/Manhua: сверху вниз по строкам с допуском yBand = lineH * 0.55`,
  },
  {
    id: 'bug-twopass-threshold',
    number: '03',
    title: 'Деструктивный порог gray < 178 и дублирование фраз в RecognizeTwoPass',
    category: 'OCR и языки',
    severity: 'Высокая',
    location: 'src/main.cpp · строки 387–426',
    summary:
      'Второй проход переводит всю страницу в чёрно-белую маску жёстким порогом 178 и сливает результаты через точный поиск подстроки NormalizePhrase(merged).find(key). Плюс RecogniseAsync(...).get() вызывается синхронно в UI-потоке.',
    impactOnComics:
      'На тёмных сценах манхвы текст пропадает целиком, а если второй проход ошибся хотя бы в одной букве — реплика не совпадает по find() и озвучивается дважды.',
    brokenCode: `uint8_t v = gray < 178 ? 0 : 255;
...
if (!key.empty() && NormalizePhrase(merged).find(key) == std::wstring::npos) {
    merged += block; // малейшая опечатка -> дубль озвучки
}`,
    fixedCode: `// Адаптивная бинаризация (локальное среднее / Otsu) + дедупликация по сходству > 0.78
// Выполнение OCR в фоновом потоке, чтобы не замораживать интерфейс и скролл.`,
  },
  {
    id: 'bug-text-cleaning',
    number: '04',
    title: 'Потеря многоточий, восклицаний и однобуквенных CJK/русских слов',
    category: 'OCR и языки',
    severity: 'Средняя',
    location: 'src/main.cpp · строки 251–285, 345–346',
    summary:
      'В OcrBitmap используется iswalpha(c) без вызова setlocale (в C-локали кириллица и иероглифы могут считаться не-буквами) и отбрасываются строки с letters < 2. А PrepareSpeechText удаляет повторяющиеся точки ("..." превращается в ".").',
    impactOnComics:
      'Теряются драматические паузы ("..."), одиночные иероглифы ("好", "何") и короткие реплики вроде "А?", "Э!", "Да".',
    brokenCode: `if ((block[i] == L'.' && block[i+1] == L'.') ||
    (block[i] == L'!' && block[i+1] == L'!')) {
    block.erase(i, 1); continue;
}`,
    fixedCode: `// Сохраняем многоточие '...' как интонационную паузу для TTS,
// используем Unicode-классификацию символов (GetStringTypeW) вместо C-локали iswalpha.`,
  },
  {
    id: 'bug-gender-heuristic',
    number: '05',
    title: 'Наивный детектор пола говорящего по 11 глаголам прошедшего времени',
    category: 'Piper TTS',
    severity: 'Высокая',
    location: 'src/main.cpp · строки 133–148',
    summary:
      'Автоопределение голоса (irina vs ruslan) ищет слова "сказала", "подумала", "улыбнулась" и т.д. Но в комиксах почти вся речь в облачках — это прямая речь от 1-го и 2-го лица без авторских слов.',
    impactOnComics:
      'Почти 90% женских реплик в манхве ("Ты опоздал!", "Не подходи!") ошибочно озвучиваются мужским голосом по умолчанию.',
    brokenCode: `const std::vector<std::wstring> forms = {
    L"сказала", L"подумала", L"сделала", L"ответила" // нет в облачках комикса!
};`,
    fixedCode: `// Учёт окончаний 1-го лица ("думала", "хотела", "знала", "устала", "сама"),
// явной привязки спикера к облачку и ручного быстрого переключения по бабблу.`,
  },
  {
    id: 'bug-piper-worker',
    number: '06',
    title: 'Ошибка импорта piper_tts, скрытый stderr и перезагрузка ONNX на каждой реплике',
    category: 'Piper TTS',
    severity: 'Критическая',
    location: 'resources/tts/piper_worker.py · строки 8, 28–33, 39–40',
    summary:
      'Скрипт импортирует from piper_tts (хотя стандартный пакет экспортирует piper.voice / piper), глушит все ошибки в пустой буфер b"", а при переключении F ↔ M выгружает модель, вызывает gc.collect() и заново читает 60+ МБ ONNX с диска.',
    impactOnComics:
      'Диалог между мужским и женским персонажем вызывает многосекундные фризы на каждой реплике, а любые ошибки Python не видны из-за stderr -> NUL.',
    brokenCode: `from piper_tts import PiperVoice, SynthesisConfig
...
if voice_name != name:
    voice = None
    gc.collect()
    voice = PiperVoice.load(model, ...)`,
    fixedCode: `from piper.voice import PiperVoice
VOICES_CACHE = {} # Кэшируем обе модели (irina + ruslan) в памяти сразу
def get_voice(name):
    if name not in VOICES_CACHE:
        VOICES_CACHE[name] = PiperVoice.load(...)
    return VOICES_CACHE[name]`,
  },
  {
    id: 'bug-threading-paint',
    number: '07',
    title: 'Гонка при паузе, принудительный таймер 2.5с и перекрытие страниц сайдбаром',
    category: 'Потоки и UI',
    severity: 'Высокая',
    location: 'src/main.cpp · строки 231–249, 680–715',
    summary:
      'Нажатие «Пауза» вызывает PlaySoundW(SND_PURGE), пока AudioWorker уже синтезирует фразу и сразу запускает SND_SYNC. WM_TIMER шлёт OCR каждые 2.5 сек без скролла. А WM_PAINT рисует локальные страницы от x=0, y=82 при SIDEBAR_W=224 и TOP_H=118.',
    impactOnComics:
      'Озвучка не останавливается мгновенно на паузе, а локальные страницы манхвы частично обрезаются левой панелью и верхней шапкой.',
    brokenCode: `// WM_PAINT (локальные страницы)
gr.DrawImage(&bmp, (r.right - dw)/2, 82 + (r.bottom - 82 - dh)/2, dw, dh);
// Игнорирует SIDEBAR_W (224) и TOP_H (118) + FOOTER_H (62)!`,
    fixedCode: `// Чёткий прямоугольник вьюпорта без перекрытий + отмена аудио-буфера по токену поколения
// и триггер OCR только по событию прокрутки или явному клику.`,
  },
];
