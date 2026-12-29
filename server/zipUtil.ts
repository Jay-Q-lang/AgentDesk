import zlib from "node:zlib";

export interface ZipEntryInput {
  name: string;
  data: Buffer | string;
  compress?: boolean;
}

export interface ZipEntryRecord {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function normalizeZipName(name: string): string {
  return name.replace(/\\/g, "/").replace(/^\/+/, "");
}

/**
 * Minimal, zero-dependency ZIP writer (UTF-8 filenames, store or deflate-raw).
 * Compatible with Microsoft Office (DOCX/PPTX/XLSX), Windows Explorer, and standard unzip.
 */
export function createZipBuffer(entries: ZipEntryInput[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = normalizeZipName(entry.name);
    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const checksum = crc32(rawBuf);
    const wantCompress = entry.compress !== false && rawBuf.length > 64;
    const deflated = wantCompress ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const useDeflate = wantCompress && deflated.length < rawBuf.length;
    const payload = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const utf8Flag = 0x0800;

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

const MAX_ZIP_ENTRIES = 2000;
const DEFAULT_MAX_ENTRY_BYTES = 10 * 1024 * 1024; // 10 MB safety cap per entry

/**
 * Minimal, safe, zero-dependency ZIP reader for OOXML (PPTX/DOCX/XLSX).
 * Enforces entry count and uncompressed byte caps to prevent zip-bomb DoS.
 */
export class ZipReader {
  private readonly buf: Buffer;
  private readonly entries = new Map<string, ZipEntryRecord>();

  constructor(buf: Buffer) {
    this.buf = buf;
    this.parseCentralDirectory();
  }

  private parseCentralDirectory(): void {
    // Locate EOCD signature (0x06054b50) scanning backwards (max 64KB comment + 22)
    const minPos = Math.max(0, this.buf.length - 65557);
    let eocdPos = -1;
    for (let i = this.buf.length - 22; i >= minPos; i--) {
      if (this.buf.readUInt32LE(i) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) {
      throw new Error("无效的 ZIP/Office 文档（未找到目录尾）");
    }

    const totalEntries = this.buf.readUInt16LE(eocdPos + 10);
    const cdSize = this.buf.readUInt32LE(eocdPos + 12);
    const cdOffset = this.buf.readUInt32LE(eocdPos + 16);
    if (cdOffset + cdSize > this.buf.length) {
      throw new Error("ZIP 目录偏移越界");
    }

    let pos = cdOffset;
    const limit = Math.min(totalEntries, MAX_ZIP_ENTRIES);
    for (let idx = 0; idx < limit && pos + 46 <= cdOffset + cdSize; idx++) {
      if (this.buf.readUInt32LE(pos) !== 0x02014b50) break;
      const compressionMethod = this.buf.readUInt16LE(pos + 10);
      const compressedSize = this.buf.readUInt32LE(pos + 20);
      const uncompressedSize = this.buf.readUInt32LE(pos + 24);
      const nameLen = this.buf.readUInt16LE(pos + 28);
      const extraLen = this.buf.readUInt16LE(pos + 30);
      const commentLen = this.buf.readUInt16LE(pos + 32);
      const localHeaderOffset = this.buf.readUInt32LE(pos + 42);
      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > this.buf.length) break;
      const name = normalizeZipName(this.buf.subarray(nameStart, nameEnd).toString("utf8"));
      this.entries.set(name, {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      pos = nameEnd + extraLen + commentLen;
    }
  }

  listEntries(): string[] {
    return Array.from(this.entries.keys());
  }

  has(name: string): boolean {
    return this.entries.has(normalizeZipName(name));
  }

  readEntry(name: string, maxBytes = DEFAULT_MAX_ENTRY_BYTES): Buffer | null {
    const rec = this.entries.get(normalizeZipName(name));
    if (!rec) return null;
    if (rec.uncompressedSize > maxBytes) {
      throw new Error(`文档内部条目过大 (${rec.name}, ${Math.round(rec.uncompressedSize / 1024)} KB)`);
    }
    const lh = rec.localHeaderOffset;
    if (lh + 30 > this.buf.length || this.buf.readUInt32LE(lh) !== 0x04034b50) {
      throw new Error(`损坏的 ZIP 局部头 (${rec.name})`);
    }
    const nameLen = this.buf.readUInt16LE(lh + 26);
    const extraLen = this.buf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + nameLen + extraLen;
    const dataEnd = dataStart + rec.compressedSize;
    if (dataEnd > this.buf.length) {
      throw new Error(`ZIP 条目数据截断 (${rec.name})`);
    }
    const slice = this.buf.subarray(dataStart, dataEnd);
    if (rec.compressionMethod === 0) {
      return Buffer.from(slice);
    }
    if (rec.compressionMethod === 8) {
      return zlib.inflateRawSync(slice, { maxOutputLength: maxBytes });
    }
    throw new Error(`不支持的 ZIP 压缩方式 (${rec.compressionMethod})`);
  }

  readText(name: string, maxBytes = DEFAULT_MAX_ENTRY_BYTES): string | null {
    const buf = this.readEntry(name, maxBytes);
    return buf ? buf.toString("utf8") : null;
  }
}
