import * as path from 'path';

import { readJSON } from '@frontmcp/utils';

import { resolveConfig, type CheckCliConfig } from '../../config';
import { c } from '../../core/colors';
import { loadCommandEnv } from '../../shared/env';
import { resolveEntry } from '../../shared/fs';
import {
  listToolsOf,
  loadProjectServer,
  withoutLogFiles,
  type ProjectSdk,
  type ProjectServer,
} from '../../shared/project-server';
import { SYSTEM_TOOL_NAMES } from '../build/exec/cli-runtime/schema-extractor';
import type { PackageJsonFields } from '../registry/server-json';
import {
  CHECK_IDS,
  failsAt,
  runChecks,
  type CheckFinding,
  type CheckSeverity,
  type CheckSnapshot,
  type DeclaredWidget,
} from './checks';

export interface CheckOptions {
  entry?: string;
  failOn?: CheckSeverity;
  json?: boolean;
  configPath?: string;
}

export interface CheckReport {
  ok: boolean;
  failOn: CheckSeverity;
  errors: number;
  warnings: number;
  findings: CheckFinding[];
}

/** `frontmcp check`: publishing checks on the server the entry exports; exit code 1 at `--fail-on` and above. */
export async function runCheck(options: CheckOptions): Promise<CheckReport> {
  const cwd = process.cwd();
  // With --json, stdout carries the report alone, so the server's own console output goes to stderr
  if (options.json) console.log = console.info = console.debug = console.error;
  loadCommandEnv(cwd, 'check', (message) => console.error(message));
  const resolved = await resolveConfig({ cwd, mode: 'check', configPath: options.configPath });
  const checkConfig: CheckCliConfig = resolved.config?.check ?? {};
  const projectDir = resolved.configSource === 'search' && resolved.configDir ? resolved.configDir : cwd;
  const entry = options.entry
    ? await resolveEntry(cwd, options.entry)
    : await resolveEntry(projectDir, resolved.config?.entry);
  const failOn = options.failOn ?? checkConfig.failOn ?? 'error';
  const disabled = checkConfig.disable ?? [];
  for (const id of disabled.filter((id) => !CHECK_IDS.includes(id))) {
    console.error(c('yellow', `[check] check.disable names an unknown check: ${id}`));
  }

  const server = await loadProjectServer(entry, projectDir);
  const packageJson = (await readJSON<PackageJsonFields>(path.join(projectDir, 'package.json'))) ?? {};
  const snapshot = await snapshotOf(server, packageJson, resolved.config?.registry);
  const findings = runChecks(snapshot, disabled);
  const report: CheckReport = {
    ok: !failsAt(findings, failOn),
    failOn,
    errors: findings.filter((finding) => finding.severity === 'error').length,
    warnings: findings.filter((finding) => finding.severity === 'warning').length,
    findings,
  };

  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else printReport(report, snapshot, path.relative(cwd, entry));
  if (!report.ok) process.exitCode = 1;
  return report;
}

/** Boot the server in process, as `frontmcp build` reads it, and collect what the checks read. */
export async function snapshotOf(
  server: ProjectServer,
  packageJson: PackageJsonFields,
  registryCli?: CheckSnapshot['registryCli'],
): Promise<CheckSnapshot> {
  const { sdk, serverConfig } = server;
  const restoreLogs = withoutLogFiles();
  const client = await sdk.connect(serverConfig, { mode: 'manifest' });
  try {
    const [tools, resources, resourceTemplates, prompts, manifest, widgets] = await Promise.all([
      listToolsOf(client),
      client.listResources(),
      client.listResourceTemplates(),
      client.listPrompts(),
      sdk.buildManifest?.(serverConfig),
      widgetsOf(sdk, serverConfig),
    ]);
    return {
      tools: tools.filter((tool) => !SYSTEM_TOOL_NAMES.has(tool.name)),
      resources: resources.resources ?? [],
      resourceTemplates: resourceTemplates.resourceTemplates ?? [],
      prompts: prompts.prompts ?? [],
      declaredTools: manifest?.tools ?? [],
      widgets,
      serverConfig: sdk.getDecoratorConfig?.(serverConfig) ?? (serverConfig as Record<string, unknown>),
      packageJson,
      registryCli,
    };
  } finally {
    await client.close().catch(() => undefined);
    restoreLogs();
  }
}

/** Each tool's widget template and CSP as declared, which the `ui-csp` check reads. */
async function widgetsOf(sdk: ProjectSdk, serverConfig: unknown): Promise<DeclaredWidget[]> {
  const createForManifest = sdk.FrontMcpInstance?.createForManifest;
  if (!createForManifest) return [];
  const instance = await createForManifest.call(
    sdk.FrontMcpInstance,
    sdk.getDecoratorConfig?.(serverConfig) ?? serverConfig,
  );
  try {
    const declared = new Set(instance.getScopes().flatMap((scope) => scope.tools.listAllInstances()));
    return [...declared]
      .filter((tool) => tool.metadata.ui !== undefined)
      .map(({ metadata }) => {
        const template = metadata.ui?.template;
        const source = typeof template === 'string' || typeof template === 'function' ? String(template) : undefined;
        return { tool: metadata.id ?? metadata.name, source, csp: metadata.ui?.csp };
      });
  } finally {
    await Promise.all(instance.getScopes().map((scope) => scope.dispose().catch(() => undefined)));
  }
}

function printReport(report: CheckReport, snapshot: CheckSnapshot, entry: string): void {
  console.log(
    `${c('cyan', '[check]')} ${entry}: ${snapshot.tools.length} tools, ${snapshot.resources.length + snapshot.resourceTemplates.length} resources, ${snapshot.prompts.length} prompts`,
  );
  for (const finding of report.findings) {
    const label = finding.severity === 'error' ? c('red', 'error  ') : c('yellow', 'warning');
    console.log(`${label} ${finding.check}: ${finding.target} ${finding.message}`);
    console.log(`        ${c('gray', `fix: ${finding.fix}`)}`);
  }
  const summary = `${report.errors} error(s), ${report.warnings} warning(s), failing on ${report.failOn}`;
  console.log(report.ok ? c('green', `[check] passed: ${summary}`) : c('red', `[check] failed: ${summary}`));
}
