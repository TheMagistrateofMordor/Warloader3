'use strict';
// Compatibility analysis: missing packs and dependencies, outdated tables, overwrite conflicts and more.
//
// Priority model: the game looks files up pack by pack in load order, and the first pack that has a
// file wins. So the mod at the TOP of the list has the HIGHEST priority. Mods always beat vanilla.

const { effectiveOrder, patchBases, norm } = require('./sort');

const WANTED_ONE_BY_ONE = 5; // more not-subscribed Workshop items than this are reported as one issue
const IGNORED_FILE = /\.rpfm_reserved$|^settings\.rpfm|^notes\.rpfm/i;

/** Workshop search text for a pack name: without extension and separators, which Workshop titles rarely have. */
function searchText(pack) {
  return String(pack).replace(/\.pack$/i, '').replace(/^[!@#~_\s]+/, '').replace(/[_\s]+/g, ' ').trim();
}

function fileKind(f) {
  if (f.startsWith('db/')) return 'db';
  if (/^script\//.test(f) || /\.lua$/.test(f)) return 'script';
  if (f.startsWith('text/') || /\.loc$/.test(f)) return 'text';
  if (f.startsWith('ui/')) return 'ui';
  if (/^(audio|sounds_packed)\//.test(f)) return 'audio';
  return 'art';
}

/** Index mods by lower-case pack name. When a name occurs twice, workshop copies are listed after data/. */
function indexMods(scan) {
  const byKey = new Map();
  for (const m of scan.mods) {
    if (!m.pack) continue;
    const list = byKey.get(m.key) || [];
    list.push(m);
    byKey.set(m.key, list);
  }
  return byKey;
}

/**
 * Build the issues list for an ordered profile.
 * order: [{ pack, enabled, workshopId? }] top = highest priority.
 * opts: { knownGood: { time, mods: { key: { timeUpdated, packSize } } }, workshop: { id: details }, wanted: [{ workshopId, title }], collectionId }
 */
function analyze(scan, order, opts = {}) {
  const issues = [];
  const add = (severity, code, mod, title, detail, extra = {}) => issues.push({ severity, code, mod, title, detail, ...extra });
  const byKey = indexMods(scan);
  const enabled = effectiveOrder(order, scan.mods);
  const enabledKeys = new Set(enabled.map((e) => e.pack.toLowerCase()));
  const vanillaNames = new Set(scan.vanilla.packs.map((p) => p.pack.toLowerCase()));
  const ws = scan.workshopState || { items: {} };
  const details = opts.workshop || {};

  const resolve = (e) => {
    const list = byKey.get(e.pack.toLowerCase());
    if (!list) return null;
    if (e.workshopId) return list.find((m) => m.workshopId === e.workshopId) || list[0];
    return list[0];
  };

  // Last known-good point in time: explicit snapshot, else the newest save game.
  let goodTime = null;
  let goodLabel = null;
  if (opts.knownGood && opts.knownGood.time) {
    goodTime = opts.knownGood.time;
    goodLabel = 'marked as working';
  } else if (scan.history && scan.history.lastSave) {
    goodTime = scan.history.lastSave.time;
    goodLabel = 'your last save';
  }

  for (const e of enabled) {
    const m = resolve(e);
    const label = e.pack;
    if (!m) {
      const wid = e.workshopId;
      const goneDirs = ((scan.usedMods && scan.usedMods.missingDirs) || []).map((d) => (/(\d+)\/?$/.exec(d) || [])[1]).filter(Boolean);
      let where = 'The pack is not in data/ or in any workshop folder.';
      if (wid) where = `Workshop folder ${wid} no longer exists (unsubscribed or removed).`;
      else if (goneDirs.length) where = `It is not in data/ or any workshop folder. used_mods.txt also points at workshop folder${goneDirs.length > 1 ? 's' : ''} ${goneDirs.join(', ')}, which no longer exist${goneDirs.length > 1 ? '' : 's'}: probably unsubscribed.`;
      add('error', 'MISSING_PACK', label, `${label} is enabled but the file is missing`,
        `${where} A listed pack that is missing makes the game crash a few seconds after start. Warloader3 leaves it out of used_mods.txt.`,
        { fix: { action: 'disable', pack: e.pack }, link: wid ? { kind: 'workshop', id: wid } : { kind: 'search', text: searchText(e.pack) } });
      continue;
    }
    if (m.error) add('error', 'PACK_UNREADABLE', label, `${label} could not be read`, m.error, { fix: { action: 'disable', pack: e.pack } });

    // Declared dependencies.
    for (const dep of m.dependencies || []) {
      const dk = dep.toLowerCase();
      if (vanillaNames.has(dk) || enabledKeys.has(dk)) continue;
      const installed = byKey.get(dk);
      add(
        'error',
        'MISSING_DEPENDENCY',
        label,
        `${label} requires ${dep}`,
        installed ? `${dep} is installed but not enabled.` : `${dep} is not installed. Subscribe to it on the Workshop or disable ${label}.`,
        { fix: installed ? { action: 'enable', pack: installed[0].pack } : { action: 'disable', pack: e.pack }, dependency: dep, ...(installed ? {} : { link: { kind: 'search', text: searchText(dep) } }) },
      );
    }

    // Outdated DB tables (lower version than the game's own).
    const outdated = [];
    for (const [table, v] of Object.entries(m.dbVersions || {})) {
      const vv = scan.vanilla.dbVersions[table];
      if (vv !== undefined && v < vv) outdated.push(`${table} v${v} < v${vv}`);
    }
    if (outdated.length) {
      add('warn', 'OUTDATED_TABLES', label, `${label} has ${outdated.length} outdated DB table${outdated.length > 1 ? 's' : ''}`,
        `Made for an older game version: ${outdated.join(', ')}. Outdated tables are a common cause of crashes at start-up or campaign load.`,
        { tables: outdated });
    }

    // Whole vanilla table files replaced.
    if (scan.vanilla.dbFiles && scan.vanilla.dbFiles.length) {
      const vset = opts._vanillaDbSet || (opts._vanillaDbSet = new Set(scan.vanilla.dbFiles));
      const replaced = (m.files || []).filter((f) => vset.has(f.toLowerCase()));
      if (replaced.length) {
        add('info', 'REPLACES_VANILLA_TABLE', label, `${label} replaces ${replaced.length} complete vanilla table${replaced.length > 1 ? 's' : ''}`,
          `It overwrites the game's own data files instead of adding rows: ${replaced.slice(0, 8).join(', ')}${replaced.length > 8 ? ', …' : ''}. After a game patch these go stale quickly.`);
      }
    }

    // Native code.
    if (m.native && m.native.length) {
      const kinds = [...new Set(m.native.map((n) => n.kind))];
      add('warn', 'NATIVE_CODE', label, `${label} loads native code`,
        `${kinds.join('; ')} (${m.native.slice(0, 3).map((n) => n.file).join(', ')}). Native DLLs run outside the game's script sandbox: they can crash the game and are a security risk.`);
    }

    if (m.source === 'workshop' && m.workshopId) {
      const acf = ws.items[m.workshopId];
      if (acf && m.dirSize != null && acf.size && m.dirSize !== acf.size) {
        add('warn', 'LOCAL_MODIFIED', label, `${label} differs from the Workshop download`,
          `Files on disk total ${m.dirSize} bytes, Steam expects ${acf.size}. The pack was changed locally or the download is incomplete; Steam may overwrite it.`);
      }
      if (acf && acf.latestManifest && acf.manifest && acf.latestManifest !== acf.manifest) {
        add('info', 'UPDATE_PENDING', label, `${label} has a Workshop update waiting`, 'Steam has not downloaded the newest version yet.');
      }
      const d = details[m.workshopId];
      if (d && d.result !== undefined && d.result !== 1) {
        add('warn', 'WORKSHOP_UNAVAILABLE', label, `${label} is no longer available on the Workshop`, 'The item was removed or made private. It will not receive fixes.');
      }
      const updated = (acf && acf.timeUpdated) || (d && d.timeUpdated) || null;
      if (goodTime && updated && updated * 1000 > goodTime) {
        add(opts.knownGood ? 'warn' : 'info', 'UPDATED_SINCE_GOOD', label, `${label} was updated after ${goodLabel}`,
          `Updated ${new Date(updated * 1000).toISOString().slice(0, 16).replace('T', ' ')}. If the game broke recently, check recently updated mods first.`,
          { updated });
      } else if (opts.knownGood && opts.knownGood.mods) {
        const snap = opts.knownGood.mods[m.key];
        if (snap && snap.packSize && snap.packSize !== m.packSize) {
          add('warn', 'UPDATED_SINCE_GOOD', label, `${label} changed after ${goodLabel}`, 'The pack size differs from the snapshot.');
        }
      }
    }

    if (m.type === 'movie') {
      add('info', 'MOVIE_PACK', label, `${label} is a movie-type pack`, 'Movie packs in data/ are always loaded by the game, whatever the mod list says.');
    }

    const dupes = byKey.get(m.key) || [];
    if (dupes.length > 1) {
      add('warn', 'DUPLICATE_PACK', label, `${label} exists ${dupes.length} times`,
        `Found in ${dupes.map((d) => (d.workshopId ? `workshop ${d.workshopId}` : 'data/')).join(', ')}. Which copy loads depends on folder order.`);
    }
  }

  // Workshop items the profile wants (from a collection) that Steam has not downloaded.
  // One issue per item for a few; a single one with the list for a whole collection.
  const installedIds = new Set(scan.mods.filter((m) => m.pack && m.workshopId).map((m) => String(m.workshopId)));
  const pending = (opts.wanted || []).filter((w) => !installedIds.has(String(w.workshopId)));
  const after = 'Once Steam has downloaded it, Warloader3 enables it in this profile (it rescans when you come back to the window).';
  if (pending.length > WANTED_ONE_BY_ONE) {
    add('warn', 'NOT_SUBSCRIBED', 'Workshop', `${pending.length} Workshop items of this profile are not installed`,
      `Subscribe to them on the Workshop${opts.collectionId ? ': the collection\'s page in Steam has Subscribe to all' : ''}. Once Steam has downloaded a mod, Warloader3 enables it in this profile (it rescans when you come back to the window).`,
      { wantedList: pending.length, ...(opts.collectionId ? { link: { kind: 'workshop', id: String(opts.collectionId) } } : {}) });
  } else {
    for (const w of pending) {
      const name = w.title || `Workshop item ${w.workshopId}`;
      add('warn', 'NOT_SUBSCRIBED', name, `${name} is part of this profile but not installed`, `Subscribe to it on the Workshop. ${after}`,
        { link: { kind: 'workshop', id: String(w.workshopId) }, wanted: String(w.workshopId) });
    }
  }

  // Loose movie packs in data/ that the profile does not enable still load.
  for (const m of scan.mods) {
    if (m.source === 'data' && m.type === 'movie' && !enabledKeys.has(m.key)) {
      add('info', 'MOVIE_PACK', m.pack, `${m.pack} is always loaded`, 'It is a movie-type pack in data/, so the game loads it even though it is disabled here.');
    }
  }

  // Patch / compat mods whose base mod is off (name heuristic on top of declared dependencies).
  const installedMods = scan.mods.filter((m) => m.pack);
  const installedByKey = new Map(installedMods.map((m) => [m.key, m]));
  const bases = patchBases(installedMods.map((m) => m.pack));
  for (const e of enabled) {
    const k = e.pack.toLowerCase();
    const baseKey = bases.get(k);
    if (!baseKey || enabledKeys.has(baseKey)) continue;
    const m = resolve(e);
    if (m && (m.dependencies || []).some((d) => d.toLowerCase() === baseKey)) continue; // reported as missing dependency
    const base = installedByKey.get(baseKey);
    add('warn', 'PATCH_WITHOUT_BASE', e.pack, `${e.pack} looks like a patch for ${base.pack}, which is disabled`,
      'Patches and compatibility packs usually need their base mod to be enabled.', { fix: { action: 'enable', pack: base.pack } });
  }

  const dlls = scan.foreignDlls || [];
  if (dlls.length) {
    add('warn', 'FOREIGN_DLL', 'Game folder', `${dlls.length} DLL${dlls.length > 1 ? 's' : ''} in the game folder ${dlls.length > 1 ? 'are' : 'is'} not part of the game`,
      `${dlls.join(', ')}. Native libraries next to Warhammer3.exe are usually dropped there by script mods that load native code, and they stay after the mod is disabled.`,
      { files: dlls });
  }

  // Overwrite conflicts among enabled mods.
  const conflicts = computeConflicts(scan, enabled, resolve);
  for (const c of conflicts) {
    const risky = c.kinds.db || c.kinds.script;
    if (!risky) continue;
    add('info', 'CONFLICT', c.loser, `${c.winner} overrides ${c.count} file${c.count > 1 ? 's' : ''} of ${c.loser}`,
      `Includes ${Object.entries(c.kinds).map(([k, v]) => `${v} ${k}`).join(', ')}. ${c.winner} is higher in the load order and wins. Intended for compatibility patches; otherwise one of the mods partly stops working.`,
      { winner: c.winner });
  }

  const sevRank = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.code.localeCompare(b.code) || a.mod.localeCompare(b.mod));
  const counts = { error: 0, warn: 0, info: 0 };
  for (const i of issues) counts[i.severity]++;
  const perMod = {};
  for (const i of issues) {
    const k = i.mod.toLowerCase();
    const cur = perMod[k];
    if (!cur || sevRank[i.severity] < sevRank[cur]) perMod[k] = i.severity;
  }
  delete opts._vanillaDbSet;
  return { issues, counts, perMod, conflicts, goodTime, goodLabel };
}

/** Same path in several enabled packs. Returns pairs { winner, loser, count, kinds, files[] }. */
function computeConflicts(scan, enabled, resolve) {
  const owner = new Map(); // path -> first (winning) pack
  const pairs = new Map();
  for (const e of enabled) {
    const m = resolve(e);
    if (!m || !m.files) continue;
    for (const raw of m.files) {
      if (IGNORED_FILE.test(raw)) continue;
      const f = raw.toLowerCase();
      const w = owner.get(f);
      if (w === undefined) {
        owner.set(f, e.pack);
        continue;
      }
      if (w === e.pack) continue;
      const key = `${w}\u0000${e.pack}`;
      let p = pairs.get(key);
      if (!p) {
        p = { winner: w, loser: e.pack, count: 0, kinds: {}, files: [] };
        pairs.set(key, p);
      }
      p.count++;
      const k = fileKind(f);
      p.kinds[k] = (p.kinds[k] || 0) + 1;
      if (p.files.length < 200) p.files.push(raw);
    }
  }
  return [...pairs.values()].sort((a, b) => b.count - a.count);
}

module.exports = { analyze, computeConflicts, norm, fileKind, searchText };
