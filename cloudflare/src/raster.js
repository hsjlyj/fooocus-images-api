import { HttpError } from "./http.js";

export const MAX_RESULT_BYTES = 16 * 1024 * 1024;
export const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const MAX_DIMENSION = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;

export function invalidImage() {
  return new HttpError(502, "上游没有返回可用的 PNG、JPEG 或 WebP 图像。", "invalid_upstream_image");
}

export function imageTooLarge() {
  return new HttpError(502, "上游返回的图像超过工作台的大小限制。", "upstream_image_too_large");
}

export function base64Size(value) {
  if (typeof value !== "string" || !value.length || /[^A-Za-z0-9+/=]/.test(value)) return 0;
  const pad = value.indexOf("=");
  const length = pad === -1 ? value.length : pad;
  if (length % 4 === 1 || (pad !== -1 && (value.length % 4 !== 0 || !/^={1,2}$/.test(value.slice(pad))))) return 0;
  return Math.floor(length * 3 / 4);
}

function jpegDimensions(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Skip metadata segments to the start-of-frame marker. Do not attempt to decode pixels in the Worker.
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset++] === 255) {
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0 || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return null;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return null;
      return [view.getUint16(offset + 5), view.getUint16(offset + 3)];
    }
    offset += length;
  }
  return null;
}

function webpDimensions(bytes, view) {
  const length = view.getUint32(16, true);
  if (20 + length > bytes.length) return null;
  switch (view.getUint32(12)) {
    case 0x56503858: // VP8X
      return length === 10 ? [(view.getUint32(23, true) & 0xffffff) + 1,
        (view.getUint32(26, true) & 0xffffff) + 1] : null;
    case 0x5650384c: { // VP8L
      if (length < 5 || bytes[20] !== 0x2f) return null;
      const size = view.getUint32(21, true);
      return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1];
    }
    case 0x56503820: // VP8
      return length >= 10 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a
        ? [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff] : null;
    default:
      return null;
  }
}

export function rasterType(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let type, dimensions;
  if (bytes.length >= 45 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
      && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
      && view.getUint32(bytes.length - 8) === 0x49454e44) {
    type = "image/png";
    dimensions = [view.getUint32(16), view.getUint32(20)];
  } else if (bytes.length >= 12 && view.getUint16(0) === 0xffd8 && view.getUint16(bytes.length - 2) === 0xffd9) {
    type = "image/jpeg";
    dimensions = jpegDimensions(bytes);
  } else if (bytes.length >= 26 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250
      && view.getUint32(4, true) + 8 === bytes.length) {
    type = "image/webp";
    dimensions = webpDimensions(bytes, view);
  }
  if (!dimensions?.every((size) => size > 0)) throw invalidImage();
  const [width, height] = dimensions;
  if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) throw imageTooLarge();
  return type;
}
