'use strict';
// Crash bisect: find the mod (or group of mods) that makes the game crash by halving the suspects.
//
// Mods are tested in clusters: a mod and everything it declares as a dependency (and name-based patches
// and their base) always go on or off together. Switching off half the list would otherwise crash the
// game by itself, because a mod that needs a disabled pack crashes it too.
//
// Each step tests "cleared + first half of the suspects". Crash: the culprit is in that half.
// Works: that half is cleared and the culprit is in the other half. About log2(clusters) launches.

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
    tested: modCount(s, step.test),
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
  if (!last) return state;
  const s = { ...state, history: state.history.slice(0, -1), suspects: last.suspectsBefore, cleared: last.clearedBefore, phase: last.phaseBefore, result: null };
  return next(s);
}

/** Packs enabled in the current test. */
function testPacks(state) {
  if (!state.step) return [];
  return state.step.test.flatMap((i) => state.clusters[i].packs);
}

/** Profile entries with only the current test's packs enabled (order kept). */
function testEntries(state, entries) {
  const on = new Set(testPacks(state).map((p) => p.toLowerCase()));
  return entries.map((e) => ({ ...e, enabled: on.has(e.pack.toLowerCase()) }));
}

function view(state) {
  if (!state) return null;
  const suspects = state.suspects.flatMap((i) => state.clusters[i].packs);
  return {
    ...state,
    testPacks: testPacks(state),
    suspectPacks: suspects,
    suspectCount: suspects.length,
    clearedCount: modCount(state, state.cleared),
    totalCount: modCount(state, state.clusters.map((_, i) => i)),
    stepsLeft: state.phase === 'done' ? 0 : Math.ceil(Math.log2(Math.max(1, state.suspects.length))) + 1 + (state.phase === 'vanilla' ? 1 : 0),
    culpritPacks: state.result && state.result.cluster != null ? state.clusters[state.result.cluster].packs : [],
  };
}

module.exports = { create, record, undo, next, testPacks, testEntries, view, clustersFor };
