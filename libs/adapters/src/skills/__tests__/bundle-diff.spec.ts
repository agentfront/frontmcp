import { diffBundles, formatDiffSummary, isSameBundle } from '../bundle/bundle-diff';
import type { OperationDescriptor, ResolvedBundle } from '../bundle/bundle.types';

const buildBundle = (overrides: Partial<ResolvedBundle> = {}): ResolvedBundle => ({
  schemaVersion: 1,
  bundleId: 'acme:prod',
  version: '1',
  generatedAt: '2026-05-01T12:00:00.000Z',
  sourceDigest: 'a'.repeat(64),
  services: [{ id: 'svc', baseUrl: 'https://example.com' }],
  authBindings: { def: { kind: 'none' } },
  skills: [
    {
      id: 's1',
      name: 'S1',
      description: 'd',
      instructions: 'i',
      operationIds: ['o1'],
    },
  ],
  operations: {
    o1: {
      operationId: 'o1',
      serviceId: 'svc',
      httpMethod: 'GET',
      pathTemplate: '/a',
      inputSchema: {},
      outputSchema: {},
      mapper: [],
      authBindingRef: 'def',
    },
  },
  ...overrides,
});

describe('diffBundles', () => {
  it('treats undefined previous as all-added', () => {
    const next = buildBundle();
    const diff = diffBundles(undefined, next);
    expect(diff.addedSkillIds).toEqual(['s1']);
    expect(diff.addedOperationIds).toEqual(['o1']);
    expect(diff.removedSkillIds).toEqual([]);
    expect(diff.isNoOp).toBe(false);
  });

  it('detects no-op for identical bundles', () => {
    const a = buildBundle();
    const b = buildBundle();
    const diff = diffBundles(a, b);
    expect(diff.isNoOp).toBe(true);
    expect(formatDiffSummary(diff)).toBe('no-op');
  });

  it('detects added skill', () => {
    const a = buildBundle();
    const b = buildBundle({
      skills: [...a.skills, { id: 's2', name: 'S2', description: 'd', instructions: 'i', operationIds: [] }],
    });
    const diff = diffBundles(a, b);
    expect(diff.addedSkillIds).toEqual(['s2']);
  });

  it('detects removed skill', () => {
    const a = buildBundle();
    const b = buildBundle({ skills: [] });
    const diff = diffBundles(a, b);
    expect(diff.removedSkillIds).toEqual(['s1']);
  });

  it('detects changed skill (e.g. instructions text edit)', () => {
    const a = buildBundle();
    const b = buildBundle({
      skills: [{ ...a.skills[0], instructions: 'CHANGED' }],
    });
    const diff = diffBundles(a, b);
    expect(diff.changedSkillIds).toEqual(['s1']);
  });

  it('detects added operation', () => {
    const a = buildBundle();
    const b = buildBundle({
      operations: {
        ...a.operations,
        o2: {
          operationId: 'o2',
          serviceId: 'svc',
          httpMethod: 'GET',
          pathTemplate: '/b',
          inputSchema: {},
          outputSchema: {},
          authBindingRef: 'def',
        } as OperationDescriptor,
      },
    });
    const diff = diffBundles(a, b);
    expect(diff.addedOperationIds).toEqual(['o2']);
  });

  it('detects changed operation when input schema changes', () => {
    const a = buildBundle();
    const b = buildBundle({
      operations: {
        o1: {
          ...a.operations['o1']!,
          inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
        },
      },
    });
    const diff = diffBundles(a, b);
    expect(diff.changedOperationIds).toEqual(['o1']);
  });

  it('detects changed path template', () => {
    const a = buildBundle();
    const b = buildBundle({
      operations: {
        o1: { ...a.operations['o1']!, pathTemplate: '/changed' },
      },
    });
    const diff = diffBundles(a, b);
    expect(diff.changedOperationIds).toEqual(['o1']);
  });

  it("detects changed operation when its tags change, which the plugin's confirm option matches", () => {
    const a = buildBundle();
    const b = buildBundle({
      operations: {
        o1: { ...a.operations['o1']!, tags: ['destructive'] },
      },
    });
    const diff = diffBundles(a, b);
    expect(diff.changedOperationIds).toEqual(['o1']);
  });

  it('names a service that moved, by origin and path', () => {
    const a = buildBundle();
    const b = buildBundle({ services: [{ id: 'svc', baseUrl: 'https://reader:word@api.example.com/v2?key=1' }] });
    const diff = diffBundles(a, b);

    expect(diff).toMatchObject({
      isNoOp: false,
      changedServices: [{ id: 'svc', from: 'https://example.com/', to: 'https://api.example.com/v2' }],
    });
    expect(formatDiffSummary(diff)).toBe(
      '+0/-0/~0 skills, +0/-0/~0 ops, service svc: https://example.com/ -> https://api.example.com/v2',
    );
  });

  it('names a service once when its origin and path are the same', () => {
    const b = buildBundle({ services: [{ id: 'svc', baseUrl: 'https://example.com/?region=eu' }] });

    expect(formatDiffSummary(diffBundles(buildBundle(), b))).toBe(
      '+0/-0/~0 skills, +0/-0/~0 ops, service svc: https://example.com/ (the rest of its base URL changed)',
    );
  });

  it('names the services and auth bindings a new version adds and removes', () => {
    const a = buildBundle();
    const b = buildBundle({
      version: '2',
      services: [{ id: 'other', baseUrl: 'https://other.example.com' }],
      authBindings: { key: { kind: 'bearer', vaultRef: 'other' } },
    });
    const diff = diffBundles(a, b);

    expect(diff.changedServices).toEqual([
      { id: 'svc', from: 'https://example.com/' },
      { id: 'other', to: 'https://other.example.com/' },
    ]);
    expect(diff.changedAuthBindingRefs).toEqual(['def', 'key']);
    expect(formatDiffSummary(diff)).toContain(
      'service svc: https://example.com/ -> none, service other: none -> https://other.example.com/, ' +
        'auth binding "def" changed, auth binding "key" changed',
    );
  });

  it.each<[string, (bundle: ResolvedBundle) => Partial<ResolvedBundle>]>([
    ['an auth binding', () => ({ authBindings: { def: { kind: 'bearer', vaultRef: 'billing' } } })],
    ['the description of a service', ({ services }) => ({ services: [{ ...services[0], description: 'Billing' }] })],
    ['the skills a skill requires', ({ skills }) => ({ skills: [{ ...skills[0], requires: ['s2'] }] })],
    ['the summary of an operation', ({ operations: { o1 } }) => ({ operations: { o1: { ...o1, summary: 'List' } } })],
    ['the bundle id', () => ({ bundleId: 'acme:staging' })],
  ])('is no no-op when it changes %s', (_title, change) => {
    const a = buildBundle();
    expect(diffBundles(a, buildBundle(change(a))).isNoOp).toBe(false);
  });

  it('is a no-op for the same content built again, with its keys in another order', () => {
    const a = buildBundle();
    const o1 = Object.fromEntries(Object.entries(a.operations['o1']).reverse()) as unknown as OperationDescriptor;
    const again = { generatedAt: '2026-06-01T12:00:00.000Z', sourceDigest: 'b'.repeat(64), operations: { o1 } };
    expect(diffBundles(a, buildBundle(again)).isNoOp).toBe(true);
  });

  it('compares bundles of more than 32 MiB', () => {
    const instructions = 'i'.repeat(256 * 1024);
    const skills = Array.from({ length: 130 }, (_, i) => ({ ...buildBundle().skills[0], id: `s${i}`, instructions }));
    const a = buildBundle({ skills });

    expect(diffBundles(a, structuredClone(a)).isNoOp).toBe(true);
    expect(diffBundles(a, buildBundle()).removedSkillIds).toHaveLength(129);
  });

  it('compares bundles whose operations share a schema', () => {
    const withShared = (description: string) => {
      const id = { type: 'string', description };
      const inputSchema = { type: 'object', properties: { from: id, to: id } };
      const { o1 } = buildBundle().operations;
      return buildBundle({ operations: { o1: { ...o1, inputSchema }, o2: { ...o1, operationId: 'o2', inputSchema } } });
    };

    expect(diffBundles(withShared('An id'), withShared('An id')).isNoOp).toBe(true);
    expect(diffBundles(withShared('An id'), withShared('A name')).changedOperationIds).toEqual(['o1', 'o2']);
  });

  it('compares a gap in a list as the null it is in JSON', () => {
    const withEnum = (items: unknown[]) => {
      const bundle = buildBundle();
      bundle.operations['o1'].inputSchema = { enum: items };
      return bundle;
    };

    expect(isSameBundle(withEnum(Array(1)), withEnum([1]))).toBe(false);
    expect(isSameBundle(withEnum([1]), withEnum(Array(1)))).toBe(false);
    expect(isSameBundle(withEnum(Array(1)), withEnum([null]))).toBe(true);
  });

  it('takes a bundle signed again for the same one, and one built later for another', () => {
    const a = buildBundle();
    const integrity = { alg: 'EdDSA', kid: 'key-2', signature: 'c2ln' } as unknown as ResolvedBundle['integrity'];

    expect(isSameBundle(a, buildBundle({ integrity }))).toBe(true);
    expect(isSameBundle(a, buildBundle({ generatedAt: '2026-06-01T12:00:00.000Z' }))).toBe(false);
    expect(diffBundles(a, buildBundle({ generatedAt: '2026-06-01T12:00:00.000Z' })).isNoOp).toBe(true);
  });

  it('formats summary for non-no-op diffs', () => {
    const a = buildBundle();
    const b = buildBundle({ skills: [] });
    const diff = diffBundles(a, b);
    expect(formatDiffSummary(diff)).toContain('-1');
  });
});
