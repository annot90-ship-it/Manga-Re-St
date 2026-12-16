import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const FILES = [
  // Russian Piper VITS voices + configs
  {
    dest: path.join(ROOT, '.piper-models', 'ru_RU-dmitri-medium.onnx'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'ru_RU-dmitri-medium.onnx.json'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx.json',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'ru_RU-ruslan-medium.onnx'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'ru_RU-ruslan-medium.onnx.json'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx.json',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'ru_RU-irina-medium.onnx'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'ru_RU-irina-medium.onnx.json'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx.json',
  },
  // English & Chinese Piper VITS voices + configs
  {
    dest: path.join(ROOT, '.piper-models', 'en_US-lessac-low.onnx'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/en/en_US/lessac/low/en_US-lessac-low.onnx',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'en_US-lessac-low.onnx.json'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/en/en_US/lessac/low/en_US-lessac-low.onnx.json',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'en_US-ryan-low.onnx'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/en/en_US/ryan/low/en_US-ryan-low.onnx',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'en_US-ryan-low.onnx.json'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/en/en_US/ryan/low/en_US-ryan-low.onnx.json',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'zh_CN-huayan-x_low.onnx'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/zh/zh_CN/huayan/x_low/zh_CN-huayan-x_low.onnx',
  },
  {
    dest: path.join(ROOT, '.piper-models', 'zh_CN-huayan-x_low.onnx.json'),
    url: 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/zh/zh_CN/huayan/x_low/zh_CN-huayan-x_low.onnx.json',
  },
  // Silero v5 RU
  {
    dest: path.join(ROOT, '.silero-models', 'acoustic_v5_ru.onnx'),
    url: 'https://github.com/some1-in-here/silero-tts-onnx/releases/download/v0.5.0/acoustic_v5_ru.onnx',
  },
  {
    dest: path.join(ROOT, '.silero-models', 'vocoder_v5_ru.onnx'),
    url: 'https://github.com/some1-in-here/silero-tts-onnx/releases/download/v0.5.0/vocoder_v5_ru.onnx',
  },
  {
    dest: path.join(ROOT, '.silero-models', 'ngram_core.onnx'),
    url: 'https://github.com/some1-in-here/silero-tts-onnx/releases/download/v0.5.0/ngram_core.onnx',
  },
  {
    dest: path.join(ROOT, '.silero-models', 'ngrams.json'),
    url: 'https://raw.githubusercontent.com/some1-in-here/silero-tts-onnx/master/silero_onnx/data/ngrams.json',
  },
  {
    dest: path.join(ROOT, '.silero-models', 'exceptions.json'),
    url: 'https://raw.githubusercontent.com/some1-in-here/silero-tts-onnx/master/silero_onnx/data/exceptions.json',
  },
  // Tesseract OCR dictionaries
  {
    dest: path.join(ROOT, 'public', 'tessdata', 'rus.traineddata.gz'),
    url: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/rus/4.0.0_best_int/rus.traineddata.gz',
  },
  {
    dest: path.join(ROOT, 'public', 'tessdata', 'eng.traineddata.gz'),
    url: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  },
];

async function downloadIfMissing(dest, url) {
  if (fs.existsSync(dest)) {
    const stat = await fsp.stat(dest);
    if (stat.size > 500) {
      console.log(`[ok] ${path.relative(ROOT, dest)} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`);
      return;
    }
  }
  console.log(`[downloading] ${path.relative(ROOT, dest)}...`);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const tmp = `${dest}.tmp`;
  const out = fs.createWriteStream(tmp);
  const readable = Readable.fromWeb(res.body);
  await new Promise((resolve, reject) => {
    readable.pipe(out);
    readable.on('error', reject);
    out.on('finish', resolve);
    out.on('error', reject);
  });
  await fsp.rename(tmp, dest);
  const stat = await fsp.stat(dest);
  console.log(`[saved] ${path.relative(ROOT, dest)} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`);
}

for (const item of FILES) {
  await downloadIfMissing(item.dest, item.url);
}

const ortDistDir = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
const ortPublicDir = path.join(ROOT, 'public', 'ort');
const ortFiles = [
  'ort.wasm.min.mjs',
  'ort.wasm.bundle.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];
if (fs.existsSync(ortDistDir)) {
  await fsp.mkdir(ortPublicDir, { recursive: true });
  for (const file of ortFiles) {
    const src = path.join(ortDistDir, file);
    const dest = path.join(ortPublicDir, file);
    if (fs.existsSync(src)) {
      await fsp.copyFile(src, dest);
    }
  }
  console.log('[ok] public/ort WASM runtime assets synced.');
}

console.log('All offline OCR and voice models (RU, EN, ZH) are bundled and ready.');
