import type { BubbleOverlay, ComicPage, OcrLanguage } from '../types/manga';

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const hasSpaces = words.length > 1 || text.includes(' ');
  const lines: string[] = [];

  if (!hasSpaces && text.length > 8) {
    let current = '';
    for (const ch of text) {
      const test = current + ch;
      if (ctx.measureText(test).width > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
    return lines;
  }

  let currentLine = '';
  for (const word of words) {
    const testLine = currentLine ? `${currentLine} ${word}` : word;
    if (ctx.measureText(testLine).width > maxWidth && currentLine) {
      lines.push(currentLine);
      currentLine = word;
    } else {
      currentLine = testLine;
    }
  }
  if (currentLine) lines.push(currentLine);
  return lines;
}

function drawBubble(
  ctx: CanvasRenderingContext2D,
  bubble: BubbleOverlay,
  canvasW: number,
  canvasH: number,
  lang: OcrLanguage
): void {
  const x = bubble.x * canvasW;
  const y = bubble.y * canvasH;
  const w = bubble.w * canvasW;
  const h = bubble.h * canvasH;
  const isNarration = bubble.style === 'narration';
  const isShout = bubble.style === 'shout';
  const radius = isNarration ? 6 : Math.min(26, w * 0.14, h * 0.28);

  ctx.save();

  ctx.shadowColor = 'rgba(15, 14, 18, 0.18)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 3;

  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fillStyle = isNarration ? '#FAF7F0' : '#FFFFFF';
  ctx.fill();

  ctx.shadowColor = 'transparent';
  ctx.lineWidth = Math.max(2, canvasW * (isShout ? 0.004 : 0.0028));
  ctx.strokeStyle = '#141414';
  ctx.stroke();

  if (!isNarration && bubble.tailDirection && bubble.tailDirection !== 'none') {
    ctx.beginPath();
    if (bubble.tailDirection === 'bottom-right') {
      const tx = x + w * 0.72;
      const ty = y + h;
      ctx.moveTo(tx - 10, ty - 2);
      ctx.lineTo(tx + 12, ty + 18);
      ctx.lineTo(tx + 8, ty - 2);
    } else if (bubble.tailDirection === 'bottom-left') {
      const tx = x + w * 0.28;
      const ty = y + h;
      ctx.moveTo(tx - 8, ty - 2);
      ctx.lineTo(tx - 14, ty + 18);
      ctx.lineTo(tx + 10, ty - 2);
    } else if (bubble.tailDirection === 'top-left') {
      const tx = x + w * 0.3;
      const ty = y;
      ctx.moveTo(tx - 8, ty + 2);
      ctx.lineTo(tx - 12, ty - 16);
      ctx.lineTo(tx + 10, ty + 2);
    }
    ctx.closePath();
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = '#141414';
    ctx.stroke();
  }

  // Fit text cleanly inside bubble bounds so nothing clips or overflows
  const text = bubble.textByLang[lang] || bubble.defaultText;
  const padX = Math.max(14, w * 0.07);
  const padY = Math.max(10, h * 0.09);
  const maxTextW = Math.max(40, w - padX * 2);
  const maxTextH = Math.max(30, h - padY * 2);

  let fontSize = Math.max(15, Math.round(canvasW * 0.023));
  let lines: string[] = [];
  let lineHeight = fontSize * 1.26;

  while (fontSize >= 12) {
    ctx.font = `${isShout ? '700' : '600'} ${fontSize}px "Plus Jakarta Sans", sans-serif`;
    lines = wrapText(ctx, text, maxTextW);
    lineHeight = fontSize * 1.26;
    if (lines.length * lineHeight <= maxTextH) break;
    fontSize -= 1;
  }

  ctx.fillStyle = '#111111';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const totalHeight = lines.length * lineHeight;
  const startY = y + h / 2 - totalHeight / 2 + lineHeight / 2;

  lines.forEach((line, idx) => {
    ctx.fillText(line, x + w / 2, startY + idx * lineHeight);
  });

  ctx.restore();
}

export async function renderPageToCanvas(
  page: ComicPage,
  lang: OcrLanguage,
  contrastMode: 'normal' | 'legacy178' | 'adaptive' = 'normal'
): Promise<HTMLCanvasElement> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Не удалось загрузить изображение страницы'));
    img.src = page.imageSrc;
  });

  const natW = img.naturalWidth || 900;
  const natH = img.naturalHeight || 1200;
  const sx = page.crop ? Math.round(page.crop.x * natW) : 0;
  const sy = page.crop ? Math.round(page.crop.y * natH) : 0;
  const sw = page.crop ? Math.round(page.crop.w * natW) : natW;
  const sh = page.crop ? Math.round(page.crop.h * natH) : natH;

  const hasOverlayBubbles = Boolean(page.bubbles && page.bubbles.length > 0);
  const maxWidth = hasOverlayBubbles ? 1100 : 2000;
  let targetWidth = Math.min(maxWidth, Math.max(hasOverlayBubbles ? 780 : 960, sw));
  let scale = targetWidth / sw;
  let targetHeight = Math.round(sh * scale);

  const MAX_CANVAS_HEIGHT = 15000;
  if (targetHeight > MAX_CANVAS_HEIGHT) {
    targetHeight = MAX_CANVAS_HEIGHT;
    scale = targetHeight / sh;
    targetWidth = Math.max(400, Math.round(sw * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetWidth, targetHeight);

  if (page.bubbles && page.bubbles.length > 0) {
    for (const bubble of page.bubbles) {
      drawBubble(ctx, bubble, targetWidth, targetHeight, lang);
    }
  }

  if (contrastMode === 'legacy178') {
    const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const gray = (d[i] * 30 + d[i + 1] * 59 + d[i + 2] * 11) / 100;
      const v = gray < 178 ? 0 : 255;
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
    }
    ctx.putImageData(imgData, 0, 0);
  } else if (contrastMode === 'adaptive') {
    const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const boosted = Math.max(0, Math.min(255, (gray - 128) * 1.35 + 128));
      d[i] = boosted;
      d[i + 1] = boosted;
      d[i + 2] = boosted;
    }
    ctx.putImageData(imgData, 0, 0);
  }

  return canvas;
}
