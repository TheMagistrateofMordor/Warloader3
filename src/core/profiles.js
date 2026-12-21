'use strict';
// Profiles: named, ordered mod lists with an enabled flag per mod. Stored as JSON in the config folder.

const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  launchMethod: process.platform === 'win32' ? 'direct' : 'proton',
  checkWorkshop: true,
  confirmWrite: true,
  gameDir: '',
  steamRoot: '',
  startSteam: true, // start the Steam client before launching when it is not running
  steamLaunchOptions: true, // Proton method: apply the game's Steam launch options (gamemoderun, mangohud, ...)
  steamRuntime: true, // Proton method: run Proton inside the Steam Linux Runtime it was built for
  dedicatedGpu: true, // laptops with an NVIDIA GPU next to another one: render on the NVIDIA GPU (PRIME offload)
  minimizeWhilePlaying: true, // minimize Warloader3 while the game runs, restore it afterwards
  backupSaves: true, // copy the newest saves before the game starts with a different mod set
  saveBackupCount: 3,
  saveBackupSets: 5,
};

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.state = { version: 1, settings: { ...DEFAULT_SETTINGS }, activeProfile: null, profiles: {}, modMeta: {} };
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = { ...this.state, ...s, settings: { ...DEFAULT_SETTINGS, ...(s.settings || {}) } };
    } catch { /* first run */ }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  get settings() {
    return this.state.settings;
  }

  setSettings(patch) {
    this.state.settings = { ...this.state.settings, ...patch };
    this.save();
    return this.state.settings;
  }

  profileNames() {
    return Object.keys(this.state.profiles).sort((a, b) => a.localeCompare(b));
  }

  active() {
    const name = this.state.activeProfile;
    return name && this.state.profiles[name] ? { name, ...this.state.profiles[name] } : null;
  }

  upsertProfile(name, entries, extra = {}) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Profile name is empty');
    const prev = this.state.profiles[clean] || { createdAt: Date.now(), knownGood: null, autoSort: true };
    const p = { ...prev, ...extra, entries: normalizeEntries(entries), updatedAt: Date.now() };
    const wanted = settleWanted(p.wanted, p.entries);
    if (wanted.length) p.wanted = wanted;
    else delete p.wanted;
    this.state.profiles[clean] = p;
    if (!this.state.activeProfile) this.state.activeProfile = clean;
    this.save();
    return clean;
  }

  setActive(name) {
    if (!this.state.profiles[name]) throw new Error(`No profile named ${name}`);
    this.state.activeProfile = name;
    this.save();
  }

  rename(from, to) {
    const clean = String(to || '').trim();
    if (!clean) throw new Error('Profile name is empty');
    if (this.state.profiles[clean]) throw new Error(`A profile named ${clean} already exists`);
    this.state.profiles[clean] = this.state.profiles[from];
    delete this.state.profiles[from];
    if (this.state.activeProfile === from) this.state.activeProfile = clean;
    this.save();
  }

  remove(name) {
    delete this.state.profiles[name];
    if (this.state.activeProfile === name) this.state.activeProfile = this.profileNames()[0] || null;
    this.save();
  }

  setKnownGood(name, snapshot) {
    const p = this.state.profiles[name];
    if (!p) throw new Error(`No profile named ${name}`);
    p.knownGood = snapshot;
    this.save();
  }

  /** Stop waiting for a Workshop item of a profile (the user does not want to subscribe to it). */
  forgetWanted(name, workshopId) {
    const p = this.state.profiles[name];
    if (!p) throw new Error(`No profile named ${name}`);
    const wanted = normalizeWanted(p.wanted).filter((w) => w.workshopId !== String(workshopId));
    if (wanted.length) p.wanted = wanted;
    else delete p.wanted;
    this.save();
  }

  setBisect(b) {
    this.state.bisect = b;
    this.save();
  }

  setModMeta(key, patch) {
    this.state.modMeta[key] = { ...(this.state.modMeta[key] || {}), ...patch };
    this.save();
  }
}

function normalizeEntries(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries || []) {
    if (!e || !e.pack) continue;
    const k = e.pack.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const o = { pack: e.pack, enabled: !!e.enabled, workshopId: e.workshopId || null };
    if (e.enabled && Number(e.pin) > 0) o.pin = Math.floor(Number(e.pin));
    out.push(o);
  }
  return out;
}

/**
 * Bring a profile in line with what is installed: keep its order, add newly installed mods
 * (disabled, at the end, alphabetical) and fill in workshop ids. Missing packs stay listed.
 * Newly installed mods whose Workshop id the profile still wants (see normalizeWanted) are added enabled.
 */
function reconcile(entries, mods, wanted = []) {
  const want = new Set((wanted || []).map((w) => String(w.workshopId)));
  const byKey = new Map(mods.filter((m) => m.pack).map((m) => [m.key, m]));
  const out = normalizeEntries(entries).map((e) => {
    const m = byKey.get(e.pack.toLowerCase());
    return m ? { ...e, pack: m.pack, workshopId: m.workshopId || e.workshopId || null } : e;
  });
  const have = new Set(out.map((e) => e.pack.toLowerCase()));
  const added = mods
    .filter((m) => m.pack && !have.has(m.key))
    .sort((a, b) => compareNames(a.pack, b.pack))
    .map((m) => ({ pack: m.pack, enabled: !!(m.workshopId && want.has(m.workshopId)), workshopId: m.workshopId || null, isNew: true }));
  return out.concat(added);
}

/**
 * Workshop items a profile wants but that are not installed yet (from a Workshop collection):
 * [{ workshopId, title }]. They have no pack name until Steam has downloaded them.
 */
function normalizeWanted(wanted) {
  const seen = new Set();
  const out = [];
  for (const w of wanted || []) {
    const id = w && /^\d+$/.test(String(w.workshopId)) ? String(w.workshopId) : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ workshopId: id, title: w.title ? String(w.title) : null });
  }
  return out;
}

/** The wanted items that no installed mod provides yet. */
function pendingWanted(wanted, mods) {
  const have = new Set((mods || []).filter((m) => m.pack && m.workshopId).map((m) => String(m.workshopId)));
  return normalizeWanted(wanted).filter((w) => !have.has(w.workshopId));
}

/** Wanted items left after saving entries: an item is settled once one of its packs is in the profile. */
function settleWanted(wanted, entries) {
  const listed = new Set(normalizeEntries(entries).map((e) => e.workshopId).filter(Boolean).map(String));
  return normalizeWanted(wanted).filter((w) => !listed.has(w.workshopId));
}

/** Order the game's own launcher uses: case-insensitive, by character code ("!" sorts first). */
function compareNames(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Profile from an existing used_mods.txt: listed mods enabled in file order, the rest disabled. */
function fromUsedMods(used, mods, workshopDirs = {}) {
  const entries = used.mods.map((p) => ({ pack: p, enabled: true, workshopId: workshopDirs[p.toLowerCase()] || null }));
  return reconcile(entries, mods).map((e) => ({ ...e, isNew: false }));
}

/**
 * Which profiles enable each pack: { packKey: [profile names] }, names sorted.
 * Packs that are only listed disabled do not appear.
 */
function usageByPack(profiles) {
  const out = {};
  for (const name of Object.keys(profiles || {}).sort(compareNames)) {
    for (const e of (profiles[name] && profiles[name].entries) || []) {
      if (!e || !e.enabled || !e.pack) continue;
      const k = String(e.pack).toLowerCase();
      if (!out[k]) out[k] = [];
      if (!out[k].includes(name)) out[k].push(name);
    }
  }
  return out;
}

module.exports = { Store, reconcile, fromUsedMods, compareNames, normalizeEntries, usageByPack, normalizeWanted, pendingWanted, settleWanted, DEFAULT_SETTINGS };
