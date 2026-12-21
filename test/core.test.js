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
const { reconcile, usageByPack } = require('../src/core/profiles');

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

test('save backups: newest saves copied, unchanged sets skipped, rotation, restore never overwrites', () => {
  const saves = require('../src/core/saves');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-saves-'));
  const app = path.join(tmp, 'appdata');
  const root = path.join(tmp, 'backups');
  fs.mkdirSync(path.join(app, 'save_games'), { recursive: true });
  const mk = (name, t) => {
    const p = path.join(app, 'save_games', name);
    fs.writeFileSync(p, name);
    fs.utimesSync(p, t, t);
  };
  mk('a.save', 1000); mk('b.save', 2000); mk('c.save', 3000); mk('d.save', 4000);
  fs.writeFileSync(path.join(app, 'save_games', 'notes.txt'), 'x');
  const r1 = saves.backupSaves(app, root, { count: 2, keepSets: 2, reason: 'test', now: 10_000_000 });
  assert.deepEqual(r1.set.files.map((f) => f.file).sort(), ['c.save', 'd.save']);
  assert.ok(saves.backupSaves(app, root, { count: 2, keepSets: 2, now: 10_000_100 }).skipped);
  mk('e.save', 5000);
  saves.backupSaves(app, root, { count: 2, keepSets: 2, now: 10_000_200 });
  mk('f.save', 6000);
  saves.backupSaves(app, root, { count: 2, keepSets: 2, now: 10_000_300 });
  const sets = saves.listBackups(root);
  assert.equal(sets.length, 2);
  assert.deepEqual(sets[0].files.map((f) => f.file).sort(), ['e.save', 'f.save']);
  const back = saves.restoreSave(app, root, sets[0].id, 'f.save');
  assert.equal(back.file, 'f (restored).save');
  assert.throws(() => saves.restoreSave(app, root, '../x', 'f.save'));
  assert.equal(saves.backupSaves(path.join(tmp, 'none'), root), null);
});

test('used_mods history lists the current file and the backups, newest first', () => {
  const history = require('../src/core/history');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-hist-'));
  const file = path.join(tmp, 'used_mods.txt');
  const bdir = path.join(tmp, 'backups');
  fs.writeFileSync(file, 'mod "a.pack";\r\n');
  writeUsedMods(file, 'mod "a.pack";\r\nmod "b.pack";\r\n', { backupDir: bdir });
  writeUsedMods(file, 'mod "c.pack";\r\n', { backupDir: bdir });
  const h = history.listHistory(bdir, file);
  assert.equal(h.length, 3);
  assert.ok(h[0].current);
  assert.deepEqual(h[0].mods, ['c.pack']);
  assert.deepEqual(h.slice(1).map((v) => v.mods.length).sort(), [1, 2]);
  assert.ok(h.slice(1).every((v) => v.replacedAt > 0));
  assert.deepEqual(history.diffLists(['a', 'b'], ['b', 'a', 'c']), { added: ['c'], removed: [], reordered: true });
  assert.throws(() => history.resolveVersion(bdir, file, '../../etc/passwd'));
});

test('game environment drops what an AppImage and Electron add', () => {
  const { cleanEnv } = require('../src/core/launcher');
  const e = cleanEnv({
    APPDIR: '/tmp/.mount_W1', APPIMAGE: '/x.AppImage', ARGV0: 'x', OWD: '/h', HOME: '/h',
    PATH: '/tmp/.mount_W1:/tmp/.mount_W1/usr/sbin:/usr/bin', LD_LIBRARY_PATH: '/tmp/.mount_W1/usr/lib',
    XDG_DATA_DIRS: '/tmp/.mount_W1/usr/share/:/usr/share/', ORIGINAL_XDG_CURRENT_DESKTOP: 'KDE', XDG_CURRENT_DESKTOP: 'Unity', ELECTRON_RUN_AS_NODE: '1',
  });
  assert.deepEqual(e, { HOME: '/h', PATH: '/usr/bin', XDG_DATA_DIRS: '/usr/share/', XDG_CURRENT_DESKTOP: 'KDE' });
});

test('a save belongs to the launch session it was written in', () => {
  const { sessionFor } = require('../src/core/saves');
  const min = 60000;
  const sessions = [{ id: 1, start: 10 * min, end: 50 * min }, { id: 2, start: 100 * min, end: null }, { id: 3, start: 200 * min, end: 300 * min }];
  assert.equal(sessionFor(30 * min, sessions).id, 1);
  assert.equal(sessionFor(50 * min + 30000, sessions).id, 1); // the autosave on exit
  assert.equal(sessionFor(70 * min, sessions), null); // after the game exited, before the next start
  assert.equal(sessionFor(150 * min, sessions).id, 2); // no end recorded: until the next session
  assert.equal(sessionFor(250 * min, sessions).id, 3);
  assert.equal(sessionFor(5 * min, sessions), null);
});

test('pre-flight: passes once the script log settled, fails on crash or early exit', () => {
  const { evaluate } = require('../src/core/preflight');
  const t0 = 1_000_000;
  const base = { launchedAt: t0, firstSeen: t0 + 5000, running: true, crash: null };
  assert.equal(evaluate({ ...base, now: t0 + 30000, luaLog: null }).state, 'waiting');
  assert.equal(evaluate({ ...base, now: t0 + 30000, luaLog: { mtime: t0 - 1, hasModBlock: true } }).state, 'waiting'); // old log
  assert.equal(evaluate({ ...base, now: t0 + 50000, luaLog: { mtime: t0 + 40000, hasModBlock: true } }).state, 'waiting'); // still being written
  assert.equal(evaluate({ ...base, now: t0 + 61000, luaLog: { mtime: t0 + 40000, hasModBlock: true } }).reason, 'menu');
  assert.equal(evaluate({ ...base, now: t0 + 250000, luaLog: null }).state, 'unsure'); // could be a hang
  assert.equal(evaluate({ ...base, now: t0 + 20000, running: false, luaLog: null }).reason, 'exited');
  assert.equal(evaluate({ ...base, firstSeen: null, now: t0 + 130000, running: false, luaLog: null }).reason, 'not-started');
  assert.equal(evaluate({ ...base, now: t0 + 20000, crash: {}, luaLog: null }).state, 'failed');
});

test('update watch: last played and mods updated since', () => {
  const { lastPlayed, changedSince } = require('../src/core/updates');
  const sessions = [{ start: 5000, dryRun: false }, { start: 90000, bisect: true }, { start: 95000, dryRun: true }];
  assert.equal(lastPlayed({ modifiedLogTime: 3000, sessions }), 5000);
  assert.equal(lastPlayed({ modifiedLogTime: 70000, sessions }), 70000);
  assert.equal(lastPlayed({}), null);
  // the game rewrote modified.log during a pre-flight check: that is not playing
  assert.equal(lastPlayed({ modifiedLogTime: 30000, sessions: [...sessions, { start: 29000, end: 60000, preflight: true }] }), 5000);
  const mods = [
    { key: 'a.pack', pack: 'a.pack', timeUpdated: 10, title: 'A' },
    { key: 'b.pack', pack: 'b.pack', timeUpdated: 2 },
    { key: 'c.pack', pack: 'c.pack', timeUpdated: 20 },
  ];
  const r = changedSince(5000, mods, [{ pack: 'A.pack', enabled: true }, { pack: 'c.pack', enabled: false }]);
  assert.deepEqual(r.updated.map((u) => u.key), ['c.pack', 'a.pack']);
  assert.deepEqual(r.enabledUpdated.map((u) => u.key), ['a.pack']);
  assert.equal(changedSince(null, mods, []).updated.length, 0);
});

test('profile export/import round trip, missing mods, used_mods.txt import', () => {
  const io = require('../src/core/profileio');
  const mods = [{ key: 'a.pack', pack: 'a.pack', workshopId: '11', title: 'Mod A' }, { key: 'b.pack', pack: 'b.pack' }];
  const profiles = {
    Main: { autoSort: false, entries: [{ pack: 'a.pack', enabled: true, pin: 2 }, { pack: 'b.pack', enabled: false }, { pack: 'gone.pack', enabled: true, workshopId: '99' }] },
    Other: { entries: [{ pack: 'b.pack', enabled: true }] },
  };
  const one = io.exportOne('Main', profiles.Main, mods, new Date(0));
  assert.equal(one.format, io.FORMAT_ONE);
  assert.deepEqual(one.entries[0], { pack: 'a.pack', enabled: true, pin: 2, workshopId: '11', title: 'Mod A' });
  const back = io.parseImport('main.json', JSON.stringify(one));
  assert.equal(back.length, 1);
  assert.equal(back[0].name, 'Main');
  assert.equal(back[0].autoSort, false);
  assert.equal(back[0].entries.length, 3);
  const all = io.parseImport('x.json', JSON.stringify(io.exportAll(profiles, 'Main', mods)));
  assert.deepEqual(all.map((p) => p.name), ['Main', 'Other']);
  // only enabled, not installed mods are reported, with their Workshop id
  assert.deepEqual(io.missingMods(back[0].entries, mods), [{ pack: 'gone.pack', workshopId: '99', title: null }]);
  const used = io.parseImport('/x/used_mods.txt', 'working_directory "C:/w";\nmod "a.pack";\nmod "b.pack";\n');
  assert.deepEqual(used[0].used.mods, ['a.pack', 'b.pack']);
  assert.equal(used[0].name, 'used_mods');
  assert.throws(() => io.parseImport('x.json', '{"foo":1}'), /Not a Warloader3 profile/);
  assert.throws(() => io.parseImport('x.json', '{bad'), /Not a valid JSON/);
  assert.throws(() => io.parseImport('x.txt', 'hello'), /No mods/);
  assert.equal(io.uniqueName('Main', (n) => n === 'Main' || n === 'Main (2)'), 'Main (3)');
});

test('continue campaign arguments and launch plan', () => {
  const { campaignLoadArgs, plan } = require('../src/core/launcher');
  assert.deepEqual(campaignLoadArgs('Reikland_Quick Save.613.save'), ['game_startup_mode', 'campaign_load', 'Reikland_Quick Save.613.save', ';']);
  assert.throws(() => campaignLoadArgs('a";b.save'));
  assert.throws(() => campaignLoadArgs('../x.save'));
  assert.throws(() => campaignLoadArgs('notes.txt'));
  const p = plan({ gameDir: '/g', exe: '/g/Warhammer3.exe', steamRoot: '/s' }, 'steam', { startupArgs: campaignLoadArgs('s.save') });
  assert.deepEqual(p.args.slice(-5), ['game_startup_mode', 'campaign_load', 's.save', ';', 'used_mods.txt;']);
});

test('bisect focus: only the focused groups are suspects', () => {
  const bisect = require('../src/core/bisect');
  const mods = [];
  const entries = [];
  for (let i = 0; i < 20; i++) {
    const p = `m${i}.pack`;
    mods.push({ key: p, pack: p, dependencies: i === 5 ? ['m6.pack'] : [] });
    entries.push({ pack: p, enabled: true });
  }
  const s = bisect.create({ profile: 'p', entries, mods, vanillaCheck: false, focus: ['M5.pack', 'm12.pack'] });
  assert.equal(s.suspects.length, 2); // {m5, m6} and {m12}
  assert.ok(bisect.testPacks(s).includes('m0.pack')); // cleared mods stay enabled
  const none = bisect.create({ profile: 'p', entries, mods, vanillaCheck: false, focus: ['nope.pack'] });
  assert.equal(none.suspects.length, none.clusters.length); // unknown focus: normal hunt
});

test('gamePids: only the game process, not wrappers that mention it', () => {
  const { gamePids } = require('../src/core/launcher');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proc-'));
  const proc = (pid, argv) => {
    fs.mkdirSync(path.join(dir, String(pid)));
    fs.writeFileSync(path.join(dir, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
  };
  proc(100, ['Z:\\home\\u\\steamapps\\common\\Total War WARHAMMER III\\Warhammer3.exe', 'used_mods.txt;']);
  proc(101, ['python3', '/s/proton', 'waitforexitandrun', '/g/Warhammer3.exe']);
  proc(102, ['tail', '-f', 'Warhammer3.exe.log']);
  proc(103, ['Warhammer3.exe', '900']);
  fs.mkdirSync(path.join(dir, 'self'));
  assert.deepEqual(gamePids(dir).sort(), [100, 103]);
  fs.rmSync(dir, { recursive: true });
});

test('review fixes: update dismissal, empty profile file, Steam method and spaces', () => {
  const { dismissal, isDismissed } = require('../src/core/updates');
  const r1 = { since: 100, enabledUpdated: [{ timeUpdated: 5 }, { timeUpdated: 9 }] };
  const d = dismissal(r1);
  assert.equal(isDismissed(r1, d), true);
  assert.equal(isDismissed({ since: 100, enabledUpdated: [...r1.enabledUpdated, { timeUpdated: 12 }] }, d), false); // newer update shows again
  assert.equal(isDismissed({ since: 200, enabledUpdated: r1.enabledUpdated }, d), false); // played since
  assert.equal(isDismissed(r1, undefined), false);
  const io = require('../src/core/profileio');
  assert.throws(() => io.parseImport('x.json', JSON.stringify({ format: io.FORMAT_ALL, profiles: [] })), /no profiles/);
  const { plan, campaignLoadArgs } = require('../src/core/launcher');
  const inst = { gameDir: '/g', exe: '/g/Warhammer3.exe', steamRoot: '/s' };
  assert.throws(() => plan(inst, 'steam', { startupArgs: campaignLoadArgs('Reikland_Quick Save.1.save') }), /spaces/);
  assert.ok(plan(inst, 'steam', { startupArgs: campaignLoadArgs('Reikland_Auto-save.1.save') }));
});

test('Proton launch tells Proton the library folders, so it maps drive S:', () => {
  const { plan } = require('../src/core/launcher');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proton-'));
  fs.writeFileSync(path.join(dir, 'proton'), '#!/bin/sh\n');
  const lib = '/home/u/.local/share/Steam';
  const p = plan({ gameDir: `${lib}/steamapps/common/Total War WARHAMMER III`, exe: 'x', library: lib, steamRoot: lib, protonDir: dir, prefixDir: '/p' }, 'proton');
  assert.equal(p.env.STEAM_COMPAT_LIBRARY_PATHS, `${lib}/steamapps`);
  // Proton's own test: a library path that is part of the install path
  assert.ok(p.env.STEAM_COMPAT_LIBRARY_PATHS.split(':').some((l) => p.env.STEAM_COMPAT_INSTALL_PATH.includes(l)));
  fs.rmSync(dir, { recursive: true });
});

test('usageByPack lists the profiles that enable each pack', () => {
  const u = usageByPack({
    Zeta: { entries: [{ pack: 'A.pack', enabled: true }, { pack: 'b.pack', enabled: false }] },
    alpha: { entries: [{ pack: 'a.pack', enabled: true }, { pack: 'C.pack', enabled: true }, { pack: 'a.pack', enabled: true }] },
    empty: {},
  });
  assert.deepStrictEqual(u, { 'a.pack': ['alpha', 'Zeta'], 'c.pack': ['alpha'] });
  assert.deepStrictEqual(usageByPack(null), {});
});

test('Steam launch options become a shell wrapper around the game command, as Steam runs them', () => {
  const { launchOptionsScript, STEAM_LAUNCH_OPTION } = require('../src/core/launcher');
  assert.strictEqual(launchOptionsScript(''), null);
  assert.strictEqual(launchOptionsScript('%command%'), null);
  assert.deepStrictEqual(launchOptionsScript('PROTON_ENABLE_NVAPI=1 gamemoderun mangohud %command%'), { options: 'PROTON_ENABLE_NVAPI=1 gamemoderun mangohud %command%', script: 'PROTON_ENABLE_NVAPI=1 gamemoderun mangohud "$@"' });
  // without %command% the options are extra game arguments
  assert.strictEqual(launchOptionsScript('-skip_intro').script, '"$@" -skip_intro');
  // Warloader3's own option for the Steam method counts as %command%
  assert.strictEqual(launchOptionsScript(`mangohud ${STEAM_LAUNCH_OPTION}`).script, 'mangohud "$@"');
  assert.strictEqual(launchOptionsScript(STEAM_LAUNCH_OPTION), null);
  assert.ok(launchOptionsScript('%command% used_mods.txt;').skipped);
});

test('Proton launch: runtime container, launch options and gamemode, like Steam', () => {
  const { plan } = require('../src/core/launcher');
  const root = path.join(tmp, 'steamroot');
  const proton = path.join(root, 'compatibilitytools.d', 'GE-Test');
  const slr = path.join(root, 'steamapps', 'common', 'SteamLinuxRuntime_4');
  fs.mkdirSync(proton, { recursive: true });
  fs.mkdirSync(slr, { recursive: true });
  fs.writeFileSync(path.join(proton, 'proton'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(proton, 'toolmanifest.vdf'), '"manifest"\n{\n "commandline" "/proton %verb%"\n "require_tool_appid" "4183110"\n}\n');
  fs.writeFileSync(path.join(slr, '_v2-entry-point'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(slr, 'toolmanifest.vdf'), '"manifest"\n{\n "commandline" "/_v2-entry-point --verb=%verb% --"\n}\n');
  fs.writeFileSync(path.join(root, 'steamapps', 'appmanifest_4183110.acf'), '"AppState"\n{\n "appid" "4183110"\n "installdir" "SteamLinuxRuntime_4"\n}\n');
  // Steam user 76561197960265738 = account 10; another user's config changed later but did not sign in last
  for (const [acct, opts] of [['10', 'PROTON_ENABLE_NVAPI=1 gamemoderun mangohud %command%'], ['20', 'other %command%']]) {
    const dir = path.join(root, 'userdata', acct, 'config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'localconfig.vdf'), `"UserLocalConfigStore"\n{\n "Software"\n {\n  "Valve"\n  {\n   "Steam"\n   {\n    "apps"\n    {\n     "1142710"\n     {\n      "LaunchOptions" "${opts}"\n     }\n    }\n   }\n  }\n }\n}\n`);
  }
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'loginusers.vdf'), '"users"\n{\n "76561197960265738"\n {\n  "MostRecent" "1"\n }\n "76561197960265748"\n {\n  "MostRecent" "0"\n }\n}\n');
  const steam = require('../src/core/steam');
  assert.strictEqual(steam.gameLaunchOptions(root), 'PROTON_ENABLE_NVAPI=1 gamemoderun mangohud %command%');

  const install = { steamRoot: root, library: root, libraries: [], gameDir: '/games/Total War WARHAMMER III', exe: '/games/Total War WARHAMMER III/Warhammer3.exe', protonDir: proton, prefixDir: '/pfx' };
  const p = plan(install, 'proton', { scope: false, gpuList: [] });
  assert.strictEqual(p.cmd, '/bin/sh');
  // gamemoderun cannot reach gamemoded from inside the container: Warloader3 registers the game instead
  assert.deepStrictEqual(p.args.slice(0, 3), ['-c', 'PROTON_ENABLE_NVAPI=1 mangohud "$@"', 'sh']);
  assert.strictEqual(p.gamemode, true);
  assert.deepStrictEqual(p.args.slice(3), [path.join(slr, '_v2-entry-point'), '--verb=waitforexitandrun', '--', path.join(proton, 'proton'), 'waitforexitandrun', install.exe, 'used_mods.txt;']);
  assert.strictEqual(p.env.STEAM_COMPAT_TOOL_PATHS, `${proton}:${slr}`);

  // without the runtime gamemoderun works as it is
  const q = plan(install, 'proton', { scope: false, runtime: false, gpuList: [] });
  assert.strictEqual(q.args[1], 'PROTON_ENABLE_NVAPI=1 gamemoderun mangohud "$@"');
  assert.strictEqual(q.gamemode, false);
  assert.strictEqual(q.args[3], path.join(proton, 'proton'));

  // both off: the plain Proton command
  const r = plan(install, 'proton', { scope: false, runtime: false, launchOptions: false, gpuList: [] });
  assert.deepStrictEqual([r.cmd, ...r.args], [path.join(proton, 'proton'), 'waitforexitandrun', install.exe, 'used_mods.txt;']);

  // runtime not installed: Proton runs without it and says so
  const s = plan({ ...install, runtimeOverride: { appId: '4183110', dir: null, entry: null, args: [] } }, 'proton', { scope: false, launchOptions: false, gpuList: [] });
  assert.strictEqual(s.cmd, path.join(proton, 'proton'));
  assert.match(s.notes.join(' '), /not installed/);
});

test('hybrid NVIDIA laptops render on the NVIDIA GPU unless the launch options pick one', () => {
  const { plan, gpus, gameRunning } = require('../src/core/launcher');
  const drm = path.join(tmp, 'drm');
  for (const [card, vendor, device] of [['card1', '0x1002', '0x1900'], ['card2', '0x10de', '0x2d59']]) {
    fs.mkdirSync(path.join(drm, card, 'device'), { recursive: true });
    fs.writeFileSync(path.join(drm, card, 'device', 'vendor'), `${vendor}\n`);
    fs.writeFileSync(path.join(drm, card, 'device', 'device'), `${device}\n`);
  }
  fs.mkdirSync(path.join(drm, 'card1-eDP-1'), { recursive: true }); // a connector, not a GPU
  const list = gpus(drm);
  assert.deepStrictEqual(list, [{ vendor: '1002', device: '1900' }, { vendor: '10de', device: '2d59' }]);
  const install = { steamRoot: null, gameDir: '/g', exe: '/g/Warhammer3.exe', protonDir: path.join(tmp, 'steamroot', 'compatibilitytools.d', 'GE-Test'), prefixDir: '/pfx', runtimeOverride: null };
  const p = plan({ ...install, launchOptionsOverride: 'mangohud %command%' }, 'proton', { scope: false, gpuList: list });
  assert.strictEqual(p.env.MESA_VK_DEVICE_SELECT, '10de:2d59!');
  assert.strictEqual(p.env.__NV_PRIME_RENDER_OFFLOAD, '1');
  // the user's own choice wins, and a single GPU needs nothing
  assert.strictEqual(plan({ ...install, launchOptionsOverride: 'prime-run %command%' }, 'proton', { scope: false, gpuList: list }).env.MESA_VK_DEVICE_SELECT, undefined);
  assert.strictEqual(plan({ ...install, launchOptionsOverride: null }, 'proton', { scope: false, gpuList: [list[1]] }).env.MESA_VK_DEVICE_SELECT, undefined);
  assert.strictEqual(plan({ ...install, launchOptionsOverride: null }, 'proton', { scope: false, gpuList: list, dgpu: false }).env.MESA_VK_DEVICE_SELECT, undefined);

  // the game check reads /proc itself instead of starting pgrep
  const proc = path.join(tmp, 'proc-run');
  fs.mkdirSync(path.join(proc, '200'), { recursive: true });
  fs.writeFileSync(path.join(proc, '200', 'cmdline'), 'python3\0proton\0waitforexitandrun\0/x/Warhammer3.exe\0');
  assert.strictEqual(gameRunning(proc), true);
  fs.writeFileSync(path.join(proc, '200', 'cmdline'), 'bash\0');
  assert.strictEqual(gameRunning(proc), false);
});

// ----- mod list recorded in a save (ESF) -----

/**
 * Minimal ESF writer for tests. Nodes: ['rec', name, children, { long, version }] | ['block', name, [children...]]
 * | ['ascii', s] | ['utf16', s] | ['u32', n] | ['u8', n] | ['bytes', Buffer] (u8 array) | ['asciiArr', [s...]].
 * `wide` (ABCB) writes u32 string lengths, otherwise u16 (ABCA). `cloud` adds a Steam Cloud wrapper.
 */
function makeSave(root, { wide = true, cloud = false } = {}) {
  const names = [];
  const ascii = new Map();
  const utf16 = new Map();
  const nameIdx = (n) => (names.includes(n) ? names.indexOf(n) : names.push(n) - 1);
  const key = (map, s) => (map.has(s) ? map.get(s) : (map.set(s, map.size), map.size - 1));
  const varint = (n) => {
    const out = [n & 0x7f];
    for (n = Math.floor(n / 128); n > 0; n = Math.floor(n / 128)) out.unshift(0x80 | (n & 0x7f));
    return Buffer.from(out);
  };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const recHead = (tag, name, version, long) => {
    const i = nameIdx(name);
    if (long || i > 0x1ff || version > 15) return Buffer.concat([Buffer.from([tag | 0x20]), u16(i), Buffer.from([version])]);
    return Buffer.from([tag | (version << 1) | (i >> 8), i & 0xff]);
  };
  const enc = (n, isRoot = false) => {
    const [kind, a, b, opts = {}] = n;
    switch (kind) {
      case 'rec': {
        const body = Buffer.concat(b.map((c) => enc(c)));
        const head = isRoot ? Buffer.concat([Buffer.from([0x80]), u16(nameIdx(a)), Buffer.from([opts.version || 0])]) : recHead(0x80, a, opts.version || 0, opts.long);
        return Buffer.concat([head, varint(body.length), body]);
      }
      case 'block': {
        const items = b.map((entry) => { const body = Buffer.concat(entry.map((c) => enc(c))); return Buffer.concat([varint(body.length), body]); });
        const body = Buffer.concat(items);
        return Buffer.concat([recHead(0xc0, a, 0, false), varint(body.length), varint(b.length), body]);
      }
      case 'ascii': return Buffer.concat([Buffer.from([0x0f]), u32(key(ascii, a))]);
      case 'utf16': return Buffer.concat([Buffer.from([0x0e]), u32(key(utf16, a))]);
      case 'u32': return a === 0 ? Buffer.from([0x14]) : a === 1 ? Buffer.from([0x15]) : Buffer.concat([Buffer.from([0x08]), u32(a)]);
      case 'u8': return Buffer.from([0x23, a]); // the unknown u8 type the game uses in mod history entries
      case 'bytes': return Buffer.concat([Buffer.from([0x46]), varint(a.length), a]);
      case 'asciiArr': return Buffer.concat([Buffer.from([0x4f]), varint(a.length * 4), ...a.map((s) => u32(key(ascii, s)))]);
      default: throw new Error(kind);
    }
  };
  const tree = enc(root, true);
  const len = (n) => (wide ? u32(n) : u16(n));
  const tables = Buffer.concat([
    u16(names.length), ...names.map((n) => Buffer.concat([u16(n.length), Buffer.from(n, 'latin1')])),
    u32(utf16.size), ...[...utf16].map(([s, i]) => Buffer.concat([len(s.length), Buffer.from(s, 'utf16le'), u32(i)])),
    u32(ascii.size), ...[...ascii].map(([s, i]) => Buffer.concat([len(s.length), Buffer.from(s, 'latin1'), u32(i)])),
  ]);
  const head = Buffer.concat([u32(wide ? 0xabcb : 0xabca), u32(0), u32(1797698771), u32(16 + tree.length)]);
  const esf = Buffer.concat([head, tree, tables]);
  if (!cloud) return esf;
  const wrap = Buffer.alloc(259);
  wrap.set([0x15, 0xef, 0x01]);
  wrap.write('my campaign.save', 3, 'latin1');
  return Buffer.concat([wrap, esf]);
}

const modEntry = (pack, source, flag = 1, last = 0) => [['ascii', pack], ['ascii', source], ['u32', flag], ['u8', last]];

function sampleSave({ mapBytes = 64, history = true } = {}) {
  const entries = [
    modEntry('wh3_main_combi.pack', 'campaigns', 0),
    modEntry('!!_base_mod.pack', '3278112051'),
    modEntry('!!!!_base_mod_compat.pack', '3513364573'),
    modEntry('@local_art.pack', 'data'),
    modEntry('!!_base_mod.pack', '3278112051'), // recorded twice: listed once
    modEntry('zz_last.pack', '2855238321'),
    modEntry('wh3_main_combi.pack', 'campaigns', 1, 1),
  ];
  return ['rec', 'CAMPAIGN_SAVE_GAME', [
    ['rec', 'BUILD', [['asciiArr', ['Total War: Warhammer 3 (9.0.4)', 'v9.0.4  Build 50791.4375593 (modded)']]]],
    ['rec', 'SAVE_GAME_HEADER', [
      ['ascii', 'wh_main_emp_empire'],
      ['utf16', 'Autumn'],
      ['rec', 'DATE', [['u32', 7], ['u32', 2]]],
      ['utf16', 'Grand Principality of Reikland'],
      ['ascii', 'wh3_main_combi'],
      ['ascii', 'v9.0.6  Build 52024.4447449 (modded)'],
      ['block', 'MAPS', [[['ascii', 'main_rome_map'], ['bytes', Buffer.alloc(mapBytes, 7)]]]],
      ...(history ? [['block', 'mod_history_block_name', entries]] : []),
    ], { version: 3, long: true }],
    ['rec', 'COMPRESSED_DATA', [['bytes', Buffer.alloc(5000, 0xee)]]],
  ], { version: 12 }];
}

test('save mod list: load order, Workshop ids, local packs; vanilla and doubles left out', () => {
  const { readSaveMods } = require('../src/core/savemods');
  const file = path.join(tmp, 'plain.save');
  fs.writeFileSync(file, makeSave(sampleSave()));
  const r = readSaveMods(file);
  assert.strictEqual(r.fileName, null);
  assert.deepStrictEqual(r.mods, [
    { pack: '!!_base_mod.pack', workshopId: '3278112051', source: 'workshop' },
    { pack: '!!!!_base_mod_compat.pack', workshopId: '3513364573', source: 'workshop' },
    { pack: '@local_art.pack', workshopId: null, source: 'data' },
    { pack: 'zz_last.pack', workshopId: '2855238321', source: 'workshop' },
  ]);
  assert.strictEqual(r.gameVersion, 'v9.0.6 Build 52024.4447449 (modded)');
  assert.strictEqual(r.faction, 'wh_main_emp_empire');
  assert.strictEqual(r.campaign, 'wh3_main_combi');
  assert.strictEqual(r.title, 'Grand Principality of Reikland');
});

test('save mod list: Steam Cloud copies, ABCA saves and headers larger than the read window', () => {
  const { readSaveMods } = require('../src/core/savemods');
  const packs = (r) => r.mods.map((m) => m.pack);
  const want = ['!!_base_mod.pack', '!!!!_base_mod_compat.pack', '@local_art.pack', 'zz_last.pack'];
  const cloud = path.join(tmp, 'CLOCKWORKCLOUD-98e6b0a533ce9f22');
  fs.writeFileSync(cloud, makeSave(sampleSave(), { cloud: true }));
  assert.deepStrictEqual(packs(readSaveMods(cloud)), want);
  assert.strictEqual(readSaveMods(cloud).fileName, 'my campaign.save');
  const abca = path.join(tmp, 'abca.save');
  fs.writeFileSync(abca, makeSave(sampleSave(), { wide: false }));
  assert.deepStrictEqual(packs(readSaveMods(abca)), want);
  // A minimap of 300 KB in the header: more than the first read, so the window has to grow.
  const big = path.join(tmp, 'big.save');
  fs.writeFileSync(big, makeSave(sampleSave({ mapBytes: 300000 })));
  assert.deepStrictEqual(packs(readSaveMods(big)), want);
});

test('save mod list: the compressed campaign is skipped, not parsed', () => {
  const { readSaveHeader, child } = require('../src/core/esf');
  const file = path.join(tmp, 'skip.save');
  fs.writeFileSync(file, makeSave(sampleSave()));
  const { root, magic } = readSaveHeader(file);
  assert.strictEqual(magic, 0xabcb);
  assert.strictEqual(root.name, 'CAMPAIGN_SAVE_GAME');
  const cd = root.children.find((c) => c.name === 'COMPRESSED_DATA');
  assert.strictEqual(cd.kind, 'skipped');
  assert.ok(child(root, 'SAVE_GAME_HEADER'));
});

test('save mod list: errors for files that are no save, saves without history, and the cache', () => {
  const { readSaveMods, SaveModsCache } = require('../src/core/savemods');
  const junk = path.join(tmp, 'junk.save');
  fs.writeFileSync(junk, Buffer.from('not a save at all, just some text that is long enough'));
  assert.throws(() => readSaveMods(junk), /no ESF header/);
  const bare = path.join(tmp, 'nohistory.save');
  fs.writeFileSync(bare, makeSave(sampleSave({ history: false })));
  const r = readSaveMods(bare);
  assert.strictEqual(r.hasHistory, false);
  assert.deepStrictEqual(r.mods, []);

  const cache = new SaveModsCache();
  assert.match(cache.get(junk).error, /no ESF header/);
  assert.match(cache.get(path.join(tmp, 'gone.save')).error, /ENOENT/);
  const file = path.join(tmp, 'cached.save');
  fs.writeFileSync(file, makeSave(sampleSave()));
  const a = cache.get(file);
  assert.strictEqual(cache.get(file), a, 'unchanged file comes from the cache');
  fs.writeFileSync(file, makeSave(sampleSave({ mapBytes: 10 })));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.notStrictEqual(cache.get(file), a, 'a changed file is read again');
});

test('Workshop links: id from a link, an id or a steam:// url', () => {
  const { parseWorkshopRef } = require('../src/core/workshop');
  assert.equal(parseWorkshopRef('https://steamcommunity.com/sharedfiles/filedetails/?id=2792795917'), '2792795917');
  assert.equal(parseWorkshopRef('https://steamcommunity.com/workshop/filedetails/?l=german&id=123456&searchtext='), '123456');
  assert.equal(parseWorkshopRef('  2792795917 '), '2792795917');
  assert.equal(parseWorkshopRef('steam://url/CommunityFilePage/987654'), '987654');
  assert.equal(parseWorkshopRef('https://steamcommunity.com/id/someone'), null);
  assert.equal(parseWorkshopRef(''), null);
});

/** Fake Steam Web API: collections = { id: [[childId, filetype], ...] }, items = { id: { title, app } }. */
function fakeSteam(collections, items) {
  const calls = [];
  const impl = async (url, { body }) => {
    const ids = [...body.entries()].filter(([k]) => k.startsWith('publishedfileids')).map(([, v]) => v);
    calls.push({ api: /Collection/.test(url) ? 'collection' : 'details', ids });
    const json = /Collection/.test(url)
      ? { response: { collectiondetails: ids.map((id) => (collections[id]
        ? { publishedfileid: id, result: 1, children: collections[id].map(([c, t], i) => ({ publishedfileid: c, sortorder: collections[id].length - i, filetype: t })) }
        : { publishedfileid: id, result: 9 })) } }
      : { response: { publishedfiledetails: ids.map((id) => (items[id]
        ? { publishedfileid: id, result: 1, title: items[id].title, consumer_app_id: items[id].app || 1142710, tags: [] }
        : { publishedfileid: id, result: 9 })) } };
    return { ok: true, json: async () => json };
  };
  return { impl, calls };
}

test('Workshop collection: order, nested collections, single mods and other games', async () => {
  const { fetchCollection } = require('../src/core/workshop');
  // sortorder is the reverse of the listed order here, so the result must follow sortorder
  const steamApi = fakeSteam(
    { 100: [['3', 0], ['200', 2], ['1', 0]], 200: [['4', 0], ['1', 0], ['100', 2]] },
    { 100: { title: 'My pack' }, 200: { title: 'Sub' }, 1: { title: 'One' }, 3: { title: 'Three' }, 4: { title: 'Four' }, 7: { title: 'A mod' }, 8: { title: 'Rimworld thing', app: 294100 } },
  );
  const c = await fetchCollection('100', steamApi.impl);
  assert.deepEqual(c.items, ['1', '4', '3']); // 200's own order: 100 (seen), 1 (seen), 4
  assert.deepEqual(c.collections, ['200']);
  assert.equal(c.title, 'My pack');
  assert.equal(c.details['4'].title, 'Four');
  assert.equal(c.details['4'].appId, 1142710);
  await assert.rejects(fetchCollection('7', steamApi.impl), /A mod is a single mod/);
  await assert.rejects(fetchCollection('8', steamApi.impl), /not a Total War: WARHAMMER III item/);
  await assert.rejects(fetchCollection('9', steamApi.impl), /does not exist or is private/);
});

test('profile from a collection: installed enabled, the rest wanted until Steam downloads it', () => {
  const io = require('../src/core/profileio');
  const { reconcile: rec, pendingWanted, settleWanted, Store } = require('../src/core/profiles');
  const mods = [
    { key: 'a.pack', pack: 'a.pack', workshopId: '1' },
    { key: 'a_extra.pack', pack: 'a_extra.pack', workshopId: '1' },
    { key: 'z.pack', pack: 'z.pack', workshopId: '9' },
  ];
  const collection = {
    items: ['2', '1', '3', '4'],
    details: { 1: { result: 1, title: 'A' }, 2: { result: 1, title: 'B', appId: 1142710 }, 3: { result: 9 }, 4: { result: 1, title: 'Other game', appId: 294100 } },
  };
  const built = io.fromCollection(collection, mods, 1142710);
  assert.deepEqual(built.entries, [{ pack: 'a.pack', enabled: true, workshopId: '1' }, { pack: 'a_extra.pack', enabled: true, workshopId: '1' }]);
  assert.deepEqual(built.wanted, [{ workshopId: '2', title: 'B' }]);
  assert.deepEqual(built.unavailable.map((u) => [u.workshopId, u.reason]), [['3', 'removed or private'], ['4', 'for another game']]);
  // not in the collection: added disabled, as always
  const entries = rec(built.entries, mods, built.wanted);
  assert.deepEqual(entries.map((e) => [e.pack, e.enabled]), [['a.pack', true], ['a_extra.pack', true], ['z.pack', false]]);
  // Steam downloads B: it is added enabled
  const later = mods.concat([{ key: 'b.pack', pack: 'b.pack', workshopId: '2' }]);
  const now = rec(entries, later, built.wanted);
  assert.deepEqual(now.find((e) => e.pack === 'b.pack'), { pack: 'b.pack', enabled: true, workshopId: '2', isNew: true });
  assert.deepEqual(pendingWanted(built.wanted, mods), [{ workshopId: '2', title: 'B' }]);
  assert.deepEqual(pendingWanted(built.wanted, later), []);
  assert.deepEqual(settleWanted(built.wanted, now), []);
  assert.deepEqual(io.missingWanted(built.wanted, mods), [{ pack: null, workshopId: '2', title: 'B' }]);

  // the store keeps wanted items until a saved profile lists one of their packs
  const dir = fs.mkdtempSync(path.join(tmp, 'store-'));
  const store = new Store(dir);
  store.upsertProfile('Coll', entries, { wanted: built.wanted.concat([{ workshopId: '5', title: 'E' }, { workshopId: 'x' }]) });
  assert.deepEqual(store.state.profiles.Coll.wanted.map((w) => w.workshopId), ['2', '5']);
  store.upsertProfile('Coll', now);
  assert.deepEqual(store.state.profiles.Coll.wanted.map((w) => w.workshopId), ['5']);
  store.forgetWanted('Coll', '5');
  assert.equal(store.state.profiles.Coll.wanted, undefined);

  // wanted items travel with an exported profile
  const one = io.exportOne('Coll', { entries, wanted: built.wanted }, mods, new Date(0));
  assert.deepEqual(one.wanted, [{ workshopId: '2', title: 'B' }]);
  assert.deepEqual(io.parseImport('c.json', JSON.stringify(one))[0].wanted, [{ workshopId: '2', title: 'B' }]);
  assert.equal(io.exportOne('X', { entries }, mods).wanted, undefined);
});

test('analysis: not subscribed items and Workshop links on missing mods', () => {
  const { searchText } = require('../src/core/analysis');
  const order = [{ pack: '!patch.pack', enabled: true }, { pack: 'ghost.pack', enabled: true, workshopId: '55' }, { pack: 'lost.pack', enabled: true }];
  const scanNoBase = { ...scan, mods: mods.filter((m) => m.pack !== 'base.pack') };
  const a = analyze(scanNoBase, order, { wanted: [{ workshopId: '77', title: 'Wanted mod' }, { workshopId: '2', title: 'Installed already' }] });
  const ns = a.issues.filter((i) => i.code === 'NOT_SUBSCRIBED');
  assert.equal(ns.length, 1);
  assert.deepEqual(ns[0].link, { kind: 'workshop', id: '77' });
  assert.equal(ns[0].wanted, '77');
  assert.equal(ns[0].severity, 'warn');
  const miss = (p) => a.issues.find((i) => i.code === 'MISSING_PACK' && i.mod === p);
  assert.deepEqual(miss('ghost.pack').link, { kind: 'workshop', id: '55' });
  assert.deepEqual(miss('lost.pack').link, { kind: 'search', text: 'lost' });
  const dep = a.issues.find((i) => i.code === 'MISSING_DEPENDENCY');
  assert.deepEqual(dep.link, { kind: 'search', text: 'base' });
  // an installed but disabled dependency gets the enable fix, no search
  const b = analyze(scan, [{ pack: '!patch.pack', enabled: true }, { pack: 'base.pack', enabled: false }]);
  assert.equal(b.issues.find((i) => i.code === 'MISSING_DEPENDENCY').link, undefined);
  assert.equal(searchText('!!my_cool_mod__v2.pack'), 'my cool mod v2');
  // a whole collection: one issue, linked to the collection
  const many = Array.from({ length: 8 }, (_, i) => ({ workshopId: String(500 + i) }));
  const c = analyze(scan, [], { wanted: many, collectionId: '900' }).issues.filter((i) => i.code === 'NOT_SUBSCRIBED');
  assert.equal(c.length, 1);
  assert.equal(c[0].wantedList, 8);
  assert.deepEqual(c[0].link, { kind: 'workshop', id: '900' });
  assert.match(c[0].detail, /Subscribe to all/);
});
