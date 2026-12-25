// Renders the CI report: a short PR comment (state, three pills, problems) and full tables for the job summary.

export const COMMENT_MARKER = '<!-- frontmcp-ci-report -->';
// The perf-only comment this report replaces
export const LEGACY_MARKER = '<!-- frontmcp-perf-bot -->';
export const SECTION_NAMES = ['tests', 'coverage', 'perf'];
// A perf test is flagged when it is this much slower than its project's median change and at least this many ms slower
export const REGRESSION_PERCENT = 10;
export const REGRESSION_MIN_MS = 50;
// A project's tests share one runner, whose speed varies between runs; fewer tests than this are not adjusted
export const MIN_ADJUSTED_TESTS = 3;
// A package, or the whole, whose line coverage drops by more than this many points is a regression
export const COVERAGE_DROP_POINTS = 1;
// The comment lists this many problems at most; the job summary has all of them
export const MAX_PROBLEMS = 5;
// The change relative to the project is shown next to the raw one when the project's median moved this much
const SHOWN_SHIFT_PERCENT = 5;
// Each sparkline level of a project's median shift is this many percent, with no shift in the middle (▄)
const SHIFT_PER_LEVEL = 8;

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
const SPARKS = '▁▂▃▄▅▆▇█';
const COVERAGE_METRICS = ['lines', 'statements', 'branches', 'functions'];
// libs/<package>/src/…, plugins/<package>/src/… or adapters/<package>/src/…
const PACKAGE_PATH = /\/(?:libs|plugins|adapters)\/([^/]+)\/src\//;
const PERF_TABLE_HEADER = '| test | time | Δ | heap Δ | |\n|---|---:|---:|---:|---|';
const MAX_LISTED_FAILURES = 30;

const count = (n) => n.toLocaleString('en-US');
const plural = (n, word) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const details = (summary, body) => `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;
// 99.99% is not rounded up to a full 100%
const formatPercent = (pct) => (pct >= 100 ? '100%' : `${(Math.floor(pct * 10) / 10).toFixed(1)}%`);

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

/** One character per percentage shift on a fixed scale: ▄ for none, ▁ for 24% faster or more, ▇ for 24% slower. */
export function shiftSparkline(shifts) {
  return shifts.map((v) => SPARKS[3 + Math.round(Math.max(-3, Math.min(3, v / SHIFT_PER_LEVEL)))]).join('');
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

/** A hidden section of the comment: its `meta` (sha, run, written and its numbers) as JSON between two markers. */
export function sectionBlock(name, meta) {
  const json = JSON.stringify(meta).replace(/>/g, '\\u003e');
  return { name, meta, text: `<!-- ci-report:${name} ${json} --><!-- /ci-report:${name} -->` };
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
      // Edited by hand: shown as running until its job writes it again
    }
  }
  return sections;
}

const running = (icon) => `**${icon}** ⏳ running…`;

function testsPill(m) {
  if (!m.passed && !m.failed) return `**🧪** ${m.failedCount ? 'did not run' : 'no results'}`;
  const pct = (100 * m.passed) / (m.passed + m.failed);
  const change = m.change === undefined ? '' : `&emsp;${formatChange(m.change, 0)} tests`;
  return `**🧪 ${count(m.passed)}** passed&ensp;\`${percentBar(pct)}\` ${formatPercent(pct)}${change}`;
}

function coveragePill(m) {
  if (!m.measured) return '**📊** not measured (the tests did not all pass)';
  const change = m.change === undefined ? '' : `&emsp;${formatChange(m.change)}`;
  return `**📊 ${m.lines.toFixed(1)}%** coverage&ensp;\`${percentBar(m.lines)}\`${change}`;
}

function perfPill(m) {
  if (!m.tests) return `**⚡** ${m.failedCount ? 'did not run' : 'no results'}`;
  const over = m.overThreshold ? ` · ${count(m.overThreshold)} over threshold` : '';
  const spark = m.spark ? `&ensp;\`${m.spark}\`` : '';
  const word = m.regressions === 1 ? 'regression' : 'regressions';
  return `**⚡ ${count(m.regressions)}** ${word} · ${plural(m.leaks, 'leak')}${over}${spark}&emsp;${plural(m.tests, 'perf test')}`;
}

/** The comment for commit `sha`: its state, a pill per section, the first problems, and counts and run links. */
export function renderComment(sha, sections) {
  const current = SECTION_NAMES.map((name) => (sections[name]?.meta.sha === sha ? sections[name] : undefined));
  const [tests, coverage, perf] = current.map((s) => s?.meta);
  const failed = (tests?.failedCount ?? 0) + (perf?.failedCount ?? 0);
  const regressions = (perf?.regressions ?? 0) + (perf?.leaks ?? 0) + (coverage?.regressions ?? 0);
  // A failure is final; regressions are counted only once every section is in
  const state = failed
    ? `❌ ${count(failed)} failed`
    : current.includes(undefined)
      ? '⏳ Running'
      : regressions
        ? `⚠️ ${plural(regressions, 'regression')}`
        : '✅ All green';
  const pills = [
    tests ? testsPill(tests) : running('🧪'),
    coverage ? coveragePill(coverage) : running('📊'),
    perf ? perfPill(perf) : running('⚡'),
  ];
  const withProblems = [tests, perf, coverage].filter(Boolean);
  const listed = withProblems.flatMap((m) => m.problems).slice(0, MAX_PROBLEMS);
  const more = withProblems.reduce((n, m) => n + m.problemCount, 0) - listed.length;
  const problems = [...listed, ...(more > 0 ? [`+${count(more)} more in the run summary`] : [])];
  const runs = new Map();
  for (const s of current.filter(Boolean)) runs.set(s.meta.run, [...(runs.get(s.meta.run) ?? []), s.name]);
  const withUrl = [...runs].filter(([url]) => url);
  const runLabel = (names) => (withUrl.length > 1 ? `${names.includes('perf') ? 'perf' : 'tests'} run` : 'run');
  const links = withUrl.map(([url, names]) => `[${runLabel(names)}](${url})`);
  const counts = tests
    ? [`unit ${count(tests.unit)}`, `e2e ${count(tests.e2e)}`, `${count(tests.skipped)} skipped`]
    : [];
  const sub = [...counts, ...links].join(' · ');
  return [
    `## ${state} · ${sha.slice(0, 7)}`,
    // A backslash ends each pill line in every Markdown renderer, not only in GitHub comments
    pills.join('\\\n'),
    problems.map((p) => `- ${p}`).join('\n'),
    sub && `<sub>${sub}</sub>`,
    [COMMENT_MARKER, ...current.filter(Boolean).map((s) => s.text)].join(''),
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

/** The tests section: passed, failed and skipped, failing tests first, each suite against main; unit and e2e. */
export function renderTestsSection({ suites, jobs = {}, baseline, context }) {
  const totals = Object.fromEntries(Object.entries(suites).map(([suite, results]) => [suite, totalTests(results)]));
  const all = totalTests(Object.values(totals));
  const failures = Object.values(suites)
    .flat()
    .flatMap((r) => r.failures.map((f) => ({ project: r.project, ...f })));
  const brokenJobs = Object.entries(jobs).filter(
    ([suite, result]) => result && result !== 'success' && !totals[suite]?.failed,
  );
  const jobProblem = ([suite, result]) =>
    result === 'failure'
      ? `❌ The ${suite} test job failed with no failing test (a crash, a timeout or a coverage threshold)`
      : `❌ The ${suite} tests did not run (job ${result})`;
  const problems = [
    ...failures.map((f) => {
      const file = f.file
        .split('/')
        .pop()
        .replace(/\.[cm]?[jt]sx?$/, '');
      const title = f.name.split(' › ').pop();
      return `❌ ${escapeMarkdown(f.project)} › ${escapeMarkdown(file)} › ${escapeMarkdown(title)}`;
    }),
    ...brokenJobs.map(jobProblem),
  ];
  const lines = ['### 🧪 Tests', ''];
  if (all.failed) {
    lines.push(`**❌ ${plural(all.failed, 'failing test')}**`, '');
    const listed = failures.slice(0, MAX_LISTED_FAILURES);
    for (const f of listed) {
      lines.push(`- **${escapeMarkdown(f.project)}** · ${escapeMarkdown(f.name)} · \`${f.file.replace(/`/g, '')}\``);
    }
    if (all.failed > listed.length) lines.push(`- …and ${count(all.failed - listed.length)} more`);
    lines.push('');
  }
  for (const job of brokenJobs) lines.push(`${jobProblem(job)}.`, '');
  const rows = Object.entries(totals).map(([suite, t]) => {
    const base = baseline?.[suite];
    const change = base ? t.passed + t.failed + t.skipped - (base.passed + base.failed + base.skipped) : undefined;
    return `| ${suite} | ${count(t.passed)} | ${count(t.failed)} | ${count(t.skipped)} | ${formatChange(change, 0)} |`;
  });
  lines.push('| suite | passed | failed | skipped | tests vs main |\n|---|---:|---:|---:|---:|', ...rows);
  const base = baseline && Object.values(baseline).reduce((n, b) => n + b.passed + b.failed + b.skipped, 0);
  const meta = {
    ...context,
    passed: all.passed,
    failed: all.failed,
    skipped: all.skipped,
    unit: totals.unit?.passed ?? 0,
    e2e: totals.e2e?.passed ?? 0,
    change: base === undefined ? undefined : all.passed + all.failed + all.skipped - base,
    failedCount: all.failed + brokenJobs.length,
    problems: problems.slice(0, MAX_PROBLEMS),
    problemCount: Math.max(problems.length, all.failed + brokenJobs.length),
  };
  return { block: sectionBlock('tests', meta), summary: lines.join('\n'), baseline: totals };
}

/** Coverage (%) of each metric per package of libs/*, plugins/* and adapters/*, and overall, from an nyc json-summary. */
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

/** The coverage section: lines overall and drops of over a point; every metric of every package in the summary. */
export function renderCoverageSection({ coverage, baseline, context }) {
  if (!coverage) {
    const summary = '### 📊 Coverage\n\nNot measured: coverage is merged only when all unit and e2e tests pass.';
    return { block: sectionBlock('coverage', { ...context, measured: false, problems: [], problemCount: 0 }), summary };
  }
  const change = (current, base, metric) => (base ? current[metric] - base[metric] : undefined);
  const cell = (current, base, metric) =>
    `${current[metric].toFixed(1)}% ${formatChange(change(current, base, metric))}`;
  const packages = Object.entries(coverage.packages);
  const changed = packages.filter(([name, pct]) => {
    const lines = change(pct, baseline?.packages[name], 'lines');
    return lines === undefined || Number(lines.toFixed(1)) !== 0;
  });
  const drop = (lines) => (lines !== undefined && lines < -COVERAGE_DROP_POINTS ? -lines : 0);
  const problems = packages
    .map(([name, pct]) => [name, drop(change(pct, baseline?.packages[name], 'lines'))])
    .filter(([, points]) => points)
    .map(([name, points]) => `▼ ${escapeMarkdown(name)} coverage −${points.toFixed(1)}`);
  const totalChange = change(coverage.total, baseline?.total, 'lines');
  if (!problems.length && drop(totalChange)) problems.push(`▼ coverage −${drop(totalChange).toFixed(1)} overall`);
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
  const summary = [
    '### 📊 Coverage vs main',
    table,
    changed.length ? '' : 'No package changed its line coverage.',
    details(`All ${packages.length} packages · statements, branches, functions`, full),
  ];
  const meta = {
    ...context,
    measured: true,
    lines: coverage.total.lines,
    change: totalChange,
    regressions: problems.length,
    problems: problems.slice(0, MAX_PROBLEMS),
    problemCount: problems.length,
  };
  return { block: sectionBlock('coverage', meta), summary: summary.filter(Boolean).join('\n\n'), baseline: coverage };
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

/** The perf section: regressions beyond each project's shift, leaks and threshold failures; all tests in the summary */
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
  const byRelative = (a, b) => (b.relative ?? -Infinity) - (a.relative ?? -Infinity);
  const shown = tests.filter((t) => t.notable || t.leak || t.overThreshold).sort(byRelative);
  const label = (t) => `${escapeMarkdown(t.project)} › ${escapeMarkdown(t.name)}`;
  const jobFailed = job !== undefined && job !== 'success';
  const problems = [
    ...(jobFailed ? [`❌ A perf test job ended with ${job}`] : []),
    ...tests.filter((t) => t.overThreshold).map((t) => `❌ ${label(t)} over its threshold`),
    ...tests
      .filter((t) => t.regression)
      .sort(byRelative)
      .map((t) => {
        const against = shifts.get(t.project) === undefined ? 'main' : 'project';
        return `⚠️ ${label(t)} ${formatChange(t.relative, 0, '%')} vs ${against}`;
      }),
    ...tests.filter((t) => t.leak).map((t) => `⚠️ ${label(t)} leaks ${formatBytes(t.heapDelta)}`),
  ];
  const summary = ['### ⚡ Performance vs main'];
  if (jobFailed) summary.push(`❌ A perf test job ended with \`${job}\`: see the run.`);
  if (baseline) {
    summary.push(
      `Δ is the time against main. A runner's speed varies between runs, so ⚠️ needs a test over ${REGRESSION_PERCENT}% ` +
        `slower than its project's median change ("vs project") and at least ${REGRESSION_MIN_MS} ms slower; a project ` +
        `with fewer than ${MIN_ADJUSTED_TESTS} tests on main is not adjusted. The comment's sparkline has one character ` +
        `per project, by name: its median change, ▄ for none and one level per ${SHIFT_PER_LEVEL}%.`,
    );
  }
  if (shown.length) {
    summary.push([PERF_TABLE_HEADER, ...shown.map((t) => row(t, `${t.project} › ${t.name}`))].join('\n'));
  } else if (tests.length) {
    summary.push(
      baseline
        ? `No test changed by more than ${REGRESSION_PERCENT}% beyond its project's median, and none has an issue.`
        : 'No baseline from main yet, and no test has an issue.',
    );
  } else {
    summary.push('No perf results.');
  }
  const projects = [...new Set(tests.map((t) => t.project))].sort();
  if (tests.length) {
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
    summary.push(
      details(`All ${plural(tests.length, 'perf test')} · ${plural(projects.length, 'project')}`, tables.join('\n\n')),
    );
  }
  // One character per project: its median time change against main, or its median heap growth without a baseline
  const projectMedians = (value) =>
    projects
      .map((project) => tests.filter((t) => t.project === project && value(t) !== undefined).map(value))
      .filter((values) => values.length)
      .map(median);
  const spark = baseline
    ? shiftSparkline(projectMedians((t) => t.change))
    : sparkline(
        projectMedians((t) => t.heapDelta),
        projects.length,
      );
  const overThreshold = tests.filter((t) => t.overThreshold).length;
  const meta = {
    ...context,
    tests: tests.length,
    regressions: tests.filter((t) => t.regression).length,
    leaks: tests.filter((t) => t.leak).length,
    overThreshold,
    failedCount: overThreshold + (jobFailed ? 1 : 0),
    spark,
    problems: problems.slice(0, MAX_PROBLEMS),
    problemCount: problems.length,
  };
  return {
    block: sectionBlock('perf', meta),
    summary: summary.join('\n\n'),
    baseline: Object.fromEntries(tests.map((t) => [t.key, { durationMs: t.durationMs, heapDelta: t.heapDelta }])),
  };
}
