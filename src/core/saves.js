'use strict';
// Save-game safety: copy the newest campaign saves before the game starts with a different mod set.
// A campaign saved with mods that are later switched off often cannot be loaded again, and an autosave
// made during a test can overwrite the save you care about.

const fs = require('fs');
const path = require('path');

function savesDir(appDataDir) {
  return appDataDir ? path.join(appDataDir, 'save_games') : null;
}

/** Campaign saves, newest first. */
function listSaves(appDataDir) {
  const dir = savesDir(appDataDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.save$/i.test(f));
  } catch {
    return [];
  }
  return files
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { file: f, path: path.join(dir, f), mtime: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/** Backup sets, newest first. */
function listBackups(root) {
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  return dirs
    .map((name) => {
      const dir = path.join(root, name);
      let manifest = {};
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      } catch { /* a set without manifest */ }
      const files = fs.readdirSync(dir).filter((f) => /\.save$/i.test(f)).map((f) => ({ file: f, size: fs.statSync(path.join(dir, f)).size }));
      return {
        id: name,
        dir,
        time: manifest.time || fs.statSync(dir).mtimeMs,
        reason: manifest.reason || '',
        profile: manifest.profile || null,
        files,
        bytes: files.reduce((n, f) => n + f.size, 0),
      };
    })
    .sort((a, b) => b.time - a.time);
}

/**
 * Copy the `count` newest saves into a new set under `root`, then keep only the `keepSets` newest sets.
 * Saves already backed up unchanged in the newest set are not copied again.
 */
function backupSaves(appDataDir, root, { count = 3, keepSets = 5, reason = '', profile = null, now = Date.now() } = {}) {
  const saves = listSaves(appDataDir).slice(0, Math.max(0, count));
  if (!saves.length) return null;
  const last = listBackups(root)[0];
  if (last) {
    const have = new Map(last.files.map((f) => [f.file, f.size]));
    const lastTime = last.time;
    if (saves.every((s) => have.get(s.file) === s.size && s.mtime <= lastTime)) return { skipped: true, set: last };
  }
  const id = new Date(now).toISOString().replace(/[:.]/g, '-');
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const s of saves) {
    fs.copyFileSync(s.path, path.join(dir, s.file));
    fs.utimesSync(path.join(dir, s.file), new Date(s.mtime), new Date(s.mtime));
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ time: now, reason, profile, files: saves.map((s) => ({ file: s.file, mtime: s.mtime, size: s.size })) }, null, 2));
  for (const old of listBackups(root).slice(keepSets)) fs.rmSync(old.dir, { recursive: true, force: true });
  return { skipped: false, set: listBackups(root).find((b) => b.id === id) };
}

/** Copy a backed-up save back into the game's save folder without overwriting an existing save. */
function restoreSave(appDataDir, root, setId, file) {
  if (!/^[\w.-]+$/.test(setId) || path.basename(file) !== file || !/\.save$/i.test(file)) throw new Error('Invalid backup');
  const src = path.join(root, setId, file);
  if (!fs.existsSync(src)) throw new Error('Backup not found');
  const dest = savesDir(appDataDir);
  if (!dest) throw new Error('Save folder not found');
  fs.mkdirSync(dest, { recursive: true });
  let target = path.join(dest, file);
  if (fs.existsSync(target)) {
    const base = file.replace(/\.save$/i, '');
    for (let i = 1; fs.existsSync(target); i++) target = path.join(dest, `${base} (restored${i > 1 ? ` ${i}` : ''}).save`);
  }
  fs.copyFileSync(src, target);
  const st = fs.statSync(src);
  fs.utimesSync(target, st.atime, st.mtime); // keep the save's own time (also for linking it to its session)
  return { path: target, file: path.basename(target) };
}

/**
 * The launch session a save was written in: the last session that started before the save's time and
 * had not ended yet (sessions: { id, start, end? }, any order). A session without an end lasts until the
 * next one starts.
 */
function sessionFor(mtime, sessions) {
  const list = [...sessions].sort((a, b) => a.start - b.start);
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    if (s.start > mtime) continue;
    const until = s.end || (list[i + 1] ? list[i + 1].start : Infinity);
    return mtime <= until + 60000 ? s : null; // a minute of slack for the final autosave on exit
  }
  return null;
}

module.exports = { sessionFor, savesDir, listSaves, listBackups, backupSaves, restoreSave };
