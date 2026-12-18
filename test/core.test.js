'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { readPack, readEntry, parseDbHeader, dbVersions } = require('../src/core/pack');
const { parseUsedMods, buildUsedMods, writeUsedMods } = require('../src/core/usedmods');
const { parseVdf, get } = require('../src/core/vdf');
const { effectiveOrder, sortSmart } = require('../src/core/sort');
const { analyze } = require('../src/core/analysis');
const { reconcile } = require('../src/core/profiles');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warloader3-test-'));

/** Build a PFH5 pack: files = [{ name, data: Buffer, compress? }] */
function makePack(file, { type = 3, deps = [], files = [] }) {
  const flags = type | 0x40; // with index timestamps
  const depBuf = Buffer.concat(deps.map((d) => Buffer.from(d + '\0')));
  const datas = files.map((f) => {
    if (!f.compress) return f.data;
    const z = zlib.zstdCompressSync(f.data);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(f.data.length);
    return Buffer.concat([head, z]);
  });
  const idx = Buffer.concat(files.map((f, i) => {
    const b = Buffer.alloc(9);
    b.writeUInt32LE(datas[i].length, 0);
    b.writeUInt32LE(0, 4);
    b[8] = f.compress ? 1 : 0;
    return Buffer.concat([b, Buffer.from(f.name + '\0')]);
  }));
  const h = Buffer.alloc(28);
  h.write('PFH5', 0, 'latin1');
  h.writeUInt32LE(flags, 4);
  h.writeUInt32LE(deps.length, 8);
  h.writeUInt32LE(depBuf.length, 12);
  h.writeUInt32LE(files.length, 16);
  h.writeUInt32LE(idx.length, 20);
  h.writeUInt32LE(1700000000, 24);
  fs.writeFileSync(file, Buffer.concat([h, depBuf, idx, ...datas]));
  return file;
}

function dbTable(version, guid = '0123abcd-0000-1111-2222-333344445555') {
  const parts = [];
  const g = Buffer.from(guid, 'utf16le');
  const gh = Buffer.alloc(6);
  Buffer.from([0xfd, 0xfe, 0xfc, 0xff]).copy(gh);
  gh.writeUInt16LE(guid.length, 4);
  parts.push(gh, g);
  if (version) {
    const v = Buffer.alloc(8);
    Buffer.from([0xfc, 0xfd, 0xfe, 0xff]).copy(v);
    v.writeUInt32LE(version, 4);
    parts.push(v);
  }
  parts.push(Buffer.from([1, 0, 0, 0, 0]));
  return Buffer.concat(parts);
}

test('reads PFH5 header, dependencies, index and DB versions (plain and zstd)', () => {
  const p = makePack(path.join(tmp, 'a.pack'), {
    deps: ['base.pack'],
    files: [
      { name: 'db/units_tables/my_units', data: dbTable(7) },
      { name: 'db/old_tables/x', data: dbTable(0) },
      { name: 'script/campaign/mod/a.lua', data: Buffer.from('print(1)'), compress: true },
    ],
  });
  const pack = readPack(p);
  assert.equal(pack.type, 'mod');
  assert.deepEqual(pack.dependencies, ['base.pack']);
  assert.equal(pack.files.length, 3);
  assert.equal(readEntry(p, pack.files[2]).toString(), 'print(1)');
  assert.deepEqual(Object.fromEntries(dbVersions(pack)), { units_tables: 7, old_tables: 0 });
  assert.deepEqual(parseDbHeader(dbTable(12)), { guid: '0123abcd-0000-1111-2222-333344445555', version: 12 });
});

test('used_mods.txt round trip, CRLF, backup', () => {
  const content = buildUsedMods([
    { pack: 'a.pack', gameDir: 'S:/steamapps/workshop/content/1142710/1' },
    { pack: 'b.pack', gameDir: null },
  ]);
  assert.equal(content, 'add_working_directory "S:/steamapps/workshop/content/1142710/1";\r\nmod "a.pack";\r\nmod "b.pack";\r\n');
  assert.deepEqual(parseUsedMods(content), { workingDirs: ['S:/steamapps/workshop/content/1142710/1'], mods: ['a.pack', 'b.pack'] });
  assert.deepEqual(parseUsedMods('mod "x.pack";mod "y.pack"').mods, ['x.pack', 'y.pack']);
  const f = path.join(tmp, 'used_mods.txt');
  fs.writeFileSync(f, 'old');
  const r = writeUsedMods(f, content, { backupDir: path.join(tmp, 'bk') });
  assert.equal(fs.readFileSync(f, 'utf8'), content);
  assert.equal(fs.readFileSync(r.backup, 'utf8'), 'old');
});

test('vdf parser', () => {
  const v = parseVdf('"AppState"\n{\n\t"buildid"\t\t"27229048"\n\t"x" { "y" "1" }\n}');
  assert.equal(get(get(v, 'appstate'), 'BuildId'), '27229048');
  assert.equal(v.AppState.x.y, '1');
});

const mods = [
  { key: 'base.pack', pack: 'base.pack', dependencies: [], files: ['db/a_tables/x', 'script/s.lua'], dbVersions: { a_tables: 1 }, native: [], source: 'workshop', workshopId: '1' },
  { key: '!patch.pack', pack: '!patch.pack', dependencies: ['base.pack'], files: ['script/s.lua'], dbVersions: {}, native: [], source: 'workshop', workshopId: '2' },
  { key: 'other.pack', pack: 'other.pack', dependencies: [], files: ['ui/x.png'], dbVersions: {}, native: [], source: 'data' },
];
const scan = {
  install: { workshopDir: '/ws' },
  mods,
  vanilla: { packs: [{ pack: 'data.pack' }], dbVersions: { a_tables: 3 }, dbFiles: [] },
  workshopState: { items: {} },
  usedMods: { missingDirs: [] },
  history: null,
};

test('effective order hoists dependencies like the game does', () => {
  const order = [{ pack: '!patch.pack', enabled: true }, { pack: 'other.pack', enabled: true }, { pack: 'base.pack', enabled: true }];
  assert.deepEqual(effectiveOrder(order, mods).map((e) => e.pack), ['base.pack', '!patch.pack', 'other.pack']);
  assert.deepEqual(sortSmart(order, mods).map((e) => e.pack), ['base.pack', '!patch.pack', 'other.pack']);
});

test('analysis: missing pack, missing dependency, outdated tables, conflicts', () => {
  const order = [{ pack: '!patch.pack', enabled: true }, { pack: 'ghost.pack', enabled: true }, { pack: 'base.pack', enabled: false }];
  const a = analyze(scan, order, {});
  const codes = a.issues.map((i) => i.code);
  assert.ok(codes.includes('MISSING_PACK'));
  assert.ok(codes.includes('MISSING_DEPENDENCY'));
  const a2 = analyze(scan, [{ pack: '!patch.pack', enabled: true }, { pack: 'base.pack', enabled: true }], {});
  assert.ok(a2.issues.some((i) => i.code === 'OUTDATED_TABLES' && i.mod === 'base.pack'));
  // base is hoisted in front of the patch, so base wins the shared script
  assert.deepEqual(a2.conflicts.map((c) => [c.winner, c.loser, c.count]), [['base.pack', '!patch.pack', 1]]);
});

test('reconcile keeps order, adds new mods disabled', () => {
  const r = reconcile([{ pack: 'other.pack', enabled: true }, { pack: 'gone.pack', enabled: true }], mods);
  assert.deepEqual(r.map((e) => [e.pack, e.enabled]), [['other.pack', true], ['gone.pack', true], ['!patch.pack', false], ['base.pack', false]]);
});

const { moveToEnabledPosition, patchBases } = require('../src/core/sort');
const bisect = require('../src/core/bisect');
const { summarize } = require('../src/core/minidump');

test('auto-sort: patches above their base, pins keep their place, disabled and missing last', () => {
  const ms = [
    { key: 'alpha.pack', pack: 'alpha.pack', dependencies: [] },
    { key: 'zetaland.pack', pack: 'zetaland.pack', dependencies: [] },
    { key: 'zetaland_compat_patch.pack', pack: 'zetaland_compat_patch.pack', dependencies: [] },
    { key: 'mid.pack', pack: 'mid.pack', dependencies: [] },
  ];
  const entries = [
    { pack: 'zetaland.pack', enabled: true },
    { pack: 'mid.pack', enabled: true, pin: 1 },
    { pack: 'gone.pack', enabled: true },
    { pack: 'zetaland_compat_patch.pack', enabled: true },
    { pack: 'alpha.pack', enabled: false, pin: 2 },
  ];
  assert.deepEqual(sortSmart(entries, ms).map((e) => [e.pack, e.pin || 0]), [
    ['mid.pack', 1], ['zetaland_compat_patch.pack', 0], ['zetaland.pack', 0], ['alpha.pack', 0], ['gone.pack', 0],
  ]);
  assert.deepEqual([...patchBases(['!!!3_legendary_guys.pack', '!!!3_legendary_guys_temp-patch.pack'])], [['!!!3_legendary_guys_temp-patch.pack', '!!!3_legendary_guys.pack']]);
});

test('move to an enabled position skips disabled mods', () => {
  const list = [{ pack: 'a', enabled: true }, { pack: 'x', enabled: false }, { pack: 'b', enabled: true }, { pack: 'c', enabled: true }];
  assert.deepEqual(moveToEnabledPosition(list, 3, 1).map((e) => e.pack), ['c', 'a', 'x', 'b']);
  assert.deepEqual(moveToEnabledPosition(list, 0, 3).map((e) => e.pack), ['x', 'b', 'c', 'a']);
  assert.deepEqual(moveToEnabledPosition(list, 0, 99).map((e) => e.pack), ['x', 'b', 'c', 'a']);
});

test('crash bisect finds the culprit and keeps dependency groups together', () => {
  const ms = [];
  const entries = [];
  for (let i = 0; i < 40; i++) {
    const pack = `mod${String(i).padStart(2, '0')}.pack`;
    ms.push({ key: pack, pack, dependencies: i === 21 ? ['mod07.pack'] : [] });
    entries.push({ pack, enabled: true });
  }
  let s = bisect.create({ profile: 'p', entries, mods: ms });
  assert.equal(s.clusters.length, 39); // mod21 + mod07 form one group
  const culprit = 'mod21.pack';
  let launches = 0;
  while (s.phase !== 'done') {
    const on = bisect.testPacks(s);
    if (on.includes('mod21.pack')) assert.ok(on.includes('mod07.pack'), 'dependency enabled together');
    s = bisect.record(s, s.step.kind !== 'vanilla' && on.includes(culprit) ? 'crash' : 'ok');
    launches++;
  }
  assert.equal(s.result.kind, 'found');
  assert.deepEqual([...bisect.view(s).culpritPacks].sort(), ['mod07.pack', 'mod21.pack']);
  assert.ok(launches <= 9, `took ${launches} launches`);
  // undo goes back one answer
  const u = bisect.undo(s);
  assert.notEqual(u.phase, 'done');
  // vanilla crash ends with "not a mod"
  const v = bisect.record(bisect.create({ profile: 'p', entries, mods: ms }), 'crash');
  assert.equal(v.result.kind, 'vanilla');
});

test('minidump summary explains access violations', () => {
  const dump = {
    timestamp: 1, modules: [{ base: 0x140000000n, size: 0x1000000, name: 'Warhammer3.exe', path: 'S:\\steamapps\\common\\Total War WARHAMMER III\\Warhammer3.exe' },
      { base: 0x7ff000000000n, size: 0x10000, name: 'evil_hook.dll', path: 'S:\\steamapps\\common\\Total War WARHAMMER III\\evil_hook.dll' }],
    exception: { code: 0xc0000005, address: 0x140000100n, params: [0n, 0x70n] },
  };
  const s1 = summarize(dump, {});
  assert.equal(s1.where, 'Warhammer3.exe+0x100');
  assert.match(s1.detail, /reading NULL\+0x70/);
  assert.deepEqual(s1.foreignModules, ['evil_hook.dll']);
  const s2 = summarize({ ...dump, exception: { code: 0xc0000005, address: 0x5000n, params: [8n, 0x5000n] } }, {});
  assert.ok(s2.outsideModules);
  assert.match(s2.detail, /executing/);
});

test('narrowing inside a group finds the member and keeps every mod with what it needs', () => {
  const ms = [];
  const entries = [];
  const mk = (pack, deps = []) => { ms.push({ key: pack, pack, dependencies: deps }); entries.push({ pack, enabled: true }); };
  mk('base_framework.pack');
  mk('sub_a.pack', ['base_framework.pack']);
  mk('sub_b.pack', ['base_framework.pack']);
  mk('sub_c.pack', ['sub_b.pack']);
  mk('base_framework_compat_patch.pack');
  for (let i = 0; i < 12; i++) mk(`other${i}.pack`);
  for (const culprit of ['base_framework.pack', 'sub_a.pack', 'sub_c.pack', 'base_framework_compat_patch.pack']) {
    let s = bisect.create({ profile: 'p', entries, mods: ms });
    const run = () => {
      while (s.phase !== 'done') {
        const on = bisect.testPacks(s);
        for (const p of on) for (const d of ms.find((m) => m.pack === p).dependencies) assert.ok(on.includes(d), `${p} enabled without ${d}`);
        if (on.includes('base_framework_compat_patch.pack')) assert.ok(on.includes('base_framework.pack'), 'patch without base');
        s = bisect.record(s, s.step.kind !== 'vanilla' && on.includes(culprit) ? 'crash' : 'ok');
      }
    };
    run();
    assert.equal(s.result.kind, 'found');
    assert.ok(bisect.view(s).canNarrow);
    s = bisect.narrow(s, ms);
    assert.equal(s.phase, 'narrow');
    run();
    assert.equal(s.result.kind, 'member');
    assert.equal(s.result.member, culprit);
    const v = bisect.view(s);
    assert.deepEqual(v.culpritPacks, [culprit]);
    assert.ok(v.disablePacks.includes(culprit));
    if (culprit === 'sub_c.pack') assert.deepEqual(s.result.needs, ['base_framework.pack', 'sub_b.pack']);
    if (culprit === 'base_framework.pack') assert.equal(v.disablePacks.length, 5); // everything needs it
    if (culprit === 'sub_a.pack') assert.deepEqual(v.disablePacks, ['sub_a.pack']);
    // undo steps back into narrowing; going back further returns to the group result
    let u = bisect.undo(s);
    assert.equal(u.phase, 'narrow');
    while (u.phase === 'narrow') u = bisect.undo(u);
    assert.equal(u.result.kind, 'found');
    assert.equal(u.narrow, null);
  }
});

test('partner search finds two mods that only crash together', () => {
  const ms = [];
  const entries = [];
  const mk = (pack, deps = []) => { ms.push({ key: pack, pack, dependencies: deps }); entries.push({ pack, enabled: true }); };
  mk('base_framework.pack');
  mk('sub_a.pack', ['base_framework.pack']);
  mk('sub_b.pack', ['base_framework.pack']);
  mk('sub_c.pack', ['sub_b.pack']);
  for (let i = 0; i < 60; i++) mk(`m${String(i).padStart(2, '0')}.pack`);
  const play = (rule, narrowFirst) => {
    let s = bisect.create({ profile: 'p', entries, mods: ms });
    const run = () => {
      while (s.phase !== 'done') {
        const on = bisect.testPacks(s);
        for (const p of on) for (const d of ms.find((m) => m.pack === p).dependencies) assert.ok(on.includes(d), `${p} without ${d}`);
        s = bisect.record(s, s.step.kind !== 'vanilla' && rule.every((x) => on.includes(x)) ? 'crash' : 'ok');
      }
    };
    run();
    if (narrowFirst) { s = bisect.narrow(s, ms); run(); }
    assert.ok(bisect.view(s).canPartner);
    s = bisect.partner(s, ms);
    run();
    return s;
  };
  // two plain mods
  let s = play(['m05.pack', 'm44.pack']);
  assert.equal(s.result.kind, 'pair');
  assert.deepEqual([...bisect.view(s).culpritPacks].sort(), ['m05.pack', 'm44.pack']);
  const ch = bisect.view(s).disableChoices;
  assert.deepEqual([ch.culprit.length, ch.partner.length], [1, 1]);
  // partner inside a group is narrowed down to the one mod
  s = play(['sub_c.pack', 'm30.pack']);
  assert.equal(s.result.kind, 'pair');
  assert.ok(bisect.view(s).culpritPacks.includes('sub_c.pack'));
  assert.ok(!bisect.view(s).culpritPacks.includes('sub_a.pack'));
  // two siblings inside one group
  s = play(['sub_a.pack', 'sub_c.pack'], true);
  assert.equal(s.result.kind, 'pair');
  assert.deepEqual([...bisect.view(s).culpritPacks].sort(), ['sub_a.pack', 'sub_c.pack']);
  // crashes on its own: no partner
  s = play(['m12.pack']);
  assert.equal(s.result.kind, 'found');
  assert.ok(s.result.aloneConfirmed);
  assert.ok(!bisect.view(s).canPartner);
  // three mods needed: inconclusive
  s = play(['m01.pack', 'm02.pack', 'm59.pack']);
  assert.equal(s.result.kind, 'inconclusive');
  // undo all the way back to the result before the partner search
  s = play(['m05.pack', 'm44.pack']);
  while (s.partner) s = bisect.undo(s);
  assert.equal(s.result.kind, 'found');
  assert.equal(s.history.filter((h) => ['alone', 'partner', 'pairConfirm', 'partnerNarrow'].includes(h.kind)).length, 0);
});

test('crash signatures: same spot is the same crash, outside-module crashes group by access', () => {
  const { signatureOf, compareSignatures, groupCrashes } = require('../src/core/minidump');
  const a = { code: '0xc0000005', module: 'Warhammer3.exe', offset: '0x100', access: 'reading', outsideModules: false };
  const b = { ...a, offset: '0x200' };
  const o1 = { code: '0xc0000005', outsideModules: true, access: 'executing' };
  assert.equal(signatureOf(a), '0xc0000005|warhammer3.exe+0x100|reading');
  assert.equal(compareSignatures(signatureOf(a), signatureOf({ ...a })), 'same');
  assert.equal(compareSignatures(signatureOf(a), signatureOf(b)), 'similar');
  assert.equal(compareSignatures(signatureOf(a), signatureOf(o1)), 'different');
  assert.equal(compareSignatures(signatureOf(o1), signatureOf({ ...o1 })), 'same');
  assert.equal(compareSignatures(null, signatureOf(a)), null);
  const list = [
    { file: '3', mtime: 3, kind: 'Access violation', ...o1, signature: signatureOf(o1), foreignModules: ['x.dll'] },
    { file: '2', mtime: 2, kind: 'Access violation', ...a, signature: signatureOf(a), foreignModules: [] },
    { file: '1', mtime: 1, kind: 'Access violation', ...o1, signature: signatureOf(o1), foreignModules: ['x.dll', 'y.dll'] },
  ];
  const g = groupCrashes(list);
  assert.equal(g.length, 2);
  assert.equal(g[0].count, 2);
  assert.deepEqual(g[0].modules, [{ name: 'x.dll', count: 2 }, { name: 'y.dll', count: 1 }]);
  assert.deepEqual(g[0].commonModules, ['x.dll']);
});

test('bisect compares crash rounds with the hunted crash', () => {
  const ms = [];
  const entries = [];
  for (let i = 0; i < 16; i++) { const p = `m${i}.pack`; ms.push({ key: p, pack: p, dependencies: [] }); entries.push({ pack: p, enabled: true }); }
  const A = { file: 'a', signature: '0xc0000005|outside|executing', label: 'A' };
  const B = { file: 'b', signature: '0xc0000005|warhammer3.exe+0x10|reading', label: 'B' };
  // no target: the first crash dump becomes it
  let s = bisect.create({ profile: 'p', entries, mods: ms, vanillaCheck: false });
  s = bisect.record(s, 'crash', { crash: A });
  assert.equal(s.target.signature, A.signature);
  assert.ok(s.history[0].adopted);
  s = bisect.record(s, 'ok', { crash: B });
  assert.equal(s.history[1].match, 'different');
  assert.deepEqual(bisect.view(s).differentRounds, [2]);
  // retargeting compares every round again; undo restores the earlier target
  const t = bisect.setTarget(s, { signature: B.signature, label: 'B' });
  assert.deepEqual(t.history.map((h) => h.match), ['different', 'same']);
  const u = bisect.undo(bisect.undo(s));
  assert.equal(u.target, null);
  // a target chosen at the start is kept
  const c = bisect.create({ profile: 'p', entries, mods: ms, target: { signature: B.signature, label: 'B' } });
  assert.equal(c.target.auto, false);
});
