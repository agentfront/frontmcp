// Answers a `measure` message over IPC with a full GC's live heap, the new space before and after that GC, RSS, and the
// modules this process loaded (#948, #1623).
const { statSync } = require('node:fs');
const v8 = require('node:v8');

function loadedModules() {
  const files = Object.keys(require.cache);
  const packages = new Set();
  let bytes = 0;
  for (const file of files) {
    const match = /.*node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(file);
    if (match) packages.add(match[1].replace(/\\/g, '/'));
    bytes += statSync(file).size;
  }
  return { modules: files.length, loadedBytes: bytes, packages: [...packages] };
}

function newSpaceSize() {
  return v8.getHeapSpaceStatistics().find((space) => space.space_name === 'new_space').space_size;
}

function answerMeasureRequests() {
  process.on('message', (message) => {
    if (message !== 'measure') return;
    // What the process committed itself: the full GC below promotes every young object and can grow new space
    const newSpaceBeforeGc = newSpaceSize();
    globalThis.gc();
    const { heapUsed, rss } = process.memoryUsage();
    process.send({ liveHeap: heapUsed, newSpace: newSpaceSize(), newSpaceBeforeGc, rss, ...loadedModules() });
  });
}

module.exports = { answerMeasureRequests, loadedModules };
