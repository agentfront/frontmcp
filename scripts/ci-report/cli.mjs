#!/usr/bin/env node
// Renders one CI report section to <out>/<section>.md (also printed) and the baseline main uploads to <out>/baseline/.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { renderCoverageSection, renderPerfSection, renderTestsSection, summarizeCoverage } from './dashboard.mjs';

const USAGE = `Usage: node scripts/ci-report/cli.mjs <tests|coverage|perf> [options]
  --out <dir>            where <section>.md and baseline/<section>.json go (default dist/ci-report)
  --main-baseline <dir>  the ci-report-baseline artifact of main (default dist/ci-report/main-baseline)
  --sha <sha>            the commit reported on (default GITHUB_SHA)
  tests:     --unit-results <dir> --e2e-results <dir>  files from jest-results-reporter.cjs
             --unit-job <result> --e2e-job <result>    the test jobs' results (success, failure, skipped, cancelled)
  coverage:  --summary <file>                          nyc json-summary; missing means not measured
  perf:      --reports <dir>                           <dir>/<project>/report.json from the perf jobs
             --perf-job <result>`;

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'dist/ci-report' },
    'main-baseline': { type: 'string', default: 'dist/ci-report/main-baseline' },
    sha: { type: 'string', default: process.env.GITHUB_SHA ?? '' },
    'unit-results': { type: 'string', default: 'coverage/unit/test-results' },
    'e2e-results': { type: 'string', default: 'coverage/e2e/test-results' },
    'unit-job': { type: 'string' },
    'e2e-job': { type: 'string' },
    summary: { type: 'string', default: 'dist/ci-report/coverage/coverage-summary.json' },
    reports: { type: 'string', default: 'perf-results' },
    'perf-job': { type: 'string' },
  },
});

const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);
const jsonFilesIn = (dir) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => readJson(join(dir, f)))
    : [];
const perfReportsIn = (dir) =>
  existsSync(dir)
    ? readdirSync(dir)
        .sort()
        .map((project) => readJson(join(dir, project, 'report.json')))
        .filter(Boolean)
    : [];

const [section] = positionals;
const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
const context = {
  sha: options.sha,
  run: GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : undefined,
  // Tells a job that reads the comment back whether its write survived
  written: new Date().toISOString(),
};
const baseline = readJson(join(options['main-baseline'], `${section}.json`));

const renderers = {
  tests: () =>
    renderTestsSection({
      suites: { unit: jsonFilesIn(options['unit-results']), e2e: jsonFilesIn(options['e2e-results']) },
      jobs: { unit: options['unit-job'], e2e: options['e2e-job'] },
      baseline,
      context,
    }),
  coverage: () => {
    const summary = readJson(options.summary);
    return renderCoverageSection({ coverage: summary && summarizeCoverage(summary), baseline, context });
  },
  perf: () =>
    renderPerfSection({ reports: perfReportsIn(options.reports), job: options['perf-job'], baseline, context }),
};

if (!renderers[section] || !options.sha) {
  console.error(USAGE);
  process.exit(1);
}
const result = renderers[section]();
mkdirSync(join(options.out, 'baseline'), { recursive: true });
writeFileSync(join(options.out, `${section}.md`), `${result.block.text}\n`);
if (result.baseline) writeFileSync(join(options.out, 'baseline', `${section}.json`), JSON.stringify(result.baseline));
console.log(`${result.block.text}\n`);
