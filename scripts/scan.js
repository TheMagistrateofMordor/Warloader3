#!/usr/bin/env node
'use strict';
// Headless scan of the local install: node scripts/scan.js [--json]
const path = require('path');
const os = require('os');
const { scan } = require('../src/core/scanner');
const { analyze } = require('../src/core/analysis');

const cacheFile = path.join(os.tmpdir(), 'warloader3-cli-cache.json');
const t = Date.now();
const r = scan({ cacheFile, onProgress: (d, n) => { if (d % 50 === 0) process.stderr.write(`\r${d}/${n}`); } });
process.stderr.write(`\rscanned in ${Date.now() - t} ms\n`);
const order = r.usedMods.mods.map((p) => ({ pack: p, enabled: true }));
const a = analyze(r, order, {});
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ game: r.game, counts: a.counts, issues: a.issues }, null, 1));
} else {
  console.log('game', r.game, 'vanilla packs', r.vanilla.packs.length, 'vanilla tables', Object.keys(r.vanilla.dbVersions).length);
  console.log('mods found', r.mods.length, 'in used_mods.txt', r.usedMods.mods.length);
  console.log('counts', a.counts);
  const by = {};
  for (const i of a.issues) (by[i.code] ||= []).push(i);
  for (const [code, list] of Object.entries(by)) {
    console.log(`\n== ${code} (${list.length})`);
    for (const i of list.slice(0, 6)) console.log(`  [${i.severity}] ${i.title}${i.detail ? ' — ' + i.detail.slice(0, 160) : ''}`);
  }
  console.log('\nconflict pairs', a.conflicts.length, a.conflicts.slice(0, 5).map((c) => `${c.winner} > ${c.loser} (${c.count})`));
}
