import * as cheerio from 'cheerio';
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const currentFilename =
  typeof __filename !== 'undefined' ? __filename : fileURLToPath(import.meta.url);
const currentDirname =
  typeof __dirname !== 'undefined' ? __dirname : path.dirname(currentFilename);

const MODEL_DATA_DIR = process.env.MANGAREADER_DATA_DIR || currentDirname;
const PIPER_MODELS_DIR = path.join(MODEL_DATA_DIR, '.piper-models');
const SILERO_MODELS_DIR = path.join(MODEL_DATA_DIR, '.silero-models');

const HF_PIPER_BASE = 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main';
const SILERO_RELEASE_BASE =
  'https://github.com/some1-in-here/silero-tts-onnx/releases/download/v0.5.0';
const SILERO_RAW_DATA_BASE =
  'https://raw.githubusercontent.com/some1-in-here/silero-tts-onnx/master/silero_onnx/data';

const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

const ALLOWED_PIPER_VOICES: Record<string, string> = {
  'ru_RU-dmitri-medium': 'ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx',
  'ru_RU-ruslan-medium': 'ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx',
  'ru_RU-irina-medium': 'ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx',
  'en_US-lessac-low': 'en/en_US/lessac/low/en_US-lessac-low.onnx',
  'en_US-ryan-low': 'en/en_US/ryan/low/en_US-ryan-low.onnx',
  'zh_CN-huayan-x_low': 'zh/zh_CN/huayan/x_low/zh_CN-huayan-x_low.onnx',
};

const ALLOWED_SILERO_FILES: Record<string, string> = {
  'acoustic_v5_ru.onnx': `${SILERO_RELEASE_BASE}/acoustic_v5_ru.onnx`,
  'vocoder_v5_ru.onnx': `${SILERO_RELEASE_BASE}/vocoder_v5_ru.onnx`,
  'ngram_core.onnx': `${SILERO_RELEASE_BASE}/ngram_core.onnx`,
  'ngrams.json': `${SILERO_RAW_DATA_BASE}/ngrams.json`,
  'exceptions.json': `${SILERO_RAW_DATA_BASE}/exceptions.json`,
};

const inFlightDownloads = new Map<string, Promise<void>>();

async function ensureLocalModelFile(
  filePath: string,
  remoteUrl: string
): Promise<void> {
  if (fs.existsSync(filePath)) return;

  const existing = inFlightDownloads.get(filePath);
  if (existing) {
    await existing;
    return;
  }

  const downloadPromise = (async () => {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const response = await fetch(remoteUrl, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`Не удалось загрузить локальную модель: HTTP ${response.status}`);
    }
    const tmpPath = `${filePath}.tmp`;
    const fileStream = fs.createWriteStream(tmpPath);
    const bodyStream = Readable.fromWeb(
      response.body as unknown as import('node:stream/web').ReadableStream
    );
    await new Promise<void>((resolve, reject) => {
      bodyStream.pipe(fileStream);
      bodyStream.on('error', reject);
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
    });
    await fsp.rename(tmpPath, filePath);
  })().finally(() => {
    inFlightDownloads.delete(filePath);
  });

  inFlightDownloads.set(filePath, downloadPromise);
  await downloadPromise;
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  } else if (ipType === 6) {
    if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

function validateExternalUrl(rawUrl: string): URL {
  let normalized = rawUrl.trim();
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Поддерживаются только http:// и https:// ссылки.');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error('Локальные и внутренние адреса сети заблокированы.');
  }
  return parsed;
}

function toProxiedAssetUrl(
  rawUrl: string,
  baseUrl: string,
  refererUrl?: string
): string | null {
  if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('#')) {
    return null;
  }
  try {
    const abs = new URL(rawUrl, baseUrl);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
    if (isPrivateOrBlockedHost(abs.hostname)) return null;
    const refPart = refererUrl ? `&ref=${encodeURIComponent(refererUrl)}` : '';
    return `/api/browser/asset?url=${encodeURIComponent(abs.href)}${refPart}`;
  } catch {
    return null;
  }
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractImagesFromHtmlScripts(
  $: cheerio.CheerioAPI,
  finalUrl: string,
  seenImages: Set<string>,
  images: { url: string; proxiedUrl: string; alt: string }[]
): void {
  const urlRx = /(?:https?:)?\/\/[^"'\s<>\\)]+\.(?:jpg|jpeg|png|webp|avif)(?:\?[^"'\s<>\\)]*)?/gi;
  $('script').each((_, el) => {
    const content = $(el).html() || '';
    if (!content || content.length > 800_000) return;
    const matches = content.match(urlRx);
    if (!matches) return;
    for (const rawMatch of matches) {
      let cleaned = rawMatch
        .replace(/\\u002F/gi, '/')
        .replace(/\\\//g, '/')
        .replace(/\\/g, '');
      if (cleaned.startsWith('//')) {
        cleaned = `https:${cleaned}`;
      }
      const lower = cleaned.toLowerCase();
      if (
        lower.includes('favicon') ||
        lower.includes('sprite') ||
        lower.includes('avatar') ||
        lower.includes('logo') ||
        lower.includes('icon')
      ) {
        continue;
      }
      const proxied = toProxiedAssetUrl(cleaned, finalUrl, finalUrl);
      if (!proxied || seenImages.has(cleaned)) continue;
      seenImages.add(cleaned);
      images.push({
        url: cleaned,
        proxiedUrl: proxied,
        alt: `Кадр ${images.length + 1}`,
      });
      if (images.length >= 120) break;
    }
  });
}

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function resolveStaticDir(publicSubdir: string): string {
  const pubPath = path.join(currentDirname, 'public', publicSubdir);
  if (fs.existsSync(pubPath)) return pubPath;
  return path.join(currentDirname, 'dist', publicSubdir);
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Serve bundled assets (Piper phonemizer, Tesseract traineddata, ONNX Runtime WASM)
  app.use(
    '/piper',
    express.static(resolveStaticDir('piper'), {
      maxAge: '30d',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        } else if (filePath.endsWith('.js')) {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        }
      },
    })
  );

  app.use(
    '/tessdata',
    express.static(resolveStaticDir('tessdata'), {
      maxAge: '30d',
    })
  );

  app.use(
    '/ort',
    express.static(
      fs.existsSync(resolveStaticDir('ort'))
        ? resolveStaticDir('ort')
        : path.join(currentDirname, 'node_modules/onnxruntime-web/dist'),
      {
        maxAge: '30d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.wasm')) {
            res.setHeader('Content-Type', 'application/wasm');
          } else if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          }
        },
      }
    )
  );

  // Serve sample comic images for built-in browser demo page
  const sampleAssetsDir = fs.existsSync(path.join(currentDirname, 'src/assets/images'))
    ? path.join(currentDirname, 'src/assets/images')
    : path.join(currentDirname, 'dist/src/assets/images');
  app.use(
    '/sample-assets',
    express.static(sampleAssetsDir, {
      maxAge: '7d',
    })
  );

  // Model readiness endpoint showing pre-installed voices & OCR dictionaries
  app.get('/api/models/status', async (_req: Request, res: Response) => {
    const checkFile = async (dir: string, file: string, label: string, group: string) => {
      const fullPath = path.join(dir, file);
      try {
        const stat = await fsp.stat(fullPath);
        return {
          id: file,
          label,
          group,
          ready: stat.size > 100,
          sizeMb: Number((stat.size / (1024 * 1024)).toFixed(1)),
        };
      } catch {
        return {
          id: file,
          label,
          group,
          ready: false,
          sizeMb: 0,
        };
      }
    };

    const tessDir = resolveStaticDir('tessdata');
    const piperWasmDir = resolveStaticDir('piper');

    const items = await Promise.all([
      checkFile(SILERO_MODELS_DIR, 'acoustic_v5_ru.onnx', 'Silero v5 RU (акустическая сеть)', 'Озвучка (Silero)'),
      checkFile(SILERO_MODELS_DIR, 'vocoder_v5_ru.onnx', 'Silero v5 RU (вокодер 48 кГц)', 'Озвучка (Silero)'),
      checkFile(SILERO_MODELS_DIR, 'ngram_core.onnx', 'Silero ударения (ngram_core)', 'Озвучка (Silero)'),
      checkFile(PIPER_MODELS_DIR, 'ru_RU-dmitri-medium.onnx', 'Дмитрий — Piper VITS (мужской RU)', 'Озвучка (Piper)'),
      checkFile(PIPER_MODELS_DIR, 'ru_RU-ruslan-medium.onnx', 'Руслан — Piper VITS (старец RU)', 'Озвучка (Piper)'),
      checkFile(PIPER_MODELS_DIR, 'ru_RU-irina-medium.onnx', 'Ирина — Piper VITS (женский RU)', 'Озвучка (Piper)'),
      checkFile(PIPER_MODELS_DIR, 'en_US-lessac-low.onnx', 'Lessac — Piper VITS (женский EN)', 'Озвучка (Piper)'),
      checkFile(PIPER_MODELS_DIR, 'en_US-ryan-low.onnx', 'Ryan — Piper VITS (мужской EN)', 'Озвучка (Piper)'),
      checkFile(PIPER_MODELS_DIR, 'zh_CN-huayan-x_low.onnx', 'Huayan — Piper VITS (китайский ZH)', 'Озвучка (Piper)'),
      checkFile(piperWasmDir, 'piper_phonemize.wasm', 'Piper WASM фонемайзер', 'Озвучка (Piper)'),
      checkFile(tessDir, 'rus.traineddata.gz', 'Tesseract OCR — Русский', 'Распознавание (OCR)'),
      checkFile(tessDir, 'eng.traineddata.gz', 'Tesseract OCR — English', 'Распознавание (OCR)'),
    ]);

    res.json({ items });
  });

  // Piper model endpoints
  app.get('/api/piper-model/:voiceId/meta', async (req: Request, res: Response) => {
    const voiceId = String(req.params.voiceId || '');
    const relPath = ALLOWED_PIPER_VOICES[voiceId];
    if (!relPath) {
      res.status(404).json({ error: 'Запрошенная голосовая модель не поддерживается.' });
      return;
    }
    const localFile = path.join(PIPER_MODELS_DIR, `${voiceId}.onnx`);
    const remoteUrl = `${HF_PIPER_BASE}/${relPath}`;
    try {
      await ensureLocalModelFile(localFile, remoteUrl);
      const stat = await fsp.stat(localFile);
      res.json({
        voiceId,
        totalBytes: stat.size,
        chunkSize: MAX_CHUNK_BYTES,
        chunkCount: Math.ceil(stat.size / MAX_CHUNK_BYTES),
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Ошибка доступа к локальной модели.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/piper-model/:voiceId/json', async (req: Request, res: Response) => {
    const voiceId = String(req.params.voiceId || '');
    const relPath = ALLOWED_PIPER_VOICES[voiceId];
    if (!relPath) {
      res.status(404).json({ error: 'Запрошенный конфиг голоса не найден.' });
      return;
    }
    const localFile = path.join(PIPER_MODELS_DIR, `${voiceId}.onnx.json`);
    const remoteUrl = `${HF_PIPER_BASE}/${relPath}.json`;
    try {
      await ensureLocalModelFile(localFile, remoteUrl);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      fs.createReadStream(localFile).pipe(res);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Ошибка доступа к конфигу модели.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/piper-model/:voiceId/onnx', async (req: Request, res: Response) => {
    const voiceId = String(req.params.voiceId || '');
    const relPath = ALLOWED_PIPER_VOICES[voiceId];
    if (!relPath) {
      res.status(404).json({ error: 'Запрошенная голосовая модель не поддерживается.' });
      return;
    }
    const localFile = path.join(PIPER_MODELS_DIR, `${voiceId}.onnx`);
    const remoteUrl = `${HF_PIPER_BASE}/${relPath}`;
    try {
      await ensureLocalModelFile(localFile, remoteUrl);
      const stat = await fsp.stat(localFile);

      const offsetParam = req.query.offset;
      const lengthParam = req.query.length;
      if (offsetParam !== undefined) {
        const start = Math.max(0, Number(offsetParam) || 0);
        if (start >= stat.size) {
          res.status(416).json({ error: 'Смещение выходит за пределы файла.' });
          return;
        }
        const reqLen = Math.min(
          MAX_CHUNK_BYTES,
          Math.max(1, Number(lengthParam) || MAX_CHUNK_BYTES)
        );
        const end = Math.min(stat.size - 1, start + reqLen - 1);
        const chunkBytes = end - start + 1;
        res.setHeader('Content-Length', String(chunkBytes));
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('X-Total-Bytes', String(stat.size));
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(localFile, { start, end }).pipe(res);
        return;
      }

      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
        if (match) {
          const start = Number(match[1]);
          const requestedEnd = match[2] ? Number(match[2]) : start + MAX_CHUNK_BYTES - 1;
          const end = Math.min(stat.size - 1, start + MAX_CHUNK_BYTES - 1, requestedEnd);
          const chunkBytes = end - start + 1;
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', String(chunkBytes));
          res.setHeader('Content-Type', 'application/octet-stream');
          fs.createReadStream(localFile, { start, end }).pipe(res);
          return;
        }
      }

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      fs.createReadStream(localFile).pipe(res);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Ошибка доступа к локальной модели.';
      res.status(502).json({ error: message });
    }
  });

  // Silero model endpoints
  app.get('/api/silero-model/:file/meta', async (req: Request, res: Response) => {
    const filename = String(req.params.file || '');
    const remoteUrl = ALLOWED_SILERO_FILES[filename];
    if (!remoteUrl) {
      res.status(404).json({ error: 'Запрошенный файл Silero не найден.' });
      return;
    }
    const localFile = path.join(SILERO_MODELS_DIR, filename);
    try {
      await ensureLocalModelFile(localFile, remoteUrl);
      const stat = await fsp.stat(localFile);
      res.json({
        filename,
        totalBytes: stat.size,
        chunkSize: MAX_CHUNK_BYTES,
        chunkCount: Math.ceil(stat.size / MAX_CHUNK_BYTES),
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Ошибка доступа к локальной модели Silero.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/silero-model/:file', async (req: Request, res: Response) => {
    const filename = String(req.params.file || '');
    const remoteUrl = ALLOWED_SILERO_FILES[filename];
    if (!remoteUrl) {
      res.status(404).json({ error: 'Запрошенный файл Silero не найден.' });
      return;
    }
    const localFile = path.join(SILERO_MODELS_DIR, filename);
    const isJson = filename.endsWith('.json');
    try {
      await ensureLocalModelFile(localFile, remoteUrl);
      const stat = await fsp.stat(localFile);
      if (isJson) {
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(localFile).pipe(res);
        return;
      }

      const offsetParam = req.query.offset;
      const lengthParam = req.query.length;
      if (offsetParam !== undefined) {
        const start = Math.max(0, Number(offsetParam) || 0);
        if (start >= stat.size) {
          res.status(416).json({ error: 'Смещение выходит за пределы файла Silero.' });
          return;
        }
        const reqLen = Math.min(
          MAX_CHUNK_BYTES,
          Math.max(1, Number(lengthParam) || MAX_CHUNK_BYTES)
        );
        const end = Math.min(stat.size - 1, start + reqLen - 1);
        const chunkBytes = end - start + 1;
        res.setHeader('Content-Length', String(chunkBytes));
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('X-Total-Bytes', String(stat.size));
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(localFile, { start, end }).pipe(res);
        return;
      }

      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
        if (match) {
          const start = Number(match[1]);
          const requestedEnd = match[2] ? Number(match[2]) : start + MAX_CHUNK_BYTES - 1;
          const end = Math.min(stat.size - 1, start + MAX_CHUNK_BYTES - 1, requestedEnd);
          const chunkBytes = end - start + 1;
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', String(chunkBytes));
          res.setHeader('Content-Type', 'application/octet-stream');
          fs.createReadStream(localFile, { start, end }).pipe(res);
          return;
        }
      }

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      fs.createReadStream(localFile).pipe(res);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Ошибка доступа к локальной модели Silero.';
      res.status(502).json({ error: message });
    }
  });

  // Built-in interactive Demo Manga webpage for instant offline testing inside Browser Mode
  app.get('/api/browser/demo-manga', (_req: Request, res: Response) => {
    const html = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <title>Веб-глава: Пепел Сеула — Тестовая страница манхвы</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #14151a; color: #f2efe9; }
    .topbar { padding: 14px 24px; border-bottom: 1px solid #272933; display: flex; justify-content: space-between; align-items: center; background: #1a1c23; }
    .topbar h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .topbar span { font-size: 12px; color: #9ca3af; }
    .reader-strip { max-width: 780px; margin: 24px auto; padding: 0 16px 48px; display: flex; flex-direction: column; gap: 20px; }
    .panel-card { background: #1d1f28; border: 1px solid #2c2f3c; border-radius: 10px; overflow: hidden; }
    .panel-card img { display: block; width: 100%; height: auto; }
    .panel-caption { padding: 10px 14px; font-size: 12px; color: #a1a1aa; border-top: 1px solid #2c2f3c; }
  </style>
</head>
<body>
  <div class="topbar">
    <h1>Демо-портал веб-манги · Глава 14</h1>
    <span>Нажмите на любую картинку или выделите область для захвата и озвучки</span>
  </div>
  <main class="reader-strip">
    <article class="panel-card">
      <img src="/sample-assets/manhwa_rooftop_scene_1797402192289.jpg" alt="Пепел Сеула — Крыша Каннама" />
      <div class="panel-caption">Страница 1 · Корейская манхва «Пепел Сеула»</div>
    </article>
    <article class="panel-card">
      <img src="/sample-assets/manga_dojo_duel_1797402191461.jpg" alt="Клинок пустого ветра — Поединок" />
      <div class="panel-caption">Страница 2 · Японская манга «Клинок пустого ветра»</div>
    </article>
    <article class="panel-card">
      <img src="/sample-assets/manhua_cloud_palace_1797402192893.jpg" alt="Хроники Нефритового Пика — Облачный дворец" />
      <div class="panel-caption">Страница 3 · Китайская маньхуа «Хроники Нефритового Пика»</div>
    </article>
  </main>
  <script>
    (function() {
      var captureMode = false;
      var hovered = null;
      window.addEventListener('message', function(e) {
        if (!e.data || typeof e.data !== 'object') return;
        if (e.data.type === 'MANGAREADER_SET_PICKER') {
          captureMode = Boolean(e.data.enabled);
          document.body.style.cursor = captureMode ? 'crosshair' : '';
          if (!captureMode && hovered) { hovered.style.outline = ''; hovered = null; }
        } else if (e.data.type === 'MANGAREADER_HIT_TEST') {
          var rect = e.data.rect;
          var cx = rect.x + rect.w / 2;
          var cy = rect.y + rect.h / 2;
          var el = document.elementFromPoint(cx, cy);
          var img = el && (el.tagName === 'IMG' ? el : el.querySelector && el.querySelector('img'));
          if (!img) {
            var imgs = Array.from(document.querySelectorAll('img'));
            for (var i = 0; i < imgs.length; i++) {
              var b = imgs[i].getBoundingClientRect();
              if (b.right >= rect.x && b.left <= rect.x + rect.w && b.bottom >= rect.y && b.top <= rect.y + rect.h) {
                img = imgs[i];
                break;
              }
            }
          }
          if (img) {
            var ib = img.getBoundingClientRect();
            var nx = Math.max(0, (rect.x - ib.left) / Math.max(1, ib.width));
            var ny = Math.max(0, (rect.y - ib.top) / Math.max(1, ib.height));
            var nw = Math.min(1 - nx, rect.w / Math.max(1, ib.width));
            var nh = Math.min(1 - ny, rect.h / Math.max(1, ib.height));
            window.parent.postMessage({
              type: 'MANGAREADER_HIT_RESULT',
              requestId: e.data.requestId,
              src: img.currentSrc || img.src,
              alt: img.alt || 'Фрагмент манги',
              crop: { x: nx, y: ny, w: Math.max(0.05, nw), h: Math.max(0.05, nh) }
            }, '*');
          } else {
            window.parent.postMessage({ type: 'MANGAREADER_HIT_RESULT', requestId: e.data.requestId, src: null }, '*');
          }
        }
      });
      document.addEventListener('mouseover', function(e) {
        if (!captureMode) return;
        var t = e.target;
        if (t && t.tagName === 'IMG') {
          if (hovered && hovered !== t) hovered.style.outline = '';
          hovered = t;
          t.style.outline = '3px solid #D9381E';
        }
      });
      document.addEventListener('click', function(e) {
        if (!captureMode) return;
        var t = e.target;
        if (t && t.tagName === 'IMG') {
          e.preventDefault();
          e.stopPropagation();
          window.parent.postMessage({
            type: 'MANGAREADER_CAPTURE_IMAGE',
            src: t.currentSrc || t.src,
            alt: t.alt || 'Страница манги'
          }, '*');
        }
      }, true);
    })();
  </script>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  // Extract structured manga images & videos from any public webpage
  app.get('/api/browser/fetch', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ error: 'Укажите URL страницы.' });
      return;
    }

    if (rawUrl === 'demo://manga' || rawUrl.endsWith('/api/browser/demo-manga')) {
      res.json({
        title: 'Демо-портал веб-манги · Глава 14',
        finalUrl: '/api/browser/demo-manga',
        images: [
          {
            url: '/sample-assets/manhwa_rooftop_scene_1797402192289.jpg',
            proxiedUrl: '/sample-assets/manhwa_rooftop_scene_1797402192289.jpg',
            alt: 'Пепел Сеула — Крыша Каннама',
          },
          {
            url: '/sample-assets/manga_dojo_duel_1797402191461.jpg',
            proxiedUrl: '/sample-assets/manga_dojo_duel_1797402191461.jpg',
            alt: 'Клинок пустого ветра — Поединок',
          },
          {
            url: '/sample-assets/manhua_cloud_palace_1797402192893.jpg',
            proxiedUrl: '/sample-assets/manhua_cloud_palace_1797402192893.jpg',
            alt: 'Хроники Нефритового Пика — Облачный дворец',
          },
        ],
        videos: [],
      });
      return;
    }

    let parsed: URL;
    try {
      parsed = validateExternalUrl(rawUrl);
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Некорректный URL.',
      });
      return;
    }

    try {
      const response = await fetch(parsed.href, {
        redirect: 'follow',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
        },
      });

      const finalUrl = response.url || parsed.href;
      const contentType = response.headers.get('content-type') || '';

      // Direct image URL
      if (contentType.startsWith('image/')) {
        const proxied = `/api/browser/asset?url=${encodeURIComponent(finalUrl)}`;
        res.json({
          title: path.basename(new URL(finalUrl).pathname) || 'Изображение манги',
          finalUrl,
          images: [{ url: finalUrl, proxiedUrl: proxied, alt: 'Изображение' }],
          videos: [],
        });
        return;
      }

      // Direct video URL
      if (contentType.startsWith('video/')) {
        const proxied = `/api/browser/asset?url=${encodeURIComponent(finalUrl)}`;
        res.json({
          title: path.basename(new URL(finalUrl).pathname) || 'Видео-манга',
          finalUrl,
          images: [],
          videos: [{ url: finalUrl, proxiedUrl: proxied }],
        });
        return;
      }

      if (!response.ok) {
        res.status(502).json({ error: `Сайт вернул статус HTTP ${response.status}` });
        return;
      }

      const html = await response.text();
      const $ = cheerio.load(html);
      const title = $('title').first().text().trim() || new URL(finalUrl).hostname;

      const seenImages = new Set<string>();
      const images: { url: string; proxiedUrl: string; alt: string }[] = [];

      $('img').each((_, el) => {
        const node = $(el);
        const rawSrc =
          node.attr('data-src') ||
          node.attr('data-original') ||
          node.attr('data-lazy-src') ||
          node.attr('data-url') ||
          node.attr('src') ||
          '';
        const trimmed = rawSrc.trim();
        if (!trimmed || trimmed.startsWith('data:image/svg')) return;
        const w = Number(node.attr('width') || 0);
        const h = Number(node.attr('height') || 0);
        if ((w > 0 && w < 64) || (h > 0 && h < 64)) return;
        const lower = trimmed.toLowerCase();
        if (lower.includes('favicon') || lower.includes('sprite') || lower.includes('logo')) {
          return;
        }
        const proxied = toProxiedAssetUrl(trimmed, finalUrl, finalUrl);
        if (!proxied) return;
        const absUrl = new URL(trimmed, finalUrl).href;
        if (seenImages.has(absUrl)) return;
        seenImages.add(absUrl);
        images.push({
          url: absUrl,
          proxiedUrl: proxied,
          alt: (node.attr('alt') || `Кадр ${images.length + 1}`).trim(),
        });
      });

      extractImagesFromHtmlScripts($, finalUrl, seenImages, images);

      const seenVideos = new Set<string>();
      const videos: { url: string; proxiedUrl: string }[] = [];
      $('video, video source').each((_, el) => {
        const rawSrc = $(el).attr('src') || $(el).attr('data-src') || '';
        const proxied = toProxiedAssetUrl(rawSrc.trim(), finalUrl, finalUrl);
        if (!proxied) return;
        const absUrl = new URL(rawSrc.trim(), finalUrl).href;
        if (seenVideos.has(absUrl)) return;
        seenVideos.add(absUrl);
        videos.push({ url: absUrl, proxiedUrl: proxied });
      });

      res.json({ title, finalUrl, images, videos });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Не удалось загрузить страницу.';
      res.status(502).json({ error: msg });
    }
  });

  // Proxied interactive HTML page for Browser Mode iframe
  app.get('/api/browser/proxy', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl || rawUrl === 'demo://manga') {
      res.redirect('/api/browser/demo-manga');
      return;
    }

    const renderFallbackNotice = (title: string, subtitle: string, openUrl?: string) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #121318; color: #F2EFE9; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 24px; box-sizing: border-box; }
    .card { max-width: 560px; background: #191B23; border: 1px solid #2A2D38; border-radius: 14px; padding: 24px; }
    h2 { margin: 0 0 8px; font-size: 18px; color: #FAF8F5; }
    p { margin: 0 0 18px; font-size: 13px; line-height: 1.55; color: #A6ACB8; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; }
    button, a { cursor: pointer; font-size: 12px; font-weight: 600; border-radius: 8px; padding: 9px 14px; text-decoration: none; border: none; }
    .primary { background: #D9381E; color: #fff; }
    .secondary { background: #262934; color: #F2EFE9; border: 1px solid #353947; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${escapeHtmlText(title)}</h2>
    <p>${escapeHtmlText(subtitle)}</p>
    <div class="actions">
      <button class="primary" onclick="window.parent.postMessage({type:'MANGAREADER_START_SCREEN_CAPTURE'},'*')">Захват вкладки / экрана</button>
      <button class="secondary" onclick="window.parent.postMessage({type:'MANGAREADER_SWITCH_IMAGES'},'*')">Лента картинок</button>
      ${openUrl ? `<a class="secondary" href="${escapeHtmlText(openUrl)}" target="_blank" rel="noopener noreferrer">Открыть сайт в новой вкладке</a>` : ''}
    </div>
  </div>
</body>
</html>`);
    };

    let parsed: URL;
    try {
      parsed = validateExternalUrl(rawUrl);
    } catch (err: unknown) {
      renderFallbackNotice(
        'Некорректный адрес страницы',
        err instanceof Error ? err.message : 'Укажите полную ссылку вида https://...'
      );
      return;
    }

    try {
      const response = await fetch(parsed.href, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
        },
      });
      const finalUrl = response.url || parsed.href;
      const contentType = response.headers.get('content-type') || '';

      if (contentType.startsWith('image/')) {
        const proxied = `/api/browser/asset?url=${encodeURIComponent(finalUrl)}&ref=${encodeURIComponent(finalUrl)}`;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(`<!doctype html><html><body style="margin:0;background:#111;display:flex;justify-content:center;padding:16px;"><img src="${proxied}" style="max-width:100%;height:auto;cursor:crosshair;" /><script>document.querySelector('img').addEventListener('click',function(){window.parent.postMessage({type:'MANGAREADER_CAPTURE_IMAGE',src:this.src,alt:'Изображение манги'},'*');});</script></body></html>`);
        return;
      }

      if (!response.ok) {
        renderFallbackNotice(
          `Сайт ограничил прямой доступ (HTTP ${response.status})`,
          'Многие порталы манги защищены от встроенных фреймов (Cloudflare или проверка сессии). Откройте главу в обычной вкладке браузера и нажмите «Захват вкладки / экрана» — вы сможете моментально захватить и озвучить любой кадр.',
          finalUrl
        );
        return;
      }

      const html = await response.text();
      const $ = cheerio.load(html);
      const docTitle = $('title').first().text().trim() || new URL(finalUrl).hostname;

      const scriptImages: { url: string; proxiedUrl: string; alt: string }[] = [];
      const seenScriptImgs = new Set<string>();
      extractImagesFromHtmlScripts($, finalUrl, seenScriptImgs, scriptImages);

      // Harvest real lazy images tucked inside <noscript> tags before stripping <noscript> warnings
      $('noscript').each((_, nsEl) => {
        const innerHtml = $(nsEl).html() || '';
        if (!innerHtml || !/<img/i.test(innerHtml)) return;
        const $ns = cheerio.load(innerHtml);
        $ns('img').each((__, imgEl) => {
          const rawSrc =
            $ns(imgEl).attr('data-src') ||
            $ns(imgEl).attr('data-original') ||
            $ns(imgEl).attr('src') ||
            '';
          const trimmed = rawSrc.trim();
          if (!trimmed || trimmed.startsWith('data:image/svg')) return;
          const lower = trimmed.toLowerCase();
          if (lower.includes('favicon') || lower.includes('sprite') || lower.includes('logo')) return;
          const proxied = toProxiedAssetUrl(trimmed, finalUrl, finalUrl);
          if (!proxied) return;
          try {
            const abs = new URL(trimmed, finalUrl).href;
            if (!seenScriptImgs.has(abs)) {
              seenScriptImgs.add(abs);
              scriptImages.push({
                url: abs,
                proxiedUrl: proxied,
                alt: ($ns(imgEl).attr('alt') || `Кадр ${scriptImages.length + 1}`).trim(),
              });
            }
          } catch {
            // ignore malformed url
          }
          $(nsEl).before($ns(imgEl).clone());
        });
      });

      // Strip CSP / frame-blocking meta tags, <noscript> JS-disabled notices, and scripts
      $('meta[http-equiv="Content-Security-Policy"]').remove();
      $('meta[http-equiv="X-Frame-Options"]').remove();
      $('noscript').remove();
      $('script').remove();

      // Inject <base> + force lazy images/containers visible so no preloader or JS-banner covers page
      if ($('head').length > 0) {
        $('head').prepend(`<base href="${escapeHtmlText(finalUrl)}">`);
        $('head').append(
          `<style>.preloader,#preloader,[class*="preloader"],[id*="preloader"],.no-js,.js-required{display:none!important;}img{opacity:1!important;visibility:visible!important;}body{min-height:100vh!important;}</style>`
        );
      }

      // Rewrite images, pictures, stylesheets, background-images, and videos through local asset proxy
      $('picture source[srcset]').each((_, el) => {
        const srcset = $(el).attr('srcset');
        if (srcset) {
          const firstUrl = srcset.split(',')[0]?.trim().split(/\s+/)[0];
          if (firstUrl) {
            const proxied = toProxiedAssetUrl(firstUrl, finalUrl, finalUrl);
            if (proxied) $(el).attr('srcset', proxied);
          }
        }
      });

      $('img').each((_, el) => {
        const node = $(el);
        const bestSrc =
          node.attr('data-src') ||
          node.attr('data-original') ||
          node.attr('data-lazy-src') ||
          node.attr('data-url') ||
          node.attr('src');
        if (bestSrc && !bestSrc.trim().startsWith('data:image/svg')) {
          const proxied = toProxiedAssetUrl(bestSrc.trim(), finalUrl, finalUrl);
          if (proxied) node.attr('src', proxied);
        }
        node.removeAttr('srcset');
        node.removeAttr('loading');
      });

      $('link[rel="stylesheet"]').each((_, el) => {
        const href = $(el).attr('href');
        if (href) {
          const proxied = toProxiedAssetUrl(href.trim(), finalUrl, finalUrl);
          if (proxied) $(el).attr('href', proxied);
        }
      });

      $('video, video source').each((_, el) => {
        const src = $(el).attr('src');
        if (src) {
          const proxied = toProxiedAssetUrl(src.trim(), finalUrl, finalUrl);
          if (proxied) $(el).attr('src', proxied);
        }
      });

      $('a[href]').each((_, el) => {
        const href = $(el).attr('href');
        if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
        try {
          const abs = new URL(href, finalUrl).href;
          $(el).attr('data-mr-href', abs);
          $(el).attr('href', '#');
        } catch {
          // ignore invalid link
        }
      });

      // Detect empty SPA shells / JS-disabled screens / Cloudflare challenges that render blank or blocked
      const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
      const visibleImgCount = $('body img').length;
      const isCloudflare =
        /just a moment|checking your browser|enable javascript|javascript is disabled|cf-browser-verification|ddos-guard|отключ[её]н\s+javascript|включите\s+javascript|требуется\s+javascript/i.test(
          `${docTitle} ${bodyText}`
        );
      const isEmptySpaShell =
        visibleImgCount === 0 && (bodyText.length < 360 || scriptImages.length > 0);

      if (isCloudflare || isEmptySpaShell) {
        const cardsHtml = scriptImages
          .slice(0, 60)
          .map(
            (img) =>
              `<div class="panel"><img src="${escapeHtmlText(img.proxiedUrl)}" alt="${escapeHtmlText(img.alt)}" /></div>`
          )
          .join('');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #121318; color: #F2EFE9; }
    .banner { padding: 16px 20px; background: #191B23; border-bottom: 1px solid #2A2D38; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
    .banner h3 { margin: 0; font-size: 14px; color: #FAF8F5; }
    .banner p { margin: 4px 0 0; font-size: 12px; color: #A6ACB8; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    button, a { cursor: pointer; font-size: 12px; font-weight: 600; border-radius: 8px; padding: 8px 12px; text-decoration: none; border: none; }
    .primary { background: #D9381E; color: #fff; }
    .secondary { background: #262934; color: #F2EFE9; border: 1px solid #353947; }
    .strip { max-width: 780px; margin: 18px auto; padding: 0 16px; display: flex; flex-direction: column; gap: 14px; }
    .panel img { width: 100%; height: auto; display: block; border-radius: 10px; cursor: crosshair; }
    .empty { max-width: 540px; margin: 64px auto; padding: 24px; text-align: center; background: #191B23; border: 1px solid #2A2D38; border-radius: 14px; }
  </style>
</head>
<body>
  <div class="banner">
    <div>
      <h3>${escapeHtmlText(docTitle)}</h3>
      <p>${
        scriptImages.length > 0
          ? `Страница использует SPA-загрузку: извлечено ${scriptImages.length} кадров. Нажмите на картинку для распознавания и озвучки.`
          : 'Этот сайт полностью строится через JavaScript браузера или защиту Cloudflare. Откройте его в отдельной вкладке и захватите экран для мгновенного чтения.'
      }</p>
    </div>
    <div class="actions">
      <button class="primary" onclick="window.parent.postMessage({type:'MANGAREADER_START_SCREEN_CAPTURE'},'*')">Захват вкладки / экрана</button>
      <a class="secondary" href="${escapeHtmlText(finalUrl)}" target="_blank" rel="noopener noreferrer">Открыть в новой вкладке</a>
    </div>
  </div>
  ${
    scriptImages.length > 0
      ? `<div class="strip">${cardsHtml}</div>`
      : `<div class="empty"><h3>Прямая предзагрузка ограничена сайтом</h3><p style="font-size:12px;color:#A6ACB8;margin-top:8px;">Нажмите «Открыть в новой вкладке», затем в этом приложении нажмите «Захват вкладки / экрана» и выберите открытую вкладку с мангой.</p></div>`
  }
  <script>
    document.addEventListener('click', function(e) {
      var t = e.target;
      if (t && t.tagName === 'IMG') {
        e.preventDefault();
        window.parent.postMessage({ type: 'MANGAREADER_CAPTURE_IMAGE', src: t.currentSrc || t.src, alt: t.alt || 'Кадр манги' }, '*');
      }
    }, true);
  </script>
</body>
</html>`);
        return;
      }

      const bridgeScript = `
<script>
(function() {
  var captureMode = false;
  var hovered = null;
  window.addEventListener('message', function(e) {
    if (!e.data || typeof e.data !== 'object') return;
    if (e.data.type === 'MANGAREADER_SET_PICKER') {
      captureMode = Boolean(e.data.enabled);
      document.body.style.cursor = captureMode ? 'crosshair' : '';
      if (!captureMode && hovered) { hovered.style.outline = ''; hovered = null; }
    } else if (e.data.type === 'MANGAREADER_HIT_TEST') {
      var rect = e.data.rect;
      var cx = rect.x + rect.w / 2;
      var cy = rect.y + rect.h / 2;
      var el = document.elementFromPoint(cx, cy);
      var img = el && (el.tagName === 'IMG' ? el : el.querySelector && el.querySelector('img'));
      if (!img) {
        var imgs = Array.from(document.querySelectorAll('img'));
        for (var i = 0; i < imgs.length; i++) {
          var b = imgs[i].getBoundingClientRect();
          if (b.right >= rect.x && b.left <= rect.x + rect.w && b.bottom >= rect.y && b.top <= rect.y + rect.h) {
            img = imgs[i];
            break;
          }
        }
      }
      if (img) {
        var ib = img.getBoundingClientRect();
        var nx = Math.max(0, (rect.x - ib.left) / Math.max(1, ib.width));
        var ny = Math.max(0, (rect.y - ib.top) / Math.max(1, ib.height));
        var nw = Math.min(1 - nx, rect.w / Math.max(1, ib.width));
        var nh = Math.min(1 - ny, rect.h / Math.max(1, ib.height));
        window.parent.postMessage({
          type: 'MANGAREADER_HIT_RESULT',
          requestId: e.data.requestId,
          src: img.currentSrc || img.src,
          alt: img.alt || 'Фрагмент манги',
          crop: { x: nx, y: ny, w: Math.max(0.05, nw), h: Math.max(0.05, nh) }
        }, '*');
      } else {
        window.parent.postMessage({ type: 'MANGAREADER_HIT_RESULT', requestId: e.data.requestId, src: null }, '*');
      }
    }
  });
  document.addEventListener('mouseover', function(e) {
    if (!captureMode) return;
    var t = e.target;
    if (t && (t.tagName === 'IMG' || t.tagName === 'VIDEO')) {
      if (hovered && hovered !== t) hovered.style.outline = '';
      hovered = t;
      t.style.outline = '3px solid #D9381E';
    }
  });
  document.addEventListener('click', function(e) {
    var link = e.target && e.target.closest ? e.target.closest('a[data-mr-href]') : null;
    if (captureMode) {
      var t = e.target;
      if (t && t.tagName === 'IMG') {
        e.preventDefault();
        e.stopPropagation();
        window.parent.postMessage({
          type: 'MANGAREADER_CAPTURE_IMAGE',
          src: t.currentSrc || t.src,
          alt: t.alt || 'Страница манги'
        }, '*');
        return;
      }
    }
    if (link) {
      e.preventDefault();
      var targetUrl = link.getAttribute('data-mr-href');
      if (targetUrl) {
        window.parent.postMessage({ type: 'MANGAREADER_NAVIGATE', url: targetUrl }, '*');
      }
    }
  }, true);
})();
</script>`;

      if ($('body').length > 0) {
        $('body').append(bridgeScript);
      } else {
        $.root().append(bridgeScript);
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send($.html());
    } catch (err: unknown) {
      renderFallbackNotice(
        'Не удалось загрузить страницу',
        err instanceof Error ? err.message : 'Сервер не отвечает или заблокировал прокси-соединение.',
        parsed.href
      );
    }
  });

  // Same-origin proxied image/CSS/video asset stream (allows CORS-free canvas cropping)
  app.get('/api/browser/asset', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '').trim();
    const rawRef = String(req.query.ref || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }

    let parsed: URL;
    try {
      parsed = validateExternalUrl(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }

    let refererHeader = `${parsed.origin}/`;
    if (rawRef) {
      try {
        refererHeader = `${validateExternalUrl(rawRef).origin}/`;
      } catch {
        // fallback to asset origin
      }
    }

    try {
      const response = await fetch(parsed.href, {
        redirect: 'follow',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Referer: refererHeader,
        },
      });
      if (!response.ok || !response.body) {
        res.status(response.status || 502).end();
        return;
      }
      const ct = response.headers.get('content-type') || 'application/octet-stream';
      res.setHeader('Content-Type', ct);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=3600');

      const readable = Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream
      );
      readable.pipe(res);
    } catch {
      res.status(502).end();
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(currentDirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`MangaReader Studio server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
