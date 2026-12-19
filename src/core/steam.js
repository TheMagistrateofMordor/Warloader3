'use strict';
// Locates Steam, the Warhammer III install, its workshop folder and (on Linux) the Proton prefix.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseVdf, get } = require('./vdf');

const APP_ID = '1142710';
const GAME_DIR_NAME = 'Total War WARHAMMER III';
const IS_WIN = process.platform === 'win32';

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function readVdf(p) {
  try {
    return parseVdf(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function candidateSteamRoots() {
  const home = os.homedir();
  if (IS_WIN) {
    const roots = [];
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8' });
      const m = /SteamPath\s+REG_SZ\s+(.+)/.exec(out);
      if (m) roots.push(m[1].trim());
    } catch { /* no registry entry */ }
    roots.push('C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam');
    return roots;
  }
  return [
    path.join(home, '.local/share/Steam'),
    path.join(home, '.steam/steam'),
    path.join(home, '.steam/root'),
    path.join(home, '.var/app/com.valvesoftware.Steam/.local/share/Steam'),
    path.join(home, 'snap/steam/common/.local/share/Steam'),
  ];
}

function findSteamRoot(override) {
  const list = override ? [override] : candidateSteamRoots();
  for (const r of list) {
    if (exists(path.join(r, 'steamapps'))) {
      try {
        return fs.realpathSync(r);
      } catch {
        return r;
      }
    }
  }
  return null;
}

/** All library folders listed in libraryfolders.vdf (the Steam root is always one). */
function libraryFolders(steamRoot) {
  const libs = [steamRoot];
  const vdf = readVdf(path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'));
  const lf = vdf && get(vdf, 'libraryfolders');
  if (lf) {
    for (const v of Object.values(lf)) {
      const p = typeof v === 'object' ? get(v, 'path') : v;
      if (typeof p === 'string' && p && !libs.some((l) => samePath(l, p))) libs.push(p);
    }
  }
  return libs;
}

function samePath(a, b) {
  const norm = (x) => path.resolve(x).replace(/[\\/]+$/, '');
  return IS_WIN ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** Map Steam compat tool internal names to their folders (compatibilitytools.d and steamapps/common). */
function compatTools(steamRoot, libraries) {
  const tools = {};
  const dirs = [path.join(steamRoot, 'compatibilitytools.d'), '/usr/share/steam/compatibilitytools.d'];
  for (const d of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(d);
    } catch {
      continue;
    }
    for (const e of entries) {
      const dir = path.join(d, e);
      const vdf = readVdf(path.join(dir, 'compatibilitytool.vdf'));
      const ct = vdf && get(get(vdf, 'compatibilitytools'), 'compat_tools');
      if (ct) for (const name of Object.keys(ct)) tools[name] = dir;
      else tools[e] = dir;
    }
  }
  // Valve's own Protons live in steamapps/common; their internal names are e.g. proton_experimental.
  for (const lib of libraries) {
    const common = path.join(lib, 'steamapps', 'common');
    let entries = [];
    try {
      entries = fs.readdirSync(common).filter((e) => /^Proton/i.test(e));
    } catch {
      continue;
    }
    for (const e of entries) {
      const dir = path.join(common, e);
      const internal = e.toLowerCase().replace(/^proton\s*-?\s*/, 'proton_').replace(/[\s.()-]+/g, '').replace(/^proton_(\d)/, 'proton_$1');
      tools[e] = dir;
      tools[internal] = dir;
      const ver = /Proton (\d+)\.(\d+)/.exec(e);
      if (ver) tools[`proton_${ver[1]}${ver[2] === '0' ? '' : ver[2]}`] = dir;
      if (/experimental/i.test(e)) tools.proton_experimental = dir;
      if (/hotfix/i.test(e)) tools.proton_hotfix = dir;
    }
  }
  return tools;
}

/** Which compat tool Steam uses for the game (CompatToolMapping in config.vdf). */
function compatToolFor(steamRoot) {
  const cfg = readVdf(path.join(steamRoot, 'config', 'config.vdf'));
  const steam = get(get(get(get(cfg, 'InstallConfigStore'), 'Software'), 'Valve'), 'Steam');
  const mapping = get(steam, 'CompatToolMapping');
  const entry = get(mapping, APP_ID) || null;
  const def = get(mapping, '0') || null;
  const name = (entry && get(entry, 'name')) || (def && get(def, 'name')) || null;
  return name || null;
}

/** Find everything we need to know about the install. Missing pieces are null. */
function discover(overrides = {}) {
  const steamRoot = findSteamRoot(overrides.steamRoot);
  const info = {
    platform: process.platform,
    steamRoot,
    library: null,
    gameDir: null,
    dataDir: null,
    workshopDir: null,
    workshopAcf: null,
    appManifest: null,
    prefixDir: null,
    appDataDir: null,
    usedModsPath: null,
    exe: null,
    compatTool: null,
    protonDir: null,
    driveMap: [],
    errors: [],
  };
  if (!steamRoot && !overrides.gameDir) {
    info.errors.push('Steam installation not found.');
    return info;
  }
  const libs = steamRoot ? libraryFolders(steamRoot) : [];
  if (overrides.gameDir) {
    info.gameDir = overrides.gameDir;
    info.library = path.resolve(overrides.gameDir, '..', '..', '..');
  } else {
    for (const lib of libs) {
      const g = path.join(lib, 'steamapps', 'common', GAME_DIR_NAME);
      if (exists(path.join(g, 'data'))) {
        info.gameDir = g;
        info.library = lib;
        break;
      }
    }
  }
  if (!info.gameDir) {
    info.errors.push('Total War: WARHAMMER III not found in any Steam library.');
    return info;
  }
  info.dataDir = path.join(info.gameDir, 'data');
  info.exe = path.join(info.gameDir, 'Warhammer3.exe');
  info.usedModsPath = overrides.usedModsPath || path.join(info.gameDir, 'used_mods.txt');
  info.appManifest = path.join(info.library, 'steamapps', `appmanifest_${APP_ID}.acf`);
  info.workshopDir = path.join(info.library, 'steamapps', 'workshop', 'content', APP_ID);
  info.workshopAcf = path.join(info.library, 'steamapps', 'workshop', `appworkshop_${APP_ID}.acf`);

  if (IS_WIN) {
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    info.appDataDir = path.join(appdata, 'The Creative Assembly', 'Warhammer3');
  } else {
    // The prefix lives in the library that holds the game.
    const candidates = [path.join(info.library, 'steamapps', 'compatdata', APP_ID)];
    if (steamRoot) candidates.push(path.join(steamRoot, 'steamapps', 'compatdata', APP_ID));
    info.prefixDir = candidates.find((c) => exists(path.join(c, 'pfx'))) || null;
    if (info.prefixDir) {
      info.appDataDir = path.join(info.prefixDir, 'pfx', 'drive_c', 'users', 'steamuser', 'AppData', 'Roaming', 'The Creative Assembly', 'Warhammer3');
      info.driveMap = driveMap(path.join(info.prefixDir, 'pfx', 'dosdevices'));
    }
    if (steamRoot) {
      info.compatTool = compatToolFor(steamRoot);
      const tools = compatTools(steamRoot, libs);
      if (info.compatTool && tools[info.compatTool]) info.protonDir = tools[info.compatTool];
      info.availableTools = Object.keys(tools);
    }
  }
  if (overrides.appDataDir) info.appDataDir = overrides.appDataDir; // testing: a copy of the game's AppData folder
  return info;
}

/** Wine drive letters -> host paths, longest target first. */
function driveMap(dosdevices) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dosdevices);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^[a-z]:$/i.test(e)) continue;
    try {
      const target = fs.realpathSync(path.join(dosdevices, e));
      out.push({ letter: e[0].toUpperCase(), target });
    } catch { /* dangling link */ }
  }
  out.sort((a, b) => b.target.length - a.target.length);
  return out;
}

/** Convert a host path to the path the game sees (Windows style, forward slashes, as CA writes it). */
function toGamePath(hostPath, info) {
  if (IS_WIN) return hostPath.replace(/\\/g, '/');
  let real = hostPath;
  try {
    real = fs.realpathSync(hostPath);
  } catch { /* keep as is */ }
  for (const d of info.driveMap || []) {
    if (d.target === '/' ) continue;
    if (real === d.target || real.startsWith(d.target + '/')) {
      return `${d.letter}:${real.slice(d.target.length) || '/'}`;
    }
  }
  return `Z:${real}`;
}

/** Inverse of toGamePath, for reading an existing used_mods.txt. */
function fromGamePath(gamePath, info) {
  if (IS_WIN) return gamePath;
  const m = /^([a-zA-Z]):(.*)$/.exec(gamePath.replace(/\\/g, '/'));
  if (!m) return gamePath;
  const letter = m[1].toUpperCase();
  const rest = m[2];
  if (letter === 'Z') return rest;
  const d = (info.driveMap || []).find((x) => x.letter === letter);
  if (d) return path.join(d.target, rest);
  if (letter === 'S' && info.steamRoot) return path.join(info.steamRoot, rest);
  return gamePath;
}

function readAppManifest(info) {
  const vdf = readVdf(info.appManifest);
  const st = get(vdf, 'AppState');
  if (!st) return null;
  return {
    buildId: get(st, 'buildid') || null,
    lastUpdated: Number(get(st, 'LastUpdated')) || null,
    lastPlayed: Number(get(st, 'LastPlayed')) || null,
    stateFlags: Number(get(st, 'StateFlags')) || 0,
  };
}

/** Per workshop item: size, timeupdated, manifest, latest_manifest; plus global flags. */
function readWorkshopAcf(info) {
  const vdf = readVdf(info.workshopAcf);
  const root = get(vdf, 'AppWorkshop');
  const out = { needsUpdate: false, needsDownload: false, items: {} };
  if (!root) return out;
  out.needsUpdate = get(root, 'NeedsUpdate') === '1';
  out.needsDownload = get(root, 'NeedsDownload') === '1';
  out.timeLastAppRan = Number(get(root, 'TimeLastAppRan')) || null;
  const installed = get(root, 'WorkshopItemsInstalled') || {};
  const details = get(root, 'WorkshopItemDetails') || {};
  for (const [id, v] of Object.entries(installed)) {
    const d = details[id] || {};
    out.items[id] = {
      size: Number(get(v, 'size')) || 0,
      timeUpdated: Number(get(v, 'timeupdated')) || 0,
      manifest: get(v, 'manifest') || null,
      latestManifest: get(d, 'latest_manifest') || null,
      timeTouched: Number(get(d, 'timetouched')) || null,
      subscribedBy: get(d, 'subscribedby') || null,
    };
  }
  return out;
}

/** Game version from the FileVersion resource of Warhammer3.exe (best effort). */
function gameVersion(info) {
  try {
    // Read only the PE resource directory, where VS_VERSION_INFO lives.
    const fd = fs.openSync(info.exe, 'r');
    let buf;
    try {
      const dos = Buffer.alloc(64);
      fs.readSync(fd, dos, 0, 64, 0);
      const peOff = dos.readUInt32LE(0x3c);
      const coff = Buffer.alloc(24);
      fs.readSync(fd, coff, 0, 24, peOff);
      const nSections = coff.readUInt16LE(6);
      const optSize = coff.readUInt16LE(20);
      const opt = Buffer.alloc(optSize);
      fs.readSync(fd, opt, 0, optSize, peOff + 24);
      const dirBase = opt.readUInt16LE(0) === 0x20b ? 112 : 96; // PE32+ vs PE32
      const rsrcRva = opt.readUInt32LE(dirBase + 16);
      const rsrcSize = opt.readUInt32LE(dirBase + 20);
      const table = Buffer.alloc(nSections * 40);
      fs.readSync(fd, table, 0, table.length, peOff + 24 + optSize);
      for (let s = 0; s < nSections && rsrcRva; s++) {
        const vsize = table.readUInt32LE(s * 40 + 8);
        const va = table.readUInt32LE(s * 40 + 12);
        const rawPtr = table.readUInt32LE(s * 40 + 20);
        if (rsrcRva < va || rsrcRva >= va + Math.max(vsize, 1)) continue;
        buf = Buffer.alloc(Math.min(rsrcSize, 64 * 1024 * 1024));
        fs.readSync(fd, buf, 0, buf.length, rawPtr + (rsrcRva - va));
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!buf) return null;
    const key = Buffer.from('FileVersion\0', 'utf16le');
    let at = buf.lastIndexOf(key);
    if (at < 0) return null;
    at += key.length;
    while (at < buf.length - 1 && buf.readUInt16LE(at) === 0) at += 2;
    let s = '';
    while (at < buf.length - 1) {
      const c = buf.readUInt16LE(at);
      if (c === 0) break;
      s += String.fromCharCode(c);
      at += 2;
    }
    return s.trim().replace(/,\s*/g, '.') || null;
  } catch {
    return null;
  }
}

const STEAMID64_BASE = 76561197960265728n;

/**
 * The game's launch options (Steam → Properties → Launch options) of the Steam user who signed in last,
 * read from userdata/<account>/config/localconfig.vdf. null when none are set.
 */
function gameLaunchOptions(steamRoot, appId = APP_ID) {
  if (!steamRoot) return null;
  const files = [];
  const users = get(readVdf(path.join(steamRoot, 'config', 'loginusers.vdf')), 'users') || {};
  const recent = Object.keys(users).find((id) => String(get(users[id], 'MostRecent')) === '1');
  if (recent) {
    try { files.push(path.join(steamRoot, 'userdata', String(BigInt(recent) - STEAMID64_BASE), 'config', 'localconfig.vdf')); } catch { /* not a SteamID64 */ }
  }
  // Otherwise (or when that file is missing) the localconfig.vdf that changed last.
  let dirs = [];
  try { dirs = fs.readdirSync(path.join(steamRoot, 'userdata')).filter((d) => /^\d+$/.test(d)); } catch { /* no userdata */ }
  const byTime = dirs
    .map((d) => path.join(steamRoot, 'userdata', d, 'config', 'localconfig.vdf'))
    .map((f) => { try { return { f, t: fs.statSync(f).mtimeMs }; } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.t - a.t)
    .map((x) => x.f);
  for (const f of [...files, ...byTime]) {
    if (!exists(f)) continue;
    const steam = get(get(get(get(readVdf(f), 'UserLocalConfigStore'), 'Software'), 'Valve'), 'Steam');
    const opt = get(get(get(steam, 'apps'), appId), 'LaunchOptions');
    return typeof opt === 'string' && opt.trim() ? opt.trim() : null;
  }
  return null;
}

/** The "manifest" block of a compat tool's toolmanifest.vdf, or null. */
function toolManifest(dir) {
  return get(readVdf(path.join(dir, 'toolmanifest.vdf')), 'manifest') || null;
}

/** Install folder of a Steam app (a tool such as a Steam Linux Runtime) in any library, or null. */
function appInstallDir(appId, libraries) {
  for (const lib of libraries) {
    const acf = readVdf(path.join(lib, 'steamapps', `appmanifest_${appId}.acf`));
    const dir = get(get(acf, 'AppState'), 'installdir');
    if (dir && exists(path.join(lib, 'steamapps', 'common', dir))) return path.join(lib, 'steamapps', 'common', dir);
  }
  return null;
}

/**
 * The Steam Linux Runtime container a Proton build asks for (require_tool_appid in its toolmanifest.vdf),
 * as Steam runs it: { appId, dir, entry, args } where args still hold %verb%. dir and entry are null when
 * that runtime is not installed; the result is null when the Proton build needs none.
 */
function protonRuntime(protonDir, steamRoot) {
  if (!protonDir) return null;
  const m = toolManifest(protonDir);
  const appId = m && get(m, 'require_tool_appid');
  if (!appId) return null;
  const dir = steamRoot ? appInstallDir(String(appId), libraryFolders(steamRoot)) : null;
  if (!dir) return { appId: String(appId), dir: null, entry: null, args: [] };
  const rm = toolManifest(dir);
  const parts = String((rm && get(rm, 'commandline')) || '/_v2-entry-point --verb=%verb% --').trim().split(/\s+/);
  const entry = path.join(dir, parts[0]);
  return { appId: String(appId), dir, name: path.basename(dir), entry: exists(entry) ? entry : null, args: parts.slice(1) };
}

module.exports = {
  APP_ID,
  discover,
  gameLaunchOptions,
  protonRuntime,
  libraryFolders,
  toGamePath,
  fromGamePath,
  readAppManifest,
  readWorkshopAcf,
  gameVersion,
  exists,
};
