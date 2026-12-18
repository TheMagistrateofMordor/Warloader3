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
  const s = { time: dump.timestamp * 1000, kind: 'Unknown', code: null, where: null, outsideModules: false, detail: '', foreignModules: [] };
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
  if (mod) s.where = `${mod.name}+${hex(e.address - mod.base)}`;
  else {
    s.where = hex(e.address);
    s.outsideModules = true;
  }
  if (e.code === 0xc0000005 && e.params.length >= 2) {
    const op = { 0: 'reading', 1: 'writing', 8: 'executing' }[Number(e.params[0])] || 'accessing';
    const target = e.params[1];
    s.detail = `${op} ${target < 0x10000n ? `NULL+${hex(target)}` : hex(target)}`;
    if (op === 'executing' && !mod) s.detail += ' (code outside every loaded module: typically a broken hook from a native-code mod)';
    else if (target < 0x10000n) s.detail += ' (null pointer: typically a mod referencing a database record that does not exist)';
  }
  return s;
}

/** All dumps in a crash_report folder, newest first, summarised. */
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

module.exports = { readMinidump, summarize, listCrashes };
