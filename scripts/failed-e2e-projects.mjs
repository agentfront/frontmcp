#!/usr/bin/env node
// The projects of an E2E chunk to run again, comma-separated: those whose run failed, and those that left no result.
//   node scripts/failed-e2e-projects.mjs <folder with the results> <project,project,...>
// Their failed tests also go to the job summary, which the second run does not change.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_LISTED = 20;

/** The result a run left; none when it ended before it wrote one, or while it did. */
function resultIn(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** What each project of the chunk has to be run again for. */
export function failedProjects(resultsDir, projects) {
  return projects.flatMap((project) => {
    const result = resultIn(join(resultsDir, `${project}.json`));
    if (!result) return [{ project, failures: ['It ended before its tests did'] }];
    const { succeeded, failures, failed } = result;
    if (succeeded) return [];
    const named = failures.map(({ file: path, name }) => `${path}: ${name}`);
    return [{ project, failures: named.length > 0 ? named : ['It failed without a failed test'], failed }];
  });
}

export function summaryOf(failed) {
  const lines = failed.flatMap(({ project, failures, failed: count = failures.length }) => {
    const more = count > MAX_LISTED ? [`- and ${count - MAX_LISTED} more`] : [];
    return [`**${project}**`, '', ...failures.slice(0, MAX_LISTED).map((failure) => `- \`${failure}\``), ...more, ''];
  });
  return ['### Failed in the first run', '', 'These projects run a second time.', '', ...lines].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [resultsDir, projects] = process.argv.slice(2);
  const failed = failedProjects(resultsDir, projects.split(','));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryOf(failed)}\n`);
  console.log(failed.map(({ project }) => project).join(','));
}
