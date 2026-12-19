'use strict';
// Starting the game with our used_mods.txt, without CA's launcher (which would rewrite the file).

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync, spawnSync } = require('child_process');
const { APP_ID, gameLaunchOptions, protonRuntime } = require('./steam');

const MOD_ARG = 'used_mods.txt;';

/** Steam launch option for the "Steam" method: swaps the launcher for Warhammer3.exe and adds the mod list. */
const STEAM_LAUNCH_OPTION =
  `bash -c 'a=("$@"); for i in "\${!a[@]}"; do case "\${a[$i]}" in *[Ll]auncher.exe|*twmm.exe) a[$i]="\${a[$i]%/*/*}/Warhammer3.exe";; esac; done; exec "\${a[@]}" "${MOD_ARG}"' -- %command%`;

/**
 * The environment for the game (and for Steam when we start it), without what Electron and an AppImage add
 * for themselves. An AppImage puts its own library folder in LD_LIBRARY_PATH; Proton and Wine must not load
 * those libraries, and the mount disappears when Warloader3 closes.
 */
function cleanEnv(base = process.env) {
  const env = { ...base };
  const appdir = env.APPDIR;
  for (const k of Object.keys(env)) {
    if (/^(APPDIR|APPIMAGE|ARGV0|OWD|APPIMAGE_.*|ELECTRON_.*|CHROME_DESKTOP|GIO_LAUNCHED_DESKTOP_FILE.*)$/.test(k)) delete env[k];
  }
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP) {
    env.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP; // Electron changes it for itself
    delete env.ORIGINAL_XDG_CURRENT_DESKTOP;
  }
  const isOurs = (dir) => !dir || (appdir && dir.startsWith(appdir)) || /\/\.mount_[^/]+/.test(dir);
  for (const k of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR', 'PYTHONPATH', 'PERLLIB', 'QT_PLUGIN_PATH']) {
    if (env[k] == null) continue;
    const kept = env[k].split(':').filter((d) => !isOurs(d));
    if (kept.length) env[k] = kept.join(':');
    else delete env[k];
  }
  return env;
}

function steamRunning() {
  if (process.platform === 'win32') {
    try {
      return /steam\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq steam.exe'], { encoding: 'utf8' }));
    } catch {
      return false;
    }
  }
  try {
    execFileSync('pgrep', ['-x', 'steam'], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync('pgrep', ['-f', 'steamwebhelper'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Whether any process's command line matches `re` (what `pgrep -f` does), read straight from /proc:
 * the game monitor checks this every few seconds while the game runs, and starting a pgrep process
 * for it each time is wasted work next to the game.
 */
function procRunning(re, procDir = '/proc') {
  let names;
  try { names = fs.readdirSync(procDir); } catch { return null; }
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    let cmd;
    try { cmd = fs.readFileSync(`${procDir}/${n}/cmdline`, 'latin1'); } catch { continue; }
    if (cmd && re.test(cmd)) return true;
  }
  return false;
}

function gameRunning(procDir = '/proc') {
  try {
    if (process.platform === 'win32') {
      return /Warhammer3\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq Warhammer3.exe'], { encoding: 'utf8' }));
    }
    const viaProc = procRunning(/Warhammer3\.exe/, procDir);
    if (viaProc !== null) return viaProc;
    execFileSync('pgrep', ['-f', 'Warhammer3\\.exe'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Work out the command for a launch method. Returns { cmd, args, cwd, env, method, notes[] } or throws.
 * Methods: 'proton' (Linux, runs the game's Proton directly), 'steam' (steam -applaunch), 'direct' (Windows).
 */
/**
 * Arguments that make the game load a campaign save straight away (what CA's launcher passes for
 * "Continue campaign"): Warhammer3.exe game_startup_mode campaign_load "<save>" ; used_mods.txt;
 */
function campaignLoadArgs(saveFile) {
  const name = String(saveFile || '');
  if (!/\.save$/i.test(name) || /["\\/;\r\n]/.test(name)) throw new Error(`Not a save file name: ${name}`);
  return ['game_startup_mode', 'campaign_load', name, ';'];
}

/** The steamapps folders of the Steam libraries, colon-separated, the game's own library first. */
function libraryPaths(install) {
  const libs = [install.library, ...(install.libraries || []), install.steamRoot].filter(Boolean);
  const out = [...new Set(libs.map((l) => path.join(l, 'steamapps')))];
  return out.join(':');
}

/**
 * The game's Steam launch options as a shell script around the game command, the way Steam runs them:
 * %command% becomes the command ("$@"); without %command% the options are extra arguments for the game.
 * Warloader3's own launch option (for the Steam method) is the same as %command% here.
 * Returns null when there is nothing to apply, or { skipped } when the options cannot be combined safely.
 */
function launchOptionsScript(options) {
  let o = String(options || '').trim();
  if (o.includes(STEAM_LAUNCH_OPTION)) o = o.replace(STEAM_LAUNCH_OPTION, '%command%').trim();
  if (!o || o === '%command%') return null;
  // Options that start the game or pass a mod list themselves would start it twice or with another list.
  if (/used_mods\.txt|Warhammer3\.exe|launcher\.exe|twmm\.exe/i.test(o)) {
    return { options: o, skipped: 'they start the game or pass a mod list themselves' };
  }
  const script = o.includes('%command%') ? o.split('%command%').join('"$@"') : `"$@" ${o}`;
  return { options: o, script };
}

/** The GPUs as PCI ids (/sys/class/drm/cardN/device/{vendor,device}), e.g. [{ vendor: '10de', device: '2d59' }]. */
function gpus(drmDir = '/sys/class/drm') {
  let names = [];
  try { names = fs.readdirSync(drmDir).filter((n) => /^card\d+$/.test(n)).sort(); } catch { return []; }
  const out = [];
  const id = (f) => fs.readFileSync(f, 'utf8').trim().toLowerCase().replace(/^0x/, '');
  for (const n of names) {
    try { out.push({ vendor: id(path.join(drmDir, n, 'device', 'vendor')), device: id(path.join(drmDir, n, 'device', 'device')) }); } catch { /* no device */ }
  }
  return out;
}
const NVIDIA = '10de';
// Launch options that already choose a GPU themselves.
const PICKS_GPU = /\b(prime-run|DRI_PRIME|__NV_PRIME_RENDER_OFFLOAD|__VK_LAYER_NV_optimus|MESA_VK_DEVICE_SELECT|DXVK_FILTER_DEVICE_NAME|switcherooctl)\b/;

let systemdRunOk = null;
/** Whether `systemd-run --user --scope` works here (a user systemd manager and its bus are reachable). */
function canUseScope() {
  if (process.platform !== 'linux') return false;
  if (systemdRunOk == null) {
    const r = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { stdio: 'ignore', timeout: 5000, env: cleanEnv() });
    systemdRunOk = r.status === 0;
  }
  return systemdRunOk;
}

function plan(install, method, { startupArgs = [], launchOptions = true, runtime = true, scope = true, dgpu = true, gpuList = null, now = Date.now() } = {}) {
  const notes = [];
  const applied = [];
  if (!install.gameDir) throw new Error('Game folder not found');
  if (method === 'steam') {
    // Steam passes -applaunch arguments on as one command line, so an argument with spaces would be split.
    if (startupArgs.some((a) => /\s/.test(a))) throw new Error('This save name contains spaces, which the Steam launch method cannot pass to the game. Use the Proton (direct) launch method in Settings, or continue a save without spaces in its name.');
    const steamCmd = process.platform === 'win32' ? path.join(install.steamRoot || 'C:\\Program Files (x86)\\Steam', 'steam.exe') : 'steam';
    notes.push('Steam starts the game with its own launch command. Set the launch option shown in Settings, otherwise CA\'s launcher starts and rewrites used_mods.txt.');
    return { method, cmd: steamCmd, args: ['-applaunch', APP_ID, ...startupArgs, MOD_ARG], cwd: install.gameDir, env: cleanEnv(), notes, applied: ['Steam applies its own launch options'] };
  }
  if (method === 'direct' || process.platform === 'win32') {
    return { method: 'direct', cmd: install.exe, args: [...startupArgs, MOD_ARG], cwd: install.gameDir, env: cleanEnv(), notes, applied: [] };
  }
  // Proton
  if (!install.protonDir) throw new Error(`No Proton found for the game (compat tool: ${install.compatTool || 'none set'}). Pick one for the game in Steam, or use the Steam launch method.`);
  if (!install.prefixDir) throw new Error('No Proton prefix (compatdata/1142710) found. Start the game once from Steam first.');
  const proton = path.join(install.protonDir, 'proton');
  if (!fs.existsSync(proton)) throw new Error(`${proton} does not exist`);
  const env = {
    ...cleanEnv(),
    STEAM_COMPAT_DATA_PATH: install.prefixDir,
    STEAM_COMPAT_CLIENT_INSTALL_PATH: install.steamRoot,
    STEAM_COMPAT_INSTALL_PATH: install.gameDir,
    // As Steam does: Proton maps the game's library to drive S: only when it knows the library folders,
    // and removes an existing S: when it does not. used_mods.txt points at S:/steamapps/workshop/...,
    // so without this the game finds none of the Workshop mods.
    STEAM_COMPAT_LIBRARY_PATHS: libraryPaths(install),
    STEAM_COMPAT_APP_ID: APP_ID,
    SteamAppId: APP_ID,
    SteamGameId: APP_ID,
  };
  let cmd = proton;
  let args = ['waitforexitandrun', install.exe, ...startupArgs, MOD_ARG];

  // Proton builds are made for the Steam Linux Runtime container their toolmanifest names; Steam always
  // runs them inside it (pressure-vessel), with the libraries they were built and tested against.
  const rt = runtime ? (install.runtimeOverride !== undefined ? install.runtimeOverride : protonRuntime(install.protonDir, install.steamRoot)) : null;
  if (rt && rt.entry) {
    args = [...rt.args.map((a) => a.replace('%verb%', 'waitforexitandrun')), cmd, ...args];
    cmd = rt.entry;
    env.STEAM_COMPAT_TOOL_PATHS = [install.protonDir, rt.dir].join(':');
    applied.push(`Steam Linux Runtime (${rt.name || rt.appId})`);
  } else if (rt) {
    notes.push(`The Steam Linux Runtime this Proton build needs (app ${rt.appId}) is not installed, so Proton runs without it. Starting the game once from Steam installs it.`);
  }

  // The game's own Steam launch options (gamemoderun, mangohud, PROTON_* variables, ...), as Steam applies them.
  let gamemode = false;
  const opts = launchOptions ? (install.launchOptionsOverride !== undefined ? install.launchOptionsOverride : gameLaunchOptions(install.steamRoot)) : null;

  // Laptops with an NVIDIA GPU next to an integrated one: render on the NVIDIA GPU, as prime-run does, and
  // let Vulkan (DXVK) see only that GPU, so the game can never end up on the integrated one.
  // (__VK_LAYER_NV_optimus=NVIDIA_only does not filter inside the Steam Linux Runtime; Mesa's
  // device-select layer does.) Launch options that pick a GPU themselves win.
  const cards = gpuList || gpus();
  const nv = cards.find((g) => g.vendor === NVIDIA);
  if (dgpu && nv && cards.some((g) => g.vendor !== NVIDIA) && !PICKS_GPU.test(opts || '')) {
    Object.assign(env, { __NV_PRIME_RENDER_OFFLOAD: '1', __GLX_VENDOR_LIBRARY_NAME: 'nvidia', MESA_VK_DEVICE_SELECT: `${nv.vendor}:${nv.device}!` });
    applied.push(`NVIDIA GPU only (PRIME offload, Vulkan device ${nv.vendor}:${nv.device})`);
  }

  if (launchOptions) {
    const lo = launchOptionsScript(opts);
    if (lo && lo.script) {
      let script = lo.script;
      // gamemoderun preloads a library that loads libgamemode.so, which the Steam Linux Runtime container does
      // not have: inside it gamemode never switches on (Steam has the same problem). Warloader3 registers the
      // game with gamemoded from outside instead, once the game process is up.
      if (rt && rt.entry && new RegExp(GAMEMODERUN.source).test(script)) {
        script = script.replace(GAMEMODERUN, '$1');
        gamemode = true;
      }
      args = ['-c', script, 'sh', cmd, ...args];
      cmd = '/bin/sh';
      applied.push(`Steam launch options: ${lo.options}`);
      if (gamemode) applied.push('gamemode (registered by Warloader3; gamemoderun cannot reach it inside the runtime)');
    } else if (lo && lo.skipped) {
      notes.push(`Your Steam launch options were not used because ${lo.skipped}: ${lo.options}`);
    }
  }

  // A systemd scope of its own: the game is not counted as part of Warloader3 (memory, CPU) and nothing
  // that happens to Warloader3 can take the game down with it.
  if (scope && canUseScope()) {
    args = ['--user', '--scope', '--quiet', '--collect', `--unit=warhammer3-${now}`, '--description=Total War: WARHAMMER III', '--', cmd, ...args];
    cmd = 'systemd-run';
    applied.push('own systemd scope');
  }
  return { method: 'proton', cmd, args, cwd: install.gameDir, env, notes, applied, gamemode };
}

const GAMEMODERUN = /(^|[\s;&|(])(?:\S*\/)?gamemoderun(?=\s)\s*/g;

/** Ask gamemoded to switch gamemode on for a running process (it switches off when that process ends). */
function requestGamemode(pid) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    const child = spawn('gamemoded', [`-r${pid}`], { stdio: 'ignore', env: cleanEnv() });
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
    setTimeout(() => finish(false), 10000).unref();
  });
}

/** Start the game. Output goes to `logFile`. Resolves once the process has been spawned. */
function launch(install, method, { logFile, dryRun = false, startupArgs = [], launchOptions = true, runtime = true, scope = true, dgpu = true } = {}) {
  const p = plan(install, method, { startupArgs, launchOptions, runtime, scope, dgpu });
  if (p.method !== 'steam' && !steamRunning()) {
    p.notes.push('Steam is not running; the game needs it for Workshop and achievements. Start Steam first if the game exits right away.');
  }
  if (dryRun) return Promise.resolve({ ...p, env: undefined, dryRun: true });
  let out = 'ignore';
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    out = fs.openSync(logFile, 'w');
    fs.writeSync(out, `[warloader3] ${new Date().toISOString()} ${p.cmd} ${p.args.join(' ')}\n`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(p.cmd, p.args, { cwd: p.cwd, env: p.env, detached: true, stdio: ['ignore', out, out] });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ ...p, env: undefined, pid: child.pid });
    });
  });
}

/**
 * Process ids of the game itself: processes whose program (argv[0]) is Warhammer3.exe, as Wine shows it
 * ("Z:\\...\\Warhammer3.exe"). Wrappers that only mention it (Proton, Steam's reaper, a shell) are left alone;
 * they exit by themselves once the game is gone.
 */
function gamePids(procDir = '/proc') {
  if (process.platform === 'win32') return [];
  const out = [];
  let names = [];
  try { names = fs.readdirSync(procDir); } catch { return out; }
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    let argv0 = '';
    try { argv0 = fs.readFileSync(`${procDir}/${n}/cmdline`, 'latin1').split('\0')[0]; } catch { continue; }
    if (/(^|[\\/])Warhammer3\.exe$/i.test(argv0)) out.push(Number(n));
  }
  return out;
}

/**
 * Close the game: ask politely (SIGTERM / taskkill), then force it after `graceMs`.
 * Resolves to { pids, closed }: the game processes found, and whether the game is gone afterwards.
 */
async function closeGame({ graceMs = 10000, settleMs = 15000 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/IM', 'Warhammer3.exe']); } catch { /* not running */ }
    await sleep(graceMs);
    try { execFileSync('taskkill', ['/F', '/IM', 'Warhammer3.exe']); } catch { /* gone */ }
    await sleep(2000);
    return { pids: [], closed: !gameRunning() };
  }
  const pids = gamePids();
  const signal = (sig) => gamePids().forEach((pid) => { try { process.kill(pid, sig); } catch { /* gone */ } });
  signal('SIGTERM');
  let until = Date.now() + graceMs;
  while (gamePids().length && Date.now() < until) await sleep(500);
  if (gamePids().length) signal('SIGKILL');
  // Proton and Steam's reaper exit once Wine has shut down.
  until = Date.now() + settleMs;
  while (gameRunning() && Date.now() < until) await sleep(500);
  return { pids, closed: !gameRunning() };
}

/** Start the Steam client in the background and wait until it runs (and has had a moment to log in). */
async function startSteam(install, { timeoutMs = 90000, settleMs = 10000, onStatus = () => {} } = {}) {
  if (steamRunning()) return { started: false };
  const cmd = process.platform === 'win32' ? path.join(install.steamRoot || 'C:\\Program Files (x86)\\Steam', 'steam.exe') : 'steam';
  onStatus('Starting Steam…');
  await new Promise((resolve, reject) => {
    const child = spawn(cmd, ['-silent'], { detached: true, stdio: 'ignore', env: cleanEnv() });
    child.once('error', (err) => reject(new Error(`Could not start Steam (${err.message}). Start it yourself, then launch again.`)));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  const until = Date.now() + timeoutMs;
  while (!steamRunning()) {
    if (Date.now() > until) throw new Error('Steam did not start within 90 seconds. Start it yourself, then launch again.');
    await new Promise((r) => setTimeout(r, 1000));
  }
  onStatus('Steam is running; waiting for it to sign in…');
  await new Promise((r) => setTimeout(r, settleMs));
  return { started: true };
}

module.exports = { gpus, procRunning, requestGamemode, launchOptionsScript, campaignLoadArgs, closeGame, gamePids, cleanEnv, startSteam, plan, launch, steamRunning, gameRunning, STEAM_LAUNCH_OPTION, MOD_ARG };
