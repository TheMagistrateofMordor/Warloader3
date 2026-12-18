'use strict';
// Pre-flight check: start the game with a mod set, wait until it reached the main menu, close it again.
// Catches start-up crashes before a campaign is loaded with that mod set.
//
// "Main menu reached": the game rewrites lua_mod_log.txt (in the game folder) when its script environment
// loads, which for the front end happens as the main menu comes up. When that file was written after the
// launch and has then been quiet for `settleMs` while the game keeps running, the check has passed. Mod
// sets without any script mod may not write it, and a game that hangs never does: after `timeoutMs`
// without that sign the result is 'unsure' and the user is asked whether the menu came up.

const DEFAULTS = { settleMs: 20000, timeoutMs: 240000, notStartedMs: 120000 };

/**
 * Decide the state of a running check.
 * input: { now, launchedAt, firstSeen (ms|null), running, luaLog: { mtime, hasModBlock } | null, crash }
 * returns { state: 'waiting' | 'passed' | 'unsure' | 'failed', reason, how }
 */
function evaluate({ now, launchedAt, firstSeen, running, luaLog, crash }, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (crash) return { state: 'failed', reason: 'crash', how: 'crash dump' };
  if (!running) {
    if (firstSeen) return { state: 'failed', reason: 'exited', how: 'the game closed before the main menu' };
    if (now - launchedAt > o.notStartedMs) return { state: 'failed', reason: 'not-started', how: 'the game did not start' };
    return { state: 'waiting', reason: 'starting' };
  }
  const fresh = luaLog && luaLog.mtime > launchedAt && luaLog.hasModBlock;
  if (fresh && now - luaLog.mtime >= o.settleMs) return { state: 'passed', reason: 'menu', how: 'main menu reached (script log)' };
  if (firstSeen && now - firstSeen >= o.timeoutMs) return { state: 'unsure', reason: 'timeout', how: `no sign of the main menu after ${Math.round(o.timeoutMs / 60000)} minutes` };
  return { state: 'waiting', reason: fresh ? 'menu-loading' : 'loading' };
}

module.exports = { evaluate, DEFAULTS };
