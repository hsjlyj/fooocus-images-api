import { crc32, deflateSync } from "node:zlib";

const WIDTH = 512;
const HEIGHT = 512;
const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const CHUNK_OVERHEAD = 12;
const MAX_PADDING_CHUNK = 1024 * 1024;

function writeChunk(out, offset, type, length, data) {
  out.writeUInt32BE(length, offset);
  out.write(type, offset + 4, 4, "ascii");
  data?.copy(out, offset + 8);
  const end = offset + 8 + length;
  out.writeUInt32BE(crc32(out.subarray(offset + 4, end)), end);
  return end + 4;
}

function compressPixels() {
  const stride = 1 + 3 * WIDTH;
  const pixels = Buffer.alloc(stride * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const i = y * stride + 1 + x * 3; // Each row starts with the PNG filter byte (None).
      pixels[i] = x >> 1;
      pixels[i + 1] = y >> 1;
      pixels[i + 2] = ((x ^ y) & 32) ? 224 : 32;
    }
  }
  return deflateSync(pixels);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(WIDTH, 0);
header.writeUInt32BE(HEIGHT, 4);
header[8] = 8;
header[9] = 2; // RGB
const compressed = compressPixels();
const minLength = SIGNATURE.length + header.length + compressed.length + 4 * CHUNK_OVERHEAD;

/** A deterministic 512 × 512 RGB PNG Buffer occupying exactly byteLength bytes on the wire. */
export function largePNG(byteLength = 9 * 1024 * 1024) {
  if (!Number.isSafeInteger(byteLength) || byteLength < minLength || byteLength - minLength > 0x7fffffff) {
    throw new RangeError("PNG fixture size is out of range");
  }
  const png = Buffer.alloc(byteLength);
  SIGNATURE.copy(png);
  let offset = writeChunk(png, SIGNATURE.length, "IHDR", header.length, header);
  offset = writeChunk(png, offset, "IDAT", compressed.length, compressed);
  // Unknown, private ancillary chunks are skipped by decoders. Keep each small for decoder limits.
  let padding = byteLength - offset - CHUNK_OVERHEAD; // Reserve IEND.
  while (padding > MAX_PADDING_CHUNK) {
    const chunkLength = Math.min(MAX_PADDING_CHUNK, padding - CHUNK_OVERHEAD);
    offset = writeChunk(png, offset, "paDd", chunkLength - CHUNK_OVERHEAD);
    padding -= chunkLength;
  }
  offset = writeChunk(png, offset, "paDd", padding - CHUNK_OVERHEAD);
  writeChunk(png, offset, "IEND", 0);
  return png;
}
