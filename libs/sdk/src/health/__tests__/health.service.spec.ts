import { createRequestStore, isProduction } from '@frontmcp/utils';

import { HealthService, type HealthScopeView } from '../health.service';
import type { HealthProbe } from '../health.types';

// Mock @frontmcp/utils
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  sha256Hex: jest.fn((data: string) => {
    // Simple deterministic hash for testing — uses content, not just length
    let h = 0;
    for (let i = 0; i < data.length; i++) {
      h = ((h << 5) - h + data.charCodeAt(i)) | 0;
    }
    return `hash_${h.toString(16)}`;
  }),
  getRuntimeContext: jest.fn(() => ({
    os: 'linux',
    runtime: 'node',
    deployment: 'standalone',
    env: 'test',
  })),
  isProduction: jest.fn(() => false),
}));

function createMockScope(overrides: Partial<HealthScopeView> = {}): HealthScopeView {
  return {
    transportService: { pingSessionStore: jest.fn().mockResolvedValue(true) },
    tools: { getTools: jest.fn().mockReturnValue([{ name: 'tool-a' }, { name: 'tool-b' }]) },
    resources: { getResources: jest.fn().mockReturnValue([{}, {}]) },
    prompts: { getPrompts: jest.fn().mockReturnValue([{}]) },
    skills: { getSkills: jest.fn().mockReturnValue([]) },
    agents: { getAgents: jest.fn().mockReturnValue([]) },
    apps: { getApps: jest.fn().mockReturnValue([]) },
    ...overrides,
  };
}

const defaultConfig = {
  enabled: true,
  healthzPath: '/healthz',
  readyzPath: '/readyz',
  probes: [],
};

const defaultServerInfo = { name: 'test-server', version: '1.0.0' };

describe('HealthService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ advanceTimers: true });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('getHealthz', () => {
    it('should return correct liveness response', () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      // Uptime counts from when the SDK loaded, so it is 0 in that millisecond; let a second pass.
      jest.advanceTimersByTime(1000);

      const result = service.getHealthz();

      expect(result.status).toBe('ok');
      expect(result.server.name).toBe('test-server');
      expect(result.server.version).toBe('1.0.0');
      expect(result.runtime).toEqual({ platform: 'linux', runtime: 'node', deployment: 'standalone', env: 'test' });
      expect(result.uptime).toBeGreaterThanOrEqual(1);
    });

    it('should omit runtime in production, unless includeDetails is true', () => {
      jest.mocked(isProduction).mockReturnValueOnce(true);
      const answer = new HealthService(defaultConfig, defaultServerInfo).getHealthz();
      expect(answer).toEqual({ status: 'ok', server: defaultServerInfo, uptime: expect.any(Number) });

      const detailed = new HealthService({ ...defaultConfig, includeDetails: true }, defaultServerInfo).getHealthz();
      expect(detailed.runtime?.platform).toBe('linux');
    });

    it('should use "unknown" for missing server info', () => {
      const service = new HealthService(defaultConfig, {} as ConstructorParameters<typeof HealthService>[1]);

      const result = service.getHealthz();

      expect(result.server.name).toBe('unknown');
      expect(result.server.version).toBe('unknown');
    });
  });

  describe('registerProbe', () => {
    it('should register and count probes', () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const probe: HealthProbe = { name: 'test', check: jest.fn().mockResolvedValue({ status: 'healthy' }) };

      expect(service.getProbeCount()).toBe(0);
      service.registerProbe(probe);
      expect(service.getProbeCount()).toBe(1);
    });
  });

  describe('autoDiscoverProbes', () => {
    it('should register session store probe', () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const scope = createMockScope();

      service.autoDiscoverProbes(scope);

      // session-store probe
      expect(service.getProbeCount()).toBe(1);
    });

    it('should register remote app probes', () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const scope = createMockScope({
        apps: {
          getApps: jest.fn().mockReturnValue([
            {
              id: 'remote-app',
              isRemote: true,
              getMcpClient: () => ({
                getHealthStatus: jest.fn().mockReturnValue({ status: 'healthy', latencyMs: 10 }),
              }),
            },
          ]),
        },
      });

      service.autoDiscoverProbes(scope);

      // session-store + remote:remote-app
      expect(service.getProbeCount()).toBe(2);
    });

    it('should skip non-remote apps', () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const scope = createMockScope({
        apps: {
          getApps: jest.fn().mockReturnValue([{ id: 'local-app', isRemote: false }]),
        },
      });

      service.autoDiscoverProbes(scope);

      expect(service.getProbeCount()).toBe(1); // session-store only
    });

    it('should register user-defined probes', () => {
      const config = {
        ...defaultConfig,
        probes: [{ name: 'custom-db', check: jest.fn().mockResolvedValue({ status: 'healthy' }) }],
      };
      const service = new HealthService(config, defaultServerInfo);
      const scope = createMockScope();

      service.autoDiscoverProbes(scope);

      // session-store + custom-db
      expect(service.getProbeCount()).toBe(2);
    });

    it('should skip invalid user probes', () => {
      const config = {
        ...defaultConfig,
        probes: [null, { name: 123 }, { name: 'valid', check: jest.fn().mockResolvedValue({ status: 'healthy' }) }],
      };
      const service = new HealthService(config as any, defaultServerInfo);
      const scope = createMockScope();

      service.autoDiscoverProbes(scope);

      // session-store + 1 valid user probe
      expect(service.getProbeCount()).toBe(2);
    });

    it('runs the probes a plugin registered on the scope in /readyz', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const bundleProbe = {
        name: 'skill-bundle',
        check: jest.fn().mockResolvedValue({ status: 'unhealthy', error: 'no skill bundle is loaded' }),
      };

      service.autoDiscoverProbes(createMockScope({ transportService: undefined, healthProbes: [bundleProbe] }));
      const result = await service.getReadyz();

      expect(result.status).toBe('not_ready');
      expect(result.probes?.['skill-bundle']).toEqual({ status: 'unhealthy', error: 'no skill bundle is loaded' });
    });

    it('reads the probes on the scope at every check, so one added or removed after discovery counts', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const scopeProbes: HealthProbe[] = [];
      const lateProbe: HealthProbe = { name: 'late', check: jest.fn().mockResolvedValue({ status: 'unhealthy' }) };
      service.autoDiscoverProbes(createMockScope({ transportService: undefined, healthProbes: scopeProbes }));

      scopeProbes.push(lateProbe);
      const withLate = await service.getReadyz();
      scopeProbes.splice(0, 1);
      const withoutLate = await service.getReadyz();

      expect(withLate).toMatchObject({ status: 'not_ready', probes: { late: { status: 'unhealthy' } } });
      expect(withoutLate).toMatchObject({ status: 'ready', probes: {} });
    });
  });

  describe('registerProbeSource', () => {
    it("runs the probes another service holds at each check, as a splitByApp server's composite does", async () => {
      const scopeService = new HealthService(defaultConfig, defaultServerInfo);
      const composite = new HealthService(defaultConfig, defaultServerInfo);
      composite.registerProbeSource(() => scopeService.getProbes());

      const before = composite.getProbeCount();
      scopeService.registerProbe({ name: 'late', check: jest.fn().mockResolvedValue({ status: 'healthy' }) });
      const result = await composite.getReadyz();

      expect(before).toBe(0);
      expect(composite.getProbeCount()).toBe(1);
      expect(result.probes?.['late']).toEqual({ status: 'healthy' });
    });
  });

  describe('getReadyz', () => {
    it('should return ready when all probes are healthy', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      service.registerProbe({ name: 'p1', check: async () => ({ status: 'healthy', latencyMs: 5 }) });
      service.registerProbe({ name: 'p2', check: async () => ({ status: 'healthy', latencyMs: 10 }) });
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.status).toBe('ready');
      expect(result.totalLatencyMs).toBeGreaterThanOrEqual(0);
      // In test env, includeDetails defaults to true
      expect(result.probes).toBeDefined();
      expect(result.probes!['p1']?.status).toBe('healthy');
      expect(result.probes!['p2']?.status).toBe('healthy');
    });

    it('should return not_ready when any probe is unhealthy', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      service.registerProbe({ name: 'ok', check: async () => ({ status: 'healthy' }) });
      service.registerProbe({ name: 'bad', check: async () => ({ status: 'unhealthy', error: 'down' }) });
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.status).toBe('not_ready');
      expect(result.probes!['bad']?.status).toBe('unhealthy');
    });

    it('should handle probe timeout', async () => {
      const config = { ...defaultConfig, readyz: { timeoutMs: 50 } };
      const service = new HealthService(config, defaultServerInfo);
      service.registerProbe({
        name: 'slow',
        check: () => new Promise((resolve) => setTimeout(() => resolve({ status: 'healthy' }), 200)),
      });
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.probes!['slow']?.status).toBe('unhealthy');
      expect(result.probes!['slow']?.error).toContain('timed out');
    });

    it('should handle probe that throws', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      service.registerProbe({
        name: 'throws',
        check: async () => {
          throw new Error('Unexpected failure');
        },
      });
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.probes!['throws']?.status).toBe('unhealthy');
      expect(result.probes!['throws']?.error).toBe('Unexpected failure');
    });

    it('should include catalog info', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.catalog.toolCount).toBe(2);
      expect(result.catalog.resourceCount).toBe(2);
      expect(result.catalog.promptCount).toBe(1);
      expect(result.catalog.toolsHash).toBeTruthy();
    });

    it('should return empty catalog when scope not set', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);

      const result = await service.getReadyz();

      expect(result.catalog.toolsHash).toBe('');
      expect(result.catalog.toolCount).toBe(0);
    });

    it('should omit probes by default in production, NODE_ENV unset included', async () => {
      jest.mocked(isProduction).mockReturnValueOnce(true);
      const service = new HealthService(defaultConfig, defaultServerInfo);
      service.registerProbe({ name: 'p', check: async () => ({ status: 'healthy' }) });
      service.autoDiscoverProbes(createMockScope());

      const result = await service.getReadyz();

      expect(result.probes).toBeUndefined();
    });

    it('should omit probes when includeDetails is false', async () => {
      const config = { ...defaultConfig, includeDetails: false };
      const service = new HealthService(config, defaultServerInfo);
      service.registerProbe({ name: 'p', check: async () => ({ status: 'healthy' }) });
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.probes).toBeUndefined();
    });

    it('should include probes when includeDetails is true', async () => {
      const config = { ...defaultConfig, includeDetails: true };
      const service = new HealthService(config, defaultServerInfo);
      service.registerProbe({ name: 'p', check: async () => ({ status: 'healthy' }) });
      const scope = createMockScope();
      service.autoDiscoverProbes(scope);

      const result = await service.getReadyz();

      expect(result.probes).toBeDefined();
    });

    it('should answer requests that come while the probes run with one check, and check again after it', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      let finish: () => void = () => undefined;
      const check = jest.fn(
        () => new Promise<{ status: 'healthy' }>((resolve) => (finish = () => resolve({ status: 'healthy' }))),
      );
      service.registerProbe({ name: 'p', check });

      const answers = [service.getReadyz(), service.getReadyz(), service.getReadyz()];
      expect(check).toHaveBeenCalledTimes(1);
      finish();
      expect((await Promise.all(answers)).map(({ status }) => status)).toEqual(['ready', 'ready', 'ready']);

      const next = service.getReadyz();
      expect(check).toHaveBeenCalledTimes(2);
      finish();
      await next;
    });

    it('should run the probes outside the request that asks, with what every request shares', async () => {
      const request = createRequestStore<{ caller?: string; bindings: string }>({
        sharedPart: ({ bindings }) => ({ bindings }),
      });
      const service = new HealthService(defaultConfig, defaultServerInfo);
      const ranIn: unknown[] = [];
      const check = async () => {
        ranIn.push(request.getStore());
        return { status: 'healthy' as const };
      };
      service.registerProbe({ name: 'p', check });

      await request.run({ caller: 'ada', bindings: 'env' }, () => service.getReadyz());

      expect(ranIn).toEqual([{ bindings: 'env' }]);
    });

    it('should return ready with no probes registered', async () => {
      const service = new HealthService(defaultConfig, defaultServerInfo);
      service.autoDiscoverProbes(createMockScope({ transportService: undefined }));

      const result = await service.getReadyz();

      expect(service.getProbeCount()).toBe(0);
      expect(result.status).toBe('ready');
    });
  });

  describe('catalog hash stability', () => {
    it('should produce consistent hash for same tool set', async () => {
      const service1 = new HealthService(defaultConfig, defaultServerInfo);
      const service2 = new HealthService(defaultConfig, defaultServerInfo);
      const scope = createMockScope();
      service1.autoDiscoverProbes(scope);
      service2.autoDiscoverProbes(scope);

      const r1 = await service1.getReadyz();
      const r2 = await service2.getReadyz();

      expect(r1.catalog.toolsHash).toBe(r2.catalog.toolsHash);
    });

    it('should produce different hash when tools change', async () => {
      const service1 = new HealthService(defaultConfig, defaultServerInfo);
      const scope1 = createMockScope({
        tools: { getTools: jest.fn().mockReturnValue([{ name: 'a' }, { name: 'b' }]) },
      });
      service1.autoDiscoverProbes(scope1);

      const service2 = new HealthService(defaultConfig, defaultServerInfo);
      const scope2 = createMockScope({
        tools: { getTools: jest.fn().mockReturnValue([{ name: 'a' }, { name: 'c' }]) },
      });
      service2.autoDiscoverProbes(scope2);

      const r1 = await service1.getReadyz();
      const r2 = await service2.getReadyz();

      expect(r1.catalog.toolsHash).not.toBe(r2.catalog.toolsHash);
    });

    it('should produce same hash regardless of tool order', async () => {
      const service1 = new HealthService(defaultConfig, defaultServerInfo);
      const scope1 = createMockScope({
        tools: { getTools: jest.fn().mockReturnValue([{ name: 'b' }, { name: 'a' }]) },
      });
      service1.autoDiscoverProbes(scope1);

      const service2 = new HealthService(defaultConfig, defaultServerInfo);
      const scope2 = createMockScope({
        tools: { getTools: jest.fn().mockReturnValue([{ name: 'a' }, { name: 'b' }]) },
      });
      service2.autoDiscoverProbes(scope2);

      const r1 = await service1.getReadyz();
      const r2 = await service2.getReadyz();

      expect(r1.catalog.toolsHash).toBe(r2.catalog.toolsHash);
    });
  });
});
