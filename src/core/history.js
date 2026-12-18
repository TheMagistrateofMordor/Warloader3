'use strict';
// History of used_mods.txt: every time Warloader3 writes the file, the previous version is kept in the
// backups folder (see usedmods.writeUsedMods). This lists those versions so one can be compared or restored.

const fs = require('fs');
const path = require('path');
const { readUsedMods } = require('./usedmods');

const NAME = /^used_mods\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?\.txt$/;

function stampToTime(stamp) {
  const iso = stamp.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1:$2:$3.$4Z');
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** Versions of used_mods.txt, newest first: the current file, then the backups. */
function listHistory(backupDir, currentPath) {
  const out = [];
  if (currentPath && fs.existsSync(currentPath)) {
    const u = readUsedMods(currentPath);
    out.push({ id: 'current', path: currentPath, time: fs.statSync(currentPath).mtimeMs, current: true, mods: u.mods, count: u.mods.length });
  }
  let files = [];
  try {
    files = fs.readdirSync(backupDir).filter((f) => NAME.test(f));
  } catch { /* no backups yet */ }
  for (const f of files) {
    const p = path.join(backupDir, f);
    const u = readUsedMods(p);
    // The backup is the file as it was just before Warloader3 replaced it at `replacedAt`.
    out.push({ id: f, path: p, time: fs.statSync(p).mtimeMs, replacedAt: stampToTime(NAME.exec(f)[1]), current: false, mods: u.mods, count: u.mods.length });
  }
  const seq = (v) => Number((NAME.exec(v.id) || [])[2] || 1);
  return out.sort((a, b) => (b.current - a.current) || ((b.replacedAt || b.time) - (a.replacedAt || a.time)) || (seq(b) - seq(a)));
}

/** What changes from list `a` to list `b` (pack names): added, removed, and whether the order differs. */
function diffLists(a, b) {
  const la = a.map((x) => x.toLowerCase());
  const lb = b.map((x) => x.toLowerCase());
  const sa = new Set(la);
  const sb = new Set(lb);
  const common = la.filter((x) => sb.has(x));
  const commonB = lb.filter((x) => sa.has(x));
  return {
    added: b.filter((x) => !sa.has(x.toLowerCase())),
    removed: a.filter((x) => !sb.has(x.toLowerCase())),
    reordered: common.join('\n') !== commonB.join('\n'),
  };
}

function resolveVersion(backupDir, currentPath, id) {
  if (id === 'current') return currentPath;
  if (!NAME.test(id)) throw new Error('Unknown version');
  return path.join(backupDir, id);
}

module.exports = { listHistory, diffLists, resolveVersion };
