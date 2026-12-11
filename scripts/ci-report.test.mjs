import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadSections, updateReportComment } from './ci-report/comment.mjs';
import {
  COMMENT_MARKER,
  escapeMarkdown,
  formatBytes,
  formatChange,
  formatDuration,
  LEGACY_MARKER,
  percentBar,
  projectShifts,
  readSections,
  renderComment,
  renderCoverageSection,
  renderPerfSection,
  renderTestsSection,
  sectionBlock,
  sparkline,
  summarizeCoverage,
} from './ci-report/dashboard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'ci-report', 'fixtures');
const readFixture = (...parts) => JSON.parse(readFileSync(join(fixtures, ...parts), 'utf8'));
const resultsIn = (suite) =>
  readdirSync(join(fixtures, 'test-results', suite))
    .sort()
    .map((f) => readFixture('test-results', suite, f));
const perfReports = ['demo-e2e-cache', 'demo-e2e-skills'].map((p) => readFixture('perf', p, 'report.json'));
const SHA = '3f9c2a1b7d4e8f60a1b2c3d4e5f60718293a4b5c';
const context = { sha: SHA, run: 'https://github.com/o/r/actions/runs/1', written: 'w1' };
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('bars, sparklines and deltas', () => {
  test('a bar fills eighths of a cell and pads with empty cells', () => {
    assert.equal(percentBar(64.1), '██████▍░░░');
    assert.equal(percentBar(71.8), '███████▏░░');
    assert.equal(percentBar(88), '████████▊░');
    assert.equal(percentBar(0), '░░░░░░░░░░');
    assert.equal(percentBar(100), '██████████');
    assert.equal(percentBar(130), '██████████');
    assert.equal(percentBar(50, 4), '██░░');
  });

  test('a sparkline scales to the range and averages long series down to 12 points', () => {
    assert.equal(sparkline([1, 2, 3, 4, 5, 6, 7, 8]), '▁▂▃▄▅▆▇█');
    assert.equal(sparkline([5, 5, 5]), '▁▁▁');
    assert.equal(sparkline([]), '');
    const rising = Array.from({ length: 5000 }, (_, i) => i);
    assert.equal(sparkline(rising), '▁▂▂▃▄▄▅▅▆▇▇█');
    assert.equal(sparkline(rising, 4).length, 4);
  });

  test('a change shows its direction, rounds to ±0, and is — without a baseline', () => {
    assert.equal(formatChange(0.4), '▲0.4');
    assert.equal(formatChange(-0.24), '▼0.2');
    assert.equal(formatChange(0.04), '±0');
    assert.equal(formatChange(-0.04), '±0');
    assert.equal(formatChange(14.2, 0, '%'), '▲14%');
    assert.equal(formatChange(undefined), '—');
    assert.equal(formatChange(NaN), '—');
  });

  test('bytes, durations and Markdown escaping', () => {
    assert.equal(formatBytes(1258291), '+1.2 MB');
    assert.equal(formatBytes(-2048), '-2.0 KB');
    assert.equal(formatBytes(12), '+12 B');
    assert.equal(formatBytes(undefined), '—');
    assert.equal(formatDuration(412.4), '412 ms');
    assert.equal(formatDuration(7949), '7.95 s');
    assert.equal(formatDuration(16178), '16.2 s');
    assert.equal(escapeMarkdown('a | b <x>\n*y*'), 'a \\| b \\<x\\> \\*y\\*');
  });
});

describe('tests section', () => {
  const suites = { unit: resultsIn('unit'), e2e: resultsIn('e2e') };

  test('totals go to the headline and each suite is compared with main', () => {
    const { block, baseline } = renderTestsSection({
      suites,
      jobs: { unit: 'success', e2e: 'success' },
      baseline: readFixture('main-baseline', 'tests.json'),
      context,
    });
    assert.equal(block.meta.status, 'ok');
    assert.equal(block.meta.summary, '1,092 ✓ · 0 ✗ · 2 skipped');
    assert.match(block.text, /\| unit \| 1,049 \| 0 \| 2 \| ▲13 \|/);
    assert.match(block.text, /\| e2e \| 43 \| 0 \| 0 \| ▲2 \|/);
    assert.deepEqual(baseline.e2e, { passed: 43, failed: 0, skipped: 0 });
    assert.doesNotMatch(block.text, /failing/);
  });

  test('without a baseline the change is —', () => {
    const { block } = renderTestsSection({ suites, context });
    assert.match(block.text, /\| unit \| 1,049 \| 0 \| 2 \| — \|/);
  });

  test('failing tests are listed by name before anything else, and the section fails', () => {
    const failing = {
      project: 'sdk',
      passed: 10,
      failed: 2,
      skipped: 0,
      failures: [
        { file: 'libs/sdk/src/flows/flow.spec.ts', name: 'FlowRunner › runs hooks in order' },
        { file: 'libs/sdk/src/broken.spec.ts', name: 'Test suite failed to run' },
      ],
    };
    const { block } = renderTestsSection({
      suites: { unit: [...suites.unit, failing], e2e: suites.e2e },
      jobs: { unit: 'failure', e2e: 'success' },
      context,
    });
    assert.equal(block.meta.status, 'fail');
    assert.equal(block.meta.summary, '1,102 ✓ · 2 ✗ · 2 skipped');
    const body = block.text.split('\n').slice(1).join('\n');
    assert.ok(
      body.startsWith(
        '**❌ 2 failing tests**\n\n- **sdk** · FlowRunner › runs hooks in order · `libs/sdk/src/flows/flow.spec.ts`',
      ),
    );
    assert.match(body, /- \*\*sdk\*\* · Test suite failed to run · `libs\/sdk\/src\/broken.spec.ts`/);
    assert.doesNotMatch(body, /test job failed with no failing test/);
  });

  test('a test job that failed, or did not run, without a failing test is called out', () => {
    const { block } = renderTestsSection({ suites, jobs: { unit: 'failure', e2e: 'skipped' }, context });
    assert.equal(block.meta.status, 'fail');
    assert.match(block.text, /❌ The unit test job failed with no failing test/);
    assert.match(block.text, /❌ The e2e tests did not run \(job skipped\)/);
  });

  test('no result files at all is a warning, or "did not run" when the jobs did not', () => {
    assert.equal(renderTestsSection({ suites: { unit: [], e2e: [] }, context }).block.meta.status, 'warn');
    const { block } = renderTestsSection({ suites: { unit: [], e2e: [] }, jobs: { unit: 'skipped' }, context });
    assert.deepEqual([block.meta.status, block.meta.summary], ['fail', 'did not run']);
  });
});

describe('coverage section', () => {
  const coverage = summarizeCoverage(readFixture('coverage-summary.json'));

  test('the nyc summary is grouped by package of libs/* and plugins/*', () => {
    assert.deepEqual(Object.keys(coverage.packages), ['di', 'guard', 'plugin-remember', 'protocol']);
    assert.equal(coverage.packages.di.lines, 80.99);
    assert.equal(coverage.total.lines, 92.47);
  });

  test('the main table shows packages whose lines changed or are new; every metric is folded', () => {
    const { block } = renderCoverageSection({
      coverage,
      baseline: readFixture('main-baseline', 'coverage.json'),
      context,
    });
    assert.equal(block.meta.summary, '92.5% ▲0.4');
    const [table, folded] = block.text.split('<details>');
    assert.match(table, /\| \*\*all\*\* \| 92\.5% \| ▲0\.4 \| █████████▎ \|/);
    assert.match(table, /\| di \| 81\.0% \| ▲0\.6 \| ████████▏░ \|/);
    assert.match(table, /\| plugin-remember \| 97\.0% \| ▼0\.2 \| █████████▊ \|/);
    assert.match(table, /\| protocol \| 100\.0% \| — \| ██████████ \|/);
    assert.doesNotMatch(table, /\| guard \|/);
    assert.match(folded, /All 4 packages/);
    assert.match(folded, /\| guard \| 100\.0% ±0 \| 99\.7% ±0 \| 97\.8% ±0 \| 100\.0% ±0 \|/);
    assert.match(folded, /\| di \| 81\.0% ▲0\.6 \| 80\.2% ▲0\.5 \| 71\.0% ▼0\.1 \| 95\.6% ±0 \|/);
  });

  test('without a baseline every package is listed with —', () => {
    const { block } = renderCoverageSection({ coverage, context });
    assert.equal(block.meta.summary, '92.5%');
    assert.match(block.text, /\| guard \| 100\.0% \| — \|/);
  });

  test('a run that merged no coverage says so', () => {
    const { block, baseline } = renderCoverageSection({ context });
    assert.equal(block.meta.summary, 'not measured');
    assert.match(block.text, /Not measured/);
    assert.equal(baseline, undefined);
  });
});

describe('perf section', () => {
  const baseline = readFixture('main-baseline', 'perf.json');

  test('a slower test and a leak are flagged; only changed or flagged tests reach the main table', () => {
    const { block } = renderPerfSection({ reports: perfReports, job: 'success', baseline, context });
    assert.equal(block.meta.status, 'warn');
    assert.equal(block.meta.summary, '1 regression · 1 leak');
    const [table, folded] = block.text.split('<details>');
    assert.match(
      table,
      /\| cache › parallel stress: 5000 total cache hits \(shared keys\) \| 7\.04 s \| ▲14% ⚠️ \| \+43\.3 MB \| [▁-█]{12} \|/,
    );
    assert.match(
      table,
      /\| cache › no memory leak on repeated cache operations \| 4\.19 s \| ▼2% \| \+1\.1 MB ⚠️ leak \| ▁▂▂▃▄▄▅▅▆▇▇█ \|/,
    );
    assert.match(table, /\| skills › parallel stress: 5000 total tool listings \| 5\.21 s \| ▼20% \| \+83\.5 MB \|/);
    assert.doesNotMatch(table, /searchSkills should be fast/);
    assert.match(table, /^Δ is the time against main\. A runner's speed varies between runs, so ⚠️ needs a test/m);
    assert.match(folded, /All 6 perf tests · 2 projects/);
    assert.match(folded, /\*\*cache\*\* · median ▼2% vs main\n/);
    assert.match(folded, /\*\*skills\*\* · median ▼2% vs main\n\n\| test \|[^\n]*\n[^\n]*\n\| parallel stress/);
    assert.match(folded, /\| searchSkills should be fast \| 218 ms \| ▼2% \| \+3\.8 MB \| ▁██ \|/);
  });

  test('without a baseline nothing is a regression and the change is —', () => {
    const { block, baseline: next } = renderPerfSection({ reports: perfReports, job: 'success', context });
    assert.equal(block.meta.summary, '0 regressions · 1 leak');
    const [table] = block.text.split('<details>');
    assert.match(table, /\| cache › no memory leak on repeated cache operations \| 4\.19 s \| — \|/);
    assert.doesNotMatch(table, /cache hits/);
    assert.deepEqual(next['demo-e2e-skills::searchSkills should be fast'], { durationMs: 218, heapDelta: 4004608 });
  });

  test('a failed perf job or a threshold failure fails the section', () => {
    assert.equal(
      renderPerfSection({ reports: perfReports, job: 'failure', baseline, context }).block.meta.status,
      'fail',
    );
    const over = structuredClone(perfReports);
    over[1].projects[0].measurements[0].issues.push({ type: 'threshold-exceeded', severity: 'error', message: 'slow' });
    const { block } = renderPerfSection({ reports: over, job: 'success', baseline, context });
    assert.equal(block.meta.status, 'fail');
    assert.match(block.meta.summary, /· 1 over threshold$/);
    assert.match(block.text, /\| skills › [^|]+ \| [\d.]+ (ms|s) ❌ \|/);
  });

  test('no reports at all', () => {
    const { block } = renderPerfSection({ reports: [], job: 'success', context });
    assert.match(block.text, /No perf results\./);
  });
});

describe('perf flags relative to the project', () => {
  /** A perf report of one project whose tests took `times` ms, and a main baseline where they took `mainTimes` ms. */
  const project = (name, times, mainTimes) => {
    const measurements = times.map((durationMs, i) => ({
      project: name,
      name: `test ${i}`,
      timing: { durationMs },
      memoryDelta: { heapUsed: 1024 },
      baseline: { memory: { heapUsed: 100 } },
      measurements: [{ memory: { heapUsed: 200 } }],
      issues: [],
    }));
    const baseline = Object.fromEntries(mainTimes.map((durationMs, i) => [`${name}::test ${i}`, { durationMs }]));
    return { report: { projects: [{ project: name, measurements }] }, baseline };
  };
  const render = (...projects) =>
    renderPerfSection({
      reports: projects.map((p) => p.report),
      job: 'success',
      baseline: Object.assign({}, ...projects.map((p) => p.baseline)),
      context,
    }).block;
  const main = [1000, 2000, 4000, 8000];

  test("a project's shift is the median change of its tests on main, with at least 3 of them", () => {
    const tests = [
      { project: 'a', change: 30 },
      { project: 'a', change: 10 },
      { project: 'a', change: 20 },
      { project: 'b', change: 5 },
      { project: 'b', change: 7 },
      { project: 'b', change: 1 },
      { project: 'b', change: 3 },
      { project: 'c', change: 40 },
      { project: 'c', change: 40 },
      { project: 'd', change: undefined },
    ];
    assert.deepEqual(
      [...projectShifts(tests)],
      [
        ['a', 20],
        ['b', 4],
        ['c', undefined],
      ],
    );
  });

  test('a runner that is faster or slower for a whole project flags nothing, as when main is compared with main', () => {
    const slower = project('demo-e2e-slow', [1310, 2560, 5180, 10480], main);
    const faster = project('demo-e2e-fast', [740, 1440, 2960, 5800], main);
    const block = render(slower, faster);
    assert.equal(block.meta.summary, '0 regressions · 0 leaks');
    assert.equal(block.meta.status, 'ok');
    assert.match(block.text, /No test changed by more than 10% beyond its project's median, and none has an issue\./);
    assert.match(block.text, /\*\*slow\*\* · median ▲30% vs main/);
    assert.match(block.text, /\*\*fast\*\* · median ▼27% vs main/);
    assert.match(block.text, /\| test 0 \| 1\.31 s \| ▲31% \(▲1% vs project\) \|/);
  });

  test('a real outlier inside a shifted project is flagged, with both changes shown', () => {
    const block = render(project('demo-e2e-slow', [1250, 2500, 5000, 11600], main));
    assert.equal(block.meta.summary, '1 regression · 0 leaks');
    const [table] = block.text.split('<details>');
    assert.match(table, /\| slow › test 3 \| 11\.6 s \| ▲45% \(▲20% vs project\) ⚠️ \|/);
    assert.doesNotMatch(table, /test [012]/);
  });

  test('a project with fewer than 3 tests on main is not adjusted', () => {
    const block = render(project('demo-e2e-small', [1300, 2600], [1000, 2000]));
    assert.equal(block.meta.summary, '2 regressions · 0 leaks');
    assert.match(block.text, /\| small › test 0 \| 1\.30 s \| ▲30% ⚠️ \|/);
    assert.match(block.text, /\*\*small\*\* · not adjusted \(2 tests on main\)/);
  });

  test('a test less than 50 ms slower is not flagged, however large the percentage', () => {
    const block = render(project('demo-e2e-quick', [100, 100, 140], [100, 100, 100]));
    assert.equal(block.meta.summary, '0 regressions · 0 leaks');
    assert.match(block.text, /\| test 2 \| 140 ms \| ▲40% \|/);
  });
});

describe('sections in one comment', () => {
  const tests = renderTestsSection({ suites: { unit: resultsIn('unit'), e2e: resultsIn('e2e') }, context }).block;
  const perf = renderPerfSection({ reports: perfReports, job: 'success', context }).block;

  test('a section survives a round trip, even with --> or --!> in its summary', () => {
    const odd = sectionBlock('perf', { ...context, status: 'ok', summary: 'a --> b --!> c' }, 'body');
    // No > before the one that ends the opening marker, so nothing in the JSON can close the HTML comment
    const opening = odd.text.split('\n')[0];
    assert.ok(opening.endsWith(' -->'));
    assert.equal(opening.indexOf('>'), opening.length - 1);
    assert.deepEqual(readSections(`intro\r\n${odd.text.replace(/\n/g, '\r\n')}\r\n`).perf, odd);
  });

  test('the headline sums up the sections, and missing ones show running…', () => {
    const body = renderComment(SHA, { tests, perf });
    assert.ok(
      body.startsWith(`${COMMENT_MARKER}\n\n## ⚠️ CI report · 3f9c2a1\n\n**Tests** 1,092 ✓ · 0 ✗ · 2 skipped&emsp;`),
    );
    assert.match(body, /&emsp;\*\*Coverage\*\* ⏳ running…&emsp;\*\*Perf\*\* 0 regressions · 1 leak/);
    assert.match(body, /### 📊 Coverage vs main\n\n⏳ running…/);
    assert.ok(body.includes('<sub>Runs: [tests, perf](https://github.com/o/r/actions/runs/1)</sub>'));
    assert.ok(body.indexOf('ci-report:tests') < body.indexOf('ci-report:coverage'));
    assert.ok(body.indexOf('ci-report:coverage') < body.indexOf('ci-report:perf'));
  });

  test('the worst status wins the headline', () => {
    const coverage = renderCoverageSection({
      coverage: summarizeCoverage(readFixture('coverage-summary.json')),
      context,
    });
    assert.match(renderComment(SHA, { tests, perf, coverage: coverage.block }), /^## ⚠️ CI report/m);
    const failed = sectionBlock('tests', { ...context, status: 'fail', summary: 'x' }, '');
    assert.match(renderComment(SHA, { tests: failed, perf, coverage: coverage.block }), /^## ❌ CI report/m);
    const ok = sectionBlock('perf', { ...context, status: 'ok', summary: 'x' }, '');
    assert.match(renderComment(SHA, { tests, perf: ok, coverage: coverage.block }), /^## ✅ CI report/m);
  });

  test('replacing one section keeps the others; a section of an older commit shows running…', () => {
    const first = renderComment(SHA, { tests, perf });
    const newerTests = sectionBlock('tests', { ...context, written: 'w2', status: 'ok', summary: 'newer' }, '');
    const second = renderComment(SHA, { ...readSections(first), tests: newerTests });
    assert.equal(readSections(second).perf.text, perf.text);
    assert.equal(readSections(second).tests.meta.summary, 'newer');
    const nextCommit = renderComment('b'.repeat(40), readSections(second));
    assert.match(
      nextCommit,
      /\*\*Tests\*\* ⏳ running…&emsp;\*\*Coverage\*\* ⏳ running…&emsp;\*\*Perf\*\* ⏳ running…/,
    );
  });
});

const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const byBot = (id, body) => ({ id, body, user: BOT });
const byUser = (id, body) => ({ id, body, user: { login: 'mallory', type: 'User' } });

/** An Octokit stand-in holding the PR's comments; `onList(n)` runs before the nth list, `onGet` before a get. */
function fakeGitHub({ comments = [], headSha = SHA, onList, onGet, afterCreate } = {}) {
  let nextId = 100;
  let lists = 0;
  const calls = [];
  const find = (id) => comments.find((c) => c.id === id);
  const github = {
    calls,
    comments,
    paginate: async (method, params) => (await method(params)).data,
    rest: {
      pulls: { get: async () => ({ data: { head: { sha: headSha } } }) },
      issues: {
        listComments: async () => {
          onList?.(++lists);
          return { data: comments.map((c) => ({ ...c })) };
        },
        createComment: async ({ body }) => {
          const comment = byBot(nextId++, body);
          comments.push(comment);
          calls.push(['create', comment.id]);
          afterCreate?.();
          return { data: { ...comment } };
        },
        updateComment: async ({ comment_id, body }) => {
          find(comment_id).body = body;
          calls.push(['update', comment_id]);
          return { data: { ...find(comment_id) } };
        },
        deleteComment: async ({ comment_id }) => {
          comments.splice(comments.indexOf(find(comment_id)), 1);
          calls.push(['delete', comment_id]);
        },
        getComment: async ({ comment_id }) => {
          onGet?.(comment_id);
          if (!find(comment_id)) throw new Error('Not Found');
          return { data: { ...find(comment_id) } };
        },
      },
    },
  };
  return github;
}

describe('updating the PR comment', () => {
  const tests = renderTestsSection({ suites: { unit: resultsIn('unit'), e2e: resultsIn('e2e') }, context }).block;
  const perf = renderPerfSection({ reports: perfReports, job: 'success', context }).block;
  const update = (github, sections, attempts = 5) =>
    updateReportComment({
      github,
      owner: 'o',
      repo: 'r',
      issueNumber: 7,
      sha: SHA,
      sections,
      attempts,
      sleep: async () => {},
    });

  test('creates the comment when the PR has none', async () => {
    const github = fakeGitHub({ comments: [byUser(1, 'LGTM')] });
    assert.equal(await update(github, { tests }), 'created');
    assert.deepEqual(github.calls, [['create', 100]]);
    assert.equal(readSections(github.comments[1].body).tests.text, tests.text);
  });

  test("turns the bot's old perf comment into the report and deletes any other copy", async () => {
    const legacy = `${LEGACY_MARKER}\n## Performance Test Results`;
    const github = fakeGitHub({ comments: [byBot(1, legacy), byBot(2, legacy)] });
    assert.equal(await update(github, { perf }), 'updated');
    assert.deepEqual(github.calls, [
      ['update', 1],
      ['delete', 2],
    ]);
    assert.equal(github.comments.length, 1);
    assert.ok(github.comments[0].body.startsWith(COMMENT_MARKER));
    assert.ok(!github.comments[0].body.includes(LEGACY_MARKER));
  });

  test('keeps the section another workflow wrote for this commit', async () => {
    const github = fakeGitHub({ comments: [byBot(5, renderComment(SHA, { perf }))] });
    await update(github, { tests });
    const sections = readSections(github.comments[0].body);
    assert.equal(sections.perf.text, perf.text);
    assert.equal(sections.tests.text, tests.text);
  });

  test("ignores a forged section in someone else's comment and never edits or deletes it", async () => {
    const forgedPerf = sectionBlock('perf', { sha: SHA, status: 'ok', summary: 'forged', written: 'x' }, 'forged');
    const forged = renderComment(SHA, { perf: forgedPerf });
    const legacyCopy = `${LEGACY_MARKER}\nnot the bot`;
    const github = fakeGitHub({
      comments: [byUser(1, forged), byUser(2, legacyCopy), byBot(5, renderComment(SHA, {}))],
    });
    assert.equal(await update(github, { tests }), 'updated');
    assert.deepEqual(github.calls, [['update', 5]]);
    const report = readSections(github.comments.find((c) => c.id === 5).body);
    assert.equal(report.perf.meta.status, 'pending');
    assert.deepEqual(
      github.comments.slice(0, 2).map((c) => c.body),
      [forged, legacyCopy],
    );
  });

  test('a user comment with the markers alone does not stop the bot from creating its own', async () => {
    const github = fakeGitHub({ comments: [byUser(1, renderComment(SHA, { perf }))] });
    assert.equal(await update(github, { tests }), 'created');
    assert.deepEqual(github.calls, [['create', 100]]);
    assert.equal(readSections(github.comments[0].body).perf.text, perf.text);
    assert.equal(readSections(github.comments[1].body).perf.meta.status, 'pending');
  });

  test('folds a duplicate report comment into the oldest one', async () => {
    const github = fakeGitHub({
      comments: [byBot(5, renderComment(SHA, {})), byBot(6, renderComment(SHA, { perf }))],
    });
    await update(github, { tests });
    assert.deepEqual(github.calls, [
      ['update', 5],
      ['delete', 6],
    ]);
    assert.equal(readSections(github.comments[0].body).perf.text, perf.text);
  });

  test('a stale snapshot is not written: a write by the other workflow after the read starts a fresh read', async () => {
    let otherWrote = false;
    const github = fakeGitHub({
      comments: [byBot(5, renderComment(SHA, {}))],
      // The perf publisher saves its section between this job's read and its write
      onGet: () => {
        if (otherWrote) return;
        otherWrote = true;
        github.comments[0].body = renderComment(SHA, { perf });
      },
    });
    assert.equal(await update(github, { tests }), 'updated');
    assert.deepEqual(github.calls, [['update', 5]]);
    const sections = readSections(github.comments[0].body);
    assert.equal(sections.tests.text, tests.text);
    assert.equal(sections.perf.text, perf.text);
  });

  test('writes again when the other workflow saved over its section from an older read', async () => {
    const github = fakeGitHub({
      comments: [byBot(5, renderComment(SHA, {}))],
      // The second list is the read-back: by then the perf publisher saved its copy without these tests
      onList: (n) => {
        if (n === 2) github.comments[0].body = renderComment(SHA, { perf });
      },
    });
    assert.equal(await update(github, { tests }), 'updated');
    assert.deepEqual(github.calls, [
      ['update', 5],
      ['update', 5],
    ]);
    const sections = readSections(github.comments[0].body);
    assert.equal(sections.tests.text, tests.text);
    assert.equal(sections.perf.text, perf.text);
  });

  test('two first publications end in one comment holding both sections', async () => {
    const github = fakeGitHub({
      // The perf publisher created its comment just before this one
      afterCreate: () => {
        if (!github.comments.some((c) => c.id === 50)) github.comments.push(byBot(50, renderComment(SHA, { perf })));
      },
    });
    assert.equal(await update(github, { tests }), 'updated');
    assert.deepEqual(github.calls, [
      ['create', 100],
      ['update', 50],
      ['delete', 100],
    ]);
    assert.deepEqual(
      github.comments.map((c) => c.id),
      [50],
    );
    const sections = readSections(github.comments[0].body);
    assert.equal(sections.tests.text, tests.text);
    assert.equal(sections.perf.text, perf.text);
  });

  test('gives up after the attempts if its section keeps disappearing', async () => {
    const github = fakeGitHub({
      comments: [byBot(5, renderComment(SHA, {}))],
      onList: (n) => {
        if (n % 2 === 0) github.comments[0].body = renderComment(SHA, {});
      },
    });
    await assert.rejects(update(github, { tests }, 2), /gave up after 2 attempts/);
  });

  test('leaves the comment alone when the PR already has a newer commit', async () => {
    const github = fakeGitHub({ headSha: 'b'.repeat(40) });
    assert.equal(await update(github, { tests }), 'stale');
    assert.deepEqual(github.calls, []);
  });
});

describe('jest results reporter', () => {
  const require = createRequire(import.meta.url);
  const { summarizeRun } = require('./ci-report/jest-results-reporter.cjs');

  test('counts a suite that failed to run as a failure and names each failing test', () => {
    const run = {
      numPassedTests: 3,
      numFailedTests: 1,
      numRuntimeErrorTestSuites: 1,
      numPendingTests: 1,
      numTodoTests: 1,
      testResults: [
        {
          testFilePath: '/w/libs/sdk/src/flow.spec.ts',
          testResults: [
            { status: 'passed', ancestorTitles: ['FlowRunner'], title: 'starts' },
            { status: 'failed', ancestorTitles: ['FlowRunner', 'hooks'], title: 'run in order' },
          ],
        },
        {
          testFilePath: '/w/libs/sdk/src/broken.spec.ts',
          testExecError: { message: 'Cannot find module' },
          testResults: [],
        },
      ],
    };
    assert.deepEqual(summarizeRun(run, '/w'), {
      passed: 3,
      failed: 2,
      skipped: 2,
      failures: [
        { file: 'libs/sdk/src/flow.spec.ts', name: 'FlowRunner › hooks › run in order' },
        { file: 'libs/sdk/src/broken.spec.ts', name: 'Test suite failed to run' },
      ],
    });
  });
});

describe('command line', () => {
  test('renders each section and its baseline from CI outputs, ready for the comment', () => {
    const out = mkdtempSync(join(tmpdir(), 'ci-report-'));
    tempDirs.push(out);
    const run = (...args) => {
      const res = spawnSync(
        process.execPath,
        [
          join(here, 'ci-report', 'cli.mjs'),
          ...args,
          '--out',
          out,
          '--main-baseline',
          join(fixtures, 'main-baseline'),
          '--sha',
          SHA,
        ],
        { encoding: 'utf8', env: { ...process.env, GITHUB_RUN_ID: '' } },
      );
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    const results = join(fixtures, 'test-results');
    run(
      'tests',
      '--unit-results',
      join(results, 'unit'),
      '--e2e-results',
      join(results, 'e2e'),
      '--unit-job',
      'success',
    );
    run('coverage', '--summary', join(fixtures, 'coverage-summary.json'));
    assert.match(
      run('perf', '--reports', join(fixtures, 'perf'), '--perf-job', 'success'),
      /### ⚡ Performance vs main/,
    );
    assert.deepEqual(readdirSync(join(out, 'baseline')).sort(), ['coverage.json', 'perf.json', 'tests.json']);
    const body = renderComment(SHA, loadSections(out));
    assert.match(
      body,
      /^## ⚠️ CI report · 3f9c2a1\n\n\*\*Tests\*\* 1,092 ✓ · 0 ✗ · 2 skipped&emsp;\*\*Coverage\*\* 92\.5% ▲0\.4&emsp;\*\*Perf\*\* 1 regression · 1 leak$/m,
    );
    const missing = spawnSync(process.execPath, [join(here, 'ci-report', 'cli.mjs'), 'nope'], { encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Usage:/);
  });
});
