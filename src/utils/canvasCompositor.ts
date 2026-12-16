import type { BubbleOverlay, ComicPage, OcrLanguage } from '../types/manga';

export interface CanvasTileSet {
  width: number;
  totalHeight: number;
  tileHeight: number;
  tiles: HTMLCanvasElement[];
}

export const MAX_TILE_HEIGHT = 3800;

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
  lang: OcrLanguage,
  yOffset = 0
): void {
  const x = bubble.x * canvasW;
  const y = bubble.y * canvasH - yOffset;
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

function applyContrastFilter(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  contrastMode: 'normal' | 'legacy178' | 'adaptive'
): void {
  if (contrastMode === 'normal') return;
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  if (contrastMode === 'legacy178') {
    for (let i = 0; i < d.length; i += 4) {
      const gray = (d[i] * 30 + d[i + 1] * 59 + d[i + 2] * 11) / 100;
      const v = gray < 178 ? 0 : 255;
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
    }
  } else if (contrastMode === 'adaptive') {
    for (let i = 0; i < d.length; i += 4) {
      const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const boosted = Math.max(0, Math.min(255, (gray - 128) * 1.35 + 128));
      d[i] = boosted;
      d[i + 1] = boosted;
      d[i + 2] = boosted;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

async function loadImageElement(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Не удалось загрузить изображение страницы'));
    img.src = src;
  });
  return img;
}

/**
 * Renders any comic page or ultra-tall manhwa strip as full-resolution vertical tiles
 * without ever squishing or clamping tall images below crisp legibility.
 */
export async function renderPageToTiles(
  page: ComicPage,
  lang: OcrLanguage,
  contrastMode: 'normal' | 'legacy178' | 'adaptive' = 'normal'
): Promise<CanvasTileSet> {
  const img = await loadImageElement(page.imageSrc);

  const natW = img.naturalWidth || 900;
  const natH = img.naturalHeight || 1200;
  const sx = page.crop ? Math.round(page.crop.x * natW) : 0;
  const sy = page.crop ? Math.round(page.crop.y * natH) : 0;
  const sw = page.crop ? Math.round(page.crop.w * natW) : natW;
  const sh = page.crop ? Math.round(page.crop.h * natH) : natH;

  const hasOverlayBubbles = Boolean(page.bubbles && page.bubbles.length > 0);
  const maxWidth = hasOverlayBubbles ? 1100 : 1650;
  const minWidth = hasOverlayBubbles ? 780 : 960;
  const targetWidth = Math.min(maxWidth, Math.max(minWidth, sw));
  const scale = targetWidth / Math.max(1, sw);
  const totalHeight = Math.max(1, Math.round(sh * scale));

  const tileHeight = MAX_TILE_HEIGHT;
  const tileCount = Math.max(1, Math.ceil(totalHeight / tileHeight));
  const tiles: HTMLCanvasElement[] = [];

  for (let i = 0; i < tileCount; i++) {
    const ty0 = i * tileHeight;
    const th = Math.min(tileHeight, totalHeight - ty0);
    const srcY0 = sy + ty0 / scale;
    const srcH = th / scale;

    const tile = document.createElement('canvas');
    tile.width = targetWidth;
    tile.height = th;
    const ctx = tile.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, sx, srcY0, sw, srcH, 0, 0, targetWidth, th);

      if (page.bubbles && page.bubbles.length > 0) {
        for (const bubble of page.bubbles) {
          drawBubble(ctx, bubble, targetWidth, totalHeight, lang, ty0);
        }
      }

      applyContrastFilter(ctx, targetWidth, th, contrastMode);
    }
    tiles.push(tile);
  }

  return {
    width: targetWidth,
    totalHeight,
    tileHeight,
    tiles,
  };
}

/**
 * Draws an arbitrary rectangle (sx, sy, sw, sh) from a CanvasTileSet onto targetCtx,
 * seamlessly spanning across tile seams when needed.
 */
export function drawTileSetRegion(
  tileSet: CanvasTileSet,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  targetCtx: CanvasRenderingContext2D,
  dx: number,
  dy: number,
  dw: number,
  dh: number
): void {
  if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0 || tileSet.tiles.length === 0) return;

  const clampedSx = Math.max(0, Math.min(tileSet.width - 1, sx));
  const clampedSy = Math.max(0, Math.min(tileSet.totalHeight - 1, sy));
  const clampedSw = Math.max(1, Math.min(tileSet.width - clampedSx, sw));
  const clampedSh = Math.max(1, Math.min(tileSet.totalHeight - clampedSy, sh));

  const scaleX = dw / clampedSw;
  const scaleY = dh / clampedSh;
  const firstTile = Math.floor(clampedSy / tileSet.tileHeight);
  const lastTile = Math.min(
    tileSet.tiles.length - 1,
    Math.floor((clampedSy + clampedSh - 0.01) / tileSet.tileHeight)
  );

  for (let t = firstTile; t <= lastTile; t++) {
    const tile = tileSet.tiles[t];
    const tileTop = t * tileSet.tileHeight;
    const tileBottom = tileTop + tile.height;

    const partTop = Math.max(clampedSy, tileTop);
    const partBottom = Math.min(clampedSy + clampedSh, tileBottom);
    const partH = partBottom - partTop;
    if (partH <= 0) continue;

    const localY = partTop - tileTop;
    const outY = dy + (partTop - clampedSy) * scaleY;
    const outH = partH * scaleY;

    targetCtx.drawImage(
      tile,
      clampedSx,
      localY,
      clampedSw,
      partH,
      dx,
      outY,
      clampedSw * scaleX,
      outH
    );
  }
}

export async function renderPageToCanvas(
  page: ComicPage,
  lang: OcrLanguage,
  contrastMode: 'normal' | 'legacy178' | 'adaptive' = 'normal'
): Promise<HTMLCanvasElement> {
  const tileSet = await renderPageToTiles(page, lang, contrastMode);
  if (tileSet.tiles.length === 1) {
    return tileSet.tiles[0];
  }

  const MAX_SINGLE_H = 14000;
  const scale = tileSet.totalHeight > MAX_SINGLE_H ? MAX_SINGLE_H / tileSet.totalHeight : 1;
  const outW = Math.max(1, Math.round(tileSet.width * scale));
  const outH = Math.max(1, Math.round(tileSet.totalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    drawTileSetRegion(
      tileSet,
      0,
      0,
      tileSet.width,
      tileSet.totalHeight,
      ctx,
      0,
      0,
      outW,
      outH
    );
  }
  return canvas;
}
