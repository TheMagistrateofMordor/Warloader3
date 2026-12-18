'use strict';
// Minimal Windows minidump (.mdmp) reader: exception record and loaded modules.
// Enough to say what kind of crash it was and in which module it happened.

const fs = require('fs');
const path = require('path');

const STREAM_MODULE_LIST = 4;
const STREAM_EXCEPTION = 6;

const EXCEPTIONS = {
  0xc0000005: 'Access violation',
  0xc000001d: 'Illegal instruction',
  0xc0000094: 'Integer division by zero',
  0xc00000fd: 'Stack overflow',
  0xc0000409: 'Stack buffer overrun (fast fail)',
  0xc0000374: 'Heap corruption',
  0x80000003: 'Breakpoint',
  0xe06d7363: 'C++ exception',
  0xc0000017: 'Out of memory',
  0xc000008e: 'Float divide by zero',
};

function readString(buf, rva) {
  if (rva + 4 > buf.length) return '';
  const len = buf.readUInt32LE(rva);
  return buf.toString('utf16le', rva + 4, Math.min(buf.length, rva + 4 + len));
}

/** Parse a minidump file. Returns null if it is not one. */
function readMinidump(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 32 || buf.toString('latin1', 0, 4) !== 'MDMP') return null;
  const nStreams = buf.readUInt32LE(8);
  const dirRva = buf.readUInt32LE(12);
  const timestamp = buf.readUInt32LE(20);
  const out = { file, timestamp, modules: [], exception: null };
  for (let i = 0; i < nStreams; i++) {
    const at = dirRva + i * 12;
    if (at + 12 > buf.length) break;
    const type = buf.readUInt32LE(at);
    const rva = buf.readUInt32LE(at + 8);
    if (type === STREAM_MODULE_LIST && rva + 4 <= buf.length) {
      const n = buf.readUInt32LE(rva);
      for (let m = 0; m < n; m++) {
        const o = rva + 4 + m * 108;
        if (o + 108 > buf.length) break;
        const base = buf.readBigUInt64LE(o);
        const size = buf.readUInt32LE(o + 8);
        const name = readString(buf, buf.readUInt32LE(o + 20));
        out.modules.push({ base, size, name: name.split(/[\\/]/).pop(), path: name });
      }
    } else if (type === STREAM_EXCEPTION && rva + 32 <= buf.length) {
      const code = buf.readUInt32LE(rva + 8);
      const address = buf.readBigUInt64LE(rva + 24);
      const nParams = buf.readUInt32LE(rva + 32);
      const params = [];
      for (let p = 0; p < Math.min(nParams, 15); p++) params.push(buf.readBigUInt64LE(rva + 40 + p * 8));
      out.exception = { code, address, params };
    }
  }
  return out;
}

function hex(n) {
  return `0x${n.toString(16)}`;
}

/** Plain-language summary of a dump, plus the modules that are not part of Windows/Wine or the game. */
function summarize(dump, { gameDir } = {}) {
  if (!dump) return null;
  const s = { time: dump.timestamp * 1000, kind: 'Unknown', code: null, where: null, module: null, offset: null, access: null, outsideModules: false, detail: '', foreignModules: [], signature: null };
  // Libraries loaded from the game folder that the game does not ship: put there by native-code mods.
  const { GAME_DLLS } = require('./scanner');
  const gameFolder = (gameDir ? path.basename(gameDir) : 'Total War WARHAMMER III').toLowerCase();
  const inGameDir = (m) => m.path && m.path.replace(/\\/g, '/').toLowerCase().includes(`/${gameFolder}/`);
  s.foreignModules = dump.modules
    .filter((m) => /\.(dll|asi)$/i.test(m.name) && inGameDir(m) && !GAME_DLLS.has(m.name.toLowerCase()))
    .map((m) => m.name);
  const e = dump.exception;
  if (!e) return s;
  s.code = hex(e.code);
  s.kind = EXCEPTIONS[e.code] || `Exception ${s.code}`;
  const mod = dump.modules.find((m) => e.address >= m.base && e.address < m.base + BigInt(m.size));
  if (mod) {
    s.module = mod.name;
    s.offset = hex(e.address - mod.base);
    s.where = `${mod.name}+${s.offset}`;
  }
  else {
    s.where = hex(e.address);
    s.outsideModules = true;
  }
  if (e.code === 0xc0000005 && e.params.length >= 2) {
    const op = { 0: 'reading', 1: 'writing', 8: 'executing' }[Number(e.params[0])] || 'accessing';
    s.access = op;
    const target = e.params[1];
    s.detail = `${op} ${target < 0x10000n ? `NULL+${hex(target)}` : hex(target)}`;
    if (op === 'executing' && !mod) s.detail += ' (code outside every loaded module: typically a broken hook from a native-code mod)';
    else if (target < 0x10000n) s.detail += ' (null pointer: typically a mod referencing a database record that does not exist)';
  }
  s.signature = signatureOf(s);
  return s;
}

/** All dumps in a crash_report folder, newest first, summarised. */
// ---------- crash signatures ----------
// Two dumps are "the same crash" when the same exception happens at the same instruction: same module
// and offset (offsets inside a module do not move between runs). Code outside every module (a broken
// hook, jumping into freed memory) lands on a different address each run, so there only the exception
// and the kind of access count.

function signatureOf(s) {
  if (!s || !s.code) return null;
  if (s.outsideModules) return `${s.code}|outside|${s.access || ''}`;
  return `${s.code}|${String(s.module || '').toLowerCase()}+${s.offset}|${s.access || ''}`;
}

/** 'same' | 'similar' (same exception in the same module, elsewhere) | 'different' | null (unknown). */
function compareSignatures(a, b) {
  if (!a || !b) return null;
  if (a === b) return 'same';
  const [ca, wa] = a.split('|');
  const [cb, wb] = b.split('|');
  if (ca === cb && wa.split('+')[0] === wb.split('+')[0]) return 'similar';
  return 'different';
}

/** Short human label for a signature's crash. */
function signatureLabel(c) {
  if (!c) return '';
  if (c.outsideModules) return `${c.kind}, ${c.access || 'running'} code outside every module`;
  return `${c.kind}${c.where ? ` at ${c.where}` : ''}${c.access ? ` (${c.access})` : ''}`;
}

/** Group crash summaries (newest first) by signature: the recurring crash patterns. */
function groupCrashes(list) {
  const groups = new Map();
  for (const c of list) {
    const key = c.signature || `unreadable:${c.file}`;
    if (!groups.has(key)) groups.set(key, { signature: c.signature, label: signatureLabel(c), kind: c.kind, detail: c.detail, count: 0, first: c.mtime, last: c.mtime, files: [], foreignModules: new Set(), common: null, moduleCounts: new Map() });
    const g = groups.get(key);
    g.count++;
    g.first = Math.min(g.first, c.mtime);
    g.last = Math.max(g.last, c.mtime);
    g.files.push(c.file);
    for (const m of new Set(c.foreignModules || [])) {
      g.foreignModules.add(m);
      g.moduleCounts.set(m, (g.moduleCounts.get(m) || 0) + 1);
    }
    // Mod libraries loaded in every crash of this pattern
    const mine = new Set(c.foreignModules || []);
    g.common = g.common === null ? mine : new Set([...g.common].filter((m) => mine.has(m)));
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      foreignModules: [...g.foreignModules],
      commonModules: [...(g.common || [])],
      // Mod libraries by how many of the pattern's dumps had them loaded, most first
      modules: [...g.moduleCounts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      common: undefined,
      moduleCounts: undefined,
    }))
    .sort((a, b) => b.last - a.last);
}

/** The compact form of a crash kept in bisect history. */
function compactCrash(c) {
  if (!c) return null;
  return { file: c.file, mtime: c.mtime, kind: c.kind, where: c.where, detail: c.detail, outsideModules: c.outsideModules, access: c.access, signature: c.signature, label: signatureLabel(c) };
}

function listCrashes(appDataDir, { gameDir, limit = 30 } = {}) {
  const dir = appDataDir && path.join(appDataDir, 'crash_report');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.mdmp$/i.test(f));
  } catch {
    return [];
  }
  return files
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .slice(0, limit)
    .map(({ f, t }) => {
      let summary = null;
      try {
        summary = summarize(readMinidump(path.join(dir, f)), { gameDir });
      } catch { /* unreadable dump */ }
      return { file: f, path: path.join(dir, f), mtime: t, ...(summary || { kind: 'Unreadable dump' }) };
    });
}

module.exports = { signatureOf, compareSignatures, signatureLabel, groupCrashes, compactCrash, readMinidump, summarize, listCrashes };
