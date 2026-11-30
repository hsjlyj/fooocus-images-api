export class ComicError extends Error {}

const MAX_RASTER_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 16 * 1024 * 1024;
const MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const invalidRaster = "接口没有返回可用的静态 PNG、JPEG 或 WebP 图像。";

export function mediaType(response) {
  return response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
}

export async function readBlob(response, limit, message) {
  if (!response.body || Number(response.headers.get("Content-Length")) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new ComicError(message);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        throw new ComicError(message);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, { type: mediaType(response) });
}

function jpegSize(view) {
  if (view.getUint16(0) !== 0xffd8 || view.getUint16(view.byteLength - 2) !== 0xffd9) return;
  let pos = 2;
  while (pos + 4 <= view.byteLength && view.getUint8(pos++) === 0xff) {
    while (pos < view.byteLength && view.getUint8(pos) === 0xff) pos++;
    if (pos + 3 > view.byteLength) return;
    const marker = view.getUint8(pos++);
    const length = view.getUint16(pos);
    if (marker === 0xda || marker === 0xd9 || length < 2 || pos + length > view.byteLength) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length >= 8) return [view.getUint16(pos + 5), view.getUint16(pos + 3)];
      return;
    }
    pos += length;
  }
}

function pngSize(view) {
  if (view.byteLength < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return;
  for (let pos = 33; pos + 12 <= view.byteLength;) {
    const length = view.getUint32(pos);
    const chunk = view.getUint32(pos + 4);
    if (pos + length + 12 > view.byteLength || chunk === 0x6163544c) return; // Reject APNG (acTL).
    if (chunk === 0x49444154) return [view.getUint32(16), view.getUint32(20)];
    pos += length + 12;
  }
}

function webpSize(view) {
  if (view.byteLength < 26 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
      view.getUint32(4, true) + 8 !== view.byteLength) return;
  const length = view.getUint32(16, true);
  if (length + 20 > view.byteLength) return;
  switch (view.getUint32(12)) {
    case 0x56503858: // Extended (VP8X); animated WebP is not a still image.
      if (length === 10 && !(view.getUint8(20) & 2)) {
        return [(view.getUint32(23, true) & 0xffffff) + 1, (view.getUint32(26, true) & 0xffffff) + 1];
      }
      break;
    case 0x5650384c: // Lossless (VP8L).
      if (length >= 5 && view.getUint8(20) === 0x2f) {
        const size = view.getUint32(21, true);
        return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1];
      }
      break;
    case 0x56503820: // Lossy (VP8).
      if (length >= 10 && view.getUint8(23) === 0x9d && view.getUint16(24) === 0x012a) {
        return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
      }
      break;
  }
}

async function rasterSize(blob) {
  if (blob.size < 12) throw new ComicError(invalidRaster);
  const view = new DataView(await blob.arrayBuffer());
  const size = blob.type === "image/png" ? pngSize(view) : blob.type === "image/jpeg" ? jpegSize(view) : webpSize(view);
  if (!size?.every((dimension) => dimension > 0)) throw new ComicError(invalidRaster);
  const [w, h] = size;
  if (w > 8192 || h > 8192 || w * h > MAX_SOURCE_PIXELS) throw new ComicError("返回的图像尺寸过大，浏览器无法安全处理。");
  return size;
}

export async function readRaster(response, maxSide) {
  if (!MIME_TYPES.has(mediaType(response))) {
    void response.body?.cancel().catch(() => {});
    throw new ComicError(invalidRaster);
  }
  const blob = await readBlob(response, MAX_RASTER_BYTES, "返回的图像超过 8 MiB，无法使用。");
  const [w, h] = await rasterSize(blob);
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  let bitmap;
  // One source decode (≤64 MiB), a ≤14 MiB canvas, and ≤13.3 MiB of art plus one replacement.
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: "none", resizeWidth: width, resizeHeight: height, resizeQuality: "high" });
  } catch {
    throw new ComicError("浏览器无法解码返回的图像；请重试或使用较新的浏览器。");
  }
  if (!bitmap.width || !bitmap.height || Math.max(bitmap.width, bitmap.height) > maxSide) {
    bitmap.close();
    throw new ComicError("此浏览器未能安全缩小图像，未保留这次结果。");
  }
  return { blob, bitmap };
}

const WIDTH = 864;
const MAX_HEIGHT = 4096;
const MARGIN = 24;
const GUTTER = 16;
const PAGE_WIDTH = WIDTH - MARGIN * 2;
const REGULAR_WIDTH = (PAGE_WIDTH - GUTTER) / 2;
const fontFamily = 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
const dialogueFont = `28px ${fontFamily}`;
const speakerFont = `bold 23px ${fontFamily}`;
const captionFont = `26px ${fontFamily}`;
const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh") : null;

function wrap(ctx, text, width, font) {
  ctx.font = font;
  const paragraphs = text.trim().replace(/\r\n?/gu, "\n").split("\n");
  const lines = [];
  let line = "";
  const flush = () => {
    if (line.trim()) lines.push(line.trimEnd());
    line = "";
  };
  for (const paragraph of paragraphs) {
    const source = paragraph.trim().replace(/\s+/gu, " ");
    if (!source && paragraphs.length > 1) lines.push("");
    const tokens = words ? Array.from(words.segment(source), ({ segment }) => segment) : source.match(/[A-Za-z0-9]+|./gu) ?? [];
    for (const token of tokens) {
      if (token === " " && !line) continue;
      if (ctx.measureText(line + token).width <= width) {
        line += token;
        continue;
      }
      flush();
      if (token === " ") continue;
      if (ctx.measureText(token).width <= width) {
        line = token;
        continue;
      }
      const units = graphemes ? Array.from(graphemes.segment(token), ({ segment }) => segment) : Array.from(token);
      for (const unit of units) {
        if (line && ctx.measureText(line + unit).width > width) flush();
        line += unit;
      }
    }
    flush();
  }
  return lines;
}

function panelRows(panels) {
  const rows = [];
  for (let i = 0; i < panels.length; i++) {
    const panel = panels[i];
    if (panel.layout === "regular" && panels[i + 1]?.layout === "regular") rows.push([panel, panels[++i]]);
    else rows.push([panel]);
  }
  return rows;
}

function layoutPanel(ctx, panel, names, x, y, width) {
  const artHeight = panel.layout === "wide" ? 458 : width;
  let next = y + artHeight + 13;
  const blocks = panel.text.map((item, index) => {
    const dialogue = item.kind === "dialogue";
    const inset = dialogue ? 26 : 13;
    const left = x + (dialogue && index % 2 ? 21 : 13);
    const w = width - (dialogue ? 34 : 26);
    const label = dialogue ? wrap(ctx, names.get(item.speaker) ?? "对白", w - inset * 2, speakerFont) : [];
    const lines = wrap(ctx, item.text, w - inset * 2, dialogue ? dialogueFont : captionFont);
    const h = 22 + label.length * 30 + lines.length * 35;
    const block = { dialogue, right: index % 2 !== 0, x: left, y: next, w, h, inset, label, lines };
    next += h + (dialogue ? 19 : 12);
    return block;
  });
  return { panel, x, y, width, artHeight, blocks, height: Math.max(artHeight + 13, next - y) };
}

function drawBlock(ctx, { dialogue, right, x, y, w, h, inset, label, lines }) {
  ctx.beginPath();
  if (dialogue && typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, 17);
  else ctx.rect(x, y, w, h);
  ctx.fillStyle = dialogue ? "#fffcf5" : "#f2dfbd";
  ctx.fill();
  ctx.strokeStyle = dialogue ? "#423228" : "#ab8b63";
  ctx.lineWidth = 2;
  ctx.stroke();
  if (dialogue) {
    const tail = right ? x + w - 35 : x + 35;
    const direction = right ? 1 : -1;
    ctx.beginPath();
    ctx.moveTo(tail - 9, y + h - 1);
    ctx.lineTo(tail + direction * 11, y + h + 10);
    ctx.lineTo(tail + 9, y + h - 1);
    ctx.fill();
    ctx.stroke();
  }
  let top = y + 11;
  ctx.textAlign = "left";
  ctx.font = speakerFont;
  ctx.fillStyle = "#922c2e";
  for (const line of label) {
    ctx.fillText(line, x + inset, top, w - inset * 2);
    top += 30;
  }
  ctx.font = dialogue ? dialogueFont : captionFont;
  ctx.fillStyle = "#291e17";
  for (const line of lines) {
    ctx.fillText(line, x + inset, top, w - inset * 2);
    top += 35;
  }
}

function drawArt(ctx, panel, x, y, width, height, placeholder) {
  ctx.fillStyle = "#f0e1ce";
  ctx.fillRect(x, y, width, height);
  if (panel.bitmap) {
    const { bitmap } = panel;
    const scale = Math.min(bitmap.width / width, bitmap.height / height);
    const sw = width * scale;
    const sh = height * scale;
    ctx.drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, x, y, width, height);
  } else {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    ctx.strokeStyle = "#e5d1bb";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let offset = -height; offset < width; offset += 21) {
      ctx.moveTo(x + offset, y + height);
      ctx.lineTo(x + offset + height, y);
    }
    ctx.stroke();
    ctx.fillStyle = "#f9edda";
    ctx.fillRect(x + width / 2 - 126, y + height / 2 - 52, 252, 104);
    ctx.fillStyle = "#69483c";
    ctx.textAlign = "center";
    ctx.font = `bold 34px ${fontFamily}`;
    ctx.fillText(`第 ${panel.id} 格`, x + width / 2, y + height / 2 - 42);
    ctx.font = `23px ${fontFamily}`;
    ctx.fillText(placeholder(panel), x + width / 2, y + height / 2 + 11, 232);
    ctx.restore();
  }
}

export function drawComic(canvas, plan, names, panels, placeholder) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new ComicError("浏览器无法创建漫画画布。仍可展开并阅读分镜文字稿。");
  const title = wrap(ctx, plan.title, PAGE_WIDTH, `bold 48px ${fontFamily}`);
  let y = 60 + title.length * 60;
  const layout = [];
  for (const row of panelRows(panels)) {
    const cards = row.map((panel, index) => {
      const width = panel.layout === "wide" ? PAGE_WIDTH : REGULAR_WIDTH;
      const x = row.length === 1 ? (WIDTH - width) / 2 : MARGIN + index * (width + GUTTER);
      return layoutPanel(ctx, panel, names, x, y, width);
    });
    const height = Math.max(...cards.map((card) => card.height));
    layout.push({ cards, height });
    y += height + GUTTER;
  }
  const height = y + 32;
  const width = Math.floor(WIDTH * Math.min(1, MAX_HEIGHT / height));
  const scale = width / WIDTH;
  const pixelHeight = Math.ceil(height * scale);
  if (scale < 2 / 3 || pixelHeight > MAX_HEIGHT) throw new ComicError("排版后的整页无法在画布尺寸限制内清晰显示；不会下载截断的 PNG。仍可阅读分镜文字稿。");
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingQuality = "high";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = "#fff7e8";
  ctx.fillRect(0, 0, width, pixelHeight);
  ctx.scale(scale, scale);
  ctx.fillStyle = "#922c2e";
  ctx.font = `bold 19px ${fontFamily}`;
  ctx.fillText("分镜工坊  /  故事校样", MARGIN, 17);
  ctx.fillStyle = "#251a12";
  ctx.font = `bold 48px ${fontFamily}`;
  title.forEach((line, index) => ctx.fillText(line, MARGIN, 48 + index * 60, PAGE_WIDTH));
  for (const row of layout) {
    for (const { panel, x, y: top, width, artHeight, blocks } of row.cards) {
      ctx.fillStyle = "#f9edda";
      ctx.fillRect(x, top, width, row.height);
      drawArt(ctx, panel, x, top, width, artHeight, placeholder);
      ctx.strokeStyle = "#39291e";
      ctx.lineWidth = 2;
      ctx.strokeRect(x, top, width, row.height);
      ctx.strokeRect(x, top, width, artHeight);
      for (const block of blocks) drawBlock(ctx, block);
    }
  }
  ctx.fillStyle = "#6e5344";
  ctx.font = `20px ${fontFamily}`;
  ctx.fillText(`全页  /  ${panels.length} 格`, MARGIN, y, PAGE_WIDTH);
}
