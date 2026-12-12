// We test the Node.js version directly
import {
  detectRuntimeContext,
  entryAvailabilitySchema,
  getRuntimeContext,
  isEntryAvailable,
  resetRuntimeContext,
  type EntryAvailability,
  type RuntimeContext,
} from '../runtime-context';

describe('runtime-context', () => {
  afterEach(() => {
    resetRuntimeContext();
  });

  // ---- isEntryAvailable (pure matcher) ----

  describe('isEntryAvailable', () => {
    const ctx = {
      os: 'darwin',
      runtime: 'node',
      deployment: 'standalone',
      env: 'production',
    } as RuntimeContext;

    it('returns true when availability is undefined', () => {
      expect(isEntryAvailable(undefined, ctx)).toBe(true);
    });

    it('returns true when availability is an empty object', () => {
      expect(isEntryAvailable({}, ctx)).toBe(true);
    });

    it('matches a single os value', () => {
      expect(isEntryAvailable({ os: ['darwin'] }, ctx)).toBe(true);
    });

    it('rejects a non-matching os', () => {
      expect(isEntryAvailable({ os: ['linux'] }, ctx)).toBe(false);
    });

    it('matches with OR within a field (any value matches)', () => {
      expect(isEntryAvailable({ os: ['linux', 'darwin'] }, ctx)).toBe(true);
    });

    it('matches with AND across fields (all must match)', () => {
      expect(isEntryAvailable({ os: ['darwin'], runtime: ['node'] }, ctx)).toBe(true);
    });

    it('rejects when one field matches but another does not (AND)', () => {
      expect(isEntryAvailable({ os: ['darwin'], runtime: ['browser'] }, ctx)).toBe(false);
    });

    it('returns false when a field has an empty array', () => {
      expect(isEntryAvailable({ os: [] }, ctx)).toBe(false);
    });

    it('matches runtime field', () => {
      expect(isEntryAvailable({ runtime: ['node'] }, ctx)).toBe(true);
      expect(isEntryAvailable({ runtime: ['bun'] }, ctx)).toBe(false);
    });

    it('matches deployment field', () => {
      expect(isEntryAvailable({ deployment: ['standalone'] }, ctx)).toBe(true);
      expect(isEntryAvailable({ deployment: ['serverless'] }, ctx)).toBe(false);
    });

    it('matches env field', () => {
      expect(isEntryAvailable({ env: ['production'] }, ctx)).toBe(true);
      expect(isEntryAvailable({ env: ['development', 'test'] }, ctx)).toBe(false);
    });

    it('handles all four fields at once', () => {
      const full: EntryAvailability = {
        os: ['darwin', 'linux'],
        runtime: ['node', 'bun'],
        deployment: ['standalone'],
        env: ['production'],
      };
      expect(isEntryAvailable(full, ctx)).toBe(true);
    });

    it('rejects when all four fields are specified but one fails', () => {
      const fail: EntryAvailability = {
        os: ['darwin'],
        runtime: ['node'],
        deployment: ['standalone'],
        env: ['development'], // mismatch
      };
      expect(isEntryAvailable(fail, ctx)).toBe(false);
    });
  });

  // ---- detectRuntimeContext ----

  describe('detectRuntimeContext', () => {
    it('returns an object with all required fields', () => {
      const ctx = detectRuntimeContext();
      expect(ctx).toHaveProperty('os');
      expect(ctx).not.toHaveProperty('platform');
      expect(ctx).toHaveProperty('runtime');
      expect(ctx).toHaveProperty('deployment');
      expect(ctx).toHaveProperty('env');
    });

    it('os matches process.platform', () => {
      const ctx = detectRuntimeContext();
      expect(ctx.os).toBe(process.platform);
    });

    it('runtime is "node" by default', () => {
      const ctx = detectRuntimeContext();
      expect(ctx.runtime).toBe('node');
    });

    it('deployment is "standalone" by default', () => {
      const ctx = detectRuntimeContext();
      expect(ctx.deployment).toBe('standalone');
    });

    it('env matches NODE_ENV when set', () => {
      const original = process.env['NODE_ENV'];
      try {
        process.env['NODE_ENV'] = 'production';
        expect(detectRuntimeContext().env).toBe('production');

        process.env['NODE_ENV'] = 'development';
        expect(detectRuntimeContext().env).toBe('development');

        process.env['NODE_ENV'] = 'test';
        expect(detectRuntimeContext().env).toBe('test');
      } finally {
        if (original === undefined) delete process.env['NODE_ENV'];
        else process.env['NODE_ENV'] = original;
      }
    });

    it('env defaults to "development" when NODE_ENV is unset', () => {
      const original = process.env['NODE_ENV'];
      try {
        delete process.env['NODE_ENV'];
        expect(detectRuntimeContext().env).toBe('development');
      } finally {
        if (original === undefined) delete process.env['NODE_ENV'];
        else process.env['NODE_ENV'] = original;
      }
    });
  });

  // ---- getRuntimeContext (singleton) ----

  describe('getRuntimeContext', () => {
    it('returns the same reference on multiple calls (cached)', () => {
      const a = getRuntimeContext();
      const b = getRuntimeContext();
      expect(a).toBe(b);
    });

    it('returns a fresh object after resetRuntimeContext', () => {
      const a = getRuntimeContext();
      resetRuntimeContext();
      const b = getRuntimeContext();
      expect(a).not.toBe(b);
      // Values should still be equivalent
      expect(a.os).toBe(b.os);
    });

    it('sees a NODE_ENV that is set after the context was first cached (#646, Workers [vars] bridge)', () => {
      const original = process.env['NODE_ENV'];
      try {
        process.env['NODE_ENV'] = 'development';
        const ctx = getRuntimeContext();
        expect(ctx.env).toBe('development');

        // The generated Worker entry copies `[vars]` into process.env on the first
        // request, long after decorator evaluation already read the context.
        process.env['NODE_ENV'] = 'production';
        expect(getRuntimeContext().env).toBe('production');
        expect(ctx.env).toBe('production');
      } finally {
        if (original === undefined) delete process.env['NODE_ENV'];
        else process.env['NODE_ENV'] = original;
      }
    });
  });

  // ---- entryAvailabilitySchema (Zod) ----

  describe('entryAvailabilitySchema', () => {
    it('parses a valid object', () => {
      const input = { os: ['darwin'], runtime: ['node'] };
      const result = entryAvailabilitySchema.parse(input);
      expect(result).toEqual(input);
    });

    it('parses an empty object', () => {
      const result = entryAvailabilitySchema.parse({});
      expect(result).toEqual({});
    });

    it('allows all fields to be optional', () => {
      const result = entryAvailabilitySchema.parse({ env: ['test'] });
      expect(result).toEqual({ env: ['test'] });
    });

    it('rejects non-string array values', () => {
      expect(() => entryAvailabilitySchema.parse({ os: 'darwin' })).toThrow();
      expect(() => entryAvailabilitySchema.parse({ os: [123] })).toThrow();
    });

    it('rejects empty strings in arrays', () => {
      expect(() => entryAvailabilitySchema.parse({ os: [''] })).toThrow();
    });

    it('refuses platform, removed in 2.0 (BC2-182), naming os', () => {
      expect(entryAvailabilitySchema.safeParse({ platform: ['darwin'] }).error?.issues[0]?.message).toBe(
        'availableWhen.platform is removed (BC2-182): use availableWhen.os',
      );
    });

    it('rejects unknown fields (strict mode)', () => {
      expect(() => entryAvailabilitySchema.parse({ os: ['darwin'], unknown: true })).toThrow();
    });
  });
});
