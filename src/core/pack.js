'use strict';
// Reader for Total War: Warhammer III pack files (PFH5 / PFH4).
// Only the header and indexes are read up front; file data is read on demand.

const fs = require('fs');
const zlib = require('zlib');

const PACK_TYPES = ['boot', 'release', 'patch', 'mod', 'movie'];
const FLAG_BIG_HEADER = 0x100;
const FLAG_ENCRYPTED_INDEX = 0x80;
const FLAG_INDEX_TIMESTAMPS = 0x40;
const ZSTD_MAGIC = 0xfd2fb528;
const GUID_MARKER = Buffer.from([0xfd, 0xfe, 0xfc, 0xff]);
const VERSION_MARKER = Buffer.from([0xfc, 0xfd, 0xfe, 0xff]);

function readExact(fd, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const n = fs.readSync(fd, buf, off, length - off, position + off);
    if (n === 0) throw new Error(`unexpected end of file at ${position + off}`);
    off += n;
  }
  return buf;
}

/**
 * Parse the header, dependency list and file index of a pack.
 * Returns { path, preamble, type, flags, timestamp, dependencies[], files[], dataStart, size }
 * where files[] = { name, size, offset, compressed }.
 */
function readPack(path) {
  const fd = fs.openSync(path, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (st.size < 28) throw new Error('file too small to be a pack');
    const head = readExact(fd, 28, 0);
    const preamble = head.toString('latin1', 0, 4);
    if (preamble !== 'PFH5' && preamble !== 'PFH4') {
      throw new Error(`unsupported pack format "${preamble.replace(/[^\x20-\x7e]/g, '?')}"`);
    }
    const flags = head.readUInt32LE(4);
    const depCount = head.readUInt32LE(8);
    const depIndexSize = head.readUInt32LE(12);
    const fileCount = head.readUInt32LE(16);
    const fileIndexSize = head.readUInt32LE(20);
    const timestamp = head.readUInt32LE(24);
    const headerSize = 28 + (flags & FLAG_BIG_HEADER ? 20 : 0);
    const typeId = flags & 0xf;
    const pack = {
      path,
      preamble,
      flags,
      type: PACK_TYPES[typeId] || `unknown(${typeId})`,
      timestamp,
      encrypted: !!(flags & FLAG_ENCRYPTED_INDEX),
      dependencies: [],
      files: [],
      dataStart: headerSize + depIndexSize + fileIndexSize,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
    if (headerSize + depIndexSize + fileIndexSize > st.size) throw new Error('index larger than file');

    const deps = readExact(fd, depIndexSize, headerSize);
    let p = 0;
    for (let i = 0; i < depCount && p < deps.length; i++) {
      const end = deps.indexOf(0, p);
      const stop = end === -1 ? deps.length : end;
      const name = deps.toString('utf8', p, stop);
      if (name) pack.dependencies.push(name);
      p = stop + 1;
    }

    if (pack.encrypted) return pack; // encrypted index (some CA packs); not needed for mods
    const idx = readExact(fd, fileIndexSize, headerSize + depIndexSize);
    const withTs = !!(flags & FLAG_INDEX_TIMESTAMPS);
    const hasCompressFlag = preamble === 'PFH5';
    let offset = pack.dataStart;
    p = 0;
    for (let i = 0; i < fileCount; i++) {
      if (p + 4 > idx.length) throw new Error('truncated file index');
      const size = idx.readUInt32LE(p);
      p += 4;
      if (withTs) p += 4;
      let compressed = false;
      if (hasCompressFlag) compressed = idx[p++] !== 0;
      const end = idx.indexOf(0, p);
      if (end === -1) throw new Error('unterminated file name in index');
      const name = idx.toString('utf8', p, end).replace(/\\/g, '/');
      p = end + 1;
      pack.files.push({ name, size, offset, compressed });
      offset += size;
    }
    return pack;
  } finally {
    fs.closeSync(fd);
  }
}

/** Read (and decompress if needed) a file from a pack. `limit` caps the bytes returned for uncompressed entries. */
function readEntry(packPath, entry, limit) {
  const fd = fs.openSync(packPath, 'r');
  try {
    if (!entry.compressed) {
      const len = limit ? Math.min(limit, entry.size) : entry.size;
      return readExact(fd, len, entry.offset);
    }
    const raw = readExact(fd, entry.size, entry.offset);
    return decompress(raw);
  } finally {
    fs.closeSync(fd);
  }
}

function decompress(raw) {
  if (raw.length < 8) return Buffer.alloc(0);
  const magic = raw.readUInt32LE(4);
  if (magic === ZSTD_MAGIC) return zlib.zstdDecompressSync(raw.subarray(4));
  // LZ4 / LZMA payloads exist in older packs; we only need table headers, so give up gracefully.
  throw new Error('unsupported compression');
}

/** Parse the header of a DB table file: returns { guid, version }. */
function parseDbHeader(buf) {
  let p = 0;
  let guid = null;
  let version = 0;
  if (buf.length >= 6 && buf.subarray(0, 4).equals(GUID_MARKER)) {
    const len = buf.readUInt16LE(4);
    guid = buf.toString('utf16le', 6, 6 + len * 2);
    p = 6 + len * 2;
  }
  if (buf.length >= p + 8 && buf.subarray(p, p + 4).equals(VERSION_MARKER)) {
    version = buf.readUInt32LE(p + 4);
  }
  return { guid, version };
}

/** For db/<table>_tables/<file> returns the table name, otherwise null. */
function dbTableOf(name) {
  const m = /^db\/([^/]+_tables)\/[^/]+$/i.exec(name);
  return m ? m[1].toLowerCase() : null;
}

/** Read the versions of every DB table in a pack: Map(table -> highest version found). */
function dbVersions(pack) {
  const out = new Map();
  for (const f of pack.files) {
    const table = dbTableOf(f.name);
    if (!table) continue;
    let header;
    try {
      header = parseDbHeader(readEntry(pack.path, f, 256));
    } catch {
      continue;
    }
    const prev = out.get(table);
    if (prev === undefined || header.version > prev) out.set(table, header.version);
  }
  return out;
}

module.exports = { readPack, readEntry, parseDbHeader, dbTableOf, dbVersions, PACK_TYPES };
