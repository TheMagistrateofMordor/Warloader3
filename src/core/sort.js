'use strict';
// Load-order helpers.
//
// Verified against logs/modified.log: the game loads the mods in list order, except that a mod's
// declared dependencies are moved in front of it (depth first). Movie packs are not listed as mods.
// The pack that loads first wins when two packs contain the same file, so "top = highest priority".

const { compareNames } = require('./profiles');

const PATCH_WORDS = /(compat|patch|submod|sub_mod|addon|add_on|fix|tweak|integration|translation|english|_en$|_eng$)/i;

function byKeyMap(mods) {
  return new Map(mods.filter((m) => m.pack).map((m) => [m.key, m]));
}

/** Normalised name: lower case, without .pack, leading "!@_" prefixes and punctuation. */
function norm(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\.pack$/, '')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+/g, '_');
}

/**
 * Undeclared patch -> base relations guessed from names, e.g. "!!!3_legendary_guys_temp-patch"
 * is a patch for "!!!3_legendary_guys". Returns Map(patchKey -> baseKey) (longest matching base).
 */
function patchBases(packs) {
  const list = packs.map((p) => ({ key: p.toLowerCase(), n: norm(p) }));
  const out = new Map();
  for (const a of list) {
    if (!PATCH_WORDS.test(a.n)) continue;
    let best = null;
    for (const b of list) {
      if (b.key === a.key || b.n.length < 6 || !a.n.startsWith(b.n + '_')) continue;
      if (!best || b.n.length > best.n.length) best = b;
    }
    if (best) out.set(a.key, best.key);
  }
  return out;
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
 * Order a group of entries "correctly":
 *  1. alphabetical, the convention every mod author names their packs for ("!" sorts first = wins);
 *  2. a patch whose name extends its base mod's name, without declaring it, goes directly above that
 *     base so the patch wins the files they share;
 *  3. every declared dependency directly above the first mod that needs it (the game does this at
 *     load time anyway, so the list shows the real order).
 */
function orderGroup(group, byKey) {
  const alpha = sortAlphabetical(group);
  const keyed = new Map(alpha.map((e) => [e.pack.toLowerCase(), e]));
  // step 2: move name-patches in front of their base
  const bases = patchBases(alpha.map((e) => e.pack));
  let list = alpha;
  for (const [patch, base] of bases) {
    const m = byKey.get(patch);
    if (m && (m.dependencies || []).some((d) => d.toLowerCase() === base)) continue; // declared: game decides
    const pi = list.findIndex((e) => e.pack.toLowerCase() === patch);
    const bi = list.findIndex((e) => e.pack.toLowerCase() === base);
    if (pi > bi && bi >= 0) {
      const [p] = list.splice(pi, 1);
      list.splice(bi, 0, p);
    }
  }
  // step 3: hoist declared dependencies
  const out = [];
  const seen = new Set();
  const visit = (e, stack) => {
    const k = e.pack.toLowerCase();
    if (seen.has(k) || stack.has(k)) return;
    stack.add(k);
    const m = byKey.get(k);
    for (const d of (m && m.dependencies) || []) {
      const de = keyed.get(d.toLowerCase());
      if (de) visit(de, stack);
    }
    seen.add(k);
    out.push(e);
  };
  for (const e of list) visit(e, new Set());
  return out;
}

/**
 * Auto-sort. Enabled mods first (sorted as above), then disabled mods (alphabetical), then packs that
 * are missing on disk. Enabled mods with a pin (a position number the user chose) keep that position
 * among the enabled mods; everything else is sorted around them.
 */
function sortSmart(entries, mods) {
  const byKey = byKeyMap(mods);
  const installed = (e) => byKey.has(e.pack.toLowerCase());
  const enabled = entries.filter((e) => e.enabled && installed(e));
  const pinned = enabled.filter((e) => e.pin > 0).sort((a, b) => a.pin - b.pin);
  const free = orderGroup(enabled.filter((e) => !(e.pin > 0)), byKey);
  const result = [...free];
  for (const p of pinned) result.splice(Math.min(p.pin - 1, result.length), 0, p);
  const disabled = sortAlphabetical(entries.filter((e) => !e.enabled && installed(e))).map((e) => ({ ...e, pin: undefined }));
  const missing = entries.filter((e) => !installed(e));
  return [...result, ...disabled, ...missing].map(clean);
}

function clean(e) {
  const o = { ...e };
  if (!(o.pin > 0)) delete o.pin;
  return o;
}

/** Move entry `from` (index in entries) so it becomes the n-th enabled mod (1-based). */
function moveToEnabledPosition(entries, from, n) {
  const list = [...entries];
  const [item] = list.splice(from, 1);
  const enabledIdx = list.map((e, i) => (e.enabled ? i : -1)).filter((i) => i >= 0);
  let idx;
  if (!enabledIdx.length) idx = 0;
  else if (n <= 1) idx = enabledIdx[0];
  else if (n > enabledIdx.length) idx = enabledIdx[enabledIdx.length - 1] + 1;
  else idx = enabledIdx[n - 1];
  list.splice(idx, 0, item);
  return list;
}

module.exports = { effectiveOrder, sortAlphabetical, sortSmart, patchBases, norm, moveToEnabledPosition, PATCH_WORDS };
