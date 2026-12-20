'use strict';
// The mod list a campaign save records about itself. Every Warhammer III save carries, in its
// uncompressed header, a block `mod_history_block_name` with one entry per pack the game loaded:
// [pack name, source, u32, u8]. The source is the Workshop id for Workshop mods, "data" for packs in the
// game's data folder and "campaigns" for the game's own campaign map pack. Entries are in load order.
// This works for every save, also for saves made outside Warloader3 or on another PC.

const fs = require('fs');
const { readSaveHeader, child } = require('./esf');

const VANILLA_SOURCES = new Set(['campaigns']);

/** Flat list of the values of an ESF node list (records and blocks are not descended into). */
const values = (nodes) => nodes.filter((n) => n.kind === 'value').map((n) => n.value);

/**
 * Mods from the ESF root of a save.
 * Returns { mods: [{ pack, workshopId, source }], gameVersion, campaign, faction, title } or null when the
 * save has no header with a mod history.
 */
function modsFromTree(root) {
  const hdr = child(root, 'SAVE_GAME_HEADER_MULTIPLAYER') || child(root, 'SAVE_GAME_HEADER');
  if (!hdr) return null;
  const block = child(hdr, 'mod_history_block_name');
  const mods = [];
  const seen = new Set();
  for (const entry of (block && block.entries) || []) {
    const [pack, source] = values(entry);
    if (typeof pack !== 'string' || !/\.pack$/i.test(pack)) continue;
    if (VANILLA_SOURCES.has(source)) continue;
    const key = pack.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const workshopId = typeof source === 'string' && /^\d+$/.test(source) ? source : null;
    mods.push({ pack, workshopId, source: workshopId ? 'workshop' : source === 'data' ? 'data' : source || null });
  }
  const hv = values(hdr.children);
  const asciiVals = hv.filter((v) => typeof v === 'string');
  // The game version the save was written with: the last "v… Build …" string of the header.
  const gameVersion = [...asciiVals].reverse().find((v) => /^v\d.*Build/.test(v)) || null;
  const campaign = asciiVals.find((v) => /^wh\d?_main_\w+$/.test(v) && !/_(emp|faction)_/.test(v) && v !== asciiVals[0]) || null;
  return {
    mods,
    hasHistory: !!block,
    gameVersion: gameVersion ? gameVersion.replace(/\s+/g, ' ').trim() : null,
    campaign,
    faction: typeof hv[0] === 'string' ? hv[0] : null,
    title: hv.find((v, i) => i > 0 && typeof v === 'string' && /\s/.test(v) && !/[\\/]/.test(v) && !/Build/.test(v)) || null,
  };
}

/** Read the mod list of a save file (plain or a Steam Cloud copy). Throws when the file is no save. */
function readSaveMods(file) {
  const { root, cloudName } = readSaveHeader(file);
  const r = modsFromTree(root);
  if (!r) throw new Error('This save has no header with a mod list');
  return { ...r, fileName: cloudName };
}

/** Cache of readSaveMods by path, size and modification time; errors are cached too. */
class SaveModsCache {
  constructor(limit = 200) {
    this.map = new Map();
    this.limit = limit;
  }

  get(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      return { error: String(err.message || err) };
    }
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = this.map.get(file);
    if (hit && hit.key === key) return hit.value;
    let value;
    try {
      value = readSaveMods(file);
    } catch (err) {
      value = { error: String(err.message || err) };
    }
    this.map.delete(file);
    this.map.set(file, { key, value });
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
    return value;
  }
}

module.exports = { readSaveMods, modsFromTree, SaveModsCache };
