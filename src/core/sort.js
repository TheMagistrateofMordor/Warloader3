'use strict';
// Load-order helpers.
//
// Verified against logs/modified.log: the game loads the mods in list order, except that a mod's
// declared dependencies are moved in front of it (depth first). Movie packs are not listed as mods.

const { compareNames } = require('./profiles');

function byKeyMap(mods) {
  return new Map(mods.filter((m) => m.pack).map((m) => [m.key, m]));
}

/** The order the game will actually load the enabled packs in. */
function effectiveOrder(entries, mods) {
  const byKey = byKeyMap(mods);
  const enabled = new Map(entries.filter((e) => e.enabled).map((e) => [e.pack.toLowerCase(), e]));
  const out = [];
  const seen = new Set();
  const visit = (k, stack) => {
    if (seen.has(k) || !enabled.has(k) || stack.has(k)) return;
    stack.add(k);
    const m = byKey.get(k);
    for (const d of (m && m.dependencies) || []) visit(d.toLowerCase(), stack);
    seen.add(k);
    out.push(enabled.get(k));
  };
  for (const k of enabled.keys()) visit(k, new Set());
  return out;
}

/** Alphabetical order as the game's launcher uses it; enabled state is kept. */
function sortAlphabetical(entries) {
  return [...entries].sort((a, b) => compareNames(a.pack, b.pack));
}

/**
 * Smart sort: alphabetical, then every dependency placed directly before the first mod that needs it
 * (what the game does at load time anyway, so the list shows the real order). Enabled mods first,
 * disabled mods after them, missing packs last.
 */
function sortSmart(entries, mods) {
  const byKey = byKeyMap(mods);
  const alpha = sortAlphabetical(entries);
  const keyed = new Map(alpha.map((e) => [e.pack.toLowerCase(), e]));
  const out = [];
  const seen = new Set();
  const visit = (e, stack) => {
    const k = e.pack.toLowerCase();
    if (seen.has(k) || stack.has(k)) return;
    stack.add(k);
    const m = byKey.get(k);
    for (const d of (m && m.dependencies) || []) {
      const de = keyed.get(d.toLowerCase());
      if (de && de.enabled === e.enabled) visit(de, stack);
    }
    seen.add(k);
    out.push(e);
  };
  const rank = (e) => (!byKey.has(e.pack.toLowerCase()) ? 2 : e.enabled ? 0 : 1);
  for (const r of [0, 1, 2]) for (const e of alpha) if (rank(e) === r) visit(e, new Set());
  return out;
}

module.exports = { effectiveOrder, sortAlphabetical, sortSmart };
