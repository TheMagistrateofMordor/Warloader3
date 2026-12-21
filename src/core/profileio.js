'use strict';
// Profile files: export one profile or all of them, import a profile file, a profiles file or any
// used_mods.txt. Exported entries carry the Workshop id and title, so a profile opened on another PC
// can say which Workshop items to subscribe to.

const path = require('path');
const { normalizeEntries, normalizeWanted, pendingWanted, compareNames } = require('./profiles');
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
    ...(normalizeWanted(profile.wanted).length ? { wanted: normalizeWanted(profile.wanted) } : {}),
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
      return { name: String(p.name || fallback).trim() || fallback, entries: p.entries.filter((e) => e && typeof e.pack === 'string'), autoSort: p.autoSort !== false, wanted: normalizeWanted(p.wanted) };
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

/**
 * Profile from a Workshop collection (see workshop.fetchCollection): the installed items enabled in
 * the collection's order, the items that are not installed as wanted (enabled as soon as Steam has
 * downloaded them). Items of other games and removed or private items are left out and reported.
 * Returns { entries, wanted, unavailable: [{ workshopId, title, reason }] }.
 */
function fromCollection(collection, mods, appId) {
  const byId = new Map();
  for (const m of mods || []) {
    if (!m.pack || !m.workshopId) continue;
    const list = byId.get(String(m.workshopId)) || [];
    list.push(m);
    byId.set(String(m.workshopId), list);
  }
  const entries = [];
  const wanted = [];
  const unavailable = [];
  for (const id of collection.items) {
    const d = collection.details[id] || {};
    const installed = byId.get(id);
    if (installed) {
      for (const m of installed.slice().sort((a, b) => compareNames(a.pack, b.pack))) entries.push({ pack: m.pack, enabled: true, workshopId: id });
    } else if (d.result !== 1) {
      unavailable.push({ workshopId: id, title: d.title || null, reason: 'removed or private' });
    } else if (appId && d.appId && d.appId !== appId) {
      unavailable.push({ workshopId: id, title: d.title || null, reason: 'for another game' });
    } else {
      wanted.push({ workshopId: id, title: d.title || null });
    }
  }
  return { entries, wanted, unavailable };
}

/** Wanted Workshop items of a profile that are still not installed, in the shape missingMods uses. */
function missingWanted(wanted, mods) {
  return pendingWanted(wanted, mods).map((w) => ({ pack: null, workshopId: w.workshopId, title: w.title }));
}

function uniqueName(name, taken) {
  let n = name;
  for (let i = 2; taken(n); i++) n = `${name} (${i})`;
  return n;
}

module.exports = { exportOne, exportAll, parseImport, missingMods, missingWanted, fromCollection, uniqueName, FORMAT_ONE, FORMAT_ALL };
