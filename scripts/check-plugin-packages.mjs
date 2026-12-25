#!/usr/bin/env node
// The plugin and adapter packages against docs/contributing/plugins-and-adapters.md: README sections, checked example.
// node scripts/check-plugin-packages.mjs: lists each problem, exit 1 if any. Its test runs it in CI.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { typecheckTarget } = require('./nx-typecheck-plugin.js');

/** Where the packages are. A folder that does not exist has none. */
export const PACKAGE_FOLDERS = ['plugins', 'adapters'];

/** The sections of a README, in their order. Others can come between them. */
export const SECTIONS = ['Install', 'Usage', 'Options', 'Several callers', 'Security', 'Limits', 'License'];

/**
 * The sections that READMEs from before the guide do not have, with where the facts are today. Write the section, then
 * remove its line here and lower MAX_GAPS. Never add a line: a new package has every section.
 */
export const GAPS = {
  'plugins/plugin-approval': {
    'Several callers': 'in "Usage" (approvals belong to the caller) and "Scopes"',
    Security: 'in "Webhook mode", "Recheck mode" and "Startup checks"',
    Limits: 'not in one place: `maxTtlMs`, `maxDelegationDepth` and `recheck.maxAttempts`',
  },
  'plugins/plugin-cache': {
    'Several callers': 'in "Who gets which entry"',
    Security: 'in "Who gets which entry"; what a store holds readable is not said in one place',
    Limits: 'in "Options": `maxEntries` and `maxBytes`',
  },
  'plugins/plugin-codecall': {
    'Several callers': 'in "Run records" and "Budgets"',
    Security: 'in "Runtime and process boundary"',
  },
  'plugins/plugin-dashboard': {
    'Several callers': 'not written',
    Security: 'in "Options": `auth.enabled` and `auth.token`',
    Limits: 'not written',
  },
  'plugins/plugin-feature-flags': {
    'Several callers': 'in "Options": `userIdResolver` and `cacheStrategy`',
    Security: 'in "When the flag service fails"',
    Limits: 'not written',
  },
  'plugins/plugin-remember': {
    'Several callers': 'in "Scopes"',
    Security: 'in "Privacy" and "Encryption"',
    Limits: 'in "Options": `quota`',
  },
  'plugins/plugin-result-handles': {
    'Several callers': 'in "Who can read a handle"',
    Security: 'in "Who can read a handle"',
    Limits: 'in "Options", below the table',
  },
  'plugins/plugin-skilled-openapi': {
    'Several callers': 'in "Credentials" and "Security"',
    Limits: 'in "Options": `defaultTimeoutMs`, `defaultMaxResponseBytes` and `maxConcurrencyPerHost`',
  },
  'plugins/plugin-webmcp': {
    'Several callers': 'in "Options": `authContext`',
    Security: 'in "Choosing which tools agents see"',
    Limits: 'in "Browser support"',
  },
};

/** The number of lines in GAPS. It only goes down. */
export const MAX_GAPS = 25;

/** The packages under `root`, as `plugins/plugin-cache`. */
export function packagesOf(root) {
  return PACKAGE_FOLDERS.filter((folder) => existsSync(path.join(root, folder))).flatMap((folder) =>
    readdirSync(path.join(root, folder))
      .filter((name) => existsSync(path.join(root, folder, name, 'package.json')))
      .sort()
      .map((name) => `${folder}/${name}`),
  );
}

/** The `##` sections of a README with their text. A line in a code block or in an HTML comment is no heading. */
export function sectionsOf(markdown) {
  const sections = [];
  let fence;
  let comment = false;
  for (const line of markdown.split(/\r?\n/)) {
    // A comment begins at the start of a line, and ends with the line that closes it
    if (!fence && (comment || line.trimStart().startsWith('<!--'))) {
      comment = !line.includes('-->');
      continue;
    }
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    // A fence with a language opens a block, it closes none
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = undefined;
    const title = !fence && line.startsWith('## ') ? line.slice(3).trim() : undefined;
    if (title) sections.push({ title, text: '' });
    else if (sections.length > 0) sections.at(-1).text += `${line}\n`;
  }
  return sections;
}

/** What a README lacks: `missing` holds the required sections it does not have, `problems` the rest. */
export function checkReadme(markdown, packageName) {
  const problems = [];
  if (markdown.split(/\r?\n/, 1)[0] !== `# ${packageName}`) problems.push(`does not start with "# ${packageName}"`);
  // What the generator leaves for the author to write
  if (/\bTODO\b/.test(markdown)) problems.push('still has a TODO');

  const sections = sectionsOf(markdown);
  const required = sections.filter(({ title }) => SECTIONS.includes(title));
  for (const { title, text } of required) {
    // Without the lines that only draw a rule
    if (/^[\s*_-]*$/.test(text)) problems.push(`has nothing under "## ${title}"`);
  }
  const order = required.map(({ title }) => title);
  const expected = SECTIONS.filter((title) => order.includes(title));
  if (order.join() !== expected.join()) {
    problems.push(`has its sections as ${order.join(', ')}, not as ${expected.join(', ')}`);
  }
  return { missing: SECTIONS.filter((title) => !order.includes(title)), problems };
}

/** The files `tsc --build <config>` checks: those of the config and of every config it references. */
function builtFiles(config, seen = new Set()) {
  if (seen.has(config) || !existsSync(config)) return [];
  seen.add(config);
  const { config: raw } = ts.readConfigFile(config, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(raw ?? {}, ts.sys, path.dirname(config), undefined, config);
  return [
    ...parsed.fileNames.map((file) => path.resolve(file)),
    ...(parsed.projectReferences ?? []).flatMap((reference) =>
      builtFiles(path.resolve(ts.resolveProjectReferencePath(reference)), seen),
    ),
  ];
}

/**
 * The files in a package's `examples` that its `typecheck` target does not check, any JavaScript included. A package
 * without an example passes for now: require `examples/basic` here once every package has one.
 */
export function uncheckedExamples(root, dir) {
  const examples = path.join(root, dir, 'examples');
  if (!existsSync(examples)) return [];
  const files = readdirSync(examples, { recursive: true })
    .map(String)
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.split(path.sep).includes('node_modules'));
  const target = typecheckTarget(`${dir}/tsconfig.json`, root);
  const checked = new Set(target ? builtFiles(path.join(root, dir, 'tsconfig.json')) : []);
  return files
    .filter((file) => !/\.[cm]?tsx?$/.test(file) || !checked.has(path.resolve(examples, file)))
    .map((file) => `examples/${file.split(path.sep).join('/')}`)
    .sort();
}

/** Every problem of the packages under `root`, a gap that is no longer one included. */
export function checkPackages(root, gaps = GAPS) {
  const problems = [];
  const packages = packagesOf(root);
  for (const dir of packages) {
    const readme = path.join(root, dir, 'README.md');
    const known = Object.keys(gaps[dir] ?? {});
    if (!existsSync(readme)) {
      problems.push(`${dir}: has no README.md`);
    } else {
      const { name } = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
      const result = checkReadme(readFileSync(readme, 'utf8'), name);
      problems.push(...result.problems.map((problem) => `${dir}/README.md: ${problem}`));
      for (const section of result.missing) {
        if (!known.includes(section)) problems.push(`${dir}/README.md: has no "## ${section}"`);
      }
      for (const section of known) {
        if (!result.missing.includes(section)) {
          problems.push(`${dir}: "${section}" is no gap any more, remove it from GAPS and lower MAX_GAPS`);
        }
      }
    }
    for (const file of uncheckedExamples(root, dir)) {
      problems.push(
        `${dir}/${file}: is not type checked, write it in TypeScript with the tsconfig files of plugins/plugin-cache`,
      );
    }
  }
  for (const dir of Object.keys(gaps)) {
    if (!packages.includes(dir)) problems.push(`${dir}: is in GAPS, but there is no such package`);
  }
  return problems;
}

export function countGaps(gaps = GAPS) {
  return Object.values(gaps).reduce((count, sections) => count + Object.keys(sections).length, 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const problems = checkPackages(root);
  if (problems.length === 0) {
    console.log(`${packagesOf(root).length} plugin and adapter packages checked, ${countGaps()} known gaps:`);
    for (const [dir, sections] of Object.entries(GAPS)) {
      for (const [section, reason] of Object.entries(sections)) console.log(`  ${dir}: ${section}: ${reason}`);
    }
  } else {
    console.error(`${problems.join('\n')}\nSee docs/contributing/plugins-and-adapters.md`);
    process.exitCode = 1;
  }
}
