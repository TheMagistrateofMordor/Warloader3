'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');

const { Store, reconcile, fromUsedMods, normalizeEntries, usageByPack, pendingWanted } = require('../core/profiles');
const { analyze } = require('../core/analysis');
const { sortAlphabetical, sortSmart, effectiveOrder } = require('../core/sort');
const { buildUsedMods, readUsedMods, writeUsedMods } = require('../core/usedmods');
const { WorkshopCache, CATEGORIES, fetchCollection, parseWorkshopRef, APP_ID } = require('../core/workshop');
const steam = require('../core/steam');
const launcher = require('../core/launcher');
const bisect = require('../core/bisect');
const { listCrashes, groupCrashes, compactCrash, compareSignatures } = require('../core/minidump');
const saves = require('../core/saves');
const history = require('../core/history');
const preflightCheck = require('../core/preflight');
const updates = require('../core/updates');
const profileio = require('../core/profileio');
const { SaveModsCache } = require('../core/savemods');

app.setName('Warloader3');
const CONFIG_DIR = process.env.WARLOADER_CONFIG_DIR || path.join(app.getPath('appData'), 'warloader3');
const CACHE_DIR = path.join(process.env.XDG_CACHE_HOME || path.join(app.getPath('home'), '.cache'), 'warloader3');
const DRY_LAUNCH = process.env.WARLOADER_DRY_LAUNCH === '1';

// ----- log file: what happened, for troubleshooting a real install -----
const LOG_DIR = path.join(CONFIG_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'warloader3.log');
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (p instanceof Error ? p.stack || p.message : typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* logging must never break the app */ }
}
process.on('uncaughtException', (err) => log('uncaught', err));
process.on('unhandledRejection', (err) => log('unhandled rejection', err));

const store = new Store(CONFIG_DIR);
const SAVE_BACKUP_DIR = path.join(CONFIG_DIR, 'save-backups');
const saveMods = new SaveModsCache(); // the mod list each save records in its own header
const workshop = new WorkshopCache(path.join(CACHE_DIR, 'workshop.json'));
let scanResult = null;
let win = null;

function overrides() {
  const s = store.settings;
  return {
    gameDir: s.gameDir || undefined,
    steamRoot: s.steamRoot || undefined,
    usedModsPath: process.env.WARLOADER_USED_MODS || undefined,
    appDataDir: process.env.WARLOADER_APPDATA || undefined,
  };
}

function runScan() {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'scan-worker.js'), {
      workerData: { overrides: overrides(), cacheFile: path.join(CACHE_DIR, 'packs.json') },
    });
    w.on('message', (m) => {
      if (m.type === 'progress' && win) win.webContents.send('scan:progress', m);
      else if (m.type === 'done') resolve(m.result);
      else if (m.type === 'error') reject(new Error(m.message));
    });
    w.on('error', reject);
  });
}

function categoriesFor(m) {
  const meta = store.state.modMeta[m.key] || {};
  if (meta.categories && meta.categories.length) return { categories: meta.categories, categorySource: 'custom' };
  const d = m.workshopId && workshop.items[m.workshopId];
  if (d && d.tags && d.tags.length) return { categories: d.tags, categorySource: 'workshop' };
  return { categories: m.inferred || [], categorySource: 'inferred' };
}

// ---------- thumbnails ----------
// Workshop previews are often 1–2 megapixels; the table shows them at 54×30. Decoded at full size, a few
// hundred of them take hundreds of MB in the renderer, so the table gets small JPEG copies instead.
const THUMB_DIR = path.join(CACHE_DIR, 'thumbs');
const THUMB_WIDTH = 160;
const thumbs = new Map(); // preview path -> thumbnail path, or '' when the image cannot be read here (GIF)
let thumbsRunning = null;

function thumbPath(preview) {
  try {
    const st = fs.statSync(preview);
    const id = crypto.createHash('sha1').update(`${preview}\0${st.size}\0${st.mtimeMs}`).digest('hex').slice(0, 20);
    return path.join(THUMB_DIR, `${id}.jpg`);
  } catch {
    return null;
  }
}

/** Make the missing thumbnails, a few at a time so the window stays responsive; tells the renderer when done. */
function ensureThumbs() {
  if (thumbsRunning || !scanResult) return thumbsRunning;
  thumbsRunning = (async () => {
    fs.mkdirSync(THUMB_DIR, { recursive: true });
    const keep = new Set();
    let made = 0;
    const previews = [...new Set(scanResult.mods.map((m) => m.preview).filter(Boolean))];
    for (let i = 0; i < previews.length; i++) {
      const preview = previews[i];
      const out = thumbPath(preview);
      if (!out) { thumbs.set(preview, ''); continue; }
      keep.add(path.basename(out));
      if (!fs.existsSync(out)) {
        try {
          const img = nativeImage.createFromPath(preview);
          if (img.isEmpty()) { thumbs.set(preview, ''); continue; } // GIF (often animated) named .png
          const { width } = img.getSize();
          const small = width > THUMB_WIDTH ? img.resize({ width: THUMB_WIDTH, quality: 'good' }) : img;
          fs.writeFileSync(out, small.toJPEG(82));
          made++;
        } catch (err) {
          log('thumbnail failed', preview, err);
          thumbs.set(preview, '');
          continue;
        }
        if (made % 8 === 0) await new Promise((r) => setImmediate(r));
      }
      thumbs.set(preview, out);
    }
    // Thumbnails of previews that are gone or changed.
    try {
      for (const f of fs.readdirSync(THUMB_DIR)) if (!keep.has(f)) fs.rmSync(path.join(THUMB_DIR, f), { force: true });
    } catch { /* ignore */ }
    if (made) log('thumbnails made:', made);
    send('thumbs:ready', Object.fromEntries(scanResult.mods.filter((m) => thumbs.has(m.preview)).map((m) => [m.key, thumbs.get(m.preview)])));
  })().finally(() => { thumbsRunning = null; });
  return thumbsRunning;
}

/** What the renderer needs about each mod (no file lists). */
function slimMods() {
  const ws = (scanResult && scanResult.workshopState) || { items: {} };
  return scanResult.mods.map((m) => {
    const d = (m.workshopId && workshop.items[m.workshopId]) || null;
    const acf = (m.workshopId && ws.items[m.workshopId]) || null;
    return {
      key: m.key,
      pack: m.pack,
      source: m.source,
      workshopId: m.workshopId,
      dir: m.dir,
      path: m.path,
      preview: m.preview,
      thumb: m.preview && thumbs.has(m.preview) ? thumbs.get(m.preview) : null,
      previewUrl: d && d.previewUrl,
      title: (d && d.title) || null,
      description: (d && d.description) || '',
      subscriptions: (d && d.subscriptions) || 0,
      type: m.type,
      error: m.error || null,
      packSize: m.packSize || 0,
      dirSize: m.dirSize,
      acfSize: acf ? acf.size : null,
      timeUpdated: (acf && acf.timeUpdated) || (d && d.timeUpdated) || (m.mtime ? Math.round(m.mtime / 1000) : null),
      dependencies: m.dependencies || [],
      fileCount: m.fileCount || 0,
      dbTables: Object.keys(m.dbVersions || {}).length,
      native: m.native || [],
      note: (store.state.modMeta[m.key] || {}).note || '',
      ...categoriesFor(m),
    };
  });
}

function ensureProfile() {
  if (!scanResult || !scanResult.install.gameDir) return;
  if (!store.profileNames().length) {
    // First run: import the current used_mods.txt so nothing the user set up is lost.
    const ws = workshopDirMap(scanResult.usedMods);
    store.upsertProfile('Imported', fromUsedMods(scanResult.usedMods, scanResult.mods, ws), { source: 'used_mods.txt' });
    store.setActive('Imported');
  }
  if (!store.active()) store.setActive(store.profileNames()[0]);
}

/** Map pack name -> workshop id using the working directories of a used_mods.txt. */
function workshopDirMap(used) {
  const out = {};
  if (!scanResult) return out;
  const ids = new Set(used.workingDirs.map((d) => (/(\d+)\/?$/.exec(d) || [])[1]).filter(Boolean));
  for (const m of scanResult.mods) if (m.pack && m.workshopId && ids.has(m.workshopId)) out[m.key] = m.workshopId;
  return out;
}

/** What the UI shows about the mod list a save file records: count and game version, or the error. */
function saveModsSummary(file) {
  const r = saveMods.get(file);
  if (r.error) return { error: r.error };
  return { count: r.mods.length, gameVersion: r.gameVersion, title: r.title };
}

/**
 * New active profile with exactly the mods a save file records, in its load order (auto-sort off, so
 * the order stays as the game loaded it). Returns { name, missing } with the enabled mods not installed.
 */
function profileFromSaveFile(file) {
  const r = saveMods.get(file);
  if (r.error) throw new Error(`Cannot read the mod list of this save: ${r.error}`);
  if (!r.mods.length) throw new Error(r.hasHistory ? 'This save was played without mods.' : 'This save does not record its mods.');
  const ids = {};
  for (const m of r.mods) if (m.workshopId) ids[m.pack.toLowerCase()] = m.workshopId;
  const entries = fromUsedMods({ mods: r.mods.map((m) => m.pack), workingDirs: [] }, scanResult.mods, ids);
  const missing = profileio.missingMods(entries, scanResult.mods);
  // A Steam Cloud copy (CLOCKWORKCLOUD-…) carries the save's real file name inside.
  const label = (r.fileName || path.basename(file)).replace(/\.save$/i, '');
  const name = profileio.uniqueName(`Save ${label}`, (n) => !!store.state.profiles[n]);
  store.upsertProfile(name, entries, { autoSort: false, source: `save ${path.basename(file)}` });
  store.setActive(name);
  log('profile from save', path.basename(file), `${r.mods.length} mods`, `${missing.length} missing`);
  return { name, missing };
}

/** A stored profile's entries as they apply now: newly installed mods added, wanted Workshop items enabled. */
function profileEntries(p) {
  return scanResult ? reconcile(p.entries, scanResult.mods, p.wanted) : p.entries;
}

function profileView(name) {
  const p = store.state.profiles[name];
  if (!p) return null;
  const wanted = scanResult ? pendingWanted(p.wanted, scanResult.mods) : p.wanted || [];
  return { name, entries: profileEntries(p), wanted, collection: p.collection || null, knownGood: p.knownGood || null, autoSort: p.autoSort !== false, updatedAt: p.updatedAt, createdAt: p.createdAt };
}

function stateView() {
  const install = scanResult ? scanResult.install : null;
  return {
    platform: process.platform,
    settings: store.settings,
    profiles: store.profileNames(),
    usage: usageByPack(store.state.profiles),
    active: store.state.activeProfile ? profileView(store.state.activeProfile) : null,
    categories: CATEGORIES,
    install,
    game: scanResult && scanResult.game,
    usedMods: scanResult && { path: install && install.usedModsPath, exists: scanResult.usedMods.exists, count: scanResult.usedMods.mods.length },
    modifiedLog: scanResult && scanResult.modifiedLog && { time: scanResult.modifiedLog.time, count: scanResult.modifiedLog.loaded.length },
    history: scanResult && scanResult.history,
    workshopFetchedAt: workshop.data.fetchedAt,
    mods: scanResult ? slimMods() : [],
    scanMs: scanResult && scanResult.scanMs,
    vanilla: scanResult && { packs: scanResult.vanilla.packs.length, tables: Object.keys(scanResult.vanilla.dbVersions).length },
    configDir: CONFIG_DIR,
    backupDir: path.join(CONFIG_DIR, 'backups'),
    dryLaunch: DRY_LAUNCH,
    steamLaunchOption: launcher.STEAM_LAUNCH_OPTION,
    version: app.getVersion(),
    bisect: bisect.view(store.state.bisect || null),
    gameRunning: launcher.gameRunning(),
    logFile: LOG_FILE,
    saveBackupDir: SAVE_BACKUP_DIR,
    ready: !!(scanResult && scanResult.install.gameDir),
  };
}

function doAnalyze(entries, profileName) {
  const p = profileName && store.state.profiles[profileName];
  const a = analyze(scanResult, normalizeEntries(entries), { knownGood: p && p.knownGood, workshop: workshop.items, wanted: (p && p.wanted) || [], collectionId: p && p.collection ? p.collection.id : null });
  const eff = effectiveOrder(normalizeEntries(entries), scanResult.mods).map((e) => e.pack);
  return { ...a, effectiveOrder: eff };
}

function usedModsFor(entries) {
  const install = scanResult.install;
  const byKey = new Map(scanResult.mods.filter((m) => m.pack).map((m) => [m.key, m]));
  const lines = [];
  const skipped = [];
  for (const e of normalizeEntries(entries)) {
    if (!e.enabled) continue;
    const m = byKey.get(e.pack.toLowerCase());
    if (!m || m.error) {
      skipped.push(e.pack); // a listed pack that is missing makes the game crash at start-up
      continue;
    }
    lines.push({ pack: m.pack, gameDir: m.source === 'workshop' ? steam.toGamePath(m.dir, install) : null });
  }
  return { content: buildUsedMods(lines), skipped, count: lines.length };
}

function hash(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function previewUsedMods(entries) {
  const install = scanResult.install;
  const { content, skipped, count } = usedModsFor(entries);
  let current = null;
  try {
    current = fs.readFileSync(install.usedModsPath, 'utf8');
  } catch { /* none yet */ }
  const cur = current ? readUsedMods(install.usedModsPath).mods : [];
  const next = content.split('\r\n').map((l) => (/^mod "(.*)";$/.exec(l) || [])[1]).filter(Boolean);
  const curSet = new Set(cur.map((x) => x.toLowerCase()));
  const nextSet = new Set(next.map((x) => x.toLowerCase()));
  const lastWritten = store.state.lastWrittenHash || null;
  return {
    path: install.usedModsPath,
    content,
    count,
    skipped,
    unchanged: current === content,
    added: next.filter((x) => !curSet.has(x.toLowerCase())),
    removed: cur.filter((x) => !nextSet.has(x.toLowerCase())),
    orderChanged: cur.join('\n').toLowerCase() !== next.join('\n').toLowerCase(),
    // Changed by something else (CA's launcher, another manager, a text editor) since we last wrote it.
    externalChange: !!current && !!lastWritten && hash(current) !== lastWritten,
    firstWrite: !lastWritten,
  };
}

function doWrite(entries) {
  const install = scanResult.install;
  const { content, skipped, count } = usedModsFor(entries);
  const res = writeUsedMods(install.usedModsPath, content, { backupDir: path.join(CONFIG_DIR, 'backups') });
  store.state.lastWrittenHash = hash(content);
  store.save();
  return { ...res, skipped, count };
}

// ----- launching and watching the game -----
let monitor = null;

/** Back up the newest saves when the game is about to start with a different mod set than last time. */
function maybeBackupSaves(content, { reason, profile, force = false } = {}) {
  const st = store.settings;
  if (!st.backupSaves || !scanResult || !scanResult.install.appDataDir) return null;
  const key = hash(content);
  if (!force && store.state.lastLaunchModsHash === key) return null;
  try {
    const r = saves.backupSaves(scanResult.install.appDataDir, SAVE_BACKUP_DIR, { count: st.saveBackupCount, keepSets: st.saveBackupSets, reason, profile });
    if (r && !r.skipped) log('saves backed up:', r.set.id, `${r.set.files.length} files`, reason);
    return r;
  } catch (err) {
    log('save backup failed', err);
    return { error: String(err.message || err) };
  }
}

/** The launch settings plan() takes, from the user's settings. */
function launchSettings() {
  return { launchOptions: store.settings.steamLaunchOptions !== false, runtime: store.settings.steamRuntime !== false, dgpu: store.settings.dedicatedGpu !== false };
}

async function startGame(entries, { profile = null, bisect: isBisect = false, save = null, preflight = false } = {}) {
  if ((!DRY_LAUNCH || FAKE_GAME) && launcher.gameRunning()) throw new Error('Warhammer III is already running.');
  const method = store.settings.launchMethod;
  const startupArgs = save ? launcher.campaignLoadArgs(save) : [];
  if (save && !saves.listSaves(scanResult.install.appDataDir).some((f) => f.file === save)) throw new Error(`Save not found: ${save}`);
  // The game needs a running Steam client; `steam -applaunch` starts it by itself.
  let steamStarted = false;
  if (!DRY_LAUNCH && method !== 'steam' && store.settings.startSteam && !launcher.steamRunning()) {
    const r = await launcher.startSteam(scanResult.install, { onStatus: (text) => send('launch:status', { text }) });
    steamStarted = r.started;
    log('steam started before launch');
  }
  const { content } = usedModsFor(entries);
  const savesBackup = isBisect || preflight ? null : maybeBackupSaves(content, { reason: 'mod set changed', profile });
  const written = doWrite(entries);
  const res = await launcher.launch(scanResult.install, method, {
    logFile: path.join(CONFIG_DIR, 'logs', 'last-launch.log'),
    dryRun: DRY_LAUNCH,
    startupArgs,
    ...launchSettings(),
  });
  const at = Date.now();
  store.state.lastLaunch = { time: at, profile, method: res.method, bisect: isBisect, save, preflight };
  // Remember the mod set of this session, so saves made during it can be traced back to it.
  const packs = packsOf(content);
  store.state.sessions = [...(store.state.sessions || []), { id: at, start: at, end: null, profile, bisect: isBisect, preflight, packs, dryRun: !!res.dryRun && !FAKE_GAME }].slice(-60);
  if (!preflight) store.state.lastLaunchModsHash = hash(content);
  store.save();
  log('launch', res.dryRun ? '(dry run)' : `pid ${res.pid}`, res.method, `${written.count} mods`, profile ? `profile ${profile}` : '', isBisect ? 'bisect' : '', save ? `save ${save}` : '', preflight ? 'pre-flight' : '', res.applied && res.applied.length ? `with ${res.applied.join('; ')}` : '');
  res.steamStarted = steamStarted;
  res.savesBackup = savesBackup && !savesBackup.skipped && savesBackup.set ? { id: savesBackup.set.id, files: savesBackup.set.files.length } : null;
  if (FAKE_GAME) startFakeGame();
  if (!res.dryRun || FAKE_GAME) watchGame(at, { isBisect, preflight: preflight ? { modsHash: hash(content), profile } : null, gamemode: !!res.gamemode });
  return { written, launch: res };
}

const packsOf = (content) => content.split('\r\n').map((l) => (/^mod "(.*)";$/.exec(l) || [])[1]).filter(Boolean);

// Testing aid: with WARLOADER_DRY_LAUNCH=1 and WARLOADER_FAKE_GAME=1 a stand-in process named Warhammer3.exe
// runs instead of the game, so the exit monitor and the pre-flight check can be exercised.
const FAKE_GAME = DRY_LAUNCH && process.env.WARLOADER_FAKE_GAME === '1';
// Shorter pre-flight timings for automated tests of fake games.
const PF_OPTS = FAKE_GAME && process.env.WARLOADER_PREFLIGHT_TIMEOUT ? { timeoutMs: Number(process.env.WARLOADER_PREFLIGHT_TIMEOUT) } : {};
function startFakeGame() {
  const { spawn } = require('child_process');
  spawn('bash', ['-c', 'exec -a Warhammer3.exe sleep 900'], { detached: true, stdio: 'ignore' }).unref();
}

function luaLogPath() {
  return process.env.WARLOADER_LUA_LOG || (scanResult && scanResult.install.gameDir ? path.join(scanResult.install.gameDir, 'lua_mod_log.txt') : null);
}
function luaLogState() {
  const p = luaLogPath();
  try {
    const st = fs.statSync(p);
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(Math.min(st.size, 4096));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return { mtime: st.mtimeMs, hasModBlock: /Loading Mods/.test(buf.toString('latin1')) };
  } catch {
    return null;
  }
}

/**
 * Poll for the game process; report when it exits, with any crash dump written since the launch.
 * During a pre-flight check the game is closed again once it reached the main menu.
 */
let minimizedForGame = false;
function watchGame(launchedAt, { isBisect = false, preflight = null, gamemode = false } = {}) {
  if (monitor) clearInterval(monitor);
  let seen = false;
  let gamemodeAsked = !gamemode;
  let firstSeen = null;
  let verdict = null; // pre-flight outcome once decided
  let closing = false;
  const newCrash = () => {
    const install = scanResult.install;
    return listCrashes(install.appDataDir, { gameDir: install.gameDir, limit: 5 }).filter((c) => c.mtime >= launchedAt - 2000)[0] || null;
  };
  monitor = setInterval(async () => {
    const running = launcher.gameRunning();
    const now = Date.now();
    if (!gamemodeAsked && running) {
      // The game process itself (Wine shows it as ...\Warhammer3.exe) appears a few seconds after the wrappers.
      const pids = launcher.gamePids();
      if (pids.length) {
        gamemodeAsked = true;
        Promise.all(pids.map((pid) => launcher.requestGamemode(pid)))
          .then((ok) => log('gamemode', ok.every(Boolean) ? 'on for' : 'request failed for', `pids ${pids.join(',')}`))
          .catch((err) => log('gamemode request failed', err));
      }
    }
    if (running && !seen) {
      seen = true;
      firstSeen = now;
      send('game:started', { at: now, preflight: !!preflight });
      // A minimized window is throttled by Chromium (no painting, slow timers): nothing competes with the game.
      if (store.settings.minimizeWhilePlaying !== false && win && !win.isDestroyed() && !win.isMinimized()) {
        win.minimize();
        minimizedForGame = true;
      }
    }
    if (preflight && !verdict && running) {
      const ev = preflightCheck.evaluate({ now, launchedAt, firstSeen, running, luaLog: luaLogState(), crash: null }, PF_OPTS);
      if (ev.state === 'passed') {
        verdict = ev;
        send('preflight:passed', { how: ev.how });
        log('pre-flight passed:', ev.how);
        if (!closing) {
          closing = true;
          launcher.closeGame()
            .then((r) => {
              log('closing the game:', r.closed ? 'done' : 'still running', `pids ${r.pids.join(',') || 'none found'}`);
              if (!r.closed) send('preflight:closeFailed', {});
            })
            .catch((err) => log('closing the game failed', err));
        }
      } else if (ev.state === 'unsure') {
        // Running for minutes without a sign of the menu: could be slow or hung. Leave it to the user.
        verdict = ev;
        send('preflight:unsure', { how: ev.how });
        log('pre-flight unsure:', ev.how);
      }
    }
    if (!running && (seen || now - launchedAt > 120000)) {
      clearInterval(monitor);
      monitor = null;
      if (minimizedForGame && win && !win.isDestroyed() && win.isMinimized()) win.restore();
      minimizedForGame = false;
      // give the crash reporter a moment to finish writing
      setTimeout(() => {
        const install = scanResult.install;
        const crash = newCrash();
        const noCleanExit = install.appDataDir ? fs.existsSync(path.join(install.appDataDir, 'logs', 'no_clean_exit')) : false;
        const ses = (store.state.sessions || []).find((x) => x.start === launchedAt);
        if (ses) {
          ses.end = Date.now();
          store.save();
        }
        let pre = null;
        if (preflight) {
          // A crash dump always fails the check, even when it came while closing the game.
          pre = crash ? { state: 'failed', reason: 'crash', how: 'crash dump' }
            : verdict || preflightCheck.evaluate({ now: Date.now(), launchedAt, firstSeen, running: false, luaLog: luaLogState(), crash: null });
          if (pre.state === 'waiting') pre = { state: 'failed', reason: 'exited', how: 'the game closed before the main menu' };
          // We killed the game at the main menu, so it could not remove its own "did not shut down cleanly"
          // marker. Take away the one this run created, so the next start does not see an unclean exit.
          if (pre.state === 'passed' && closing && noCleanExit) {
            const marker = path.join(install.appDataDir, 'logs', 'no_clean_exit');
            try {
              if (fs.statSync(marker).mtimeMs >= launchedAt - 2000) fs.unlinkSync(marker);
            } catch { /* gone already */ }
          }
          store.state.preflight = { time: Date.now(), modsHash: preflight.modsHash, profile: preflight.profile, state: pre.state, how: pre.how, crash: crash ? compactCrash(crash) : null, launchedAt };
          store.save();
          log('pre-flight result:', pre.state, pre.how);
        }
        log('game exited', seen ? `after ${Math.round((Date.now() - firstSeen) / 1000)} s` : '(never seen)', crash ? `crash ${crash.file} ${crash.signature}` : 'no dump', noCleanExit ? 'no_clean_exit' : '');
        send('game:exited', {
          started: seen,
          durationMs: seen ? Date.now() - firstSeen : 0,
          crash,
          noCleanExit: noCleanExit && !(pre && pre.state === 'passed'), // we closed it ourselves
          bisect: isBisect,
          preflight: pre ? { ...pre, launchedAt } : null,
        });
      }, 2500);
    }
  }, FAKE_GAME ? 1000 : 3000);
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function wrap(fn) {
  return async (_e, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      log('error in', fn.channel || '?', err);
      return { ok: false, error: String((err && err.message) || err) };
    }
  };
}

function registerIpc() {
  const h = (ch, fn) => {
    fn.channel = ch;
    ipcMain.handle(ch, wrap(fn));
  };
  h('state:get', () => stateView());
  h('scan:run', async ({ workshop: fetchWs = true, forceWorkshop = false } = {}) => {
    scanResult = await runScan();
    ensureProfile();
    ensureThumbs();
    let workshopError = null;
    if (fetchWs && store.settings.checkWorkshop) {
      const ids = [...new Set(scanResult.mods.map((m) => m.workshopId).filter(Boolean))];
      try {
        await workshop.refresh(ids, { force: forceWorkshop });
      } catch (err) {
        workshopError = String(err.message || err);
      }
    }
    return { ...stateView(), workshopError };
  });
  h('workshop:refresh', async () => {
    const ids = [...new Set(scanResult.mods.map((m) => m.workshopId).filter(Boolean))];
    await workshop.refresh(ids, { force: true });
    return stateView();
  });
  h('analyze', (entries, name) => doAnalyze(entries, name));
  h('sort', (entries, mode) => {
    const list = normalizeEntries(entries);
    return mode === 'alpha' ? sortAlphabetical(list) : sortSmart(list, scanResult.mods);
  });
  h('profile:save', (name, entries, extra = {}) => {
    const patch = {};
    if (typeof extra.autoSort === 'boolean') patch.autoSort = extra.autoSort;
    store.upsertProfile(name, entries, patch);
    return profileView(name);
  });
  h('profile:create', (name, mode, entries) => {
    if (store.state.profiles[name]) throw new Error(`A profile named ${name} already exists`);
    let list = [];
    if (mode === 'copy') list = entries || [];
    else if (mode === 'usedmods') list = fromUsedMods(scanResult.usedMods, scanResult.mods, workshopDirMap(scanResult.usedMods));
    else list = reconcile([], scanResult.mods);
    const from = mode === 'copy' && store.state.profiles[store.state.activeProfile];
    store.upsertProfile(name, list, from && from.wanted ? { wanted: from.wanted } : {});
    store.setActive(name);
    return stateView();
  });
  h('profile:delete', (name) => {
    store.remove(name);
    ensureProfile();
    return stateView();
  });
  h('profile:rename', (from, to) => {
    store.rename(from, to);
    return stateView();
  });
  h('profile:activate', (name) => {
    store.setActive(name);
    return stateView();
  });
  h('profile:knownGood', (name, entries) => {
    store.upsertProfile(name, entries);
    const ws = scanResult.workshopState.items;
    const mods = {};
    for (const m of scanResult.mods) if (m.pack) mods[m.key] = { timeUpdated: (m.workshopId && ws[m.workshopId] && ws[m.workshopId].timeUpdated) || null, packSize: m.packSize };
    store.setKnownGood(name, { time: Date.now(), mods });
    return profileView(name);
  });
  h('profile:clearKnownGood', (name) => {
    store.setKnownGood(name, null);
    return profileView(name);
  });
  // File dialogs; WARLOADER_FILE_DIALOG answers them with a fixed path (for automated tests).
  const saveDialog = async (opts) => (process.env.WARLOADER_FILE_DIALOG ? { canceled: false, filePath: process.env.WARLOADER_FILE_DIALOG } : dialog.showSaveDialog(win, opts));
  const openDialog = async (opts) => (process.env.WARLOADER_FILE_DIALOG ? { canceled: false, filePaths: [process.env.WARLOADER_FILE_DIALOG] } : dialog.showOpenDialog(win, opts));
  h('profile:export', async (name, entries, opts = {}) => {
    const all = !!opts.all;
    const stamp = new Date().toISOString().slice(0, 10);
    const r = await saveDialog({
      title: all ? 'Export all profiles' : 'Export profile',
      defaultPath: path.join(app.getPath('documents'), all ? `warloader3-profiles-${stamp}.json` : `${name.replace(/[\\/:*?"<>|]/g, '_')}.warloader3.json`),
      filters: [{ name: 'Warloader3 profiles', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    let data;
    if (all) {
      // Unsaved changes of the open profile go along.
      const profiles = { ...store.state.profiles };
      if (name && entries) profiles[name] = { ...(profiles[name] || {}), entries };
      data = profileio.exportAll(profiles, name, slimMods());
    } else {
      data = profileio.exportOne(name, { ...(store.state.profiles[name] || {}), entries }, slimMods());
    }
    fs.writeFileSync(r.filePath, `${JSON.stringify(data, null, 2)}\n`);
    log('exported', all ? `${data.profiles.length} profiles` : `profile ${name}`, 'to', r.filePath);
    return { path: r.filePath, count: all ? data.profiles.length : 1 };
  });
  h('profile:import', async () => {
    const r = await openDialog({
      title: 'Import profiles or a mod list',
      properties: ['openFile'],
      filters: [{ name: 'Warloader3 profiles or used_mods.txt', extensions: ['json', 'txt'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const file = r.filePaths[0];
    const parsed = profileio.parseImport(file, fs.readFileSync(file, 'utf8'));
    const imported = [];
    for (const p of parsed) {
      const name = profileio.uniqueName(p.name, (n) => !!store.state.profiles[n]);
      const entries = p.used ? fromUsedMods(p.used, scanResult.mods, workshopDirMap(p.used)) : p.entries;
      const missing = profileio.missingMods(entries, scanResult.mods).concat(profileio.missingWanted(p.wanted, scanResult.mods));
      store.upsertProfile(name, reconcile(entries, scanResult.mods, p.wanted), { autoSort: p.autoSort, wanted: p.wanted || [], source: `import ${path.basename(file)}` });
      imported.push({ name, missing });
    }
    store.setActive(imported[0].name);
    log('imported', imported.map((x) => x.name).join(', '), 'from', file);
    return { state: stateView(), imported };
  });
  h('profile:importCollection', async (input, opts = {}) => {
    const id = parseWorkshopRef(input);
    if (!id) throw new Error('Paste a Workshop collection link or its id (the number after ?id=)');
    const c = await fetchCollection(id);
    workshop.merge(c.details);
    const built = profileio.fromCollection(c, scanResult.mods, APP_ID);
    const base = String(opts.name || c.title || `Collection ${id}`).trim() || `Collection ${id}`;
    const name = profileio.uniqueName(base, (n) => !!store.state.profiles[n]);
    // Stored in auto-sort order, so the new profile opens without unsaved changes.
    store.upsertProfile(name, sortSmart(reconcile(built.entries, scanResult.mods), scanResult.mods), { autoSort: true, wanted: built.wanted, collection: { id, title: c.title || null }, source: `workshop collection ${id}` });
    store.setActive(name);
    log('imported collection', id, `as ${name}:`, `${built.entries.length} installed packs,`, `${built.wanted.length} not subscribed,`, `${built.unavailable.length} unavailable`);
    return {
      state: stateView(),
      name,
      collection: { id, title: c.title || null, items: c.items.length, nested: c.collections.length },
      installed: built.entries.length,
      missing: built.wanted,
      unavailable: built.unavailable,
    };
  });
  h('profile:forgetWanted', (name, workshopId) => {
    store.forgetWanted(name, workshopId);
    return profileView(name);
  });
  h('usedmods:preview', (entries) => previewUsedMods(entries));
  h('usedmods:write', (name, entries) => {
    if (name) store.upsertProfile(name, entries);
    return doWrite(entries);
  });
  h('launch:info', () => {
    const method = store.settings.launchMethod;
    let planned = null;
    let error = null;
    try {
      const p = launcher.plan(scanResult.install, method, launchSettings());
      planned = { method: p.method, cmd: p.cmd, args: p.args, cwd: p.cwd, notes: p.notes, applied: p.applied };
    } catch (err) {
      error = String(err.message || err);
    }
    return { method, planned, error, steamRunning: launcher.steamRunning(), gameRunning: launcher.gameRunning() };
  });
  h('game:launch', async (name, entries, opts = {}) => {
    if (name) store.upsertProfile(name, entries);
    return startGame(entries, { profile: name, save: opts.save || null });
  });
  h('game:preflight', async (name, entries) => {
    if (name) store.upsertProfile(name, entries);
    return startGame(entries, { profile: name, preflight: true });
  });
  // An 'unsure' check (no sign of the menu) answered by the user after the game closed.
  h('preflight:answer', (launchedAt, menuUp) => {
    const p = store.state.preflight;
    if (!p || p.launchedAt !== launchedAt || p.state !== 'unsure') throw new Error('No open pre-flight check to answer');
    p.state = menuUp ? 'passed' : 'failed';
    p.how = menuUp ? 'main menu came up (your answer)' : 'the game hung before the main menu (your answer)';
    store.save();
    log('pre-flight answered:', p.state);
    return p;
  });
  // The last pre-flight check, and whether it was for exactly this mod set.
  h('preflight:status', (entries) => {
    const p = store.state.preflight;
    if (!p) return null;
    return { ...p, current: p.modsHash === hash(usedModsFor(entries).content) };
  });

  // Continue campaign: the newest save, and how its mod set differs from the profile's.
  h('saves:continueInfo', (entries, file = null) => {
    const list = saves.listSaves(scanResult.install.appDataDir);
    const save = file ? list.find((f) => f.file === file) : list[0];
    if (!save) return null;
    const ses = saves.sessionFor(save.mtime, (store.state.sessions || []).filter((x) => !x.dryRun));
    const mine = packsOf(usedModsFor(entries).content);
    const out = { save: { file: save.file, mtime: save.mtime, size: save.size }, session: null, diff: null, fromSave: null };
    if (ses) {
      out.session = { id: ses.id, start: ses.start, profile: ses.profile, count: ses.packs.length, test: ses.bisect ? 'bisect' : ses.preflight ? 'preflight' : null };
      out.diff = history.diffLists(ses.packs, mine);
    }
    // The save's own record of its mods: the whole truth for saves made outside Warloader3 too.
    const r = saveMods.get(save.path);
    if (!r.error && r.mods.length) {
      out.fromSave = { count: r.mods.length, gameVersion: r.gameVersion };
      if (!ses || ses.packs.length === 0) out.diff = history.diffLists(r.mods.map((m) => m.pack), mine);
    }
    return out;
  });

  // Update watch: mods updated since the game was last played.
  h('updates:get', (entries) => {
    const since = updates.lastPlayed({ modifiedLogTime: scanResult.modifiedLog && scanResult.modifiedLog.time, sessions: store.state.sessions || [] });
    const r = updates.changedSince(since, slimMods(), normalizeEntries(entries));
    return { ...r, dismissed: updates.isDismissed(r, store.state.updatesDismissed) };
  });
  h('updates:dismiss', (entries) => {
    const since = updates.lastPlayed({ modifiedLogTime: scanResult.modifiedLog && scanResult.modifiedLog.time, sessions: store.state.sessions || [] });
    store.state.updatesDismissed = updates.dismissal(updates.changedSince(since, slimMods(), normalizeEntries(entries)));
    store.save();
    return true;
  });
  h('crashes:list', () => listCrashes(scanResult && scanResult.install.appDataDir, { gameDir: scanResult && scanResult.install.gameDir }));
  h('crashes:patterns', () => groupCrashes(listCrashes(scanResult && scanResult.install.appDataDir, { gameDir: scanResult && scanResult.install.gameDir, limit: 200 })));

  // ----- crash bisect -----
  const bview = () => bisect.view(store.state.bisect || null);
  h('bisect:get', () => bview());
  h('bisect:start', (name, entries, opts = {}) => {
    if (store.state.bisect && store.state.bisect.phase !== 'done') throw new Error('A crash bisect is already running. Finish or stop it first.');
    store.upsertProfile(name, entries);
    let target = null;
    if (opts.target) {
      const g = groupCrashes(listCrashes(scanResult.install.appDataDir, { gameDir: scanResult.install.gameDir, limit: 200 })).find((x) => x.signature === opts.target);
      target = { signature: opts.target, label: g ? g.label : opts.target };
    }
    maybeBackupSaves(usedModsFor(entries).content, { reason: 'crash bisect started', profile: name, force: true });
    store.setBisect(bisect.create({ target, profile: name, entries: normalizeEntries(entries), mods: scanResult.mods, vanillaCheck: opts.vanillaCheck !== false, mode: opts.mode || 'startup', focus: Array.isArray(opts.focus) ? opts.focus : null }));
    return bview();
  });
  const bisectEntries = () => {
    const b = store.state.bisect;
    if (!b || !b.step) throw new Error('No crash bisect step to test');
    const p = store.state.profiles[b.profile];
    if (!p) throw new Error(`Profile ${b.profile} no longer exists`);
    return bisect.testEntries(b, profileEntries(p));
  };
  h('bisect:launch', async () => {
    const r = await startGame(bisectEntries(), { bisect: true });
    // Keep the first start of this round: every dump since then belongs to it.
    store.state.bisect.step.launchedAt = store.state.bisect.step.launchedAt || Date.now();
    store.save();
    return { ...r, bisect: bview() };
  });
  h('bisect:write', () => {
    const written = doWrite(bisectEntries());
    store.state.bisect.step.launchedAt = store.state.bisect.step.launchedAt || Date.now();
    store.save();
    return { written, bisect: bview() };
  });
  // The newest crash dump written since this round's game was started (or its used_mods.txt written),
  // compared with the crash being hunted.
  const pendingCrash = () => {
    const b = store.state.bisect;
    if (!b || !b.step || !b.step.launchedAt || !scanResult) return null;
    const used = new Set(b.history.map((h) => h.crash && h.crash.file).filter(Boolean));
    const c = listCrashes(scanResult.install.appDataDir, { gameDir: scanResult.install.gameDir, limit: 5 })
      .find((x) => x.mtime >= b.step.launchedAt - 2000 && !used.has(x.file));
    if (!c) return null;
    const crash = compactCrash(c);
    return { crash, match: b.target ? compareSignatures(b.target.signature, crash.signature) : null, target: b.target };
  };
  h('bisect:pendingCrash', () => pendingCrash());
  h('bisect:record', (outcome, info = {}) => {
    const i = { ...(info || {}) };
    if (i.crash) i.crash = i.crash.label ? i.crash : compactCrash(i.crash);
    else if (outcome === 'crash' || i.attachCrash) {
      const p = pendingCrash();
      if (p) i.crash = p.crash;
    }
    store.setBisect(bisect.record(store.state.bisect, outcome, i));
    return bview();
  });
  h('bisect:setTarget', (signature) => {
    const b = store.state.bisect;
    if (!b) throw new Error('No crash bisect');
    let target = null;
    if (signature) {
      const fromHistory = b.history.map((h) => h.crash).find((c) => c && c.signature === signature);
      const g = groupCrashes(listCrashes(scanResult.install.appDataDir, { gameDir: scanResult.install.gameDir, limit: 200 })).find((x) => x.signature === signature);
      target = { signature, label: (fromHistory && fromHistory.label) || (g && g.label) || signature };
    }
    store.setBisect(bisect.setTarget(b, target));
    return bview();
  });
  h('bisect:undo', () => {
    store.setBisect(bisect.undo(store.state.bisect));
    return bview();
  });
  h('bisect:stop', (opts = {}) => {
    const b = store.state.bisect;
    let written = null;
    if (b && opts.restore) {
      const p = store.state.profiles[b.profile];
      if (p) written = doWrite(profileEntries(p));
    }
    store.setBisect(null);
    return { written };
  });
  h('bisect:narrow', () => {
    store.setBisect(bisect.narrow(store.state.bisect, scanResult.mods));
    return bview();
  });
  h('bisect:cancelNarrow', () => {
    store.setBisect(bisect.cancelNarrow(store.state.bisect));
    return bview();
  });
  h('bisect:partner', () => {
    store.setBisect(bisect.partner(store.state.bisect, scanResult.mods));
    return bview();
  });
  h('bisect:cancelPartner', () => {
    store.setBisect(bisect.cancelPartner(store.state.bisect));
    return bview();
  });
  h('bisect:disableCulprit', (which) => {
    const b = store.state.bisect;
    if (!b || !b.result) throw new Error('No culprit found yet');
    const v = bisect.view(b);
    const list = which && v.disableChoices ? v.disableChoices[which] : v.disablePacks;
    if (!list || !list.length) throw new Error('No culprit found yet');
    const off = new Set(list.map((x) => x.toLowerCase()));
    const p = store.state.profiles[b.profile];
    let entries = p.entries.map((e) => (off.has(e.pack.toLowerCase()) ? { ...e, enabled: false, pin: undefined } : e));
    if (p.autoSort !== false) entries = sortSmart(entries, scanResult.mods);
    store.upsertProfile(b.profile, entries);
    return stateView();
  });

  // ----- save games -----
  h('saves:list', () => {
    const dir = scanResult && scanResult.install.appDataDir;
    const sessions = (store.state.sessions || []).filter((x) => !x.dryRun);
    const withSession = (f) => {
      const ses = saves.sessionFor(f.mtime, sessions);
      const out = { ...f, fileMods: saveModsSummary(f.path) };
      return ses ? { ...out, session: { id: ses.id, start: ses.start, profile: ses.profile, bisect: ses.bisect, count: ses.packs.length } } : out;
    };
    const backups = saves.listBackups(SAVE_BACKUP_DIR).map((b) => ({ ...b, files: b.files.map((f) => ({ ...f, fileMods: saveModsSummary(path.join(b.dir, f.file)) })) }));
    return { dir: saves.savesDir(dir), saves: saves.listSaves(dir).slice(0, 12).map(withSession), backups, backupDir: SAVE_BACKUP_DIR };
  });
  h('saves:backupNow', () => {
    const r = saves.backupSaves(scanResult.install.appDataDir, SAVE_BACKUP_DIR, { count: store.settings.saveBackupCount, keepSets: store.settings.saveBackupSets, reason: 'by hand', profile: store.state.activeProfile });
    if (!r) throw new Error('No saves found');
    return r;
  });
  h('saves:restore', (setId, file) => saves.restoreSave(scanResult.install.appDataDir, SAVE_BACKUP_DIR, setId, file));
  h('saves:sessionProfile', (sessionId) => {
    const ses = (store.state.sessions || []).find((x) => x.id === sessionId);
    if (!ses) throw new Error('That session is no longer remembered');
    const used = { mods: ses.packs, workingDirs: [] };
    const base = `Save set ${new Date(ses.start).toISOString().slice(0, 16).replace('T', ' ')}`;
    let name = base;
    for (let i = 2; store.state.profiles[name]; i++) name = `${base} (${i})`;
    const entries = reconcile(fromUsedMods(used, scanResult.mods, {}), scanResult.mods);
    store.upsertProfile(name, entries, { source: `session ${ses.id}` });
    store.setActive(name);
    return stateView();
  });

  // Profile from the mod list a save records itself: a save in the game's folder, a backed-up save, or
  // (with no arguments) any save file picked in a dialog, e.g. one copied from another PC.
  h('saves:asProfile', async (where = null) => {
    let file;
    if (where && where.backup) {
      if (!/^[\w.-]+$/.test(where.backup) || path.basename(where.file) !== where.file) throw new Error('Invalid backup');
      file = path.join(SAVE_BACKUP_DIR, where.backup, where.file);
    } else if (where && where.file) {
      const save = saves.listSaves(scanResult.install.appDataDir).find((f) => f.file === where.file);
      if (!save) throw new Error(`Save not found: ${where.file}`);
      file = save.path;
    } else {
      const r = await openDialog({
        title: 'Profile from a save file',
        defaultPath: saves.savesDir(scanResult.install.appDataDir) || undefined,
        properties: ['openFile'],
        filters: [{ name: 'Warhammer III saves', extensions: ['save'] }, { name: 'All files', extensions: ['*'] }],
      });
      if (r.canceled || !r.filePaths.length) return null;
      file = r.filePaths[0];
    }
    const res = profileFromSaveFile(file);
    return { state: stateView(), ...res };
  });

  // ----- used_mods.txt history -----
  const usedPath = () => scanResult.install.usedModsPath;
  h('history:list', () => history.listHistory(path.join(CONFIG_DIR, 'backups'), usedPath()));
  h('history:asProfile', (id) => {
    const file = history.resolveVersion(path.join(CONFIG_DIR, 'backups'), usedPath(), id);
    const used = readUsedMods(file);
    const t = id === 'current' ? new Date() : new Date(fs.statSync(file).mtimeMs);
    const base = `Restored ${t.toISOString().slice(0, 16).replace('T', ' ')}`;
    let name = base;
    for (let i = 2; store.state.profiles[name]; i++) name = `${base} (${i})`;
    store.upsertProfile(name, reconcile(fromUsedMods(used, scanResult.mods, workshopDirMap(used)), scanResult.mods), { source: `history ${id}` });
    store.setActive(name);
    return stateView();
  });
  h('history:write', (id) => {
    if (id === 'current') throw new Error('That is the current file');
    const file = history.resolveVersion(path.join(CONFIG_DIR, 'backups'), usedPath(), id);
    const content = fs.readFileSync(file, 'utf8');
    const res = writeUsedMods(usedPath(), content, { backupDir: path.join(CONFIG_DIR, 'backups') });
    store.state.lastWrittenHash = hash(content);
    store.save();
    log('history: wrote back', id);
    return res;
  });

  h('dialog:pickFolder', async (title, current) => {
    const r = await dialog.showOpenDialog(win, { title: title || 'Choose folder', defaultPath: current || app.getPath('home'), properties: ['openDirectory', 'showHiddenFiles'] });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });

  h('settings:set', (patch) => store.setSettings(patch));
  h('modmeta:set', (key, patch) => {
    store.setModMeta(key, patch);
    return slimMods().find((m) => m.key === key) || null;
  });
  h('shell:openPath', (p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('Invalid path');
    return shell.openPath(p);
  });
  h('shell:workshop', (id) => {
    if (!/^\d+$/.test(String(id))) throw new Error('Invalid workshop id');
    return shell.openExternal(`https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`);
  });
  h('shell:workshopSearch', (text) => {
    const q = String(text || '').trim().slice(0, 120);
    if (!q) throw new Error('Nothing to search for');
    return shell.openExternal(`https://steamcommunity.com/workshop/browse/?appid=${APP_ID}&searchtext=${encodeURIComponent(q)}`);
  });
  // Opens the item in the Steam client, where the user is signed in and Subscribe works in one click.
  h('shell:steamPage', (id) => {
    if (!/^\d+$/.test(String(id))) throw new Error('Invalid workshop id');
    return shell.openExternal(`steam://url/CommunityFilePage/${id}`);
  });
  h('clipboard:write', (text) => clipboard.writeText(String(text)));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: '#07110d',
    title: 'Warloader3',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, '..', 'ui', 'index.html'), { hash: process.env.WARLOADER_VIEW || '' });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/steamcommunity\.com\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

const primary = !!process.env.WARLOADER_SCREENSHOT || app.requestSingleInstanceLock();
if (!primary) {
  // Another Warloader3 is open: it gets the focus, this one quits (two would overwrite each other's state).
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.whenReady().then(() => {
  if (!primary) return;
  log(`start ${app.getVersion()} electron ${process.versions.electron} node ${process.versions.node}`, process.env.APPIMAGE ? `appimage ${process.env.APPIMAGE}` : app.getAppPath(), DRY_LAUNCH ? 'DRY' : '');
  Menu.setApplicationMenu(null);
  registerIpc();
  createWindow();
  if (process.env.WARLOADER_SCREENSHOT) {
    // Development aid: save a screenshot once the UI has settled, then quit.
    setTimeout(async () => {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.WARLOADER_SCREENSHOT, img.toPNG());
      app.quit();
    }, Number(process.env.WARLOADER_SCREENSHOT_DELAY || 6000));
  }
});

app.on('window-all-closed', () => app.quit());
