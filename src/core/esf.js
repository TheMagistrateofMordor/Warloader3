'use strict';
// Reader for the uncompressed outer part of Total War: Warhammer III saves (ESF, magic ABCA / ABCB).
// A save is an ESF tree whose root holds a small header (save name, game version, mod history) and a
// COMPRESSED_DATA record with the LZMA-compressed campaign. Only the header is read here: the campaign
// record is skipped by its size, so a save of 20+ MB costs a few kilobytes of reading.
//
// Layout (little-endian): u32 magic, u32 0, u32 timestamp, u32 offset of the string tables, root record
// at 16. At that offset: record names (u16 count, u16 length + ASCII), UTF-16 strings and ASCII strings
// (u32 count, then length (u32 in ABCB, u16 in ABCA) + data + u32 key). String values in nodes are u32
// keys into those tables.

const fs = require('fs');

const MAGIC_ABCA = 0xabca;
const MAGIC_ABCB = 0xabcb;
// Saves synced through Steam Cloud ("CLOCKWORKCLOUD-…" files) carry a 259-byte wrapper with the file name.
const CLOUD_WRAPPER = 259;

const FIXED = {
  0x01: 1, 0x02: 1, 0x03: 2, 0x04: 4, 0x05: 8, 0x06: 1, 0x07: 2, 0x08: 4, 0x09: 8, 0x0a: 4, 0x0b: 8,
  0x0c: 8, 0x0d: 12, 0x0e: 4, 0x0f: 4, 0x10: 2, 0x12: 0, 0x13: 0, 0x14: 0, 0x15: 0, 0x16: 1, 0x17: 2,
  0x18: 3, 0x19: 0, 0x1a: 1, 0x1b: 2, 0x1c: 3, 0x1d: 0, 0x21: 4, 0x23: 1, 0x24: 2, 0x25: 4,
};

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

/** Where the ESF data starts: 0, or after a Steam Cloud wrapper. Null when it is no ESF file. */
function esfStart(head) {
  const isMagic = (o) => head.length >= o + 4 && [MAGIC_ABCA, MAGIC_ABCB].includes(head.readUInt32LE(o));
  if (isMagic(0)) return 0;
  if (isMagic(CLOUD_WRAPPER)) return CLOUD_WRAPPER;
  return null;
}

function readTables(buf, wide) {
  let o = 0;
  const u16 = () => { const v = buf.readUInt16LE(o); o += 2; return v; };
  const u32 = () => { const v = buf.readUInt32LE(o); o += 4; return v; };
  const names = [];
  for (let n = u16(); n > 0; n--) {
    const len = u16();
    names.push(buf.toString('latin1', o, o + len));
    o += len;
  }
  const utf16 = new Map();
  for (let n = u32(); n > 0; n--) {
    const len = wide ? u32() : u16();
    const s = buf.toString('utf16le', o, o + len * 2);
    o += len * 2;
    utf16.set(u32(), s);
  }
  const ascii = new Map();
  for (let n = u32(); n > 0; n--) {
    const len = wide ? u32() : u16();
    const s = buf.toString('latin1', o, o + len);
    o += len;
    ascii.set(u32(), s);
  }
  return { names, utf16, ascii };
}

/**
 * Parse nodes from `buf` (positions relative to `base` in the file). Records named in `skip` keep only
 * their size and position. Returns the node list.
 *
 * Nodes: { kind: 'record', name, version, children } | { kind: 'block', name, version, entries: [children] }
 * | { kind: 'value', type, value } | { kind: 'array', type, values } | { kind: 'skipped', name, offset, size }
 */
function parseNodes(buf, start, end, t, skip, isRoot = false) {
  const out = [];
  let o = start;
  const varint = () => {
    let v = 0;
    for (;;) {
      const b = buf[o++];
      v = v * 128 + (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
  };
  const str = (type, key) => (type === 0x0e ? t.utf16.get(key) : t.ascii.get(key)) ?? null;
  while (o < end) {
    const tag = buf[o++];
    if (tag & 0x80) {
      let nameIdx;
      let version;
      if (isRoot || tag & 0x20) {
        nameIdx = buf.readUInt16LE(o);
        version = buf[o + 2];
        o += 3;
      } else {
        version = (tag & 0x1e) >> 1;
        nameIdx = ((tag & 1) << 8) | buf[o++];
      }
      isRoot = false;
      const name = t.names[nameIdx] ?? `#${nameIdx}`;
      const size = varint();
      if (tag & 0x40) {
        const count = varint();
        const blockEnd = o + size;
        const entries = [];
        for (let i = 0; i < count && o < blockEnd; i++) {
          const n = varint();
          entries.push(parseNodes(buf, o, o + n, t, skip));
          o += n;
        }
        o = blockEnd;
        out.push({ kind: 'block', name, version, entries });
      } else if (skip.has(name)) {
        out.push({ kind: 'skipped', name, offset: o, size });
        o += size;
      } else {
        out.push({ kind: 'record', name, version, children: parseNodes(buf, o, o + size, t, skip) });
        o += size;
      }
    } else if (tag & 0x40) {
      const type = tag & 0x3f;
      const size = varint();
      const values = [];
      if (type === 0x0e || type === 0x0f) {
        for (let p = o; p + 4 <= o + size; p += 4) values.push(str(type, buf.readUInt32LE(p)));
      }
      out.push({ kind: 'array', type, size, values });
      o += size;
    } else {
      const n = FIXED[tag];
      if (n === undefined) throw new Error(`unknown ESF type 0x${tag.toString(16)} at ${o - 1}`);
      let value;
      switch (tag) {
        case 0x01: value = buf[o] !== 0; break;
        case 0x02: value = buf.readInt8(o); break;
        case 0x03: value = buf.readInt16LE(o); break;
        case 0x04: value = buf.readInt32LE(o); break;
        case 0x05: value = buf.readBigInt64LE(o); break;
        case 0x06: case 0x16: case 0x23: value = buf[o]; break;
        case 0x07: case 0x17: case 0x24: value = buf.readUInt16LE(o); break;
        case 0x08: case 0x21: case 0x25: value = buf.readUInt32LE(o); break;
        case 0x09: value = buf.readBigUInt64LE(o); break;
        case 0x0a: value = buf.readFloatLE(o); break;
        case 0x0b: value = buf.readDoubleLE(o); break;
        case 0x0e: case 0x0f: value = str(tag, buf.readUInt32LE(o)); break;
        case 0x10: value = buf.readInt16LE(o); break;
        case 0x12: value = true; break;
        case 0x13: value = false; break;
        case 0x14: case 0x19: case 0x1d: value = 0; break;
        case 0x15: value = 1; break;
        case 0x18: value = buf.readUIntBE(o, 3); break; // 24-bit values are big-endian
        case 0x1a: value = buf.readInt8(o); break;
        case 0x1b: value = buf.readInt16LE(o); break;
        case 0x1c: value = buf.readIntBE(o, 3); break;
        default: value = null;
      }
      out.push({ kind: 'value', type: tag, value });
      o += n;
    }
  }
  return out;
}

/**
 * Read the outer tree of a save without the compressed campaign.
 * Returns { magic, timestamp, root, cloudName } where root is the root record node and cloudName the
 * save's file name inside a Steam Cloud copy (else null).
 */
function readSaveHeader(file, { skip = ['COMPRESSED_DATA'] } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = readExact(fd, Math.min(size, CLOUD_WRAPPER + 16), 0);
    const base = esfStart(head);
    if (base === null) throw new Error('not a Total War save (no ESF header)');
    const magic = head.readUInt32LE(base);
    // The Steam Cloud wrapper starts with 3 bytes, then the save's own file name (NUL-padded).
    const cloudName = base === CLOUD_WRAPPER ? head.toString('latin1', 3, CLOUD_WRAPPER).replace(/\0[\s\S]*$/, '') || null : null;
    const timestamp = head.readUInt32LE(base + 8);
    const tablesAt = head.readUInt32LE(base + 12);
    if (base + tablesAt > size) throw new Error('save is truncated');
    const tables = readTables(readExact(fd, size - base - tablesAt, base + tablesAt), magic === MAGIC_ABCB);
    // Read the start of the tree up to the first skipped record; grow the window when it is too small.
    let window = Math.min(64 * 1024, tablesAt);
    for (;;) {
      const buf = readExact(fd, window, base);
      try {
        const root = parseTopLevel(buf, tables, new Set(skip), tablesAt);
        return { magic, timestamp, root, cloudName };
      } catch (err) {
        if (!(err instanceof RangeError) || window >= tablesAt) throw err;
        window = Math.min(Math.max(err.needed || 0, window * 4), tablesAt);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

// The root record spans the whole file; its children are parsed one by one so that a skipped child
// (the compressed campaign) is never read.
function parseTopLevel(buf, t, skip, tablesAt) {
  let o = 16;
  if (!(buf[o] & 0x80)) throw new Error('ESF root is not a record');
  const nameIdx = buf.readUInt16LE(o + 1);
  const version = buf[o + 3];
  o += 4;
  let size = 0;
  for (;;) {
    const b = buf[o++];
    size = size * 128 + (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  const end = Math.min(o + size, tablesAt);
  const children = [];
  while (o < end) {
    const childEnd = nodeEnd(buf, o);
    const name = recordName(buf, o, t);
    if (name && skip.has(name)) {
      children.push({ kind: 'skipped', name, offset: o, size: childEnd - o });
    } else {
      if (childEnd > buf.length) throw Object.assign(new RangeError('beyond window'), { needed: childEnd });
      children.push(...parseNodes(buf, o, childEnd, t, skip));
    }
    o = childEnd;
  }
  return { kind: 'record', name: t.names[nameIdx] ?? `#${nameIdx}`, version, children };
}

function recordName(buf, o, t) {
  const tag = buf[o];
  if (!(tag & 0x80)) return null;
  const idx = tag & 0x20 ? buf.readUInt16LE(o + 1) : ((tag & 1) << 8) | buf[o + 1];
  return t.names[idx] ?? null;
}

// End position of the node at `o`, from its header alone (records and arrays carry their size).
function nodeEnd(buf, o) {
  // A node header is at most 1 + 3 + two varints; ask for a little more window when it is cut off.
  if (o + 16 > buf.length) throw Object.assign(new RangeError('beyond window'), { needed: o + 64 });
  const tag = buf[o++];
  const varint = () => {
    let v = 0;
    for (;;) {
      if (o >= buf.length) throw new RangeError('beyond window');
      const b = buf[o++];
      v = v * 128 + (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
  };
  if (tag & 0x80) {
    o += tag & 0x20 ? 3 : 1;
    const size = varint();
    if (tag & 0x40) varint();
    return o + size;
  }
  if (tag & 0x40) {
    const size = varint();
    return o + size;
  }
  const n = FIXED[tag];
  if (n === undefined) throw new Error(`unknown ESF type 0x${tag.toString(16)}`);
  return o + n;
}

/** First direct child record or block called `name`. */
function child(node, name) {
  return (node.children || []).find((c) => (c.kind === 'record' || c.kind === 'block') && c.name === name) || null;
}

module.exports = { readSaveHeader, parseNodes, readTables, esfStart, child, MAGIC_ABCA, MAGIC_ABCB };
