'use strict';
// Scans the vanilla packs, the loose packs in data/ and the workshop folders.
// Pack summaries are cached by (path, size, mtime) so a rescan only reads what changed.

const fs = require('fs');
const path = require('path');
const { readPack, readEntry, dbVersions, dbTableOf } = require('./pack');
const steam = require('./steam');
const { readUsedMods } = require('./usedmods');

const CACHE_VERSION = 5;
const LUA_SCAN_LIMIT = 32 * 1024 * 1024; // per pack

// Things in Lua that load native code into the game process.
const NATIVE_PATTERNS = [
  { re: /package\s*\.\s*loadlib/, kind: 'package.loadlib' },
  { re: /\bffi\s*\.\s*load\s*\(/, kind: 'ffi.load' },
  { re: /require\s*\(?\s*["'][^"'\n]+\.dll["']/i, kind: 'require of a .dll' },
  { re: /\.\.\s*["']\.dll["']/i, kind: 'builds a .dll file name' },
  { re: /TVqQAAMAAAAEAAAA/, kind: 'base64-encoded Windows executable (MZ header)' },
  { re: /This program cannot be run in DOS mode|kernel32\.dll\0/i, kind: 'embedded Windows executable' },
  { re: /io\s*\.\s*open\s*\([^)\n]*\.dll[^)\n]*["']wb/i, kind: 'writes a .dll to disk' },
];
const NATIVE_FILE = /\.(dll|exe|asi)$/i;
// Libraries that ship with the game (lower case). Anything else next to Warhammer3.exe was added later.
const GAME_DLLS = new Set([
  'eossdk-win64-shipping.dll', 'amd_ags_x64.dll', 'clockwork.release.x64.dll', 'clockwork_crossplatform_eos.release.x64.dll',
  'clockwork_steam.release.x64.dll', 'd3dcompiler_47.dll', 'd3dx11_43.dll', 'icudt67.dll', 'icuin67.dll', 'icuuc67.dll',
  'libled.dll', 'steam_api64.dll', 'galaxy64.dll', 'eossdk-win64-shipping.dll', 'nvngx_dlss.dll', 'libxess.dll',
  'amd_fidelityfx_dx12.dll', 'ffx_fsr2_api_x64.dll', 'ffx_fsr2_api_dx12_x64.dll', 'sl.interposer.dll', 'nvlowlatencyvk.dll',
]);

class PackCache {
  constructor(file) {
    this.file = file;
    this.data = { version: CACHE_VERSION, packs: {} };
    this.dirty = false;
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (d.version === CACHE_VERSION) this.data = d;
    } catch { /* fresh cache */ }
  }
  get(p, st) {
    const e = this.data.packs[p];
    return e && e.size === st.size && e.mtimeMs === st.mtimeMs ? e.summary : null;
  }
  set(p, st, summary) {
    this.data.packs[p] = { size: st.size, mtimeMs: st.mtimeMs, summary };
    this.dirty = true;
  }
  save() {
    if (!this.dirty || !this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data));
    this.dirty = false;
  }
}

function scanNative(pack) {
  const hits = [];
  let budget = LUA_SCAN_LIMIT;
  for (const f of pack.files) {
    if (NATIVE_FILE.test(f.name)) {
      hits.push({ file: f.name, kind: 'native binary inside the pack' });
      continue;
    }
    if (!/\.lua$/i.test(f.name) || budget <= 0) continue;
    let text;
    try {
      const buf = readEntry(pack.path, f, Math.min(f.size, budget));
      budget -= buf.length;
      text = buf.toString('latin1');
    } catch {
      continue;
    }
    for (const p of NATIVE_PATTERNS) if (p.re.test(text)) hits.push({ file: f.name, kind: p.kind });
  }
  return hits;
}

/** Guess a category from pack contents (used when the Workshop tags are unavailable). */
function inferCategories(files) {
  const has = (re) => files.some((f) => re.test(f));
  const cats = new Set();
  const db = files.filter((f) => f.startsWith('db/'));
  if (has(/^script\//i)) cats.add('Script');
  if (has(/^ui\//i)) cats.add('UI');
  if (has(/^db\/(main_units|land_units|units_to_groupings|unit_)/i)) cats.add('Units');
  if (has(/^db\/(campaign_|start_pos|factions_tables|cdir_)/i)) cats.add('Campaign');
  if (has(/^db\/(battle_|projectiles|special_abilit|unit_abilit)/i)) cats.add('Battle');
  if (has(/^(battleterrain|terrain\/tiles|prefabs)\//i)) cats.add('Maps');
  if (has(/^(audio|sounds_packed)\//i) || has(/\.(wem|bnk)$/i)) cats.add('Sound');
  if (!db.length && has(/\.(dds|png|rigid_model_v2|wsmodel|variantmeshdefinition|material)$/i)) cats.add('Graphical');
  if (files.length && files.every((f) => /^text\//i.test(f) || /\.(loc|rpfm_reserved)$/i.test(f))) cats.add('Translation');
  if (!cats.size && db.length) cats.add('Tweak');
  return [...cats];
}

function summarize(packPath, { withNative }) {
  const pack = readPack(packPath);
  const versions = dbVersions(pack);
  return {
    type: pack.type,
    preamble: pack.preamble,
    timestamp: pack.timestamp,
    dependencies: pack.dependencies,
    fileCount: pack.files.length,
    files: pack.files.map((f) => f.name),
    dbVersions: Object.fromEntries(versions),
    native: withNative ? scanNative(pack) : [],
    inferred: inferCategories(pack.files.map((f) => f.name)),
  };
}

function cachedSummary(cache, packPath, opts) {
  const st = fs.statSync(packPath);
  let s = cache.get(packPath, st);
  if (!s) {
    try {
      s = summarize(packPath, opts);
    } catch (err) {
      s = { error: String(err.message || err), files: [], dependencies: [], dbVersions: {}, native: [], inferred: [] };
    }
    cache.set(packPath, st, s);
  }
  return { st, s };
}

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

function vanillaPackNames(dataDir) {
  try {
    const text = fs.readFileSync(path.join(dataDir, 'manifest.txt'), 'utf8');
    return new Set(
      text
        .split(/\r?\n/)
        .map((l) => l.split('\t')[0].trim())
        .filter((n) => /\.pack$/i.test(n))
        .map((n) => n.toLowerCase()),
    );
  } catch {
    return null;
  }
}

/** Parse logs/modified.log: which packs the game actually loaded last time. */
function readModifiedLog(appDataDir) {
  const file = appDataDir && path.join(appDataDir, 'logs', 'modified.log');
  try {
    const st = fs.statSync(file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const loaded = [];
    const unknown = [];
    for (const l of lines) {
      let m;
      if ((m = /^Mod:\s*(.+\.pack)\s*$/i.exec(l))) loaded.push(m[1]);
      else if ((m = /^(.+\.pack)\s+unknown file/i.exec(l))) unknown.push(m[1]);
    }
    return { time: st.mtimeMs, loaded, unknown };
  } catch {
    return null;
  }
}

/** Recent crash dumps and the newest save, used to judge the last session. */
function readSessionHistory(appDataDir) {
  const out = { crashes: [], lastSave: null, cleanExit: null };
  if (!appDataDir) return out;
  try {
    const dir = path.join(appDataDir, 'crash_report');
    out.crashes = fs
      .readdirSync(dir)
      .filter((f) => /\.mdmp$/i.test(f))
      .map((f) => ({ file: f, time: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.time - a.time)
      .slice(0, 20);
  } catch { /* none */ }
  try {
    const dir = path.join(appDataDir, 'save_games');
    for (const f of fs.readdirSync(dir)) {
      const t = fs.statSync(path.join(dir, f)).mtimeMs;
      if (!out.lastSave || t > out.lastSave.time) out.lastSave = { file: f, time: t };
    }
  } catch { /* none */ }
  out.cleanExit = !steam.exists(path.join(appDataDir, 'logs', 'no_clean_exit'));
  return out;
}

/**
 * Full scan. Returns { install, game, vanilla, mods[], usedMods, modifiedLog, history, workshopState, scannedAt }.
 * `onProgress(done, total, label)` is called while scanning.
 */
function scan({ overrides = {}, cacheFile = null, onProgress = () => {} } = {}) {
  const t0 = Date.now();
  const install = steam.discover(overrides);
  const result = {
    install,
    game: null,
    vanilla: { packs: [], dbVersions: {}, dbFiles: [] },
    mods: [],
    usedMods: { exists: false, workingDirs: [], mods: [] },
    modifiedLog: null,
    history: null,
    workshopState: null,
    scannedAt: Date.now(),
  };
  if (!install.gameDir) return result;

  result.game = { ...steam.readAppManifest(install), version: steam.gameVersion(install) };
  result.workshopState = steam.readWorkshopAcf(install);
  result.usedMods = readUsedMods(install.usedModsPath);
  // Working directories in used_mods.txt that no longer exist (unsubscribed / deleted items).
  result.usedMods.missingDirs = result.usedMods.workingDirs.filter((d) => !steam.exists(steam.fromGamePath(d, install)));
  result.modifiedLog = readModifiedLog(install.appDataDir);
  result.history = readSessionHistory(install.appDataDir);

  const cache = new PackCache(cacheFile);
  const manifest = vanillaPackNames(install.dataDir);

  // Work list: data/ packs and workshop packs.
  const jobs = [];
  for (const f of fs.readdirSync(install.dataDir)) {
    if (!/\.pack$/i.test(f)) continue;
    // Without manifest.txt we decide after reading the header: CA packs are not of type "mod".
    const kind = manifest ? (manifest.has(f.toLowerCase()) ? 'vanilla' : 'data') : 'data-or-vanilla';
    jobs.push({ kind, pack: f, file: path.join(install.dataDir, f) });
  }
  let wsDirs = [];
  try {
    wsDirs = fs.readdirSync(install.workshopDir).filter((d) => /^\d+$/.test(d));
  } catch { /* no workshop folder */ }
  for (const id of wsDirs) {
    const dir = path.join(install.workshopDir, id);
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const packs = entries.filter((e) => /\.pack$/i.test(e));
    const pngs = entries.filter((e) => /\.(png|jpe?g)$/i.test(e));
    if (!packs.length) {
      jobs.push({ kind: 'workshop-empty', id, dir });
      continue;
    }
    for (const p of packs) {
      const base = p.replace(/\.pack$/i, '');
      const preview = pngs.find((x) => x.replace(/\.[^.]+$/, '') === base) || pngs[0] || null;
      jobs.push({ kind: 'workshop', id, dir, pack: p, file: path.join(dir, p), preview: preview && path.join(dir, preview), multi: packs.length > 1 });
    }
  }

  const sizes = new Map();
  const vanillaDb = new Map();
  const vanillaDbFiles = new Set();
  let done = 0;
  for (const job of jobs) {
    onProgress(done++, jobs.length, job.pack || job.id);
    if (job.kind === 'workshop-empty') {
      result.mods.push({
        key: `ws:${job.id}`, pack: null, source: 'workshop', workshopId: job.id, dir: job.dir, path: null,
        error: 'Workshop folder contains no .pack file', files: [], dependencies: [], dbVersions: {}, native: [], inferred: [],
      });
      continue;
    }
    const { st, s } = cachedSummary(cache, job.file, { withNative: job.kind !== 'vanilla' });
    if (job.kind === 'data-or-vanilla') job.kind = s.type === 'mod' ? 'data' : 'vanilla';
    if (job.kind === 'vanilla') {
      result.vanilla.packs.push({ pack: job.pack, type: s.type, size: st.size, error: s.error || null });
      for (const [t, v] of Object.entries(s.dbVersions || {})) {
        if (!vanillaDb.has(t) || v > vanillaDb.get(t)) vanillaDb.set(t, v);
      }
      for (const f of s.files || []) if (f.startsWith('db/')) vanillaDbFiles.add(f.toLowerCase());
      continue;
    }
    let dirBytes = null;
    if (job.kind === 'workshop') {
      if (!sizes.has(job.dir)) {
        try {
          sizes.set(job.dir, dirSize(job.dir));
        } catch {
          sizes.set(job.dir, null);
        }
      }
      dirBytes = sizes.get(job.dir);
    }
    result.mods.push({
      key: job.pack.toLowerCase(),
      pack: job.pack,
      source: job.kind === 'workshop' ? 'workshop' : 'data',
      workshopId: job.id || null,
      dir: job.dir || install.dataDir,
      path: job.file,
      preview: job.preview || null,
      multiPackItem: !!job.multi,
      packSize: st.size,
      dirSize: dirBytes,
      mtime: st.mtimeMs,
      ...s,
    });
  }
  onProgress(jobs.length, jobs.length, 'done');
  cache.save();

  try {
    result.foreignDlls = fs.readdirSync(install.gameDir).filter((f) => /\.(dll|asi)$/i.test(f) && !GAME_DLLS.has(f.toLowerCase()));
  } catch {
    result.foreignDlls = [];
  }
  result.vanilla.dbVersions = Object.fromEntries(vanillaDb);
  result.vanilla.dbFiles = [...vanillaDbFiles];
  result.scanMs = Date.now() - t0;
  return result;
}

module.exports = { scan, readModifiedLog, inferCategories, dbTableOf, GAME_DLLS };
