'use strict';
// Profile files: export one profile or all of them, import a profile file, a profiles file or any
// used_mods.txt. Exported entries carry the Workshop id and title, so a profile opened on another PC
// can say which Workshop items to subscribe to.

const path = require('path');
const { normalizeEntries } = require('./profiles');
const { parseUsedMods } = require('./usedmods');

const FORMAT_ONE = 'warloader3-profile';
const FORMAT_ALL = 'warloader3-profiles';

function exportEntries(entries, mods) {
  const byKey = new Map((mods || []).filter((m) => m.pack).map((m) => [m.key, m]));
  return normalizeEntries(entries).map((e) => {
    const m = byKey.get(e.pack.toLowerCase());
    const o = { pack: e.pack, enabled: e.enabled };
    if (e.pin) o.pin = e.pin;
    const id = (m && m.workshopId) || e.workshopId;
    if (id) o.workshopId = id;
    if (m && m.title) o.title = m.title;
    return o;
  });
}

function exportOne(name, profile, mods, now = new Date()) {
  return {
    format: FORMAT_ONE,
    version: 2,
    name,
    exportedAt: now.toISOString(),
    autoSort: profile.autoSort !== false,
    entries: exportEntries(profile.entries, mods),
  };
}

function exportAll(profiles, active, mods, now = new Date()) {
  return {
    format: FORMAT_ALL,
    version: 2,
    exportedAt: now.toISOString(),
    active: active || null,
    profiles: Object.keys(profiles).sort().map((name) => {
      const p = exportOne(name, profiles[name], mods, now);
      delete p.format;
      delete p.version;
      delete p.exportedAt;
      return p;
    }),
  };
}

/**
 * Read a profile file, a profiles file or a used_mods.txt.
 * Returns [{ name, entries, autoSort }]; throws on anything else.
 */
function parseImport(file, text) {
  if (/\.json$/i.test(file) || /^\s*\{/.test(text)) {
    let d;
    try {
      d = JSON.parse(text);
    } catch (err) {
      throw new Error(`Not a valid JSON file (${err.message})`);
    }
    const one = (p, fallback) => {
      if (!p || !Array.isArray(p.entries)) throw new Error('A profile in the file has no mod list');
      return { name: String(p.name || fallback).trim() || fallback, entries: p.entries.filter((e) => e && typeof e.pack === 'string'), autoSort: p.autoSort !== false };
    };
    if (d && d.format === FORMAT_ONE) return [one(d, path.basename(file, '.json'))];
    if (d && d.format === FORMAT_ALL && Array.isArray(d.profiles)) {
      if (!d.profiles.length) throw new Error('The file has no profiles');
      return d.profiles.map((p, i) => one(p, `Imported ${i + 1}`));
    }
    throw new Error('Not a Warloader3 profile file');
  }
  const used = parseUsedMods(text);
  if (!used.mods.length) throw new Error('No mods found in this file');
  return [{ name: path.basename(file).replace(/\.txt$/i, ''), used, autoSort: false }];
}

/** Enabled mods of an imported profile that are not installed, with their Workshop id when known. */
function missingMods(entries, mods) {
  const have = new Set((mods || []).filter((m) => m.pack && !m.error).map((m) => m.key));
  return normalizeEntries(entries)
    .filter((e) => e.enabled && !have.has(e.pack.toLowerCase()))
    .map((e) => {
      const src = entries.find((x) => x.pack === e.pack) || {};
      return { pack: e.pack, workshopId: e.workshopId || src.workshopId || null, title: src.title || null };
    });
}

function uniqueName(name, taken) {
  let n = name;
  for (let i = 2; taken(n); i++) n = `${name} (${i})`;
  return n;
}

module.exports = { exportOne, exportAll, parseImport, missingMods, uniqueName, FORMAT_ONE, FORMAT_ALL };
