'use strict';
// Crash bisect: find the mod (or group of mods) that makes the game crash by halving the suspects.
//
// Mods are tested in clusters: a mod and everything it declares as a dependency (and name-based patches
// and their base) always go on or off together. Switching off half the list would otherwise crash the
// game by itself, because a mod that needs a disabled pack crashes it too.
//
// Each step tests "cleared + first half of the suspects". Crash: the culprit is in that half.
// Works: that half is cleared and the culprit is in the other half. About log2(clusters) launches.
//
// Narrowing inside a group: the group's mods are put in dependency order (a mod after everything it
// needs), so every prefix of that order can be enabled safely. "Cleared + no group mods" works and
// "cleared + the whole group" crashes; a binary search over the prefix length finds the first mod that
// makes it crash. That mod is the culprit (together with the mods it needs, which worked on their own).

const { patchBases } = require('./sort');

function clustersFor(enabledPacks, mods) {
  const byKey = new Map(mods.filter((m) => m.pack).map((m) => [m.key, m]));
  const keys = enabledPacks.map((p) => p.toLowerCase()).filter((k) => byKey.has(k));
  const parent = new Map(keys.map((k) => [k, k]));
  const find = (k) => {
    while (parent.get(k) !== k) {
      parent.set(k, parent.get(parent.get(k)));
      k = parent.get(k);
    }
    return k;
  };
  const union = (a, b) => {
    if (!parent.has(a) || !parent.has(b)) return;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const k of keys) for (const d of byKey.get(k).dependencies || []) union(k, d.toLowerCase());
  for (const [patch, base] of patchBases(keys.map((k) => byKey.get(k).pack))) union(patch, base);
  const groups = new Map();
  for (const k of keys) {
    const r = find(k);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(byKey.get(k).pack);
  }
  return [...groups.values()].map((packs) => ({ packs }));
}

const modCount = (state, idxs) => idxs.reduce((n, i) => n + state.clusters[i].packs.length, 0);

/** Split suspects into two halves with about the same number of mods, keeping load order. */
function split(state) {
  const total = modCount(state, state.suspects);
  const first = [];
  let n = 0;
  for (const i of state.suspects) {
    if (first.length && n + state.clusters[i].packs.length / 2 > total / 2) break;
    first.push(i);
    n += state.clusters[i].packs.length;
  }
  if (first.length === state.suspects.length) first.pop();
  return first;
}

function create({ profile, entries, mods, vanillaCheck = true, mode = 'startup' }) {
  const enabled = entries.filter((e) => e.enabled).map((e) => e.pack);
  const clusters = clustersFor(enabled, mods);
  const state = {
    profile,
    mode, // 'startup' | 'campaign' | 'custom': what the user checks each round
    startedAt: Date.now(),
    clusters,
    suspects: clusters.map((_, i) => i),
    cleared: [],
    phase: vanillaCheck ? 'vanilla' : 'bisect',
    step: null,
    history: [],
    result: null,
  };
  return next(state);
}

/** Work out the next test. */
function next(state) {
  const s = { ...state };
  if (s.phase === 'vanilla') {
    s.step = { kind: 'vanilla', test: [] };
    return s;
  }
  if (s.phase === 'done') {
    s.step = null;
    return s;
  }
  if (s.phase === 'narrow') {
    const n = s.narrow;
    if (n.hi - n.lo <= 1) {
      const member = n.order[n.hi - 1];
      s.phase = 'done';
      s.step = null;
      s.result = {
        kind: 'member',
        cluster: n.cluster,
        member,
        needs: needsOf(n, member),
        dependents: dependentsOf(n, member),
        reason: n.hi - 1 === 0
          ? 'With only this mod of the group the game crashes.'
          : `Up to the mod before it the game works; adding this mod makes it crash${needsOf(n, member).length ? ' (the mods it needs were enabled and are fine on their own)' : ''}.`,
      };
      return s;
    }
    const mid = Math.floor((n.lo + n.hi) / 2);
    s.step = { kind: 'narrow', test: [...s.cleared], extra: n.order.slice(0, mid), mid };
    return s;
  }
  if (s.suspects.length === 0) {
    s.phase = 'done';
    s.step = null;
    s.result = { kind: 'inconclusive', reason: 'Every group worked on its own. The crash probably needs two mods together, or it is not reproducible.' };
    return s;
  }
  if (s.suspects.length === 1) {
    s.phase = 'verify';
    // Everything except the suspect: should work if the suspect is the cause.
    s.step = { kind: 'verify', test: [...s.cleared] };
    return s;
  }
  const half = split(s);
  s.step = { kind: 'half', test: [...s.cleared, ...half], half };
  return s;
}

/** Record the outcome of the current step: 'crash' or 'ok'. */
function record(state, outcome, info = {}) {
  if (!state.step) throw new Error('No test is running');
  if (outcome !== 'crash' && outcome !== 'ok') throw new Error('Outcome must be crash or ok');
  const s = { ...state, history: [...state.history] };
  const step = s.step;
  s.history.push({
    kind: step.kind,
    tested: modCount(s, step.test) + (step.extra ? step.extra.length : 0),
    narrowBefore: s.narrow ? { lo: s.narrow.lo, hi: s.narrow.hi } : null,
    suspectsBefore: [...s.suspects],
    clearedBefore: [...s.cleared],
    phaseBefore: s.phase,
    outcome,
    at: Date.now(),
    crash: info.crash || null,
    durationMs: info.durationMs || null,
  });
  if (step.kind === 'vanilla') {
    if (outcome === 'crash') {
      s.phase = 'done';
      s.result = { kind: 'vanilla', reason: 'The game also crashes without any mods. The cause is not a mod: check Proton, launch options, drivers or verify the game files in Steam.' };
    } else s.phase = 'bisect';
  } else if (step.kind === 'half') {
    if (outcome === 'crash') s.suspects = step.half;
    else {
      s.cleared = [...s.cleared, ...step.half];
      s.suspects = s.suspects.filter((i) => !step.half.includes(i));
    }
  } else if (step.kind === 'narrow') {
    s.narrow = { ...s.narrow };
    if (outcome === 'crash') s.narrow.hi = step.mid;
    else s.narrow.lo = step.mid;
  } else if (step.kind === 'verify') {
    s.phase = 'done';
    const culprit = s.suspects[0];
    s.result = outcome === 'ok'
      ? { kind: 'found', cluster: culprit, reason: 'Without this group the game works; with it, it crashes.' }
      : { kind: 'unsure', cluster: culprit, reason: 'Without this group the game still crashed. It is involved, but there is at least one more cause.' };
  }
  return next(s);
}

function undo(state) {
  const last = state.history[state.history.length - 1];
  // Narrowing started but nothing answered yet: go back to the group result.
  if (state.phase === 'narrow' && (!last || last.kind !== 'narrow')) return cancelNarrow(state);
  if (state.phase === 'done' && state.result && state.result.kind === 'member' && (!last || last.kind !== 'narrow')) return cancelNarrow(state);
  if (!last) return state;
  const s = { ...state, history: state.history.slice(0, -1), suspects: last.suspectsBefore, cleared: last.clearedBefore, phase: last.phaseBefore, result: null };
  if (last.kind === 'narrow') s.narrow = { ...state.narrow, ...last.narrowBefore };
  else s.narrow = null;
  return next(s);
}

/** Dependency order of a group's mods: a mod comes after the group mods it needs (profile order otherwise). */
function groupOrder(packs, mods) {
  const byKey = new Map(mods.filter((m) => m.pack).map((m) => [m.key, m]));
  const inGroup = new Map(packs.map((p) => [p.toLowerCase(), p]));
  const needs = {};
  const bases = patchBases(packs);
  for (const p of packs) {
    const k = p.toLowerCase();
    const m = byKey.get(k);
    const set = new Set(((m && m.dependencies) || []).map((d) => d.toLowerCase()).filter((d) => inGroup.has(d) && d !== k));
    if (bases.has(k)) set.add(bases.get(k)); // a patch needs its base
    needs[inGroup.get(k)] = [...set].map((d) => inGroup.get(d));
  }
  const order = [];
  const done = new Set();
  const visit = (p, stack) => {
    if (done.has(p) || stack.has(p)) return;
    stack.add(p);
    for (const d of needs[p]) visit(d, stack);
    done.add(p);
    order.push(p);
  };
  for (const p of packs) visit(p, new Set());
  return { order, needs };
}

function closure(n, pack, dir) {
  const out = new Set();
  const walk = (p) => {
    const nextOnes = dir === 'needs' ? n.needs[p] || [] : n.order.filter((q) => (n.needs[q] || []).includes(p));
    for (const q of nextOnes) if (!out.has(q)) { out.add(q); walk(q); }
  };
  walk(pack);
  return n.order.filter((p) => out.has(p));
}
const needsOf = (n, p) => closure(n, p, 'needs');
const dependentsOf = (n, p) => closure(n, p, 'dependents');

/** Start narrowing down inside the group the bisect ended on. */
function narrow(state, mods) {
  const r = state.result;
  if (!r || r.kind !== 'found' || r.cluster == null) throw new Error('Narrowing needs a confirmed culprit group');
  const packs = state.clusters[r.cluster].packs;
  if (packs.length < 2) throw new Error('The group has only one mod');
  const { order, needs } = groupOrder(packs, mods);
  const s = { ...state, phase: 'narrow', narrow: { cluster: r.cluster, order, needs, lo: 0, hi: order.length, prevResult: r }, result: null };
  return next(s);
}

function cancelNarrow(state) {
  if (!state.narrow) return state;
  const history = state.history.filter((h) => h.kind !== 'narrow');
  return { ...state, history, phase: 'done', step: null, result: state.narrow.prevResult, narrow: null };
}

/** Packs enabled in the current test. */
function testPacks(state) {
  if (!state.step) return [];
  return [...state.step.test.flatMap((i) => state.clusters[i].packs), ...(state.step.extra || [])];
}

/** Profile entries with only the current test's packs enabled (order kept). */
function testEntries(state, entries) {
  const on = new Set(testPacks(state).map((p) => p.toLowerCase()));
  return entries.map((e) => ({ ...e, enabled: on.has(e.pack.toLowerCase()) }));
}

function view(state) {
  if (!state) return null;
  const suspects = state.suspects.flatMap((i) => state.clusters[i].packs);
  const n = state.narrow;
  const r = state.result;
  let culpritPacks = [];
  let disablePacks = [];
  if (r && r.kind === 'member') {
    culpritPacks = [r.member];
    disablePacks = [r.member, ...(r.dependents || [])];
  } else if (r && r.cluster != null) {
    culpritPacks = state.clusters[r.cluster].packs;
    disablePacks = culpritPacks;
  }
  let stepsLeft = 0;
  if (state.phase === 'narrow') stepsLeft = Math.ceil(Math.log2(Math.max(2, n.hi - n.lo)));
  else if (state.phase !== 'done') stepsLeft = Math.ceil(Math.log2(Math.max(1, state.suspects.length))) + 1 + (state.phase === 'vanilla' ? 1 : 0);
  return {
    ...state,
    testPacks: testPacks(state),
    suspectPacks: n && state.phase === 'narrow' ? n.order.slice(n.lo, n.hi) : suspects,
    suspectCount: n && state.phase === 'narrow' ? n.hi - n.lo : suspects.length,
    clearedCount: modCount(state, state.cleared),
    totalCount: modCount(state, state.clusters.map((_, i) => i)),
    stepsLeft,
    culpritPacks,
    disablePacks,
    canNarrow: !!(r && r.kind === 'found' && r.cluster != null && state.clusters[r.cluster].packs.length > 1),
    narrowSteps: r && r.kind === 'found' && r.cluster != null ? Math.ceil(Math.log2(Math.max(2, state.clusters[r.cluster].packs.length))) : 0,
  };
}

module.exports = { create, record, undo, next, narrow, cancelNarrow, testPacks, testEntries, view, clustersFor, groupOrder };
