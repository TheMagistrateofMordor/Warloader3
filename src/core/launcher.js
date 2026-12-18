'use strict';
// Starting the game with our used_mods.txt, without CA's launcher (which would rewrite the file).

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { APP_ID } = require('./steam');

const MOD_ARG = 'used_mods.txt;';

/** Steam launch option for the "Steam" method: swaps the launcher for Warhammer3.exe and adds the mod list. */
const STEAM_LAUNCH_OPTION =
  `bash -c 'a=("$@"); for i in "\${!a[@]}"; do case "\${a[$i]}" in *[Ll]auncher.exe|*twmm.exe) a[$i]="\${a[$i]%/*/*}/Warhammer3.exe";; esac; done; exec "\${a[@]}" "${MOD_ARG}"' -- %command%`;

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

function gameRunning() {
  try {
    if (process.platform === 'win32') {
      return /Warhammer3\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq Warhammer3.exe'], { encoding: 'utf8' }));
    }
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
function plan(install, method) {
  const notes = [];
  if (!install.gameDir) throw new Error('Game folder not found');
  if (method === 'steam') {
    const steamCmd = process.platform === 'win32' ? path.join(install.steamRoot || 'C:\\Program Files (x86)\\Steam', 'steam.exe') : 'steam';
    notes.push('Steam starts the game with its own launch command. Set the launch option shown in Settings, otherwise CA\'s launcher starts and rewrites used_mods.txt.');
    return { method, cmd: steamCmd, args: ['-applaunch', APP_ID, MOD_ARG], cwd: install.gameDir, env: process.env, notes };
  }
  if (method === 'direct' || process.platform === 'win32') {
    return { method: 'direct', cmd: install.exe, args: [MOD_ARG], cwd: install.gameDir, env: process.env, notes };
  }
  // Proton
  if (!install.protonDir) throw new Error(`No Proton found for the game (compat tool: ${install.compatTool || 'none set'}). Pick one for the game in Steam, or use the Steam launch method.`);
  if (!install.prefixDir) throw new Error('No Proton prefix (compatdata/1142710) found. Start the game once from Steam first.');
  const proton = path.join(install.protonDir, 'proton');
  if (!fs.existsSync(proton)) throw new Error(`${proton} does not exist`);
  const env = {
    ...process.env,
    STEAM_COMPAT_DATA_PATH: install.prefixDir,
    STEAM_COMPAT_CLIENT_INSTALL_PATH: install.steamRoot,
    STEAM_COMPAT_INSTALL_PATH: install.gameDir,
    STEAM_COMPAT_APP_ID: APP_ID,
    SteamAppId: APP_ID,
    SteamGameId: APP_ID,
  };
  // Electron sets these for itself; the game must not inherit them.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  return { method: 'proton', cmd: proton, args: ['waitforexitandrun', install.exe, MOD_ARG], cwd: install.gameDir, env, notes };
}

/** Start the game. Output goes to `logFile`. Resolves once the process has been spawned. */
function launch(install, method, { logFile, dryRun = false } = {}) {
  const p = plan(install, method);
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

module.exports = { plan, launch, steamRunning, gameRunning, STEAM_LAUNCH_OPTION, MOD_ARG };
