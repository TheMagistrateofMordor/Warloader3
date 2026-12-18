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
//
// Partner search (two mods that only crash together): the bisect always finds one mod of such a pair,
// because the other one sits among the cleared mods. First the culprit is started alone (with only what
// it needs). Crashes: no partner involved. Works: the other groups are halved, each test being "culprit +
// half of the candidates", until one partner is left; a last test with only the two confirms it. Groups
// that already worked together with the culprit in an earlier round are no candidates. When the partner
// is a group, it is narrowed down like above: culprit + a prefix of the group's dependency order.

const { patchBases } = require('./sort');
const { compareSignatures } = require('./minidump');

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

function create({ target = null, profile, entries, mods, vanillaCheck = true, mode = 'startup', focus = null }) {
  const enabled = entries.filter((e) => e.enabled).map((e) => e.pack);
  const clusters = clustersFor(enabled, mods);
  const state = {
    profile,
    mode, // 'startup' | 'campaign' | 'custom': what the user checks each round
    startedAt: Date.now(),
    // The crash being hunted: { signature, label, auto }. Set at the start, or taken from the first
    // crash dump of the hunt. Every crash round is compared with it.
    target: target && target.signature ? { signature: target.signature, label: target.label || '', auto: false } : null,
    clusters,
    suspects: clusters.map((_, i) => i),
    cleared: [],
    focus: null,
    phase: vanillaCheck ? 'vanilla' : 'bisect',
    step: null,
    history: [],
    result: null,
  };
  // Focus (e.g. the mods updated since the game last worked): only groups with one of these mods are
  // suspects; the others count as cleared from the start, so they stay enabled in every test.
  if (focus && focus.length) {
    const f = new Set(focus.map((p) => p.toLowerCase()));
    const inFocus = (i) => clusters[i].packs.some((p) => f.has(p.toLowerCase()));
    const sus = state.suspects.filter(inFocus);
    if (sus.length) {
      state.cleared = state.suspects.filter((i) => !inFocus(i));
      state.suspects = sus;
      state.focus = [...f];
    }
  }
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
  if (s.phase === 'partner') return nextPartner(s);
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
  const crash = info.crash || null;
  let match = null;
  let adopted = false;
  if (crash && crash.signature && outcome === 'crash' && !s.target) {
    s.target = { signature: crash.signature, label: crash.label || crash.kind || '', auto: true, round: s.history.length + 1 };
    adopted = true;
  }
  if (crash && crash.signature && s.target) match = compareSignatures(s.target.signature, crash.signature);
  s.history.push({
    kind: step.kind,
    tested: testPacks(s).length,
    test: [...step.test],
    extra: step.extra ? [...step.extra] : null,
    narrowBefore: s.narrow ? { lo: s.narrow.lo, hi: s.narrow.hi } : null,
    partnerBefore: s.partner ? { stage: s.partner.stage, candidates: s.partner.candidates, pn: s.partner.pn || null } : null,
    suspectsBefore: [...s.suspects],
    clearedBefore: [...s.cleared],
    phaseBefore: s.phase,
    outcome,
    at: Date.now(),
    crash,
    match,
    adopted,
    targetBefore: state.target || null,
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
  } else if (PARTNER_KINDS.has(step.kind)) {
    recordPartner(s, step, outcome);
  } else if (step.kind === 'verify') {
    s.phase = 'done';
    const culprit = s.suspects[0];
    s.result = outcome === 'ok'
      ? { kind: 'found', cluster: culprit, reason: 'Without this group the game works; with it, it crashes.' }
      : { kind: 'unsure', cluster: culprit, reason: 'Without this group the game still crashed. It is involved, but there is at least one more cause.' };
  }
  return next(s);
}

const PARTNER_KINDS = new Set(['alone', 'partner', 'pairConfirm', 'partnerNarrow']);

function undo(state) {
  const last = state.history[state.history.length - 1];
  // Partner search started but nothing of it answered yet: back to the result it started from.
  if (state.partner && (!last || !PARTNER_KINDS.has(last.kind))) return cancelPartner(state);
  // Narrowing started but nothing answered yet: go back to the group result.
  if (state.narrow && (!last || last.kind !== 'narrow')
    && (state.phase === 'narrow' || (state.phase === 'done' && state.result && state.result.kind === 'member'))) return cancelNarrow(state);
  if (!last) return state;
  const s = { ...state, history: state.history.slice(0, -1), suspects: last.suspectsBefore, cleared: last.clearedBefore, phase: last.phaseBefore, result: null };
  if ('targetBefore' in last) s.target = last.targetBefore;
  if (last.kind === 'narrow') s.narrow = { ...state.narrow, ...last.narrowBefore };
  else if (PARTNER_KINDS.has(last.kind)) s.partner = { ...state.partner, ...last.partnerBefore };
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

// ---------- partner search ----------

/** The packs that make up the found culprit (with what it needs) and the label used for it. */
function culpritOf(state, r = state.result) {
  if (r.kind === 'member') return { packs: [...r.needs, r.member], main: [r.member] };
  return { packs: [...state.clusters[r.cluster].packs], main: [...state.clusters[r.cluster].packs] };
}

/** Everything that could be the partner: the other groups, and for a single mod its siblings in the group. */
function partnerUnits(state, r, mods) {
  const units = [];
  state.clusters.forEach((c, i) => {
    if (i === r.cluster) return;
    const u = { packs: [...c.packs], main: [...c.packs] };
    if (c.packs.length > 1 && mods) u.group = groupOrder(c.packs, mods);
    units.push(u);
  });
  if (r.kind === 'member' && state.narrow) {
    const n = state.narrow;
    const own = new Set([...r.needs, r.member]);
    for (const p of n.order) if (!own.has(p)) units.push({ packs: [...needsOf(n, p), p], main: [p], sibling: true });
  }
  return units;
}

/** Packs enabled by a history entry, when it recorded them. */
function entryPacks(state, h) {
  if (!h.test) return null;
  return new Set([...h.test.flatMap((i) => state.clusters[i].packs), ...(h.extra || [])].map((p) => p.toLowerCase()));
}

/** Start testing whether the culprit needs a partner. */
function partner(state, mods) {
  const r = state.result;
  if (!r || (r.kind !== 'found' && r.kind !== 'member')) throw new Error('The partner search needs a found culprit');
  if (r.aloneConfirmed) throw new Error('This culprit already crashes on its own');
  const culprit = culpritOf(state, r);
  const s = { ...state, phase: 'partner', result: null, partner: { stage: 'alone', culprit, units: partnerUnits(state, r, mods), candidates: [], prevResult: r } };
  return next(s);
}

function cancelPartner(state) {
  if (!state.partner) return state;
  const history = state.history.filter((h) => !PARTNER_KINDS.has(h.kind));
  return { ...state, history, phase: 'done', step: null, result: state.partner.prevResult, partner: null };
}

const unitCount = (p, idxs) => idxs.reduce((n, i) => n + p.units[i].main.length, 0);

function nextPartner(s) {
  const p = s.partner;
  const base = p.culprit.packs;
  if (p.stage === 'alone') {
    s.step = { kind: 'alone', test: [], extra: [...base] };
    return s;
  }
  if (p.stage === 'pnarrow') {
    const g = p.pn;
    if (g.hi - g.lo <= 1) {
      const member = g.order[g.hi - 1];
      const u = p.units[p.candidates[0]];
      s.phase = 'done';
      s.step = null;
      s.result = {
        kind: 'pair',
        reason: `Each of them works without the other; started together, with nothing else, they crash. Of the partner's group (${u.main.length} mods) it is this one${needsOf(g, member).length ? ', together with what it needs' : ''}.`,
        culprit: p.culprit,
        partner: { packs: [...needsOf(g, member), member], main: [member], needs: needsOf(g, member), dependents: dependentsOf(g, member), group: u.main },
        prevResult: p.prevResult,
      };
      return s;
    }
    const mid = Math.floor((g.lo + g.hi) / 2);
    s.step = { kind: 'partnerNarrow', test: [], extra: [...base, ...g.order.slice(0, mid)], mid };
    return s;
  }
  if (p.stage === 'confirm') {
    const u = p.units[p.candidates[0]];
    s.step = { kind: 'pairConfirm', test: [], extra: [...base, ...u.packs] };
    return s;
  }
  if (p.candidates.length === 0) {
    s.phase = 'done';
    s.step = null;
    s.result = { kind: 'inconclusive', fromPartner: true, reason: 'On its own the suspect works, and every other mod has already worked together with it. The crash needs three or more mods together, or it does not happen every time.' };
    return s;
  }
  if (p.candidates.length === 1) {
    s.partner = { ...p, stage: 'confirm' };
    return nextPartner(s);
  }
  // First half by number of mods, load order kept.
  const total = unitCount(p, p.candidates);
  const half = [];
  let n = 0;
  for (const i of p.candidates) {
    if (half.length && n + p.units[i].main.length / 2 > total / 2) break;
    half.push(i);
    n += p.units[i].main.length;
  }
  if (half.length === p.candidates.length) half.pop();
  s.step = { kind: 'partner', test: [], extra: [...base, ...half.flatMap((i) => p.units[i].packs)], half };
  return s;
}

function recordPartner(s, step, outcome) {
  const p = { ...s.partner };
  s.partner = p;
  if (step.kind === 'alone') {
    if (outcome === 'crash') {
      s.phase = 'done';
      const prev = p.prevResult;
      s.result = { ...prev, aloneConfirmed: true, reason: `${prev.reason} Started on its own, with only what it needs, it crashes too: no other mod is involved.` };
      return;
    }
    // Works alone: a partner is needed. Skip every unit that already worked together with the culprit.
    const culprit = p.culprit.packs.map((x) => x.toLowerCase());
    const worked = s.history.filter((h) => h.outcome === 'ok').map((h) => entryPacks(s, h)).filter((set) => set && culprit.every((c) => set.has(c)));
    p.candidates = p.units.map((_, i) => i).filter((i) => !worked.some((set) => p.units[i].packs.every((x) => set.has(x.toLowerCase()))));
    p.stage = 'search';
  } else if (step.kind === 'partner') {
    p.candidates = outcome === 'crash' ? step.half : p.candidates.filter((i) => !step.half.includes(i));
  } else if (step.kind === 'partnerNarrow') {
    p.pn = { ...p.pn };
    if (outcome === 'crash') p.pn.hi = step.mid;
    else p.pn.lo = step.mid;
  } else if (step.kind === 'pairConfirm') {
    const u = p.units[p.candidates[0]];
    if (outcome === 'crash' && u.group && u.group.order.length > 1) {
      // The partner is a group: find the mod in it (culprit alone works, culprit + whole group crashes).
      p.stage = 'pnarrow';
      p.pn = { order: u.group.order, needs: u.group.needs, lo: 0, hi: u.group.order.length };
      return;
    }
    s.phase = 'done';
    s.result = outcome === 'crash'
      ? { kind: 'pair', reason: 'Each of them works without the other; started together, with nothing else, they crash.', culprit: p.culprit, partner: u, prevResult: p.prevResult }
      : { kind: 'inconclusive', fromPartner: true, reason: 'These two together, with nothing else, did not crash. The crash needs a third mod, or it does not happen every time.', culprit: p.culprit, partner: u };
  }
}

/** Packs enabled in the current test. */
/** Set or clear the crash being hunted; earlier rounds are compared again. */
function setTarget(state, target) {
  const t = target && target.signature ? { signature: target.signature, label: target.label || '', auto: false } : null;
  const history = state.history.map((h) => ({ ...h, match: h.crash && h.crash.signature && t ? compareSignatures(t.signature, h.crash.signature) : null, adopted: false }));
  return { ...state, target: t, history };
}

function testPacks(state) {
  if (!state.step) return [];
  const seen = new Set();
  return [...state.step.test.flatMap((i) => state.clusters[i].packs), ...(state.step.extra || [])]
    .filter((p) => (seen.has(p.toLowerCase()) ? false : seen.add(p.toLowerCase())));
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
  let disableChoices = null;
  if (r && r.kind === 'pair') {
    const base = r.prevResult;
    const own = base.kind === 'member' ? [base.member, ...(base.dependents || [])] : r.culprit.main;
    let other = r.partner.main;
    if (r.partner.dependents) other = [...r.partner.main, ...r.partner.dependents];
    else if (r.partner.sibling && n) other = [...r.partner.main, ...dependentsOf(n, r.partner.main[0])];
    const ownSet = new Set(r.culprit.packs);
    disableChoices = { culprit: own, partner: other.filter((x) => !ownSet.has(x)) };
    culpritPacks = [...r.culprit.main, ...r.partner.main];
  } else if (r && r.kind === 'member') {
    culpritPacks = [r.member];
    disablePacks = [r.member, ...(r.dependents || [])];
  } else if (r && r.cluster != null) {
    culpritPacks = state.clusters[r.cluster].packs;
    disablePacks = culpritPacks;
  }
  let stepsLeft = 0;
  const pt = state.partner;
  if (state.phase === 'partner') {
    stepsLeft = pt.stage === 'alone' ? 2 + Math.ceil(Math.log2(Math.max(1, pt.units.length)))
      : pt.stage === 'confirm' ? 1
        : pt.stage === 'pnarrow' ? Math.ceil(Math.log2(Math.max(2, pt.pn.hi - pt.pn.lo)))
          : 1 + Math.ceil(Math.log2(Math.max(1, pt.candidates.length)));
  } else if (state.phase === 'narrow') stepsLeft = Math.ceil(Math.log2(Math.max(2, n.hi - n.lo)));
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
    disableChoices,
    differentRounds: state.history.map((h, i) => (h.match === 'different' ? i + 1 : 0)).filter(Boolean),
    canPartner: !!(r && (r.kind === 'found' || r.kind === 'member') && !r.aloneConfirmed),
    partnerCandidates: pt && state.phase === 'partner' ? pt.candidates.map((i) => pt.units[i].main).flat().length : 0,
    canNarrow: !!(r && r.kind === 'found' && r.cluster != null && state.clusters[r.cluster].packs.length > 1),
    narrowSteps: r && r.kind === 'found' && r.cluster != null ? Math.ceil(Math.log2(Math.max(2, state.clusters[r.cluster].packs.length))) : 0,
  };
}

module.exports = { setTarget, create, record, undo, next, narrow, cancelNarrow, partner, cancelPartner, testPacks, testEntries, view, clustersFor, groupOrder };
