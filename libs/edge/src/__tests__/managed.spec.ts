/**
 * Managed edge mode — verifies the manifest→plugin wiring without a live SaaS
 * pull. The full pull/auto-update path is exercised by the skilled-openapi
 * plugin's own e2e (`demo-e2e-skilled-openapi`); here we verify (1) the pure
 * options mapping and (2) that `createEdgeMcp({ managed })` constructs lazily
 * (no plugin load until the first request).
 */
import 'reflect-metadata';

import { skilledOpenApiPluginOptionsSchema } from '@frontmcp/plugin-skilled-openapi';

import { buildManagedOpenApiPluginOptions, createEdgeMcp, type ManagedEdgeOptions } from '../index';

const MANAGED: ManagedEdgeOptions = {
  loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
  endpoint: 'https://cloud.frontmcp.dev/v1/bundles/acme',
  authToken: 'pinned-jwt',
  expectedAudience: 'acme-mcp',
  jwksUrl: 'https://cloud.frontmcp.dev/.well-known/jwks.json',
  expectedIssuer: 'https://cloud.frontmcp.dev',
};

describe('buildManagedOpenApiPluginOptions', () => {
  it('maps required managed fields into a saas bundle source', () => {
    const opts = buildManagedOpenApiPluginOptions(MANAGED);
    expect(opts['source']).toEqual({
      type: 'saas',
      endpoint: MANAGED.endpoint,
      authToken: MANAGED.authToken,
      expectedAudience: MANAGED.expectedAudience,
      jwksUrl: MANAGED.jwksUrl,
      expectedIssuer: MANAGED.expectedIssuer,
    });
  });

  it('forwards auto-update + plugin flags when provided', () => {
    const opts = buildManagedOpenApiPluginOptions({
      ...MANAGED,
      pollIntervalMs: 60_000,
      enableWebhook: true,
      requirePushBodyDigest: true,
      allowRollback: true,
      requireSignature: false,
      dev: true,
      credentials: { 'acme-token': 'xyz' },
    });
    const source = opts['source'] as Record<string, unknown>;
    expect(source['pollIntervalMs']).toBe(60_000);
    expect(source['enableWebhook']).toBe(true);
    expect(source['requirePushBodyDigest']).toBe(true);
    expect(source['allowRollback']).toBe(true);
    expect(opts['requireSignature']).toBe(false);
    expect(opts['dev']).toBe(true);
    expect(opts['credentials']).toEqual({ 'acme-token': 'xyz' });
  });

  it("passes confirm to the plugin as it is, for the plugin's schema to check", () => {
    const confirm = { methods: ['DELETE' as const], tags: ['destructive'], whenUnsupported: 'allow' as const };

    const opts = buildManagedOpenApiPluginOptions({ ...MANAGED, confirm });

    expect(opts['confirm']).toEqual(confirm);
    expect(skilledOpenApiPluginOptionsSchema.parse(opts).confirm).toEqual(confirm);
  });

  it("leaves whenUnsupported to the plugin's default, refuse", () => {
    const opts = buildManagedOpenApiPluginOptions({ ...MANAGED, confirm: { operations: ['voidInvoice'] } });

    expect(opts['confirm']).toEqual({ operations: ['voidInvoice'] });
    expect(skilledOpenApiPluginOptionsSchema.parse(opts).confirm).toEqual({
      operations: ['voidInvoice'],
      whenUnsupported: 'refuse',
    });
  });

  it('omits unset optional fields (no undefined leakage)', () => {
    const opts = buildManagedOpenApiPluginOptions(MANAGED);
    expect('requireSignature' in opts).toBe(false);
    expect('confirm' in opts).toBe(false);
    expect('dev' in opts).toBe(false);
    expect('pollIntervalMs' in (opts['source'] as object)).toBe(false);
    expect('allowRollback' in (opts['source'] as object)).toBe(false);
    expect('requirePushBodyDigest' in (opts['source'] as object)).toBe(false);
  });
});

describe('createEdgeMcp({ managed })', () => {
  const managedEdge = (managed: Partial<ManagedEdgeOptions>) =>
    createEdgeMcp({
      info: { name: 'managed-edge', version: '1.0.0' },
      apps: [],
      tasks: { enabled: false },
      managed: { ...MANAGED, ...managed },
    } as Parameters<typeof createEdgeMcp>[0]);

  it('constructs lazily without loading the plugin (no throw at construction)', () => {
    const loadPlugin = jest.fn(MANAGED.loadPlugin);
    const edge = managedEdge({ loadPlugin });
    expect(typeof edge.fetch).toBe('function');
    expect(loadPlugin).not.toHaveBeenCalled();
  });

  it('refuses a managed config without loadPlugin where it is created (BC2-165)', () => {
    expect(() => managedEdge({ loadPlugin: undefined })).toThrow(
      "createEdgeMcp(managed): pass managed.loadPlugin: () => import('@frontmcp/plugin-skilled-openapi') and install it with npm i @frontmcp/plugin-skilled-openapi (BC2-165)",
    );
  });

  it.each(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'])(
    'names the package to install when loadPlugin finds no plugin (%s)',
    async (code) => {
      const missing = Object.assign(new Error("Cannot find package '@frontmcp/plugin-skilled-openapi'"), { code });
      const edge = managedEdge({ loadPlugin: () => Promise.reject(missing) });

      if (!edge.scheduled) throw new Error('expected a scheduled handler in managed mode');
      await expect(edge.scheduled({}, {})).rejects.toThrow(
        "createEdgeMcp(managed) needs the @frontmcp/plugin-skilled-openapi package: pass managed.loadPlugin: () => import('@frontmcp/plugin-skilled-openapi') and install it with npm i @frontmcp/plugin-skilled-openapi",
      );
    },
  );

  it('rethrows any other loadPlugin failure as it is', async () => {
    const failure = new Error('the plugin threw while loading');
    const edge = managedEdge({ loadPlugin: () => Promise.reject(failure) });

    if (!edge.scheduled) throw new Error('expected a scheduled handler in managed mode');
    await expect(edge.scheduled({}, {})).rejects.toBe(failure);
  });
});
