'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('wl', {
  getState: call('state:get'),
  scan: call('scan:run'),
  analyze: call('analyze'),
  saveProfile: call('profile:save'),
  createProfile: call('profile:create'),
  deleteProfile: call('profile:delete'),
  renameProfile: call('profile:rename'),
  activateProfile: call('profile:activate'),
  markKnownGood: call('profile:knownGood'),
  clearKnownGood: call('profile:clearKnownGood'),
  exportProfile: call('profile:export'),
  importProfile: call('profile:import'),
  sortEntries: call('sort'),
  previewUsedMods: call('usedmods:preview'),
  writeUsedMods: call('usedmods:write'),
  launch: call('game:launch'),
  launchInfo: call('launch:info'),
  refreshWorkshop: call('workshop:refresh'),
  setSettings: call('settings:set'),
  setModMeta: call('modmeta:set'),
  openPath: call('shell:openPath'),
  openWorkshop: call('shell:workshop'),
  copyText: call('clipboard:write'),
  onProgress: (fn) => ipcRenderer.on('scan:progress', (_e, p) => fn(p)),
});
