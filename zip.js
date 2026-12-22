/** Dependency-free ZIP writer plus a STORE/DEFLATE reader. */
const UTF8 = 0x0800;

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(view, offset, value) { view.setUint16(offset, value, true); }
function u32(view, offset, value) { view.setUint32(offset, value >>> 0, true); }

export function createStoredZip(entries) {
  const encoder = new TextEncoder();
  const files = entries.map((entry) => ({
    name: String(entry.name).replace(/\\/g, '/').replace(/^\/+/, ''),
    data: entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data ?? '')),
  }));
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  for (const file of files) {
    if (!file.name || file.name.split('/').includes('..')) throw new Error('Unsafe ZIP entry name.');
    const nameBytes = encoder.encode(file.name);
    const crc = crc32(file.data);
    const local = new Uint8Array(30 + nameBytes.length + file.data.length);
    const lv = new DataView(local.buffer);
    u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, UTF8); u16(lv, 8, 0);
    u16(lv, 10, 0); u16(lv, 12, 0); u32(lv, 14, crc);
    u32(lv, 18, file.data.length); u32(lv, 22, file.data.length);
    u16(lv, 26, nameBytes.length); u16(lv, 28, 0);
    local.set(nameBytes, 30); local.set(file.data, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    u32(cv, 0, 0x02014b50); u16(cv, 4, 20); u16(cv, 6, 20);
    u16(cv, 8, UTF8); u16(cv, 10, 0); u16(cv, 12, 0); u16(cv, 14, 0);
    u32(cv, 16, crc); u32(cv, 20, file.data.length); u32(cv, 24, file.data.length);
    u16(cv, 28, nameBytes.length); u16(cv, 30, 0); u16(cv, 32, 0);
    u16(cv, 34, 0); u16(cv, 36, 0); u32(cv, 38, 0); u32(cv, 42, localOffset);
    central.set(nameBytes, 46); centralParts.push(central);
    localOffset += local.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  u32(ev, 0, 0x06054b50); u16(ev, 4, 0); u16(ev, 6, 0);
  u16(ev, 8, files.length); u16(ev, 10, files.length);
  u32(ev, 12, centralSize); u32(ev, 16, localOffset); u16(ev, 20, 0);
  const output = new Uint8Array(localOffset + centralSize + end.length);
  let offset = 0;
  for (const part of localParts) { output.set(part, offset); offset += part.length; }
  for (const part of centralParts) { output.set(part, offset); offset += part.length; }
  output.set(end, offset);
  return output;
}

export async function readStoredZip(blobOrBytes) {
  const bytes = blobOrBytes instanceof Uint8Array
    ? blobOrBytes
    : new Uint8Array(await blobOrBytes.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This is not a valid ZIP archive.');
  const count = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const output = new Map();
  let cursor = centralOffset;
  for (let n = 0; n < count; n += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error('Invalid ZIP central directory.');
    const method = view.getUint16(cursor + 10, true);
    if (method !== 0 && method !== 8) throw new Error(`ZIP compression method ${method} is not supported.`);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    if (!name || name.startsWith('/') || name.split(/[\\/]/).includes('..')) throw new Error('ZIP contains an unsafe path.');
    if (uncompressedSize > 1024 * 1024 * 1024) throw new Error(`ZIP entry ${name} is too large to restore safely in the browser.`);
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`Invalid ZIP local header for ${name}.`);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.slice(dataStart, dataStart + compressedSize);
    let data = compressed;
    if (method === 8) {
      if (typeof DecompressionStream !== 'function') throw new Error('This browser cannot restore compressed ZIP entries. Use a Chromium-based browser or import the JSON export.');
      try {
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        data = new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (error) {
        throw new Error(`Could not decompress ZIP entry ${name}: ${error.message || error}`);
      }
    }
    if (data.length !== uncompressedSize || crc32(data) !== crc) throw new Error(`ZIP integrity check failed for ${name}.`);
    output.set(name, data);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return output;
}

export { crc32 };
