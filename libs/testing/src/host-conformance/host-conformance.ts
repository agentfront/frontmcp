/**
 * @file host-conformance.ts
 * @description The conformance kit for FrontMCP HTTP hosts (`http.hostFactory`)
 *
 * @example
 * ```typescript
 * import { describeHostConformance } from '@frontmcp/testing';
 *
 * describeHostConformance('fastify', {
 *   host: (options) => createFastifyHost(options),
 *   unsupported: { 'compressed-bodies': 'bodies are decoded by the proxy in front' },
 * });
 * ```
 */

import {
  HOST_CONFORMANCE_CASES,
  HOST_CONFORMANCE_GROUPS,
  type ConformanceCase,
  type HostCapability,
  type HostConformanceGroup,
} from './conformance-cases';
import { ConformanceServer, type ConformanceHostFactory } from './conformance-server';

export interface HostConformanceOptions {
  /**
   * Builds the host under test, as `http.hostFactory` would, from the options FrontMCP resolved for its built-in
   * host: CORS, the Host and Origin check, security headers and the body limit. A host must honour each of them.
   */
  host: ConformanceHostFactory;
  /** Optional groups the host does not support, each with the reason; their cases are skipped, never passed. */
  unsupported?: Partial<Record<HostCapability, string>>;
  /** Cases the host answers differently on purpose, by case id, each with the reason; they are skipped. */
  deviations?: Record<string, string>;
  /** Milliseconds each case may take. @default 15000 */
  timeout?: number;
}

export interface HostConformanceCase {
  /** `<group>.<name>`, the key of {@link HostConformanceOptions.deviations}. */
  id: string;
  group: HostConformanceGroup;
  title: string;
  /** Why the case does not run on this host: an unsupported group or a listed deviation. */
  skipReason?: string;
  /** Sends the case's requests and throws when an answer is not the required one. */
  run(): Promise<void>;
}

/** The cases of a host, runner-agnostic: call `start()`, run each case in order, then `stop()`. */
export interface HostConformanceSuite {
  cases: HostConformanceCase[];
  /** Starts a FrontMCP server on the host under test. */
  start(): Promise<void>;
  /** Stops it; safe to call after a failed start or after the `lifecycle.stop` case. */
  stop(): Promise<void>;
}

const OPTIONAL_GROUPS: readonly HostCapability[] = [
  'form-bodies',
  'compressed-bodies',
  'conditional-requests',
  'request-listener',
];

function skipReasonOf(conformanceCase: ConformanceCase, options: HostConformanceOptions): string | undefined {
  const unsupported = options.unsupported as Partial<Record<HostConformanceGroup, string>> | undefined;
  const groupReason = unsupported?.[conformanceCase.group];
  if (groupReason) return `${conformanceCase.group} not supported: ${groupReason}`;
  const deviation = options.deviations?.[conformanceCase.id];
  return deviation ? `deviation: ${deviation}` : undefined;
}

/**
 * The conformance cases of a host, for any test runner. Throws when `deviations` names a case that does not exist,
 * so a renamed case cannot silently run again.
 */
export function hostConformanceSuite(options: HostConformanceOptions): HostConformanceSuite {
  const knownIds = new Set(HOST_CONFORMANCE_CASES.map((conformanceCase) => conformanceCase.id));
  const unknownIds = Object.keys(options.deviations ?? {}).filter((id) => !knownIds.has(id));
  if (unknownIds.length > 0)
    throw new Error(`Unknown host conformance case ids in deviations: ${unknownIds.join(', ')}`);
  const requiredGroups = Object.keys(options.unsupported ?? {}).filter(
    (group) => !OPTIONAL_GROUPS.includes(group as HostCapability),
  );
  if (requiredGroups.length > 0) throw new Error(`Required host conformance groups: ${requiredGroups.join(', ')}`);

  const server = new ConformanceServer(options.host);
  return {
    cases: HOST_CONFORMANCE_CASES.map((conformanceCase) => ({
      id: conformanceCase.id,
      group: conformanceCase.group,
      title: conformanceCase.title,
      skipReason: skipReasonOf(conformanceCase, options),
      run: () => conformanceCase.run(server),
    })),
    start: () => server.start(),
    stop: () => server.stop(),
  };
}

interface JestApi {
  describe: jest.Describe;
  beforeAll: jest.Lifecycle;
  afterAll: jest.Lifecycle;
  it: jest.It;
}

function jestApi(): JestApi {
  try {
    return require('@jest/globals') as JestApi;
  } catch (error) {
    throw new Error(
      `describeHostConformance() can only be called inside a Jest test file; use hostConformanceSuite() with another ` +
        `runner: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Runs the host conformance cases under Jest: one `describe` per group, one test per case. A case of an unsupported
 * group or a listed deviation is reported as skipped with its reason.
 *
 * @param name - The host's name, in the test titles.
 */
export function describeHostConformance(name: string, options: HostConformanceOptions): void {
  const { describe, beforeAll, afterAll, it } = jestApi();
  const suite = hostConformanceSuite(options);
  const timeout = options.timeout ?? 15_000;

  describe(`host conformance: ${name}`, () => {
    beforeAll(() => suite.start(), 60_000);
    afterAll(() => suite.stop(), 60_000);

    for (const group of HOST_CONFORMANCE_GROUPS) {
      describe(group, () => {
        for (const conformanceCase of suite.cases.filter((candidate) => candidate.group === group)) {
          const title = `${conformanceCase.id}: ${conformanceCase.title}`;
          if (conformanceCase.skipReason) it.skip(`${title} (skipped, ${conformanceCase.skipReason})`, () => undefined);
          else it(title, () => conformanceCase.run(), timeout);
        }
      });
    }
  });
}

export { HOST_CONFORMANCE_GROUPS };
export type { HostCapability, HostConformanceGroup };
