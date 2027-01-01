// Jest reporter for the CI report: writes the run's totals and failing tests to $CI_REPORT_TESTS_DIR/<project>.json.
const fs = require('node:fs');
const path = require('node:path');

const MAX_FAILURES = 50;

/** Passed, failed and skipped counts and the failing tests of a Jest run (its AggregatedResult). */
function summarizeRun(results, rootDir) {
  const failures = [];
  for (const file of results.testResults) {
    const testFile = path.relative(rootDir, file.testFilePath);
    if (file.testExecError) failures.push({ file: testFile, name: 'Test suite failed to run' });
    for (const test of file.testResults.filter((t) => t.status === 'failed')) {
      failures.push({ file: testFile, name: [...test.ancestorTitles, test.title].join(' › ') });
    }
  }
  return {
    passed: results.numPassedTests,
    failed: results.numFailedTests + results.numRuntimeErrorTestSuites,
    skipped: results.numPendingTests + results.numTodoTests,
    failures: failures.slice(0, MAX_FAILURES),
  };
}

class CiReportResultsReporter {
  constructor(globalConfig) {
    this.globalConfig = globalConfig;
  }

  onRunComplete(_contexts, results) {
    const dir = process.env.CI_REPORT_TESTS_DIR;
    if (!dir) return;
    const { shard, rootDir } = this.globalConfig;
    const project = process.env.NX_TASK_TARGET_PROJECT ?? path.basename(rootDir);
    const file = path.join(dir, `${project}${shard ? `-shard-${shard.shardIndex}` : ''}.json`);
    const summary = summarizeRun(results, process.env.GITHUB_WORKSPACE ?? process.cwd());
    const write = (succeeded) => fs.writeFileSync(file, JSON.stringify({ project, succeeded, ...summary }));
    fs.mkdirSync(dir, { recursive: true });
    write(false);
    // Jest sets the success after its reporters ran: missing coverage and a teardown that throws count too
    process.once('exit', (code) => {
      if (code === 0 && results.success) write(true);
    });
  }
}

module.exports = CiReportResultsReporter;
module.exports.summarizeRun = summarizeRun;
