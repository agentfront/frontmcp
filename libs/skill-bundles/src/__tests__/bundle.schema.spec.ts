import { crossValidate, resolvedBundleSchema } from '../bundle/bundle.schema';

const validBundle = {
  schemaVersion: 1,
  bundleId: 'acme:prod',
  version: '2026.05.01-1',
  generatedAt: '2026-05-01T12:00:00.000Z',
  sourceDigest: 'a'.repeat(64),
  services: [{ id: 'billing', baseUrl: 'https://api.example.com' }],
  authBindings: { default: { kind: 'bearer', vaultRef: 'stripe-key' } },
  skills: [
    {
      id: 'invoices',
      name: 'Invoices',
      description: 'Issue and manage invoices.',
      instructions: '# Invoices',
      operationIds: ['createInvoice'],
    },
  ],
  operations: {
    createInvoice: {
      operationId: 'createInvoice',
      serviceId: 'billing',
      httpMethod: 'POST',
      pathTemplate: '/v1/invoices',
      inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
      outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      mapper: [{ inputKey: 'amount', type: 'body', key: 'amount' }],
      authBindingRef: 'default',
    },
  },
};

describe('bundle.schema', () => {
  describe('resolvedBundleSchema', () => {
    it('accepts a minimal valid bundle', () => {
      expect(resolvedBundleSchema.safeParse(validBundle).success).toBe(true);
    });

    it('rejects schemaVersion !== 1', () => {
      const result = resolvedBundleSchema.safeParse({ ...validBundle, schemaVersion: 2 });
      expect(result.success).toBe(false);
    });

    it("accepts an operation's tags, and rejects one over 256 characters", () => {
      const withTags = (tags: string[]) => ({
        ...validBundle,
        operations: { createInvoice: { ...validBundle.operations.createInvoice, tags } },
      });

      expect(resolvedBundleSchema.safeParse(withTags(['invoices', 'destructive'])).success).toBe(true);
      expect(resolvedBundleSchema.safeParse(withTags(['x'.repeat(257)])).success).toBe(false);
    });

    it('rejects unknown top-level fields (strict mode)', () => {
      const result = resolvedBundleSchema.safeParse({ ...validBundle, mysteryField: 1 });
      expect(result.success).toBe(false);
    });

    it('rejects path templates with `..` traversal', () => {
      const bad = JSON.parse(JSON.stringify(validBundle));
      bad.operations.createInvoice.pathTemplate = '/v1/../../etc/passwd';
      const result = resolvedBundleSchema.safeParse(bad);
      expect(result.success).toBe(false);
    });

    it('rejects path templates with shell metachars', () => {
      const bad = JSON.parse(JSON.stringify(validBundle));
      bad.operations.createInvoice.pathTemplate = '/v1/invoices`whoami`';
      const result = resolvedBundleSchema.safeParse(bad);
      expect(result.success).toBe(false);
    });

    it('rejects apiKey name violating RFC 7230 token grammar', () => {
      const bad = JSON.parse(JSON.stringify(validBundle));
      bad.authBindings['weird'] = { kind: 'apiKey', in: 'header', name: 'X Weird Header', vaultRef: 'r' };
      const result = resolvedBundleSchema.safeParse(bad);
      expect(result.success).toBe(false);
    });

    it('takes no argument for a header that the HTTP client, a credential or a proxy sets', () => {
      const withHeader = (key: string, more = {}) => {
        const bundle = JSON.parse(JSON.stringify(validBundle));
        for (const operation of Object.values<{ mapper: unknown[] }>(bundle.operations)) {
          operation.mapper = [{ inputKey: 'value', type: 'header', key, ...more }];
        }
        return resolvedBundleSchema.safeParse(bundle);
      };

      for (const key of [
        'Host',
        'accept',
        'Content-Type',
        'Cookie',
        'X-Forwarded-Proto',
        'x_real_ip',
        'X-HTTP-Method',
      ]) {
        expect(withHeader(key).error?.issues[0]).toMatchObject({
          message: 'a header that the HTTP client, a credential or a proxy sets takes no argument',
        });
      }
      expect(withHeader('X-Trace').success).toBe(true);
      // The place of a credential, which no argument fills
      expect(withHeader('Authorization', { security: { scheme: 'login', type: 'http' } }).success).toBe(true);
    });

    it('rejects bundles whose sourceDigest is not hex', () => {
      const result = resolvedBundleSchema.safeParse({ ...validBundle, sourceDigest: 'not-hex!!' });
      expect(result.success).toBe(false);
    });

    it('rejects a baseUrl with a fragment, behind which a path is never sent, and takes one with a query', () => {
      const withBaseUrl = (baseUrl: string) => ({ ...validBundle, services: [{ id: 'billing', baseUrl }] });
      const result = resolvedBundleSchema.safeParse(withBaseUrl('https://api.example.com/v1#top'));
      expect(result.error?.issues.map(({ path, message }) => [path.join('.'), message])).toEqual([
        ['services.0.baseUrl', 'baseUrl must not have a fragment: the path is added to its end'],
      ]);
      expect(resolvedBundleSchema.safeParse(withBaseUrl('https://proxy.example.com/?url=')).success).toBe(true);
    });

    it('rejects bad generatedAt', () => {
      const result = resolvedBundleSchema.safeParse({ ...validBundle, generatedAt: 'yesterday' });
      expect(result.success).toBe(false);
    });
  });

  describe('crossValidate', () => {
    it('returns ok for a consistent bundle', () => {
      const parsed = resolvedBundleSchema.parse(validBundle);
      expect(crossValidate(parsed)).toEqual({ ok: true });
    });

    it('reports unknown serviceId references', () => {
      const bundle = JSON.parse(JSON.stringify(validBundle));
      bundle.operations.createInvoice.serviceId = 'unknown';
      const parsed = resolvedBundleSchema.parse(bundle);
      const result = crossValidate(parsed);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes('unknown service'))).toBe(true);
      }
    });

    it('reports unknown authBindingRef', () => {
      const bundle = JSON.parse(JSON.stringify(validBundle));
      bundle.operations.createInvoice.authBindingRef = 'ghost';
      const parsed = resolvedBundleSchema.parse(bundle);
      const result = crossValidate(parsed);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes('unknown authBinding'))).toBe(true);
      }
    });

    it('reports skills referencing unknown operations', () => {
      const bundle = JSON.parse(JSON.stringify(validBundle));
      bundle.skills[0].operationIds = ['createInvoice', 'voidInvoice'];
      const parsed = resolvedBundleSchema.parse(bundle);
      const result = crossValidate(parsed);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes('voidInvoice'))).toBe(true);
      }
    });

    it('reports duplicate skill ids', () => {
      const bundle = JSON.parse(JSON.stringify(validBundle));
      bundle.skills.push({ ...bundle.skills[0] });
      const parsed = resolvedBundleSchema.parse(bundle);
      const result = crossValidate(parsed);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes('duplicate skill id'))).toBe(true);
      }
    });

    it('reports operationId/key mismatch', () => {
      const bundle = JSON.parse(JSON.stringify(validBundle));
      bundle.operations.createInvoice.operationId = 'createDifferent';
      const parsed = resolvedBundleSchema.parse(bundle);
      const result = crossValidate(parsed);
      expect(result.ok).toBe(false);
    });
  });
});

describe('bundle mapper names', () => {
  const bundleWithMapper = (mapper: Record<string, unknown>) => ({
    schemaVersion: 1,
    bundleId: 'acme:prod',
    version: '1',
    generatedAt: '2026-05-01T12:00:00.000Z',
    sourceDigest: 'a'.repeat(64),
    services: [{ id: 'billing', baseUrl: 'https://api.example.com' }],
    authBindings: { default: { kind: 'bearer', vaultRef: 'stripe-key' } },
    skills: [],
    operations: {
      createInvoice: {
        operationId: 'createInvoice',
        serviceId: 'billing',
        httpMethod: 'POST',
        pathTemplate: '/v1/invoices',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        mapper: [mapper],
        authBindingRef: 'default',
      },
    },
  });

  it.each([
    ['header', 'X Request Id'],
    ['header', 'X-Id\r\nInjected'],
    ['cookie', 'session id'],
  ])('rejects a %s mapper whose name is not an RFC 7230 token: %j', (type, key) => {
    const parsed = resolvedBundleSchema.safeParse(bundleWithMapper({ inputKey: 'requestId', type, key }));

    expect(parsed.success).toBe(false);
  });

  it('accepts a header mapper with a token name', () => {
    const parsed = resolvedBundleSchema.safeParse(
      bundleWithMapper({ inputKey: 'requestId', type: 'header', key: 'X-Request-Id' }),
    );

    expect(parsed.success).toBe(true);
  });
});
