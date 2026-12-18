'use strict';
// Runs the (disk-heavy) scan off the main thread and reports progress.
const { parentPort, workerData } = require('worker_threads');
const { scan } = require('../core/scanner');

try {
  let last = 0;
  const result = scan({
    overrides: workerData.overrides,
    cacheFile: workerData.cacheFile,
    onProgress: (done, total, label) => {
      const now = Date.now();
      if (now - last > 80 || done === total) {
        last = now;
        parentPort.postMessage({ type: 'progress', done, total, label });
      }
    },
  });
  parentPort.postMessage({ type: 'done', result });
} catch (err) {
  parentPort.postMessage({ type: 'error', message: String((err && err.stack) || err) });
}
