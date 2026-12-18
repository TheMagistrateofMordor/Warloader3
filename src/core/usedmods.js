'use strict';
// Reading and writing the game's mod list file (used_mods.txt).

const fs = require('fs');
const path = require('path');

/** Parse used_mods.txt: { workingDirs: [gamePath], mods: [packName] } in file order. */
function parseUsedMods(text) {
  const workingDirs = [];
  const mods = [];
  // Statements end with ";" and are usually one per line, but neither is guaranteed.
  const re = /\b(add_working_directory|mod)\s+"([^"]*)"\s*;?/gi;
  let m;
  while ((m = re.exec(text))) {
    if (m[1].toLowerCase() === 'mod') mods.push(m[2]);
    else workingDirs.push(m[2]);
  }
  return { workingDirs, mods };
}

function readUsedMods(file) {
  try {
    return { exists: true, ...parseUsedMods(fs.readFileSync(file, 'utf8')) };
  } catch {
    return { exists: false, workingDirs: [], mods: [] };
  }
}

/**
 * Build the file content. `entries` are enabled mods in load order: { pack, gameDir|null }.
 * Working directories come first (in the order their mods appear, deduplicated), then the mods.
 * Uses CRLF line endings, like the CA launcher.
 */
function buildUsedMods(entries) {
  const lines = [];
  const seen = new Set();
  for (const e of entries) {
    if (e.gameDir && !seen.has(e.gameDir)) {
      seen.add(e.gameDir);
      lines.push(`add_working_directory "${e.gameDir}";`);
    }
  }
  for (const e of entries) lines.push(`mod "${e.pack}";`);
  return lines.join('\r\n') + '\r\n';
}

/**
 * Write used_mods.txt atomically. The previous file is kept as a timestamped backup
 * in `backupDir` (newest `keep` backups are retained). Returns { path, backup }.
 */
function writeUsedMods(file, content, { backupDir, keep = 20 } = {}) {
  let backup = null;
  if (backupDir && fs.existsSync(file)) {
    const prev = fs.readFileSync(file);
    if (!prev.equals(Buffer.from(content))) {
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backup = path.join(backupDir, `used_mods.${stamp}.txt`);
      for (let i = 2; fs.existsSync(backup); i++) backup = path.join(backupDir, `used_mods.${stamp}-${i}.txt`);
      fs.writeFileSync(backup, prev);
      const old = fs.readdirSync(backupDir).filter((f) => /^used_mods\..*\.txt$/.test(f)).sort();
      for (const f of old.slice(0, Math.max(0, old.length - keep))) fs.rmSync(path.join(backupDir, f), { force: true });
    }
  }
  const tmp = `${file}.warloader-tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
  return { path: file, backup };
}

module.exports = { parseUsedMods, readUsedMods, buildUsedMods, writeUsedMods };
