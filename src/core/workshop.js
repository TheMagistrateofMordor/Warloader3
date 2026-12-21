'use strict';
// Steam Workshop metadata (titles, tags = categories, update times) via the public Web API.
// Only workshop item ids are sent; no key, account or personal data is needed.

const fs = require('fs');
const path = require('path');

const API = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';
const COLLECTION_API = 'https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/';
const APP_ID = 1142710;
const MAX_NESTING = 3; // collections can contain collections; Steam itself allows one level
const BATCH = 100;
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

// Categories offered by the Total War: WARHAMMER III Workshop (the generic "mod" tag is dropped).
const CATEGORIES = ['Battle', 'Campaign', 'Compilation', 'Graphical', 'Maps', 'Overhaul', 'Sound', 'Translation', 'UI', 'Units', 'Script', 'Tweak'];

function titleCase(tag) {
  const t = String(tag).trim();
  if (/^ui$/i.test(t)) return 'UI';
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

function slim(d) {
  if (d.result !== 1) return { result: d.result };
  return {
    result: 1,
    title: d.title || null,
    appId: Number(d.consumer_app_id) || null,
    tags: (d.tags || []).map((t) => titleCase(t.tag)).filter((t) => t !== 'Mod'),
    timeUpdated: d.time_updated || null,
    timeCreated: d.time_created || null,
    fileSize: Number(d.file_size) || null,
    previewUrl: d.preview_url || null,
    subscriptions: d.subscriptions || 0,
    favorited: d.favorited || 0,
    views: d.views || 0,
    banned: !!d.banned,
    description: String(d.description || '').slice(0, 1200),
  };
}

async function fetchDetails(ids, fetchImpl = fetch) {
  const out = {};
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    const body = new URLSearchParams();
    body.set('itemcount', String(chunk.length));
    chunk.forEach((id, n) => body.set(`publishedfileids[${n}]`, id));
    const res = await fetchImpl(API, { method: 'POST', body, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`Steam Web API returned HTTP ${res.status}`);
    const json = await res.json();
    for (const d of (json.response && json.response.publishedfiledetails) || []) out[d.publishedfileid] = slim(d);
  }
  return out;
}

/** Workshop id from an id, a Workshop / collection URL or a steam:// link; null when there is none. */
function parseWorkshopRef(input) {
  const s = String(input || '').trim();
  if (/^\d{3,20}$/.test(s)) return s;
  const m = /[?&]id=(\d{3,20})\b/.exec(s) || /CommunityFilePage\/(\d{3,20})\b/i.exec(s) || /\/filedetails\/(\d{3,20})\b/.exec(s);
  return m ? m[1] : null;
}

async function collectionChildren(ids, fetchImpl) {
  const body = new URLSearchParams();
  body.set('collectioncount', String(ids.length));
  ids.forEach((id, n) => body.set(`publishedfileids[${n}]`, id));
  const res = await fetchImpl(COLLECTION_API, { method: 'POST', body, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Steam Web API returned HTTP ${res.status}`);
  const json = await res.json();
  const out = {};
  for (const c of (json.response && json.response.collectiondetails) || []) {
    out[c.publishedfileid] = c.result === 1 && Array.isArray(c.children)
      ? c.children.slice().sort((a, b) => (a.sortorder || 0) - (b.sortorder || 0)).map((x) => ({ id: String(x.publishedfileid), type: Number(x.filetype) || 0 }))
      : null;
  }
  return out;
}

/**
 * The items of a Workshop collection, in the collection's order, with nested collections expanded.
 * Returns { id, title, items: [id], collections: [nested id], details: { id: slim details } }.
 * Throws when the id is not a collection of Total War: WARHAMMER III.
 */
async function fetchCollection(id, fetchImpl = fetch) {
  // Read the collection tree level by level (one request per level), then list it depth first, so
  // the items of a nested collection take that collection's place.
  const tree = {};
  let level = [id];
  for (let depth = 0; level.length && depth <= MAX_NESTING; depth++) {
    const children = await collectionChildren(level, fetchImpl);
    if (depth === 0 && !children[id]) {
      const d = (await fetchDetails([id], fetchImpl))[id];
      if (!d || d.result !== 1) throw new Error(`Workshop item ${id} does not exist or is private`);
      if (d.appId && d.appId !== APP_ID) throw new Error(`${d.title || id} is not a Total War: WARHAMMER III item`);
      throw new Error(`${d.title || id} is a single mod or an empty collection`);
    }
    Object.assign(tree, children);
    level = [...new Set(level.flatMap((c) => (children[c] || []).filter((x) => x.type === 2 && !(x.id in tree)).map((x) => x.id)))];
  }
  const items = [];
  const nested = [];
  const seen = new Set([id]);
  const walk = (c) => {
    for (const x of tree[c] || []) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      if (x.type === 2) {
        nested.push(x.id);
        walk(x.id);
      } else items.push(x.id);
    }
  };
  walk(id);
  const details = await fetchDetails([id, ...nested, ...items], fetchImpl);
  const head = details[id] || {};
  if (head.appId && head.appId !== APP_ID) throw new Error(`${head.title || id} is not a Total War: WARHAMMER III collection`);
  if (!items.length) throw new Error(`${head.title || `Collection ${id}`} has no items`);
  return { id, title: head.title || null, items, collections: nested, details };
}

class WorkshopCache {
  constructor(file) {
    this.file = file;
    this.data = { fetchedAt: 0, items: {} };
    try {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* empty */ }
  }
  get items() {
    return this.data.items;
  }
  stale(ids) {
    return Date.now() - this.data.fetchedAt > MAX_AGE_MS || ids.some((id) => !this.data.items[id]);
  }
  /** Add details fetched elsewhere (a collection import) without changing when the cache was refreshed. */
  merge(items) {
    this.data.items = { ...this.data.items, ...items };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data));
    } catch { /* the cache is only a cache */ }
  }
  async refresh(ids, { force = false } = {}) {
    if (!ids.length || (!force && !this.stale(ids))) return { updated: false, items: this.data.items };
    const items = await fetchDetails(ids);
    this.data = { fetchedAt: Date.now(), items: { ...this.data.items, ...items } };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data));
    return { updated: true, items: this.data.items };
  }
}

module.exports = { fetchDetails, fetchCollection, parseWorkshopRef, WorkshopCache, CATEGORIES, APP_ID };
