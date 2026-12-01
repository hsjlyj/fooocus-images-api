const MiB = 1024 * 1024;
export const ZIP_MAX_BYTES = 512 * MiB;
export const ZIP_MAX_ENTRIES = 4096;
const MAX_ENTRY = 16 * MiB;
const MAX_NAME = 192;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const UTF8 = 0x0800;
const DOS_DATE = 0x0021; // 1980-01-01, no per-file filesystem timestamps.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});

function validName(name) {
  return typeof name === "string" && name.length <= MAX_NAME && name.split("/").every(part =>
    /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}._-]*$/u.test(part) && !part.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}

async function checksum(blob) {
  let crc = 0xffffffff;
  for (let start = 0; start < blob.size; start += MiB) {
    const bytes = new Uint8Array(await blob.slice(start, start + MiB).arrayBuffer());
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function fixedHeader(view, versionOffset, crc, size, nameLength) {
  view.setUint16(versionOffset, 20, true);
  view.setUint16(versionOffset + 2, UTF8, true);
  view.setUint16(versionOffset + 8, DOS_DATE, true);
  view.setUint32(versionOffset + 10, crc, true);
  view.setUint32(versionOffset + 14, size, true);
  view.setUint32(versionOffset + 18, size, true);
  view.setUint16(versionOffset + 22, nameLength, true);
}

async function readView(blob, offset, length) {
  return new DataView(await blob.slice(offset, offset + length).arrayBuffer());
}

// CRC walks one bounded slice at a time; output parts retain Blobs, never concatenated pixels or byte buffers.
export async function makeZip(entries) {
  const local = [];
  const central = [];
  const names = new Set();
  let localSize = 0;
  let centralSize = 0;
  for await (const { name, blob } of entries) {
    if (!validName(name) || names.has(name) || !(blob instanceof Blob)) throw new Error("ZIP 含无效或重复的文件条目。");
    const path = encoder.encode(name);
    if (path.length > MAX_NAME) throw new Error("ZIP 文件名过长。");
    if (names.size >= ZIP_MAX_ENTRIES || blob.size > MAX_ENTRY ||
        localSize + 30 + path.length + blob.size + centralSize + 46 + path.length + 22 > ZIP_MAX_BYTES) {
      throw new Error("ZIP 超出大小上限（512 MiB，每条 16 MiB，最多 4096 条）。");
    }
    const crc = await checksum(blob);
    const root = new DataView(new ArrayBuffer(30 + path.length));
    root.setUint32(0, LOCAL, true);
    fixedHeader(root, 4, crc, blob.size, path.length);
    new Uint8Array(root.buffer, 30).set(path);
    const index = new DataView(new ArrayBuffer(46 + path.length));
    index.setUint32(0, CENTRAL, true);
    index.setUint16(4, 20, true);
    fixedHeader(index, 6, crc, blob.size, path.length);
    index.setUint32(42, localSize, true);
    new Uint8Array(index.buffer, 46).set(path);
    local.push(root.buffer, blob);
    central.push(index.buffer);
    localSize += root.byteLength + blob.size;
    centralSize += index.byteLength;
    names.add(name);
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, END, true);
  end.setUint16(8, names.size, true);
  end.setUint16(10, names.size, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, localSize, true);
  return new Blob([...local, ...central, end.buffer], { type: "application/zip" });
}

function zipCheck(pass) {
  if (!pass) throw new Error("ZIP 已损坏或不是受支持的未压缩工程备份格式。");
}

// Only the exact, single-disk subset emitted above is accepted: no ZIP64, descriptors,
// compression, hidden prefixes/suffixes, external attributes, extras, or overlapping records.
export async function readZip(blob) {
  zipCheck(blob instanceof Blob && blob.size >= 22);
  if (blob.size > ZIP_MAX_BYTES) throw new Error("ZIP 超过 512 MiB 上限。");
  const end = await readView(blob, blob.size - 22, 22);
  const count = end.getUint16(10, true);
  const size = end.getUint32(12, true);
  const offset = end.getUint32(16, true);
  zipCheck(end.getUint32(0, true) === END && end.getUint32(4, true) === 0 &&
    end.getUint16(8, true) === count && count <= ZIP_MAX_ENTRIES && end.getUint16(20, true) === 0 &&
    size >= count * 47 && size <= count * (46 + MAX_NAME) && offset + size === blob.size - 22);
  const directory = await readView(blob, offset, size);
  const files = new Map();
  let localOffset = 0;
  let index = 0;
  for (let i = 0; i < count; i++) {
    zipCheck(index + 46 <= size && directory.getUint32(index, true) === CENTRAL &&
      directory.getUint16(index + 4, true) === 20 && directory.getUint32(index + 30, true) === 0 &&
      directory.getUint32(index + 34, true) === 0 && directory.getUint32(index + 38, true) === 0 &&
      directory.getUint32(index + 42, true) === localOffset);
    const length = directory.getUint16(index + 28, true);
    const lengthBytes = directory.getUint32(index + 24, true);
    const crc = directory.getUint32(index + 16, true);
    zipCheck(length > 0 && length <= MAX_NAME && index + 46 + length <= size && lengthBytes <= MAX_ENTRY &&
      localOffset + 30 + length + lengthBytes <= offset);
    const path = new Uint8Array(directory.buffer, index + 46, length);
    let name;
    try {
      name = decoder.decode(path);
    } catch {
      zipCheck(false);
    }
    zipCheck(validName(name) && !files.has(name));
    const root = await readView(blob, localOffset, 30 + length);
    zipCheck(root.getUint32(0, true) === LOCAL && root.getUint16(28, true) === 0);
    const expected = new DataView(new ArrayBuffer(30));
    fixedHeader(expected, 4, crc, lengthBytes, length);
    for (let j = 4; j < 28; j++) {
      zipCheck(root.getUint8(j) === expected.getUint8(j) && directory.getUint8(index + j + 2) === expected.getUint8(j));
    }
    zipCheck(path.every((byte, j) => root.getUint8(30 + j) === byte));
    const start = localOffset + 30 + length;
    const body = blob.slice(start, start + lengthBytes);
    zipCheck(await checksum(body) === crc);
    files.set(name, body);
    localOffset = start + lengthBytes;
    index += 46 + length;
  }
  zipCheck(index === size && localOffset === offset);
  return files;
}
