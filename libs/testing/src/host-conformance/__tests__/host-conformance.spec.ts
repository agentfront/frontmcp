// The kit itself: what it skips and why, what it refuses, and that a host missing a duty fails the cases for it.
import { hostKit, type HostAdapterOptions } from '@frontmcp/sdk';

import { HostConformanceError } from '../conformance-cases';
import { hostConformanceSuite, type HostConformanceSuite } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

const builtInHost = (options: HostAdapterOptions) => hostKit().createBuiltInHost(options);

quietServerLogs();

describe('hostConformanceSuite()', () => {
  it('skips the cases of an unsupported group and a listed deviation, with the reason', () => {
    const suite = hostConformanceSuite({
      host: builtInHost,
      unsupported: { 'form-bodies': 'forms are not accepted' },
      deviations: { 'query.flat': 'qs parses brackets' },
    });

    const skipped = suite.cases.filter((conformanceCase) => conformanceCase.skipReason);

    expect(skipped.map(({ id, skipReason }) => [id, skipReason])).toEqual([
      ['query.flat', 'deviation: qs parses brackets'],
      ['form-bodies.fields', 'form-bodies not supported: forms are not accepted'],
      ['form-bodies.over-limit', 'form-bodies not supported: forms are not accepted'],
    ]);
  });

  it('refuses a deviation for a case that does not exist', () => {
    expect(() => hostConformanceSuite({ host: builtInHost, deviations: { 'query.renamed': 'old id' } })).toThrow(
      'Unknown host conformance case ids in deviations: query.renamed',
    );
  });

  it('refuses to leave out a required group', () => {
    const unsupported = { cors: 'no CORS' } as never;

    expect(() => hostConformanceSuite({ host: builtInHost, unsupported })).toThrow(
      'Required host conformance groups: cors',
    );
  });
});

describe('a host that keeps the Host check but drops CORS, security headers and the body limit', () => {
  let suite: HostConformanceSuite;

  const failureOf = async (id: string) => {
    const conformanceCase = suite.cases.find((candidate) => candidate.id === id);
    return conformanceCase?.run().then(
      () => undefined,
      (error: unknown) => error,
    );
  };

  beforeAll(async () => {
    suite = hostConformanceSuite({ host: (options) => hostKit().createBuiltInHost({ security: options.security }) });
    await suite.start();
  });

  afterAll(() => suite.stop());

  it.each([
    ['cors.allowed-origin', /header access-control-allow-origin must be https:\/\/app\.conformance\.test/],
    ['security-headers.route', /header x-conformance-policy must be strict, got undefined/],
    ['json-bodies.over-limit', /status must be 413, got 200/],
  ])('fails %s, naming what is wrong', async (id, problem) => {
    const failure = await failureOf(id);

    expect(failure).toBeInstanceOf(HostConformanceError);
    expect((failure as Error).message).toMatch(problem);
  });

  it('passes the cases the options do not change', async () => {
    expect(await failureOf('routing.param')).toBeUndefined();
  });
});

describe('a host with no request listener', () => {
  const withoutListener = (options: HostAdapterOptions) => {
    const host = hostKit().createBuiltInHost(options);
    host.getRequestListener = () => undefined;
    return host;
  };

  it('fails the request-listener case unless it declares the group unsupported', async () => {
    const suite = hostConformanceSuite({ host: withoutListener });
    const declared = hostConformanceSuite({
      host: withoutListener,
      unsupported: { 'request-listener': 'serves through its own server only' },
    });
    await suite.start();
    try {
      const listenerCase = suite.cases.find((conformanceCase) => conformanceCase.group === 'request-listener');

      await expect(listenerCase?.run()).rejects.toThrow('getRequestListener() returned no listener');
      expect(declared.cases.find((conformanceCase) => conformanceCase.group === 'request-listener')?.skipReason).toBe(
        'request-listener not supported: serves through its own server only',
      );
    } finally {
      await suite.stop();
    }
  });
});
