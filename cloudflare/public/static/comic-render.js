export class ComicError extends Error {}

const HEADER_BYTES = 64 * 1024;
const NEED_MORE_HEADER = Symbol("need more raster header");
const MiB = 1024 * 1024;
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

function jpegSize(view, totalBytes) {
  if (view.getUint16(0) !== 0xffd8) return;
  let pos = 2;
  while (pos + 4 <= totalBytes) {
    if (pos >= view.byteLength) return NEED_MORE_HEADER;
    if (view.getUint8(pos++) !== 0xff) return;
    while (pos < view.byteLength && view.getUint8(pos) === 0xff) pos++;
    if (pos + 3 > totalBytes) return;
    if (pos + 3 > view.byteLength) return NEED_MORE_HEADER;
    const marker = view.getUint8(pos++);
    const length = view.getUint16(pos);
    if (marker === 0xda || marker === 0xd9 || length < 2 || pos + length > totalBytes) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return;
      if (pos + 7 > view.byteLength) return NEED_MORE_HEADER;
      return [view.getUint16(pos + 5), view.getUint16(pos + 3)];
    }
    pos += length;
  }
}

function pngSize(view, totalBytes) {
  if (totalBytes < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return;
  for (let pos = 33; pos + 12 <= totalBytes;) {
    if (pos + 8 > view.byteLength) return NEED_MORE_HEADER;
    const length = view.getUint32(pos);
    const chunk = view.getUint32(pos + 4);
    if (pos + length + 12 > totalBytes || chunk === 0x6163544c) return; // Reject APNG (acTL before IDAT).
    if (chunk === 0x49444154) return [view.getUint32(16), view.getUint32(20)];
    pos += length + 12;
  }
}

function webpSize(view, totalBytes) {
  if (totalBytes < 26 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
      view.getUint32(4, true) + 8 !== totalBytes) return;
  const length = view.getUint32(16, true);
  if (length + 20 > totalBytes) return;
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
  const jpeg = blob.type === "image/jpeg";
  const parseSize = jpeg ? jpegSize : blob.type === "image/png" ? pngSize : webpSize;
  let view = new DataView(await blob.slice(0, HEADER_BYTES).arrayBuffer());
  let size = parseSize(view, blob.size);
  // Some valid PNG ancillary chunks or JPEG marker segments put dimensions/animation metadata
  // beyond the prefix. Only then inspect the full Blob, already bounded by the response budget.
  if (size === NEED_MORE_HEADER) {
    view = new DataView(await blob.arrayBuffer());
    size = parseSize(view, blob.size);
  }
  if (!Array.isArray(size) || !size.every((dimension) => dimension > 0)) throw new ComicError(invalidRaster);
  if (jpeg) {
    const footer = view.byteLength === blob.size ? view : new DataView(await blob.slice(-2).arrayBuffer());
    if (footer.getUint16(footer.byteLength - 2) !== 0xffd9) throw new ComicError(invalidRaster);
  }
  const [w, h] = size;
  if (w > 8192 || h > 8192 || w * h > MAX_SOURCE_PIXELS) throw new ComicError("返回的图像尺寸过大，浏览器无法安全处理。");
  return size;
}

export async function readRaster(response, maxSide, byteLimit) {
  if (!MIME_TYPES.has(mediaType(response))) {
    void response.body?.cancel().catch(() => {});
    throw new ComicError(invalidRaster);
  }
  const blob = await readBlob(response, byteLimit, `返回的图像超过 ${byteLimit / MiB} MiB，无法使用。`);
  const bitmap = await decodeRaster(blob, maxSide, byteLimit);
  return { blob, bitmap };
}

export async function decodeRaster(blob, maxSide = 1600, byteLimit = 16 * MiB) {
  if (!(blob instanceof Blob) || !MIME_TYPES.has(blob.type) || blob.size > byteLimit) throw new ComicError(invalidRaster);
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
  return bitmap;
}

const WIDTH = 864;
const MAX_HEIGHT = 4096;
const MARGIN = 24;
const GAP = 16;
const PAGE_WIDTH = WIDTH - MARGIN * 2;
const FONT = 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const dialogueFont = `27px ${FONT}`;
const captionFont = `26px ${FONT}`;
const speakerFont = `bold 22px ${FONT}`;
const titleFont = `bold 46px ${FONT}`;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh") : null;
const startPunct = /^[，。、：；？！…）〕］】》〉」』’”％,.!?;:%)\]}]/u;
const endPunct = /[（〔［【《〈「『‘“([{]$/u;
const latinWord = /^[\p{Script=Latin}\p{N}_]+$/u;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function wrap(ctx, text, width, font) {
  ctx.font = font;
  const units = graphemes ? [...graphemes.segment(text)].map(({ segment }) => segment) : [...text];
  const lines = [];
  for (let i = 0; i < units.length;) {
    let j = i + 1;
    while (j < units.length && ctx.measureText(units.slice(i, j + 1).join("")).width <= width) j++;
    let cut = j;
    while (cut > i + 1 && (startPunct.test(units[cut] ?? "") || endPunct.test(units[cut - 1]) ||
      (latinWord.test(units[cut] ?? "") && latinWord.test(units[cut - 1])))) cut--;
    if (cut === i + 1 && (startPunct.test(units[cut] ?? "") || endPunct.test(units[i]) || latinWord.test(units[i]))) cut = j;
    lines.push(units.slice(i, cut).join(""));
    i = cut;
  }
  return lines;
}

// 3: establish → inset turn → tall landing. 4/5: unequal progression pair; 5 adds a full turn.
function rowsFor(count) {
  const full = (index, h) => [{ index, x: MARGIN, width: PAGE_WIDTH, h }];
  if (count === 3) return [full(0, 334), [{ index: 1, x: MARGIN + 69, width: PAGE_WIDTH - 138, h: 310 }], full(2, 465)];
  const left = count === 4 ? 348 : 422;
  const pair = [{ index: 1, x: MARGIN, width: left, h: 355 },
    { index: 2, x: MARGIN + left + GAP, width: PAGE_WIDTH - left - GAP, h: 355 }];
  return count === 4 ? [full(0, 334), pair, full(3, 465)] : [full(0, 320), pair, full(3, 427), full(4, 360)];
}

function intersects(a, b, gap = 0) {
  return a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
}

function measureBlock(ctx, entry, names, frame, shelf = false) {
  const dialogue = entry.kind === "dialogue";
  const inset = dialogue ? 17 : 12;
  const font = dialogue ? dialogueFont : captionFont;
  const fraction = entry.lettering?.width === "wide" ? .87 : entry.lettering?.width === "narrow" ? .63 : .76;
  const available = Math.floor(frame.width * (shelf ? 1 : fraction)) - 24;
  ctx.font = font;
  const natural = ctx.measureText(entry.text).width;
  ctx.font = speakerFont;
  const name = dialogue ? names.get(entry.speaker) ?? "对白" : "";
  const w = Math.ceil(Math.min(available, Math.max(96, Math.max(natural, ctx.measureText(name).width) + 2 * inset + 2)));
  const label = name ? wrap(ctx, name, w - inset * 2, speakerFont) : [];
  const lines = wrap(ctx, entry.text, w - inset * 2, font);
  const h = 20 + label.length * 27 + lines.length * 34;
  return { dialogue, inset, label, lines, font, w, h };
}

function tailFor(block, target, protectedZones) {
  if (!block.dialogue || !target) return null;
  const { x, y, w, h } = block;
  const candidates = [
    [clamp(target.x, x + 24, x + w - 24), y, 8, 0],
    [clamp(target.x, x + 24, x + w - 24), y + h, 8, 0],
    [x, clamp(target.y, y + 12, y + h - 12), 0, 8],
    [x + w, clamp(target.y, y + 12, y + h - 12), 0, 8],
  ];
  candidates.sort((a, b) => Math.hypot(target.x - a[0], target.y - a[1]) - Math.hypot(target.x - b[0], target.y - b[1]));
  for (const [sx, sy, bx, by] of candidates) {
    const dx = target.x - sx;
    const dy = target.y - sy;
    const distance = Math.hypot(dx, dy);
    if (distance <= 42 || (bx && ((sy === y) !== (dy < 0))) || (by && ((sx === x) !== (dx < 0)))) continue;
    const length = Math.min(45, distance - 42);
    const ex = sx + dx * length / distance;
    const ey = sy + dy * length / distance;
    const bounds = { x: Math.min(sx - bx, ex), y: Math.min(sy - by, ey), w: Math.abs(ex - sx) + 2 * bx, h: Math.abs(ey - sy) + 2 * by };
    if (!protectedZones.some((zone) => intersects(bounds, zone, 2))) return [sx, sy, bx, by, ex, ey, bounds];
  }
  return null;
}

function layoutPanel(ctx, panel, frame, names, warnings) {
  const { x, y, width, h } = frame;
  const lettering = panel.lettering ?? {};
  const points = new Map(panel.positions.map((p) => {
    const anchor = lettering.anchors?.[p.id] ?? p;
    return [p.id, { x: x + width * anchor.x / 100, y: y + h * anchor.y / 100 }];
  }));
  const protectedZones = [...points.values()].map((point) => ({ x: point.x - 32, y: point.y - 36, w: 64, h: 72 }));
  const action = lettering.action;
  if (action?.width && action.height) {
    protectedZones.push({ x: x + width * action.x / 100, y: y + h * action.y / 100,
      w: width * action.width / 100, h: h * action.height / 100 });
  }
  const placed = [];
  let shelfY = y + h + 14;
  let warning = false;
  for (const entry of panel.text) {
    const area = entry.lettering?.placement ?? "auto";
    const block = measureBlock(ctx, entry, names, frame);
    const target = points.get(entry.speaker);
    const left = x + 12;
    const right = x + width - block.w - 12;
    const mid = (left + right) / 2;
    const top = y + 12;
    const bottom = y + h - block.h - 12;
    const previous = placed.at(-1);
    const after = previous ? previous.y + previous.h + 14 : top;
    const occupied = [...protectedZones, ...placed.flatMap((item) => item.tail ? [item, item.tail[6]] : [item])];
    const corners = { tl: [left, top], tr: [right, top], bl: [left, bottom], br: [right, bottom] };
    const candidates = area === "auto" ? [...new Set([top, Math.max(top, after), y + h * .19, y + h * .43, bottom])]
      .sort((a, b) => a - b).flatMap((at) => (target?.x > x + width / 2 ? [right, mid, left] : [left, mid, right]).map((side) => [side, at])) :
      corners[area] ? [corners[area]] : [];
    let usable = false;
    for (const [bx, by] of candidates) {
      Object.assign(block, { x: bx, y: by });
      if (by < after || by > bottom || occupied.some((zone) => intersects(block, zone, 5))) continue;
      const tail = tailFor(block, target, occupied);
      if (block.dialogue && (!tail || tail[6].x < x + 2 || tail[6].x + tail[6].w > x + width - 2 ||
          tail[6].y < y + 2 || tail[6].y + tail[6].h > y + h - 2)) continue;
      block.tail = tail;
      placed.push(block);
      usable = true;
      break;
    }
    if (!usable) {
      // Safety valve: keep every character legible and in sequence instead of covering the action.
      warning ||= area !== "shelf";
      Object.assign(block, measureBlock(ctx, entry, names, frame, true));
      block.x = target ? clamp(target.x - block.w / 2, left, x + width - block.w - 12) : left;
      block.y = shelfY + (block.dialogue && target ? 13 : 0);
      if (block.dialogue && target) {
        const base = clamp(target.x, block.x + 22, block.x + block.w - 22);
        block.tail = [base, block.y, 8, 0, base + clamp(target.x - base, -12, 12), block.y - 11];
      }
      shelfY = block.y + block.h + 12;
      placed.push(block);
    }
  }
  if (warning) warnings.push(`第 ${panel.id} 格：画内文字位置不足或与保护区/读序冲突，已完整移至格底。可缩句、移动框位、调整框宽或选「格底文字区」。`);
  return { ...frame, panel, points, blocks: placed, height: shelfY === y + h + 14 ? h : shelfY - y };
}

function drawBlock(ctx, { dialogue, x, y, w, h, inset, label, lines, font, tail }) {
  ctx.beginPath();
  if (dialogue && typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, 15);
  else ctx.rect(x, y, w, h);
  ctx.fillStyle = dialogue ? "#fffcf5" : "#f3e4c5";
  ctx.strokeStyle = dialogue ? "#38271e" : "#6d503b";
  ctx.lineWidth = 2;
  ctx.fill();
  ctx.stroke();
  if (tail) {
    const [sx, sy, bx, by, ex, ey] = tail;
    ctx.beginPath();
    ctx.moveTo(sx - bx, sy - by);
    ctx.lineTo(ex, ey);
    ctx.lineTo(sx + bx, sy + by);
    ctx.fill();
    ctx.stroke();
  }
  let top = y + 10;
  ctx.font = speakerFont;
  ctx.fillStyle = "#8a272a";
  for (const line of label) {
    ctx.fillText(line, x + inset, top);
    top += 27;
  }
  ctx.font = font;
  ctx.fillStyle = "#291e17";
  for (const line of lines) {
    ctx.fillText(line, x + inset, top);
    top += 34;
  }
}

function drawArt(ctx, { panel, x, y, width, h, points }, placeholder) {
  ctx.fillStyle = "#ede2d1";
  ctx.fillRect(x, y, width, h);
  if (panel.bitmap) {
    const { bitmap } = panel;
    const scale = Math.min(bitmap.width / width, bitmap.height / h);
    const sw = width * scale;
    const sh = h * scale;
    ctx.drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, x, y, width, h);
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, h);
  ctx.clip();
  ctx.strokeStyle = "#ded0bc";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let offset = -h; offset < width; offset += 24) {
    ctx.moveTo(x + offset, y + h);
    ctx.lineTo(x + offset + h, y);
  }
  ctx.stroke();
  ctx.textAlign = "center";
  ctx.font = `bold 20px ${FONT}`;
  for (const [id, point] of points) {
    ctx.fillStyle = "#775443";
    ctx.beginPath();
    ctx.arc(point.x, point.y, 20, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff6e7";
    ctx.fillText(id, point.x, point.y - 12);
  }
  if (!points.size) {
    ctx.fillStyle = "#755441";
    ctx.fillText(placeholder(panel), x + width / 2, y + h / 2);
  }
  ctx.restore();
}

export function drawComic(canvas, plan, names, panels, placeholder, isDraft = panels.some((panel) => !panel.bitmap)) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new ComicError("浏览器无法创建漫画画布。仍可阅读分镜文字稿。");
  const title = wrap(ctx, plan.title, PAGE_WIDTH, titleFont);
  let y = 63 + title.length * 54;
  const layout = [];
  const warnings = [];
  for (const row of rowsFor(panels.length)) {
    const cards = row.map((frame) => layoutPanel(ctx, panels[frame.index], { ...frame, y }, names, warnings));
    const height = Math.max(...cards.map((card) => card.height));
    layout.push(...cards);
    y += height + GAP;
  }
  const height = y + 34;
  if (height > MAX_HEIGHT) throw new ComicError("校样文字太长，无法清晰导出；请缩短分镜文字。没有剪掉任何字。");
  if (canvas.width !== WIDTH) canvas.width = WIDTH;
  if (canvas.height !== height) canvas.height = height;
  ctx.imageSmoothingQuality = "high";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = "#fff7e8";
  ctx.fillRect(0, 0, WIDTH, height);
  ctx.fillStyle = "#922c2e";
  ctx.font = `bold 21px ${FONT}`;
  ctx.fillText(isDraft || warnings.length ? "分镜工坊  /  草稿 · 校样" : "分镜工坊  /  完成页", MARGIN, 17);
  ctx.fillStyle = "#251a12";
  ctx.font = titleFont;
  title.forEach((line, index) => ctx.fillText(line, MARGIN, 47 + index * 54));
  for (const card of layout) {
    const { x, y: top, width, height: cardHeight, h, blocks, panel } = card;
    ctx.fillStyle = "#f9edda";
    ctx.fillRect(x, top, width, cardHeight);
    drawArt(ctx, card, placeholder);
    ctx.strokeStyle = "#39291e";
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, top + 1, width - 2, cardHeight - 2);
    if (cardHeight > h) ctx.strokeRect(x + 1, top + h, width - 2, 1);
    if (!panel.bitmap) {
      const label = `${panel.id} · ${placeholder(panel)}`;
      ctx.font = `bold 18px ${FONT}`;
      ctx.fillStyle = "#633e31";
      ctx.fillRect(x + 7, top + h - 31, ctx.measureText(label).width + 14, 24);
      ctx.fillStyle = "#fff6e7";
      ctx.fillText(label, x + 14, top + h - 30);
    }
    for (const block of blocks) drawBlock(ctx, block);
  }
  ctx.fillStyle = "#6e5344";
  ctx.font = `20px ${FONT}`;
  ctx.fillText(`读序  /  ${panels.map(({ id }) => id).join(" → ")}`, MARGIN, y);
  return { warnings, frames: layout.map(({ panel, x, y, width, height }) => ({ id: panel.id, x, y, width, height })) };
}
