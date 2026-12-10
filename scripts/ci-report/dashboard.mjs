// Renders the CI report PR comment: tests, coverage and performance, each compared with the latest successful main run.

export const COMMENT_MARKER = '<!-- frontmcp-ci-report -->';
// The perf-only comment this report replaces
export const LEGACY_MARKER = '<!-- frontmcp-perf-bot -->';
export const SECTION_NAMES = ['tests', 'coverage', 'perf'];
// A perf test is flagged when it is this much slower than its project's median change and at least this many ms slower
export const REGRESSION_PERCENT = 10;
export const REGRESSION_MIN_MS = 50;
// A project's tests share one runner, whose speed varies between runs; fewer tests than this are not adjusted
export const MIN_ADJUSTED_TESTS = 3;
// The change relative to the project is shown next to the raw one when the project's median moved this much
const SHOWN_SHIFT_PERCENT = 5;

const SECTION_LABELS = { tests: 'Tests', coverage: 'Coverage', perf: 'Perf' };
const COVERAGE_HEADING = '### 📊 Coverage vs main';
const PERF_HEADING = '### ⚡ Performance vs main';
const PENDING_BODIES = {
  tests: '',
  coverage: `${COVERAGE_HEADING}\n\n⏳ running…`,
  perf: `${PERF_HEADING}\n\n⏳ running…`,
};
const STATUS_ICONS = { fail: '❌', warn: '⚠️', pending: '⏳', ok: '✅' };
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
const SPARKS = '▁▂▃▄▅▆▇█';
const COVERAGE_METRICS = ['lines', 'statements', 'branches', 'functions'];
// libs/<package>/src/… or plugins/<package>/src/…
const PACKAGE_PATH = /\/(?:libs|plugins)\/([^/]+)\/src\//;
const PERF_TABLE_HEADER = '| test | time | Δ | heap Δ | |\n|---|---:|---:|---:|---|';
const MAX_LISTED_FAILURES = 30;
// Keeps the comment under GitHub's 65,536-character limit
const MAX_DETAILS_LENGTH = 30000;

const count = (n) => n.toLocaleString('en-US');
const plural = (n, word) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const details = (summary, body) => `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;

/** A bar `width` cells wide, filled to `pct` in eighths of a cell. */
export function percentBar(pct, width = 10) {
  const eighths = Math.round((Math.min(Math.max(pct, 0), 100) / 100) * width * 8);
  const full = Math.floor(eighths / 8);
  const partial = EIGHTHS[eighths % 8];
  return '█'.repeat(full) + partial + '░'.repeat(width - full - (partial ? 1 : 0));
}

/** A sparkline of at most `points` characters, each the mean of an equal slice of `values`. */
export function sparkline(values, points = 12) {
  const series =
    values.length > points
      ? Array.from({ length: points }, (_, i) =>
          mean(values.slice(Math.floor((i * values.length) / points), Math.floor(((i + 1) * values.length) / points))),
        )
      : values;
  const min = Math.min(...series);
  const range = Math.max(...series) - min;
  return series.map((v) => SPARKS[range ? Math.round(((v - min) / range) * 7) : 0]).join('');
}

/** `▲0.4`, `▼0.2` or `±0` for a signed change, or `—` when there is nothing to compare with. */
export function formatChange(change, digits = 1, unit = '') {
  if (change === undefined || Number.isNaN(change)) return '—';
  const rounded = Number(change.toFixed(digits));
  if (rounded === 0) return `±0${unit}`;
  return `${rounded > 0 ? '▲' : '▼'}${Math.abs(rounded).toFixed(digits)}${unit}`;
}

/** Signed bytes as `+1.2 MB`. */
export function formatBytes(bytes) {
  if (bytes === undefined) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = Math.abs(bytes);
  let unit = 0;
  for (; value >= 1024 && unit < units.length - 1; unit++) value /= 1024;
  return `${bytes < 0 ? '-' : '+'}${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

/** Milliseconds as `412 ms` or `7.95 s`. */
export function formatDuration(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

/** Text that Markdown shows as written, on one line, also inside a table cell. */
export function escapeMarkdown(text) {
  return String(text)
    .replace(/\s+/g, ' ')
    .replace(/[\\`*_[\]<>|~#&]/g, '\\$&');
}

/** A section between its markers; its `meta` (sha, status, summary, run, written) rides in the opening one as JSON. */
export function sectionBlock(name, meta, body) {
  const json = JSON.stringify(meta).replace(/>/g, '\\u003e');
  return { name, meta, text: `<!-- ci-report:${name} ${json} -->\n${body.trim()}\n<!-- /ci-report:${name} -->` };
}

/** The section blocks in a comment body, by name; a block whose marker no longer parses counts as missing. */
export function readSections(body) {
  const text = body.replace(/\r\n/g, '\n');
  const sections = {};
  for (const name of SECTION_NAMES) {
    const open = `<!-- ci-report:${name} `;
    const close = `<!-- /ci-report:${name} -->`;
    const start = text.indexOf(open);
    const metaEnd = text.indexOf(' -->', start);
    const end = text.indexOf(close, start);
    if (start < 0 || metaEnd < 0 || end < 0) continue;
    try {
      const meta = JSON.parse(text.slice(start + open.length, metaEnd));
      sections[name] = { name, meta, text: text.slice(start, end + close.length) };
    } catch {
      // Edited by hand: rendered again as running until its job writes it
    }
  }
  return sections;
}

/** The comment for commit `sha`: a headline of the sections' summaries, then the sections, missing ones as running. */
export function renderComment(sha, sections) {
  const pending = (name) =>
    sectionBlock(name, { sha, status: 'pending', summary: '⏳ running…' }, PENDING_BODIES[name]);
  const blocks = SECTION_NAMES.map((name) => (sections[name]?.meta.sha === sha ? sections[name] : pending(name)));
  const status = ['fail', 'warn', 'pending'].find((s) => blocks.some((b) => b.meta.status === s)) ?? 'ok';
  const headline = blocks.map((b) => `**${SECTION_LABELS[b.name]}** ${b.meta.summary}`).join('&emsp;');
  const runs = new Map();
  for (const b of blocks) if (b.meta.run) runs.set(b.meta.run, [...(runs.get(b.meta.run) ?? []), b.name]);
  const links = [...runs].map(([url, names]) => `[${names.join(', ')}](${url})`).join(' · ');
  return [
    COMMENT_MARKER,
    `## ${STATUS_ICONS[status]} CI report · ${sha.slice(0, 7)}`,
    headline,
    ...blocks.map((b) => b.text),
    links && `<sub>Runs: ${links}</sub>`,
  ]
    .filter(Boolean)
    .join('\n\n')
    .concat('\n');
}

/** Totals of result files written by jest-results-reporter.cjs. */
function totalTests(results) {
  const totals = { passed: 0, failed: 0, skipped: 0 };
  for (const r of results) for (const key of Object.keys(totals)) totals[key] += r[key];
  return totals;
}

/** The tests section: totals, failing tests first, each suite against main; `suites`/`jobs` map unit and e2e. */
export function renderTestsSection({ suites, jobs = {}, baseline, context }) {
  const totals = Object.fromEntries(Object.entries(suites).map(([suite, results]) => [suite, totalTests(results)]));
  const all = totalTests(Object.values(totals));
  const failures = Object.values(suites)
    .flat()
    .flatMap((r) => r.failures.map((f) => ({ project: r.project, ...f })));
  const listed = failures.slice(0, MAX_LISTED_FAILURES);
  const lines = [];
  if (all.failed) {
    lines.push(`**❌ ${plural(all.failed, 'failing test')}**`, '');
    for (const f of listed) {
      lines.push(`- **${escapeMarkdown(f.project)}** · ${escapeMarkdown(f.name)} · \`${f.file.replace(/`/g, '')}\``);
    }
    if (all.failed > listed.length) lines.push(`- …and ${count(all.failed - listed.length)} more`);
    lines.push('');
  }
  const brokenJobs = Object.entries(jobs).filter(
    ([suite, result]) => result && result !== 'success' && !totals[suite]?.failed,
  );
  for (const [suite, result] of brokenJobs) {
    lines.push(
      result === 'failure'
        ? `❌ The ${suite} test job failed with no failing test (a crash, a timeout or a coverage threshold).`
        : `❌ The ${suite} tests did not run (job ${result}).`,
      '',
    );
  }
  const rows = Object.entries(totals).map(([suite, t]) => {
    const base = baseline?.[suite];
    const change = base ? t.passed + t.failed + t.skipped - (base.passed + base.failed + base.skipped) : undefined;
    return `| ${suite} | ${count(t.passed)} | ${count(t.failed)} | ${count(t.skipped)} | ${formatChange(change, 0)} |`;
  });
  const header = '| suite | passed | failed | skipped | tests vs main |\n|---|---:|---:|---:|---:|';
  lines.push(details('Tests by suite', [header, ...rows].join('\n')));
  const hasResults = Object.values(suites).some((results) => results.length);
  const status = all.failed || brokenJobs.length ? 'fail' : hasResults ? 'ok' : 'warn';
  const summary = hasResults
    ? `${count(all.passed)} ✓ · ${count(all.failed)} ✗ · ${count(all.skipped)} skipped`
    : brokenJobs.length
      ? 'did not run'
      : 'no results';
  return { block: sectionBlock('tests', { ...context, status, summary }, lines.join('\n')), baseline: totals };
}

/** Coverage (%) of each metric per package of libs/* and plugins/*, and overall, from an nyc json-summary. */
export function summarizeCoverage(nycSummary) {
  const counts = { total: {}, packages: {} };
  const add = (target, metrics) => {
    for (const metric of COVERAGE_METRICS) {
      const c = (target[metric] ??= { covered: 0, total: 0 });
      c.covered += metrics[metric].covered;
      c.total += metrics[metric].total;
    }
  };
  for (const [file, metrics] of Object.entries(nycSummary)) {
    const name = PACKAGE_PATH.exec(file)?.[1];
    if (!name) continue;
    add(counts.total, metrics);
    add((counts.packages[name] ??= {}), metrics);
  }
  const percentages = (c) =>
    Object.fromEntries(
      COVERAGE_METRICS.map((m) => [m, c[m]?.total ? Math.round((10000 * c[m].covered) / c[m].total) / 100 : 100]),
    );
  const names = Object.keys(counts.packages).sort();
  return {
    total: percentages(counts.total),
    packages: Object.fromEntries(names.map((name) => [name, percentages(counts.packages[name])])),
  };
}

/** The coverage section: lines of the packages that changed against main, then every metric of every package. */
export function renderCoverageSection({ coverage, baseline, context }) {
  if (!coverage) {
    const body = `${COVERAGE_HEADING}\n\n⏭️ Not measured: coverage is merged only when all unit and e2e tests pass.`;
    return { block: sectionBlock('coverage', { ...context, status: 'ok', summary: 'not measured' }, body) };
  }
  const change = (current, base, metric) => (base ? current[metric] - base[metric] : undefined);
  const cell = (current, base, metric) =>
    `${current[metric].toFixed(1)}% ${formatChange(change(current, base, metric))}`;
  const packages = Object.entries(coverage.packages);
  const changed = packages.filter(([name, pct]) => {
    const lines = change(pct, baseline?.packages[name], 'lines');
    return lines === undefined || Number(lines.toFixed(1)) !== 0;
  });
  const linesRow = (label, pct, base) =>
    `| ${label} | ${pct.lines.toFixed(1)}% | ${formatChange(change(pct, base, 'lines'))} | ${percentBar(pct.lines)} |`;
  const table = [
    '| package | lines | Δ | |',
    '|---|---:|---:|---|',
    linesRow('**all**', coverage.total, baseline?.total),
    ...changed.map(([name, pct]) => linesRow(escapeMarkdown(name), pct, baseline?.packages[name])),
  ].join('\n');
  const fullRow = (label, pct, base) => `| ${label} | ${COVERAGE_METRICS.map((m) => cell(pct, base, m)).join(' | ')} |`;
  const full = [
    `| package | ${COVERAGE_METRICS.join(' | ')} |`,
    '|---|---:|---:|---:|---:|',
    fullRow('**all**', coverage.total, baseline?.total),
    ...packages.map(([name, pct]) => fullRow(escapeMarkdown(name), pct, baseline?.packages[name])),
  ].join('\n');
  const body = [
    COVERAGE_HEADING,
    table,
    changed.length ? '' : 'No package changed its line coverage.',
    details(`All ${packages.length} packages · statements, branches, functions`, full),
  ];
  const totalChange = baseline ? ` ${formatChange(change(coverage.total, baseline.total, 'lines'))}` : '';
  const summary = `${coverage.total.lines.toFixed(1)}%${totalChange}`;
  return {
    block: sectionBlock('coverage', { ...context, status: 'ok', summary }, body.filter(Boolean).join('\n\n')),
    baseline: coverage,
  };
}

/** One entry per measurement of perf report.json files (PerfReport in libs/testing/src/perf/types.ts). */
export function collectPerfTests(reports) {
  return reports
    .flatMap((report) => report.projects.flatMap((p) => p.measurements))
    .map((m) => {
      const leakResults = m.leakDetectionResults ?? [];
      const leakSamples = leakResults.flatMap((r) => r.samples);
      return {
        key: `${m.project}::${m.name}`,
        project: m.project.replace(/^demo-e2e-/, ''),
        name: m.name,
        durationMs: m.timing.durationMs,
        heapDelta: m.memoryDelta?.heapUsed,
        // Heap over the run: every leak-check iteration when there is one, otherwise each snapshot
        heap: leakSamples.length ? leakSamples : [m.baseline, ...m.measurements].map((s) => s.memory.heapUsed),
        leak: m.issues.some((i) => i.type === 'memory-leak') || leakResults.some((r) => r.hasLeak),
        overThreshold: m.issues.some((i) => i.type === 'threshold-exceeded'),
      };
    });
}

/** Each project's runner shift: the median time change (%) of its tests on main, or undefined with too few of them. */
export function projectShifts(tests) {
  const changes = new Map();
  for (const t of tests.filter((test) => test.change !== undefined)) {
    changes.set(t.project, [...(changes.get(t.project) ?? []), t.change]);
  }
  return new Map([...changes].map(([project, c]) => [project, c.length >= MIN_ADJUSTED_TESTS ? median(c) : undefined]));
}

/** The perf section: tests that changed beyond their project's shift or have an issue, then every test by project. */
export function renderPerfSection({ reports, job, baseline, context }) {
  const compared = collectPerfTests(reports).map((t) => {
    const base = baseline?.[t.key];
    const change = base ? (100 * (t.durationMs - base.durationMs)) / base.durationMs : undefined;
    return { ...t, change, slowerMs: base ? t.durationMs - base.durationMs : 0 };
  });
  const shifts = projectShifts(compared);
  const tests = compared.map((t) => {
    const shift = shifts.get(t.project) ?? 0;
    const relative = t.change === undefined ? undefined : t.change - shift;
    const notable =
      relative !== undefined && Math.abs(relative) > REGRESSION_PERCENT && Math.abs(t.slowerMs) >= REGRESSION_MIN_MS;
    return { ...t, shift, relative, notable, regression: notable && relative > 0 && t.slowerMs >= REGRESSION_MIN_MS };
  });
  const changeText = (t) =>
    formatChange(t.change, 0, '%') +
    (t.change !== undefined && Math.abs(t.shift) >= SHOWN_SHIFT_PERCENT
      ? ` (${formatChange(t.relative, 0, '%')} vs project)`
      : '');
  const row = (t, label) =>
    `| ${escapeMarkdown(label)} | ${formatDuration(t.durationMs)}${t.overThreshold ? ' ❌' : ''} | ` +
    `${changeText(t)}${t.regression ? ' ⚠️' : ''} | ` +
    `${formatBytes(t.heapDelta)}${t.leak ? ' ⚠️ leak' : ''} | ${sparkline(t.heap)} |`;
  const shown = tests
    .filter((t) => t.notable || t.leak || t.overThreshold)
    .sort((a, b) => (b.relative ?? -Infinity) - (a.relative ?? -Infinity));
  const regressions = tests.filter((t) => t.regression).length;
  const leaks = tests.filter((t) => t.leak).length;
  const overThreshold = tests.filter((t) => t.overThreshold).length;
  const jobFailed = job !== undefined && job !== 'success';
  const body = [PERF_HEADING];
  if (jobFailed) body.push(`❌ A perf test job ended with \`${job}\`: see the run.`);
  if (baseline) {
    body.push(
      `Δ is the time against main. A runner's speed varies between runs, so ⚠️ needs a test over ${REGRESSION_PERCENT}% ` +
        `slower than its project's median change ("vs project") and at least ${REGRESSION_MIN_MS} ms slower; a project ` +
        `with fewer than ${MIN_ADJUSTED_TESTS} tests on main is not adjusted.`,
    );
  }
  if (shown.length) {
    body.push([PERF_TABLE_HEADER, ...shown.map((t) => row(t, `${t.project} › ${t.name}`))].join('\n'));
  } else if (tests.length) {
    body.push(
      baseline
        ? `No test changed by more than ${REGRESSION_PERCENT}% beyond its project's median, and none has an issue.`
        : 'No baseline from main yet, and no test has an issue.',
    );
  } else {
    body.push('No perf results.');
  }
  if (tests.length) {
    const projects = [...new Set(tests.map((t) => t.project))];
    const tables = projects.map((project) => {
      const projectTests = tests.filter((t) => t.project === project);
      const onMain = projectTests.filter((t) => t.change !== undefined).length;
      const shift = shifts.get(project);
      const note = !onMain
        ? ''
        : shift === undefined
          ? ` · not adjusted (${plural(onMain, 'test')} on main)`
          : ` · median ${formatChange(shift, 0, '%')} vs main`;
      const rows = projectTests.map((t) => row(t, t.name));
      return `**${escapeMarkdown(project)}**${note}\n\n${[PERF_TABLE_HEADER, ...rows].join('\n')}`;
    });
    const all = tables.join('\n\n');
    const summary = `All ${plural(tests.length, 'perf test')} · ${plural(projects.length, 'project')}`;
    body.push(details(summary, all.length > MAX_DETAILS_LENGTH ? 'Too long for a comment: see the job summary.' : all));
  }
  const status = jobFailed || overThreshold ? 'fail' : regressions || leaks ? 'warn' : 'ok';
  const overText = overThreshold ? ` · ${count(overThreshold)} over threshold` : '';
  const summary = `${plural(regressions, 'regression')} · ${plural(leaks, 'leak')}${overText}`;
  return {
    block: sectionBlock('perf', { ...context, status, summary }, body.join('\n\n')),
    baseline: Object.fromEntries(tests.map((t) => [t.key, { durationMs: t.durationMs, heapDelta: t.heapDelta }])),
  };
}
