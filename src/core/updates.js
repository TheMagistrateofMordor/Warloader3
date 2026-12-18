'use strict';
// Update watch: which mods changed since the game was last played.

/**
 * When the game was last played: the newest of the game's own last start (modified.log) and the last
 * real launch from Warloader3. Crash-bisect tests, pre-flight checks and dry runs do not count; a
 * modified.log written during such a test is ignored too, since the game rewrites it on every start.
 */
function lastPlayed({ modifiedLogTime = null, sessions = [] } = {}) {
  const ours = sessions.filter((s) => !s.dryRun);
  const isTest = (s) => s.bisect || s.preflight;
  const duringTest = (t) => ours.some((s) => isTest(s) && t >= s.start - 5000 && t <= (s.end || s.start + 6 * 3600000) + 5000);
  const own = ours.filter((s) => !isTest(s)).map((s) => s.start);
  const log = modifiedLogTime && !duringTest(modifiedLogTime) ? modifiedLogTime : 0;
  const t = Math.max(log, ...own, 0);
  return t || null;
}

/**
 * Mods in the profile that were updated (Workshop time) or newly installed after `since`.
 * mods: [{ key, pack, timeUpdated (s), title }]; entries: profile entries ({ pack, enabled }).
 */
function changedSince(since, mods, entries) {
  if (!since) return { since: null, updated: [], enabledUpdated: [] };
  const sec = since / 1000;
  const enabled = new Set(entries.filter((e) => e.enabled).map((e) => e.pack.toLowerCase()));
  const updated = mods
    .filter((m) => m.pack && m.timeUpdated && m.timeUpdated > sec)
    .map((m) => ({ key: m.key, pack: m.pack, title: m.title || null, timeUpdated: m.timeUpdated, enabled: enabled.has(m.key) }))
    .sort((a, b) => b.timeUpdated - a.timeUpdated);
  return { since, updated, enabledUpdated: updated.filter((u) => u.enabled) };
}

/** What a dismissal covers: the play time it was for and the newest update it hid. */
function dismissal(r) {
  return { since: r.since, newest: Math.max(0, ...r.enabledUpdated.map((u) => u.timeUpdated)) };
}

/** Still dismissed: same last-played time, and no enabled mod updated after the newest one that was hidden. */
function isDismissed(r, d) {
  if (!d || !r.since || d.since !== r.since) return false;
  return !r.enabledUpdated.some((u) => u.timeUpdated > d.newest);
}

module.exports = { lastPlayed, changedSince, dismissal, isDismissed };
