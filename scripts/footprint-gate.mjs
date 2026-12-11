#!/usr/bin/env node
// The release gate of the footprint benchmark (#1623): this release's footprint.json against the previous release's.
// node scripts/footprint-gate.mjs <footprint.json> [--previous <json> --previous-tag <tag>] [--line <file>] [--report-only]
// Prints the comparison as markdown, writes the release-notes line to --line, and exits 1 on a gated regression.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const THRESHOLD = 0.1;

const mb = (bytes) => (bytes / 1e6).toFixed(1);
const kib = (value) => value.toFixed(1);
const ms = (value) => String(Math.round(value));

// Sizes are the same on every run of the same packages, so they gate; timings vary between runners, so they are reported
export const MEASURES = [
  { label: 'Minimal app install (MB)', path: 'install.minimalApp.bytes', format: mb, gated: true },
  {
    label: 'One-tool Worker, `--target cloudflare`, gzip (KiB)',
    path: 'worker.bundles.frontmcpTarget.gzipKiB',
    format: kib,
    gated: true,
  },
  {
    label: 'One-tool Worker, `@frontmcp/edge`, gzip (KiB)',
    path: 'worker.bundles.frontmcpEdge.gzipKiB',
    format: kib,
    gated: true,
  },
  { label: 'Minimal app packages', path: 'install.minimalApp.packages', format: String, gated: false },
  { label: '`@frontmcp/sdk` install (MB)', path: 'install.sdk.bytes', format: mb, gated: false },
  {
    label: 'Node, first `tools/call` over HTTP (ms, median)',
    path: 'startup.frontmcp.http.firstCallMs.median',
    format: ms,
    gated: false,
  },
  {
    label: 'Worker cold start to the first `tools/call` (ms, median)',
    path: 'worker.coldStart.frontmcpTarget.firstCallMs.median',
    format: ms,
    gated: false,
  },
];

const valueAt = (result, dotted) => dotted.split('.').reduce((node, key) => node?.[key], result);
// -0 || 0 is 0: a change that rounds to nothing reads +0.0%
const percent = (change) => {
  const value = Number((change * 100).toFixed(1)) || 0;
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
};

/** Each measure now and in `previous` (when there is one), and whether a gated one grew past the threshold. */
export function compareFootprint(current, previous, threshold = THRESHOLD) {
  return MEASURES.map((measure) => {
    const now = valueAt(current, measure.path);
    const before = previous ? valueAt(previous, measure.path) : undefined;
    const change = typeof before === 'number' && before > 0 ? (now - before) / before : undefined;
    // Rounded to 6 places, so float error can't push an exact +10% on decimal KiB (100.10 to 110.11) over the limit
    const over = change !== undefined && Number(change.toFixed(6)) > threshold;
    return { ...measure, now, before, change, regression: measure.gated && over };
  });
}

/** The comparison as a markdown section, for the job summary. */
export function renderComparison(rows, previousTag, threshold = THRESHOLD) {
  const limit = `at most ${percent(threshold)}`;
  const lines = previousTag
    ? [
        `### Footprint against ${previousTag}`,
        '',
        `| Measure | ${previousTag} | This release | Change | Gate |`,
        '| --- | --- | --- | --- | --- |',
        ...rows.map((row) => {
          const gate = row.gated ? (row.regression ? `**over: ${limit}**` : limit) : 'reported';
          const before = row.before === undefined ? '-' : row.format(row.before);
          return `| ${row.label} | ${before} | ${row.format(row.now)} | ${row.change === undefined ? '-' : percent(row.change)} | ${gate} |`;
        }),
      ]
    : [
        '### Footprint',
        '',
        'No `footprint.json` on the previous release: nothing compared, nothing gated.',
        '',
        '| Measure | This release |',
        '| --- | --- |',
        ...rows.map((row) => `| ${row.label} | ${row.format(row.now)} |`),
      ];
  return `${lines.join('\n')}\n`;
}

/** One line for the release notes: the gated sizes, with their change against the previous release. */
export function releaseLine(rows, previousTag) {
  const [install, target, edge] = rows;
  const change = (row) => (row.change === undefined ? '' : ` (${percent(row.change)} on ${previousTag})`);
  return (
    `**Footprint:** a minimal app installs ${mb(install.now)} MB${change(install)}; a one-tool Worker uploads ` +
    `${kib(target.now)} KiB gzip with \`--target cloudflare\`${change(target)} and ${kib(edge.now)} KiB with ` +
    `\`@frontmcp/edge\`${change(edge)}. \`footprint.md\` and \`footprint.json\` below have the rest.\n`
  );
}

function parseArgs(argv) {
  const options = { reportOnly: false };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--previous') options.previous = argv[++index];
    else if (flag === '--previous-tag') options.previousTag = argv[++index];
    else if (flag === '--line') options.line = argv[++index];
    else if (flag === '--report-only') options.reportOnly = true;
    else if (!flag.startsWith('--') && !options.current) options.current = flag;
    else throw new Error(`unknown option ${flag}`);
  }
  if (!options.current)
    throw new Error('usage: footprint-gate.mjs <footprint.json> [--previous <json> --previous-tag <tag>]');
  if (Boolean(options.previous) !== Boolean(options.previousTag)) throw new Error('--previous needs --previous-tag');
  return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const rows = compareFootprint(readJson(options.current), options.previous && readJson(options.previous));
  process.stdout.write(renderComparison(rows, options.previousTag));
  if (options.line) writeFileSync(options.line, releaseLine(rows, options.previousTag));
  const regressions = rows.filter((row) => row.regression);
  for (const row of regressions) {
    process.stderr.write(
      `${row.label} grew ${percent(row.change)} on ${options.previousTag}, past ${percent(THRESHOLD)}` +
        `${options.reportOnly ? ' (reported only)' : ''}\n`,
    );
  }
  if (regressions.length > 0 && !options.reportOnly) process.exitCode = 1;
}
