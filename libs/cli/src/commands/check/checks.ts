import type { RegistryCliConfig } from '../../config';
import type { ListedEntry, ListedTool } from '../../shared/project-server';
import { RegistryError } from '../registry/errors';
import { buildServerJson, type PackageJsonFields } from '../registry/server-json';
import { npmMcpNameIssues, validateServerJson } from '../registry/validate';

export type CheckSeverity = 'error' | 'warning';

/** What the checks read: the server as a client lists it, plus its config. */
export interface CheckSnapshot {
  tools: ListedTool[];
  resources: ListedEntry[];
  resourceTemplates: ListedEntry[];
  prompts: ListedEntry[];
  /** Each tool as declared, before tools/list renames or strips anything. */
  declaredTools: DeclaredTool[];
  /** Each tool with a UI, by the name it declares. */
  widgets: DeclaredWidget[];
  /** Each tool whose declared output schema tools/list leaves out, with the SDK's reason. */
  unlistedOutputSchemas: Array<{ tool: string; reason: string }>;
  /** The parsed `@FrontMcp()` config. */
  serverConfig: Record<string, unknown>;
  packageJson: PackageJsonFields;
  /** `registry` in frontmcp.config, when set. */
  registryCli?: RegistryCliConfig;
}

export interface DeclaredTool {
  name: string;
  app?: string;
  owner: string;
  outputSchema?: Record<string, unknown>;
}

export interface DeclaredWidget {
  tool: string;
  /** The template's source text, when it is a string or a function. */
  source?: string;
  csp?: Record<string, unknown>;
}

export interface CheckProblem {
  target: string;
  message: string;
}

export interface CheckDefinition {
  id: string;
  severity: CheckSeverity;
  fix: string;
  run(snapshot: CheckSnapshot): CheckProblem[];
}

export interface CheckFinding extends CheckProblem {
  check: string;
  severity: CheckSeverity;
  fix: string;
}

const JSON_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const FETCH_PATTERN = /\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket\s*\(|new\s+EventSource\s*\(/;
const EXTERNAL_ASSET_PATTERN = /(?:src|href)\s*=\s*\\?["']https?:\/\//;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const hasText = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

const isHttpsUrl = (value: unknown): boolean => typeof value === 'string' && value.startsWith('https://');

function isAuthorizationServerUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTNAMES.has(hostname));
}

function undescribedProperties(schema: Record<string, unknown>, prefix = ''): string[] {
  const properties = asRecord(schema['properties']);
  const items = asRecord(schema['items']);
  const nested = Object.keys(items).length > 0 ? undescribedProperties(items, prefix ? `${prefix}[]` : '[]') : [];
  const alternatives = ['anyOf', 'oneOf', 'allOf'].flatMap((key) =>
    Array.isArray(schema[key])
      ? (schema[key] as unknown[]).flatMap((option) => undescribedProperties(asRecord(option), prefix))
      : [],
  );
  return Object.entries(properties)
    .flatMap(([name, property]) => {
      const propertyPath = prefix ? `${prefix}.${name}` : name;
      const own = hasText(asRecord(property)['description']) ? [] : [propertyPath];
      return [...own, ...undescribedProperties(asRecord(property), propertyPath)];
    })
    .concat(nested, alternatives);
}

function outputSchemaProblems(schema: Record<string, unknown>, at = ''): string[] {
  const problems: string[] = [];
  const declaredTypes = Array.isArray(schema['type']) ? schema['type'] : [schema['type']];
  for (const type of declaredTypes) {
    if (type !== undefined && !JSON_SCHEMA_TYPES.has(type as string))
      problems.push(`${at || 'the schema'} has type ${JSON.stringify(type)}`);
  }
  const properties = asRecord(schema['properties']);
  const required = Array.isArray(schema['required']) ? schema['required'] : [];
  for (const name of required) {
    if (!(String(name) in properties))
      problems.push(`${at || 'the schema'} requires "${name}", which is not in its properties`);
  }
  for (const [name, property] of Object.entries(properties)) {
    problems.push(...outputSchemaProblems(asRecord(property), at ? `${at}.${name}` : name));
  }
  if (schema['items'] !== undefined) problems.push(...outputSchemaProblems(asRecord(schema['items']), `${at}[]`));
  return problems;
}

const describedEntries = (snapshot: CheckSnapshot): Array<{ target: string; description?: string }> => [
  ...snapshot.tools.map((tool) => ({ target: `tool ${tool.name}`, description: tool.description })),
  ...snapshot.resources.map((resource) => ({ target: `resource ${resource.uri}`, description: resource.description })),
  ...snapshot.resourceTemplates.map((template) => ({
    target: `resource template ${template.uriTemplate}`,
    description: template.description,
  })),
  ...snapshot.prompts.map((prompt) => ({ target: `prompt ${prompt.name}`, description: prompt.description })),
];

export const CHECKS: CheckDefinition[] = [
  {
    id: 'description',
    severity: 'error',
    fix: 'Set a description: it is what a model reads to choose the entry.',
    run: (snapshot) =>
      describedEntries(snapshot)
        .filter((entry) => !hasText(entry.description))
        .map((entry) => ({ target: entry.target, message: 'has no description' })),
  },
  {
    id: 'tool-annotations',
    severity: 'warning',
    fix: 'Set annotations.readOnlyHint, and destructiveHint when the tool changes data, so hosts know when to ask first.',
    run: (snapshot) =>
      snapshot.tools.flatMap((tool) => {
        const annotations = asRecord(tool.annotations);
        if (annotations['readOnlyHint'] === undefined)
          return [{ target: `tool ${tool.name}`, message: 'has no readOnlyHint annotation' }];
        if (annotations['readOnlyHint'] === false && annotations['destructiveHint'] === undefined) {
          return [{ target: `tool ${tool.name}`, message: 'changes data but has no destructiveHint annotation' }];
        }
        return [];
      }),
  },
  {
    id: 'input-descriptions',
    severity: 'warning',
    fix: 'Describe each input field (.describe() on a zod field): models fill arguments from these descriptions.',
    run: (snapshot) =>
      snapshot.tools.flatMap((tool) => {
        const undescribed = [...new Set(undescribedProperties(asRecord(tool.inputSchema)))];
        return undescribed.length > 0
          ? [{ target: `tool ${tool.name}`, message: `input fields without a description: ${undescribed.join(', ')}` }]
          : [];
      }),
  },
  {
    id: 'output-schema',
    severity: 'error',
    fix: 'Declare outputSchema as an object schema whose required fields are all among its properties.',
    run: (snapshot) => [
      ...snapshot.unlistedOutputSchemas.map(({ tool, reason }) => ({
        target: `tool ${tool}`,
        message: `outputSchema: tools/list leaves it out, as ${reason}`,
      })),
      ...snapshot.declaredTools.flatMap((tool) => {
        if (tool.outputSchema === undefined) return [];
        const schema = asRecord(tool.outputSchema);
        const problems =
          schema['type'] === 'object' ? outputSchemaProblems(schema) : ['the outputSchema is not of type object'];
        return problems.map((message) => ({ target: `tool ${tool.name}`, message: `outputSchema: ${message}` }));
      }),
    ],
  },
  {
    id: 'ui-csp',
    severity: 'error',
    fix: 'List the origins the widget calls in ui.csp.connectDomains, and the origins it loads files from in ui.csp.resourceDomains.',
    run: ({ widgets }) =>
      widgets.flatMap(({ tool, source, csp }) => {
        if (source === undefined) return [];
        const declares = (key: string) => Array.isArray(csp?.[key]) && (csp[key] as unknown[]).length > 0;
        const problems: CheckProblem[] = [];
        if (FETCH_PATTERN.test(source) && !declares('connectDomains')) {
          problems.push({
            target: `widget of tool ${tool}`,
            message: 'makes network requests but declares no ui.csp.connectDomains',
          });
        }
        if (EXTERNAL_ASSET_PATTERN.test(source) && !declares('resourceDomains')) {
          problems.push({
            target: `widget of tool ${tool}`,
            message: 'loads files from another origin but declares no ui.csp.resourceDomains',
          });
        }
        return problems;
      }),
  },
  {
    id: 'server-card',
    severity: 'error',
    fix: 'Fix info in @FrontMcp(): the server card at <entryPath>/server-card is built from it and registry.',
    run: ({ serverConfig }) => {
      const registry = asRecord(serverConfig['registry']);
      if (!hasText(registry['name'])) return [];
      const info = asRecord(serverConfig['info']);
      const icons = Array.isArray(info['icons']) ? info['icons'].map(asRecord) : [];
      const messages = [
        typeof info['title'] === 'string' && info['title'].length > 100 && 'info.title is over 100 characters',
        info['websiteUrl'] !== undefined && !isHttpsUrl(info['websiteUrl']) && 'info.websiteUrl is not an https URL',
        ...icons
          .filter((icon) => !isHttpsUrl(icon['src']) || String(icon['src']).length > 255)
          .map((icon) => `the icon ${String(icon['src'])} is not an https URL of at most 255 characters`),
      ];
      return messages
        .filter((message): message is string => typeof message === 'string')
        .map((message) => ({ target: 'server card', message: `${message}, so the card leaves it out` }));
    },
  },
  {
    id: 'registry-metadata',
    severity: 'error',
    fix: 'Fix what the message names; `frontmcp registry publish --dry-run` prints the whole server.json.',
    run: ({ serverConfig, packageJson, registryCli }) => {
      if (!hasText(asRecord(serverConfig['registry'])['name']) && registryCli === undefined) return [];
      try {
        const { serverJson } = buildServerJson({
          decoratorConfig: serverConfig,
          packageJson,
          remoteUrl: registryCli?.url,
          packages: registryCli?.packages,
        });
        return [...validateServerJson(serverJson), ...npmMcpNameIssues(serverJson, packageJson)].map((issue) => ({
          target: 'server.json',
          message: `${issue.path || '(top level)'}: ${issue.message}`,
        }));
      } catch (error) {
        if (!(error instanceof RegistryError)) throw error;
        return [{ target: 'server.json', message: error.message }];
      }
    },
  },
  {
    id: 'auth-metadata',
    severity: 'error',
    fix: 'Set auth.provider to the https URL of the authorization server, and auth.clientId when resourceMetadata.clientId is true.',
    run: ({ serverConfig }) => {
      const auth = asRecord(serverConfig['auth']);
      const mode = auth['mode'];
      if (mode !== 'transparent' && mode !== 'remote') return [];
      const problems: CheckProblem[] = [];
      if (!isAuthorizationServerUrl(auth['provider'])) {
        problems.push({
          target: 'auth.provider',
          message: `${JSON.stringify(auth['provider'])} is not an https URL, so the protected-resource metadata names no valid authorization server`,
        });
      }
      if (asRecord(auth['resourceMetadata'])['clientId'] === true && !hasText(auth['clientId'])) {
        problems.push({
          target: 'auth.resourceMetadata.clientId',
          message: 'is true but auth.clientId is not set, so the protected-resource metadata publishes no client_id',
        });
      }
      return problems;
    },
  },
  {
    id: 'tool-name-collision',
    severity: 'error',
    fix: 'Rename one of the tools: clients list each under a name prefixed with its app, not the name it declares.',
    run: ({ declaredTools }) => {
      const ownersByName = new Map<string, Set<string>>();
      for (const tool of declaredTools) {
        ownersByName.set(tool.name, (ownersByName.get(tool.name) ?? new Set()).add(tool.app ?? tool.owner));
      }
      return [...ownersByName]
        .filter(([, owners]) => owners.size > 1)
        .map(([name, owners]) => ({
          target: `tool ${name}`,
          message: `is declared by ${[...owners].sort().join(', ')}`,
        }));
    },
  },
];

export const CHECK_IDS = CHECKS.map((check) => check.id);

/** Run every check that is not disabled. */
export function runChecks(snapshot: CheckSnapshot, disabled: readonly string[] = []): CheckFinding[] {
  return CHECKS.filter((check) => !disabled.includes(check.id)).flatMap((check) =>
    check.run(snapshot).map((problem) => ({ check: check.id, severity: check.severity, fix: check.fix, ...problem })),
  );
}

/** Whether the findings fail a run that fails on `failOn` and above. */
export function failsAt(findings: readonly CheckFinding[], failOn: CheckSeverity): boolean {
  return findings.some((finding) => failOn === 'warning' || finding.severity === 'error');
}
