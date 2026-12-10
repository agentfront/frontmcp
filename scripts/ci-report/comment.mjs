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
  attempts = 5,
  sleep = wait,
}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: issueNumber });
    if (pr.head.sha !== sha) return 'stale';
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    const reports = comments.filter((c) => c.body?.includes(COMMENT_MARKER));
    const legacy = comments.filter((c) => c.body?.includes(LEGACY_MARKER));
    // This commit's finished sections from every report comment, so two jobs that each created one lose nothing
    const current = {};
    for (const c of reports) {
      for (const s of Object.values(readSections(c.body))) {
        if (s.meta.sha === sha && s.meta.status !== 'pending') current[s.name] ??= s;
      }
    }
    const body = renderComment(sha, { ...current, ...sections });
    // The oldest report comment, else the old perf comment, becomes the report; any other one is deleted
    const [target, ...extra] = [...reports, ...legacy];
    const { data: written } = target
      ? await github.rest.issues.updateComment({ owner, repo, comment_id: target.id, body })
      : await github.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
    for (const c of extra) await github.rest.issues.deleteComment({ owner, repo, comment_id: c.id }).catch(() => {});
    // A workflow that read the comment before this write may save over it just after: check that these sections stayed
    await sleep(2000 + Math.random() * 3000);
    const check = await github.rest.issues.getComment({ owner, repo, comment_id: written.id }).catch(() => undefined);
    const after = check ? readSections(check.data.body) : {};
    if (Object.values(sections).every((s) => after[s.name]?.meta.written === s.meta.written)) {
      return target ? 'updated' : 'created';
    }
  }
  throw new Error(`Another job kept overwriting the CI report comment; gave up after ${attempts} attempts`);
}
