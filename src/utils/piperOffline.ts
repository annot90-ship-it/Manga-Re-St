import type { OcrLanguage } from '../types/manga';
import type { EmotionTone, SpeakerGender } from './voiceAi';

export type PiperVoiceId =
  | 'ru_RU-dmitri-medium'
  | 'ru_RU-ruslan-medium'
  | 'ru_RU-irina-medium'
  | 'en_US-lessac-low'
  | 'en_US-ryan-low'
  | 'zh_CN-huayan-x_low';

export interface PiperVoiceMeta {
  id: PiperVoiceId;
  label: string;
  roleLabel: string;
  sizeMb: number;
}

export const RUSSIAN_PIPER_VOICES: Partial<Record<SpeakerGender, PiperVoiceMeta>> = {
  female: {
    id: 'ru_RU-irina-medium',
    label: 'Ирина (VITS ONNX)',
    roleLabel: 'Женский · мягкий дикторский тембр',
    sizeMb: 61,
  },
  male: {
    id: 'ru_RU-dmitri-medium',
    label: 'Дмитрий (VITS ONNX)',
    roleLabel: 'Мужской средних лет · живой баритон',
    sizeMb: 61,
  },
  neutral: {
    id: 'ru_RU-ruslan-medium',
    label: 'Руслан (VITS ONNX)',
    roleLabel: 'Старец-рассказчик · глубокий мудрый тембр',
    sizeMb: 61,
  },
};

interface PiperModelConfig {
  audio: { sample_rate: number };
  espeak: { voice: string };
  inference: {
    noise_scale: number;
    length_scale: number;
    noise_w: number;
  };
  speaker_id_map?: Record<string, number>;
}

interface OrtTensor {
  data: Float32Array;
}

interface OrtSession {
  run(feeds: Record<string, unknown>): Promise<{ output: OrtTensor }>;
  release?: () => Promise<void>;
}

interface OrtModule {
  env: {
    allowLocalModels?: boolean;
    wasm: {
      wasmPaths: string;
      numThreads: number;
      simd: boolean;
    };
  };
  Tensor: new (
    type: 'int64' | 'float32',
    data: BigInt64Array | Float32Array | number[],
    dims?: number[]
  ) => unknown;
  InferenceSession: {
    create(
      buffer: ArrayBuffer,
      options?: {
        executionProviders?: string[];
        graphOptimizationLevel?: string;
      }
    ): Promise<OrtSession>;
  };
}

interface PhonemizerModule {
  callMain(args: string[]): void;
}

interface PhonemizerFactory {
  createPiperPhonemize(args: {
    print: (line: string) => void;
    printErr: (line: string) => void;
    locateFile: (file: string) => string;
    instantiateWasm?: (
      imports: WebAssembly.Imports,
      successCallback: (instance: WebAssembly.Instance) => void
    ) => Record<string, unknown>;
    getPreloadedPackage?: (name: string, size: number) => ArrayBuffer | null;
  }): Promise<PhonemizerModule>;
}

export interface PiperProgressInfo {
  voiceId: PiperVoiceId;
  percent: number;
  loadedMb: number;
  totalMb: number;
}

let ortInstance: OrtModule | null = null;
let phonemizerFactory: PhonemizerFactory | null = null;
let phonemizerAssetsPromise: Promise<{
  wasmModule: WebAssembly.Module;
  dataBuffer: ArrayBuffer;
}> | null = null;

// Low-RAM session LRU cache: keep max 1 or 4 sessions in WASM memory
const sessionCache = new Map<PiperVoiceId, OrtSession>();
const configCache = new Map<PiperVoiceId, PiperModelConfig>();
const inFlightSyntheses = new Map<string, Promise<ArrayBuffer>>();
const wavMemoryCache = new Map<string, ArrayBuffer>();

let lowMemoryMode = false;

export function setLowMemoryMode(enabled: boolean): void {
  lowMemoryMode = enabled;
  const maxSessions = enabled ? 1 : 4;
  while (sessionCache.size > maxSessions) {
    const oldestKey = sessionCache.keys().next().value;
    if (!oldestKey) break;
    const oldSession = sessionCache.get(oldestKey);
    sessionCache.delete(oldestKey);
    void oldSession?.release?.().catch(() => {});
  }
}

export function getLowMemoryMode(): boolean {
  return lowMemoryMode;
}

export function resolvePiperVoiceForText(
  text: string,
  gender: SpeakerGender,
  lang: OcrLanguage
): PiperVoiceId | null {
  // Always use Russian Piper neural models when text contains Cyrillic
  if (/[а-яёА-ЯЁ]/.test(text) || lang === 'rus') {
    return RUSSIAN_PIPER_VOICES[gender]?.id ?? null;
  }

  if (lang === 'eng' || !/[\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/.test(text)) {
    return gender === 'female' ? 'en_US-lessac-low' : 'en_US-ryan-low';
  }

  if (lang === 'chi_sim') {
    return 'zh_CN-huayan-x_low';
  }

  // Korean / Japanese without Cyrillic -> fall back
  return null;
}

async function getOrt(): Promise<OrtModule> {
  if (ortInstance) return ortInstance;
  const ortEntryUrl: string = '/ort/ort.wasm.min.mjs';
  const mod = (await import(/* @vite-ignore */ ortEntryUrl)) as OrtModule;
  mod.env.wasm.wasmPaths = '/ort/';
  // Single-threaded SIMD WASM works inside iframes without SharedArrayBuffer and minimizes RAM
  mod.env.wasm.numThreads = 1;
  mod.env.wasm.simd = true;
  ortInstance = mod;
  return mod;
}

async function getPhonemizerFactory(): Promise<PhonemizerFactory> {
  if (phonemizerFactory) return phonemizerFactory;
  const phonemizeEntryUrl: string = '/piper/piper_phonemize.js';
  const mod = (await import(
    /* @vite-ignore */ phonemizeEntryUrl
  )) as PhonemizerFactory;
  phonemizerFactory = mod;
  return mod;
}

async function getPhonemizerAssets(): Promise<{
  wasmModule: WebAssembly.Module;
  dataBuffer: ArrayBuffer;
}> {
  if (!phonemizerAssetsPromise) {
    phonemizerAssetsPromise = (async () => {
      const [wasmRes, dataRes] = await Promise.all([
        fetch('/piper/piper_phonemize.wasm'),
        fetch('/piper/piper_phonemize.data'),
      ]);
      if (!wasmRes.ok || !dataRes.ok) {
        throw new Error('Не удалось загрузить встроенный фонемайзер Piper.');
      }
      const [wasmBytes, dataBuffer] = await Promise.all([
        wasmRes.arrayBuffer(),
        dataRes.arrayBuffer(),
      ]);
      const wasmModule = await WebAssembly.compile(wasmBytes);
      return { wasmModule, dataBuffer };
    })().catch((err) => {
      phonemizerAssetsPromise = null;
      throw err;
    });
  }
  return phonemizerAssetsPromise;
}

async function readOpfsFile(filename: string): Promise<Blob | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('piper', { create: true });
    const handle = await dir.getFileHandle(filename);
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function writeOpfsFile(filename: string, blob: Blob): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return;
  }
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('piper', { create: true });
    const handle = await dir.getFileHandle(filename, { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
  } catch {
    // Ignore OPFS quota / private-mode restrictions; HTTP cache still works
  }
}

export async function getCachedPiperVoices(): Promise<PiperVoiceId[]> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return [];
  }
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('piper', { create: true });
    const result: PiperVoiceId[] = [];
    const keys = (dir as unknown as { keys: () => AsyncIterable<string> }).keys();
    for await (const name of keys) {
      if (name.endsWith('.onnx')) {
        result.push(name.replace(/\.onnx$/, '') as PiperVoiceId);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export async function clearPiperOpfsCache(): Promise<void> {
  for (const session of sessionCache.values()) {
    void session.release?.().catch(() => {});
  }
  sessionCache.clear();
  wavMemoryCache.clear();
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return;
  }
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('piper');
    await (dir as unknown as { remove: (opts: { recursive: boolean }) => Promise<void> }).remove({
      recursive: true,
    });
  } catch {
    // ignore
  }
}

async function fetchModelBlobWithCache(
  voiceId: PiperVoiceId,
  ext: 'onnx' | 'json',
  signal?: AbortSignal,
  onProgress?: (info: PiperProgressInfo) => void
): Promise<Blob> {
  const filename = ext === 'onnx' ? `${voiceId}.onnx` : `${voiceId}.onnx.json`;
  const cached = await readOpfsFile(filename);
  if (cached && cached.size > (ext === 'onnx' ? 1_000_000 : 100)) {
    return cached;
  }

  if (ext === 'json') {
    const response = await fetch(`/api/piper-model/${voiceId}/json`, { signal });
    if (!response.ok) {
      throw new Error(
        `Не удалось загрузить конфиг нейросети (${voiceId}, HTTP ${response.status})`
      );
    }
    const blob = await response.blob();
    await writeOpfsFile(filename, blob);
    return blob;
  }

  // Fetch ONNX in <= 8 MB chunks so reverse proxies with 32 MB response limits succeed reliably
  const metaResp = await fetch(`/api/piper-model/${voiceId}/meta`, { signal });
  if (!metaResp.ok) {
    throw new Error(
      `Не удалось загрузить метаданные нейросети (${voiceId}, HTTP ${metaResp.status})`
    );
  }
  const meta = (await metaResp.json()) as {
    totalBytes: number;
    chunkSize: number;
  };

  const totalBytes = meta.totalBytes;
  const chunkSize = Math.min(8 * 1024 * 1024, Math.max(1024 * 1024, meta.chunkSize || 8 * 1024 * 1024));
  const parts: Uint8Array[] = [];
  let loaded = 0;

  while (loaded < totalBytes) {
    const length = Math.min(chunkSize, totalBytes - loaded);
    const chunkResp = await fetch(
      `/api/piper-model/${voiceId}/onnx?offset=${loaded}&length=${length}`,
      { signal }
    );
    if (!chunkResp.ok) {
      throw new Error(
        `Не удалось загрузить локальную нейросеть (${voiceId}, HTTP ${chunkResp.status})`
      );
    }

    const reader = chunkResp.body?.getReader();
    if (!reader) {
      const buf = new Uint8Array(await chunkResp.arrayBuffer());
      parts.push(buf);
      loaded += buf.length;
      if (onProgress) {
        onProgress({
          voiceId,
          percent: Math.min(100, Math.round((loaded / totalBytes) * 100)),
          loadedMb: +(loaded / (1024 * 1024)).toFixed(1),
          totalMb: +(totalBytes / (1024 * 1024)).toFixed(1),
        });
      }
      continue;
    }

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        parts.push(value);
        loaded += value.length;
        if (onProgress) {
          onProgress({
            voiceId,
            percent: Math.min(100, Math.round((loaded / totalBytes) * 100)),
            loadedMb: +(loaded / (1024 * 1024)).toFixed(1),
            totalMb: +(totalBytes / (1024 * 1024)).toFixed(1),
          });
        }
      }
    }
  }

  const blob = new Blob(parts as BlobPart[], { type: 'application/octet-stream' });
  await writeOpfsFile(filename, blob);
  return blob;
}

async function getModelConfig(
  voiceId: PiperVoiceId,
  signal?: AbortSignal
): Promise<PiperModelConfig> {
  const existing = configCache.get(voiceId);
  if (existing) return existing;
  const blob = await fetchModelBlobWithCache(voiceId, 'json', signal);
  const parsed = JSON.parse(await blob.text()) as PiperModelConfig;
  configCache.set(voiceId, parsed);
  return parsed;
}

async function getOrCreateSession(
  voiceId: PiperVoiceId,
  signal?: AbortSignal,
  onProgress?: (info: PiperProgressInfo) => void
): Promise<OrtSession> {
  const cached = sessionCache.get(voiceId);
  if (cached) {
    // Refresh LRU position
    sessionCache.delete(voiceId);
    sessionCache.set(voiceId, cached);
    return cached;
  }

  const maxSessions = lowMemoryMode ? 1 : 4;
  while (sessionCache.size >= maxSessions) {
    const oldestKey = sessionCache.keys().next().value;
    if (!oldestKey) break;
    const oldSession = sessionCache.get(oldestKey);
    sessionCache.delete(oldestKey);
    await oldSession?.release?.().catch(() => {});
  }

  const [ort, onnxBlob] = await Promise.all([
    getOrt(),
    fetchModelBlobWithCache(voiceId, 'onnx', signal, onProgress),
  ]);

  const buffer = await onnxBlob.arrayBuffer();
  const session = await ort.InferenceSession.create(buffer, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });

  sessionCache.set(voiceId, session);
  return session;
}

export async function warmUpPiperVoices(
  voiceIds: PiperVoiceId[],
  onProgress?: (info: PiperProgressInfo) => void
): Promise<void> {
  const unique = Array.from(new Set(voiceIds));
  const pctByVoice = new Map<PiperVoiceId, number>();
  unique.forEach((v) => pctByVoice.set(v, 0));

  const reportCombined = (activeVoice: PiperVoiceId, info?: PiperProgressInfo) => {
    if (info) {
      pctByVoice.set(activeVoice, info.percent);
    }
    if (!onProgress) return;
    let sum = 0;
    for (const p of pctByVoice.values()) sum += p;
    const avgPct = Math.round(sum / Math.max(1, unique.length));
    onProgress({
      voiceId: activeVoice,
      percent: avgPct,
      loadedMb: info?.loadedMb ?? 0,
      totalMb: info?.totalMb ?? 0,
    });
  };

  await Promise.all([
    getOrt().catch(() => null),
    getPhonemizerFactory().catch(() => null),
    getPhonemizerAssets().catch(() => null),
    ...unique.map(async (voiceId) => {
      await Promise.all([
        getModelConfig(voiceId).catch(() => null),
        getOrCreateSession(voiceId, undefined, (info) =>
          reportCombined(voiceId, info)
        ).catch(() => null),
      ]);
      pctByVoice.set(voiceId, 100);
      reportCombined(voiceId);
    }),
  ]);
}

const SAFE_YO_WORDS: Record<string, string> = {
  еще: 'ещё',
  ее: 'её',
  нее: 'неё',
  идет: 'идёт',
  идешь: 'идёшь',
  придет: 'придёт',
  придешь: 'придёшь',
  пойдет: 'пойдёт',
  пойдешь: 'пойдёшь',
  уйдет: 'уйдёт',
  уйдешь: 'уйдёшь',
  найдет: 'найдёт',
  найдешь: 'найдёшь',
  пройдет: 'пройдёт',
  пройдешь: 'пройдёшь',
  ждет: 'ждёт',
  ждешь: 'ждёшь',
  подождет: 'подождёт',
  вернет: 'вернёт',
  вернется: 'вернётся',
  вернешься: 'вернёшься',
  начнет: 'начнёт',
  начнется: 'начнётся',
  остается: 'остаётся',
  удается: 'удаётся',
  придется: 'придётся',
  живет: 'живёт',
  живешь: 'живёшь',
  зовет: 'зовёт',
  зовешь: 'зовёшь',
  берет: 'берёт',
  берешь: 'берёшь',
  дает: 'даёт',
  даешь: 'даёшь',
  убьет: 'убьёт',
  убьешь: 'убьёшь',
  спасет: 'спасёт',
  умрет: 'умрёт',
  поймет: 'поймёт',
  поймешь: 'поймёшь',
  ушел: 'ушёл',
  пришел: 'пришёл',
  нашел: 'нашёл',
  прошел: 'прошёл',
  вошел: 'вошёл',
  пошел: 'пошёл',
  дошел: 'дошёл',
  шепот: 'шёпот',
  шепотом: 'шёпотом',
  темный: 'тёмный',
  темная: 'тёмная',
  темное: 'тёмное',
  темные: 'тёмные',
  черный: 'чёрный',
  черная: 'чёрная',
  черное: 'чёрное',
  черные: 'чёрные',
  слезы: 'слёзы',
  звезды: 'звёзды',
  мертвый: 'мёртвый',
  мертвая: 'мёртвая',
  мертвые: 'мёртвые',
  тяжелый: 'тяжёлый',
  тяжелая: 'тяжёлая',
  тяжелое: 'тяжёлое',
  легкий: 'лёгкий',
  легкая: 'лёгкая',
  легкое: 'лёгкое',
  теплый: 'тёплый',
  теплая: 'тёплая',
  теплое: 'тёплое',
  серьезный: 'серьёзный',
  серьезная: 'серьёзная',
  серьезно: 'серьёзно',
  далекий: 'далёкий',
  далекая: 'далёкая',
  зеленый: 'зелёный',
  желтый: 'жёлтый',
  черт: 'чёрт',
  вдвоем: 'вдвоём',
  втроем: 'втроём',
  вперед: 'вперёд',
  причем: 'причём',
  нипочем: 'нипочём',
  огнем: 'огнём',
  копьем: 'копьём',
  ребенок: 'ребёнок',
  котенок: 'котёнок',
};

function restoreRussianYo(text: string): string {
  let out = text
    .replace(/\bвсе-таки\b/gi, (m) => (m[0] === 'В' ? 'Всё-таки' : 'всё-таки'))
    .replace(/\bвсе равно\b/gi, (m) => (m[0] === 'В' ? 'Всё равно' : 'всё равно'))
    .replace(/\bвсе еще\b/gi, (m) => (m[0] === 'В' ? 'Всё ещё' : 'всё ещё'))
    .replace(/\bвсе хорошо\b/gi, (m) => (m[0] === 'В' ? 'Всё хорошо' : 'всё хорошо'))
    .replace(/\bвсе кончено\b/gi, (m) => (m[0] === 'В' ? 'Всё кончено' : 'всё кончено'))
    .replace(/\bвсе пропало\b/gi, (m) => (m[0] === 'В' ? 'Всё пропало' : 'всё пропало'))
    .replace(/\bвсе в порядке\b/gi, (m) =>
      m[0] === 'В' ? 'Всё в порядке' : 'всё в порядке'
    );

  out = out.replace(/[А-Яа-яЁё]+/g, (word) => {
    const lower = word.toLowerCase();
    const mapped = SAFE_YO_WORDS[lower];
    if (!mapped) return word;
    if (word[0] === word[0].toUpperCase()) {
      return mapped[0].toUpperCase() + mapped.slice(1);
    }
    return mapped;
  });

  return out;
}

function normalizeTextForPiper(raw: string): string {
  const pre = raw
    .replace(/\b(\d{1,2}):(\d{2})\b/g, '$1 $2')
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    .replace(/\s+/g, ' ')
    .trim();

  return restoreRussianYo(pre);
}

interface ExpressiveSegment {
  text: string;
  pauseAfterMs: number;
  isEllipsis: boolean;
  isExclaim: boolean;
  isQuestion: boolean;
}

function splitIntoExpressiveSegments(
  text: string,
  expressiveMode: boolean
): ExpressiveSegment[] {
  if (!expressiveMode || text.length < 28) {
    return [
      {
        text: text.replace(/\.\.\.|…/g, ',').trim(),
        pauseAfterMs: 0,
        isEllipsis: text.includes('...') || text.includes('…'),
        isExclaim: text.endsWith('!'),
        isQuestion: text.endsWith('?'),
      },
    ];
  }

  const rawParts = text
    .split(/(?<=[.!?…]+)\s+|(?<=\s—)\s+|(?<=,)\s+(?=.{22,})/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (rawParts.length <= 1) {
    return [
      {
        text: text.replace(/\.\.\.|…/g, ',').trim(),
        pauseAfterMs: 0,
        isEllipsis: text.includes('...') || text.includes('…'),
        isExclaim: text.endsWith('!'),
        isQuestion: text.endsWith('?'),
      },
    ];
  }

  return rawParts.map((part, idx) => {
    const isLast = idx === rawParts.length - 1;
    const isEllipsis = part.includes('...') || part.includes('…');
    const isExclaim = part.endsWith('!');
    const isQuestion = part.endsWith('?');
    const isDashOrComma = part.endsWith('—') || part.endsWith(',');

    const cleaned = part
      .replace(/\.\.\.|…/g, '')
      .replace(/\s*—$/g, '')
      .trim();

    let pauseAfterMs = 0;
    if (!isLast) {
      if (isEllipsis) pauseAfterMs = 330;
      else if (isQuestion || isExclaim) pauseAfterMs = 240;
      else if (isDashOrComma) pauseAfterMs = 145;
      else pauseAfterMs = 255;
    }

    return {
      text: cleaned || part,
      pauseAfterMs,
      isEllipsis,
      isExclaim,
      isQuestion,
    };
  });
}

async function phonemizeText(
  text: string,
  espeakVoice: string
): Promise<number[]> {
  const [factory, assets] = await Promise.all([
    getPhonemizerFactory(),
    getPhonemizerAssets().catch(() => null),
  ]);
  const inputJson = JSON.stringify([{ text }]);

  return new Promise<number[]>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Таймаут фонетического разбора текста.'));
      }
    }, 10000);

    factory
      .createPiperPhonemize({
        print: (line: string) => {
          if (settled) return;
          try {
            const parsed = JSON.parse(line) as { phoneme_ids?: number[] };
            if (Array.isArray(parsed.phoneme_ids)) {
              settled = true;
              window.clearTimeout(timer);
              resolve(parsed.phoneme_ids);
            }
          } catch {
            // Ignore non-JSON stdout lines
          }
        },
        printErr: (errLine: string) => {
          if (!settled && /fatal|abort|cannot/i.test(errLine)) {
            settled = true;
            window.clearTimeout(timer);
            reject(new Error(errLine));
          }
        },
        locateFile: (file: string) => {
          if (file.endsWith('.wasm')) return '/piper/piper_phonemize.wasm';
          if (file.endsWith('.data')) return '/piper/piper_phonemize.data';
          return file;
        },
        ...(assets
          ? {
              instantiateWasm: (imports, successCallback) => {
                WebAssembly.instantiate(assets.wasmModule, imports)
                  .then((instance) => successCallback(instance))
                  .catch((err) => {
                    if (!settled) {
                      settled = true;
                      window.clearTimeout(timer);
                      reject(err instanceof Error ? err : new Error(String(err)));
                    }
                  });
                return {};
              },
              getPreloadedPackage: () => assets.dataBuffer,
            }
          : {}),
      })
      .then((mod) => {
        if (settled) return;
        mod.callMain([
          '-l',
          espeakVoice,
          '--input',
          inputJson,
          '--espeak_data',
          '/espeak-ng-data',
        ]);
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
  });
}

function getExpressiveScales(
  config: PiperModelConfig,
  gender: SpeakerGender,
  emotion: EmotionTone,
  expressiveMode: boolean,
  seg?: ExpressiveSegment,
  custom?: {
    pitchFactor?: number;
    expressiveness?: number;
  }
): [number, number, number] {
  let noiseScale = config.inference?.noise_scale ?? 0.667;
  let lengthScale = config.inference?.length_scale ?? 1.0;
  let noiseW = config.inference?.noise_w ?? 0.8;

  if (!expressiveMode) {
    if (gender === 'neutral') {
      lengthScale = 1.08;
    }
  } else if (gender === 'neutral') {
    noiseScale = emotion === 'intense' || seg?.isExclaim ? 0.72 : 0.68;
    lengthScale = emotion === 'intense' ? 1.03 : 1.09;
    noiseW = 0.84;
    if (seg?.isEllipsis) lengthScale += 0.03;
  } else if (emotion === 'intense' || seg?.isExclaim) {
    noiseScale = 0.78;
    lengthScale = 0.92;
    noiseW = 0.88;
  } else if (emotion === 'question' || seg?.isQuestion) {
    noiseScale = 0.75;
    lengthScale = 0.96;
    noiseW = 0.86;
  } else if (emotion === 'suspense' || seg?.isEllipsis) {
    noiseScale = 0.66;
    lengthScale = 1.05;
    noiseW = 0.82;
  } else {
    noiseScale = gender === 'female' ? 0.73 : 0.71;
    lengthScale = gender === 'female' ? 0.98 : 0.96;
    noiseW = 0.85;
  }

  if (typeof custom?.expressiveness === 'number') {
    const emotionDelta = expressiveMode
      ? emotion === 'intense'
        ? 0.05
        : emotion === 'suspense'
          ? -0.04
          : 0
      : 0;
    noiseScale = Math.max(0.48, Math.min(0.9, custom.expressiveness + emotionDelta));
    noiseW = Math.max(0.68, Math.min(0.94, 0.56 + custom.expressiveness * 0.4));
  }

  // Compensate raw synthesis duration so playbackRate * pitchFactor shifts pitch without altering speed
  if (typeof custom?.pitchFactor === 'number') {
    const pf = Math.max(0.78, Math.min(1.24, custom.pitchFactor));
    lengthScale = Math.max(0.65, Math.min(1.65, lengthScale * pf));
  }

  return [noiseScale, lengthScale, noiseW];
}

function trimAndFadeSegment(samples: Float32Array, sampleRate: number): Float32Array {
  const threshold = 0.0025;
  let start = 0;
  let end = samples.length - 1;
  while (start < end && Math.abs(samples[start]) < threshold) start++;
  while (end > start && Math.abs(samples[end]) < threshold) end--;

  const padBefore = Math.min(start, Math.round(sampleRate * 0.015));
  const padAfter = Math.min(samples.length - 1 - end, Math.round(sampleRate * 0.025));
  const slice = samples.slice(start - padBefore, end + 1 + padAfter);

  const fadeInLen = Math.min(slice.length, Math.round(sampleRate * 0.006));
  const fadeOutLen = Math.min(slice.length, Math.round(sampleRate * 0.014));
  for (let i = 0; i < fadeInLen; i++) {
    slice[i] *= i / fadeInLen;
  }
  for (let i = 0; i < fadeOutLen; i++) {
    const idx = slice.length - 1 - i;
    slice[idx] *= i / fadeOutLen;
  }
  return slice;
}

function createRoomToneGap(sampleCount: number): Float32Array {
  const gap = new Float32Array(sampleCount);
  // Subtle -64 dB acoustic floor so inter-phrase gaps sound like a live mic room, not dead digital cuts
  for (let i = 0; i < sampleCount; i++) {
    gap[i] = (Math.random() * 2 - 1) * 0.00055;
  }
  return gap;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function pcmToWavBuffer(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const numChannels = 1;
  const headerLen = 44;
  const buffer = new ArrayBuffer(samples.length * 2 + headerLen);
  const view = new DataView(buffer);

  view.setUint32(0, 0x46464952, true); // RIFF
  view.setUint32(4, buffer.byteLength - 8, true);
  view.setUint32(8, 0x45564157, true); // WAVE
  view.setUint32(12, 0x20746d66, true); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2 * numChannels, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x61746164, true); // data
  view.setUint32(40, samples.length * 2, true);

  let offset = headerLen;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 32768 : s * 32767, true);
    offset += 2;
  }
  return buffer;
}

export async function synthesizeOfflinePiperWav(params: {
  voiceId: PiperVoiceId;
  text: string;
  gender: SpeakerGender;
  emotion: EmotionTone;
  expressiveMode: boolean;
  pitchFactor?: number;
  expressiveness?: number;
  pauseMs?: number;
  signal?: AbortSignal;
  onDownloadProgress?: (info: PiperProgressInfo) => void;
}): Promise<ArrayBuffer> {
  const {
    voiceId,
    text,
    gender,
    emotion,
    expressiveMode,
    pitchFactor = 1.0,
    expressiveness,
    pauseMs = 190,
    signal,
    onDownloadProgress,
  } = params;

  const cleanText = normalizeTextForPiper(text);
  const pfKey = pitchFactor.toFixed(2);
  const exKey = expressiveness !== undefined ? expressiveness.toFixed(2) : 'def';
  const cacheKey = `${voiceId}:${gender}:${emotion}:${expressiveMode ? 1 : 0}:${pfKey}:${exKey}:${pauseMs}:${cleanText}`;

  const memCached = wavMemoryCache.get(cacheKey);
  if (memCached) return memCached.slice(0);

  const existingTask = inFlightSyntheses.get(cacheKey);
  if (existingTask) {
    const res = await existingTask;
    return res.slice(0);
  }

  const task = (async () => {
    const config = await getModelConfig(voiceId, signal);
    const sampleRate = config.audio.sample_rate || 22050;
    const espeakVoice = config.espeak.voice || 'ru';
    const [ort, session] = await Promise.all([
      getOrt(),
      getOrCreateSession(voiceId, signal, onDownloadProgress),
    ]);

    const segments = splitIntoExpressiveSegments(cleanText, expressiveMode);
    const pcmChunks: Float32Array[] = [];
    const pauseFactor = Math.max(0.4, Math.min(2.6, pauseMs / 190));

    for (const seg of segments) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const phonemeIds = await phonemizeText(seg.text, espeakVoice);
      if (phonemeIds.length === 0) continue;

      const scales = getExpressiveScales(
        config,
        gender,
        emotion,
        expressiveMode,
        seg,
        { pitchFactor, expressiveness }
      );

      const feeds: Record<string, unknown> = {
        input: new ort.Tensor(
          'int64',
          BigInt64Array.from(phonemeIds.map((id) => BigInt(id))),
          [1, phonemeIds.length]
        ),
        input_lengths: new ort.Tensor(
          'int64',
          BigInt64Array.from([BigInt(phonemeIds.length)]),
          [1]
        ),
        scales: new ort.Tensor('float32', new Float32Array(scales), [3]),
      };

      if (config.speaker_id_map && Object.keys(config.speaker_id_map).length > 0) {
        feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
      }

      const result = await session.run(feeds);
      const shaped = trimAndFadeSegment(result.output.data, sampleRate);
      pcmChunks.push(shaped);

      if (seg.pauseAfterMs > 0) {
        const gapSamples = Math.round(
          ((seg.pauseAfterMs * pauseFactor) / 1000) * sampleRate
        );
        pcmChunks.push(createRoomToneGap(gapSamples));
      }
    }

    const finalPcm =
      pcmChunks.length > 0 ? concatFloat32(pcmChunks) : new Float32Array(2205);
    const wav = pcmToWavBuffer(finalPcm, sampleRate);

    if (wavMemoryCache.size >= 40) {
      const oldest = wavMemoryCache.keys().next().value;
      if (oldest) wavMemoryCache.delete(oldest);
    }
    wavMemoryCache.set(cacheKey, wav);
    return wav.slice(0);
  })().finally(() => {
    inFlightSyntheses.delete(cacheKey);
  });

  inFlightSyntheses.set(cacheKey, task);
  return task;
}
