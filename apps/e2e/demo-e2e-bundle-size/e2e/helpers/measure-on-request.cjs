// Answers a `measure` message over IPC with a full GC's live heap, the new space, RSS, and the modules this process loaded (#948, #1623).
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

function answerMeasureRequests() {
  process.on('message', (message) => {
    if (message !== 'measure') return;
    globalThis.gc();
    const newSpace = v8.getHeapSpaceStatistics().find((space) => space.space_name === 'new_space');
    const { heapUsed, rss } = process.memoryUsage();
    process.send({ liveHeap: heapUsed, newSpace: newSpace.space_size, rss, ...loadedModules() });
  });
}

module.exports = { answerMeasureRequests, loadedModules };
