// Creates or updates the one CI report comment on a pull request, replacing only the sections this job wrote.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { COMMENT_MARKER, LEGACY_MARKER, readSections, renderComment, SECTION_NAMES } from './dashboard.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The section blocks the CLI wrote to `dir` (tests.md, coverage.md, perf.md), by name. */
export function loadSections(dir) {
  const sections = {};
  for (const name of SECTION_NAMES) {
    const file = join(dir, `${name}.md`);
    if (existsSync(file)) Object.assign(sections, readSections(readFileSync(file, 'utf8')));
  }
  return sections;
}

/** Writes `sections` of commit `sha` into the PR's report comment, keeping other jobs' sections; 'stale' if old. */
export async function updateReportComment({
  github,
  owner,
  repo,
  issueNumber,
  sha,
  sections,
  bot = 'github-actions[bot]',
  attempts = 5,
  sleep = wait,
}) {
  // Only the workflow token's own comments are read, updated or deleted: anyone can post a comment with the markers
  const ownComments = async () =>
    (await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: issueNumber, per_page: 100 }))
      .filter((c) => c.user?.login === bot && c.user?.type === 'Bot')
      .sort((a, b) => a.id - b.id);
  const marked = (comments, marker) => comments.filter((c) => c.body?.includes(marker));
  const remove = (c) => github.rest.issues.deleteComment({ owner, repo, comment_id: c.id }).catch(() => {});
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: issueNumber });
    if (pr.head.sha !== sha) return 'stale';
    const own = await ownComments();
    const reports = marked(own, COMMENT_MARKER);
    const legacy = marked(own, LEGACY_MARKER);
    // This commit's finished sections from every report comment, so two jobs that each created one lose nothing
    const current = {};
    for (const c of reports) {
      for (const s of Object.values(readSections(c.body))) {
        if (s.meta.sha === sha && s.meta.status !== 'pending') current[s.name] ??= s;
      }
    }
    const body = renderComment(sha, { ...current, ...sections });
    // The oldest report comment, else the old perf comment, becomes the report
    const [target, ...extra] = [...reports, ...legacy];
    // Another publisher wrote since this read: start again from a fresh read instead of saving over its sections
    const latest =
      target && (await github.rest.issues.getComment({ owner, repo, comment_id: target.id }).catch(() => {}));
    if (target && latest?.data.body !== target.body) continue;
    const { data: written } = target
      ? await github.rest.issues.updateComment({ owner, repo, comment_id: target.id, body })
      : await github.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
    for (const c of extra) await remove(c);
    // Read back after a pause: this must be the oldest report and still hold these sections, else write again
    await sleep(2000 + Math.random() * 3000);
    const [oldest, ...newer] = marked(await ownComments(), COMMENT_MARKER);
    if (oldest?.id !== written.id) continue;
    // A newer duplicate's publisher sees it is not the oldest and folds its sections into this one
    for (const c of newer) await remove(c);
    const kept = readSections(oldest.body);
    if (Object.values(sections).every((s) => kept[s.name]?.meta.written === s.meta.written)) {
      return target ? 'updated' : 'created';
    }
  }
  throw new Error(`Another job kept overwriting the CI report comment; gave up after ${attempts} attempts`);
}
