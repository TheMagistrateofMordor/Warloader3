'use strict';
// Steam Workshop metadata (titles, tags = categories, update times) via the public Web API.
// Only workshop item ids are sent; no key, account or personal data is needed.

const fs = require('fs');
const path = require('path');

const API = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';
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
  async refresh(ids, { force = false } = {}) {
    if (!ids.length || (!force && !this.stale(ids))) return { updated: false, items: this.data.items };
    const items = await fetchDetails(ids);
    this.data = { fetchedAt: Date.now(), items: { ...this.data.items, ...items } };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data));
    return { updated: true, items: this.data.items };
  }
}

module.exports = { fetchDetails, WorkshopCache, CATEGORIES };
