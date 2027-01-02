// common/types/options/__tests__/transport.options.spec.ts

import {
  expandProtocolConfig,
  persistenceConfigSchema,
  PROTOCOL_PRESETS,
  transportOptionsSchema,
  type TransportOptionsInput,
} from '../transport';
import { toLegacyProtocolFlags } from '../transport/schema';

// Helper to safely access redis properties (handles union type with Upstash)
function getRedisProperty<K extends string>(redis: unknown, key: K): unknown {
  if (!redis || typeof redis !== 'object') return undefined;
  return (redis as Record<string, unknown>)[key];
}

describe('persistenceConfigSchema', () => {
  describe('default values', () => {
    it('leaves defaultTtlMs unset so redis.defaultTtlMs can apply (resolved to 1 hour by TransportService)', () => {
      const result = persistenceConfigSchema.parse({});
      expect(result.defaultTtlMs).toBeUndefined();
    });
  });

  describe('optional redis config', () => {
    it('should accept persistence without redis', () => {
      const result = persistenceConfigSchema.safeParse({});
      expect(result.success).toBe(true);
    });

    it('should accept persistence with redis', () => {
      const result = persistenceConfigSchema.safeParse({
        redis: { host: 'localhost' },
      });
      expect(result.success).toBe(true);
    });

    it('should accept persistence with defaultTtlMs', () => {
      const result = persistenceConfigSchema.safeParse({
        defaultTtlMs: 7200000,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.defaultTtlMs).toBe(7200000);
      }
    });
  });

  describe('validation', () => {
    it('should reject negative defaultTtlMs', () => {
      const result = persistenceConfigSchema.safeParse({ defaultTtlMs: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject zero defaultTtlMs', () => {
      const result = persistenceConfigSchema.safeParse({ defaultTtlMs: 0 });
      expect(result.success).toBe(false);
    });
  });
});

describe('transportOptionsSchema', () => {
  describe('protocol preset defaults', () => {
    it('should default to legacy protocol preset', () => {
      const result = transportOptionsSchema.parse({});
      expect(result.protocol).toBe('legacy');
    });

    it('should accept protocol preset names', () => {
      const presets = ['modern', 'legacy', 'stateless-api', 'full'] as const;
      for (const preset of presets) {
        const result = transportOptionsSchema.parse({ protocol: preset });
        expect(result.protocol).toBe(preset);
      }
    });

    it('should accept custom protocol config', () => {
      const result = transportOptionsSchema.parse({
        protocol: { legacy: true, sse: true, streamable: false },
      });
      expect(result.protocol).toEqual({ legacy: true, sse: true, streamable: false });
    });
  });

  describe('sessionMode (removed in 2.0, BC2-053)', () => {
    it.each(['stateful', 'stateless', () => 'stateful' as const])('refuses sessionMode %p', (sessionMode) => {
      const parsed = transportOptionsSchema.safeParse({ sessionMode });

      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toContain('transport.sessionMode is removed (BC2-053)');
    });
  });

  describe('platform detection', () => {
    it('should accept platform detection config', () => {
      const result = transportOptionsSchema.parse({
        platformDetection: {
          customOnly: true,
          mappings: [{ pattern: 'test', platform: 'claude' }],
        },
      });
      expect(result.platformDetection?.customOnly).toBe(true);
    });
  });

  describe('persistence config', () => {
    it('should accept persistence config with redis', () => {
      const result = transportOptionsSchema.parse({
        persistence: {
          redis: { host: 'localhost' },
          defaultTtlMs: 7200000,
        },
      });
      expect(result.persistence).not.toBe(false);
      const persistence = result.persistence as { redis?: Record<string, unknown>; defaultTtlMs?: number };
      expect(getRedisProperty(persistence?.redis, 'host')).toBe('localhost');
      expect(persistence?.defaultTtlMs).toBe(7200000);
    });

    it('should accept persistence: false to explicitly disable', () => {
      const result = transportOptionsSchema.parse({
        persistence: false,
      });
      expect(result.persistence).toBe(false);
    });

    it('should accept empty persistence object', () => {
      const result = transportOptionsSchema.parse({
        persistence: {},
      });
      expect(result.persistence).toBeDefined();
      expect(result.persistence).not.toBe(false);
    });
  });

  describe('distributed mode', () => {
    it('should default distributedMode to false', () => {
      const result = transportOptionsSchema.parse({});
      expect(result.distributedMode).toBe(false);
    });

    it('should accept distributedMode: true', () => {
      const result = transportOptionsSchema.parse({ distributedMode: true });
      expect(result.distributedMode).toBe(true);
    });

    it('should accept distributedMode: auto', () => {
      const result = transportOptionsSchema.parse({ distributedMode: 'auto' });
      expect(result.distributedMode).toBe('auto');
    });

    it('should accept providerCaching option', () => {
      const result = transportOptionsSchema.parse({ providerCaching: false });
      expect(result.providerCaching).toBe(false);
    });
  });

  describe('stream keep-alive', () => {
    it('leaves sse unset by default, so the streams use the 15 s default', () => {
      expect(transportOptionsSchema.parse({}).sse).toBeUndefined();
    });

    it('accepts an interval, 0 and false for sse.heartbeatMs', () => {
      expect(transportOptionsSchema.parse({ sse: { heartbeatMs: 20_000 } }).sse).toEqual({ heartbeatMs: 20_000 });
      expect(transportOptionsSchema.parse({ sse: { heartbeatMs: 0 } }).sse).toEqual({ heartbeatMs: 0 });
      expect(transportOptionsSchema.parse({ sse: { heartbeatMs: false } }).sse).toEqual({ heartbeatMs: false });
    });

    it('accepts a positive whole sessions.maxClientDataBytes, and nothing else', () => {
      const sessions = { maxClientDataBytes: 8_000 };
      expect(transportOptionsSchema.parse({ sessions }).sessions).toEqual(sessions);
      for (const maxClientDataBytes of [0, -1, 1.5, false, '8kb']) {
        expect(transportOptionsSchema.safeParse({ sessions: { maxClientDataBytes } }).success).toBe(false);
      }
    });

    it('accepts the limits of the streams, and false for no limit', () => {
      const limits = {
        maxUnsentBytes: 1_048_576,
        maxUnsentBytesTotal: 67_108_864,
        minBytesPerSecond: 1_024,
        stallTimeoutMs: 60_000,
      };
      expect(transportOptionsSchema.parse({ sse: limits }).sse).toEqual(limits);
      const none = {
        maxUnsentBytes: false,
        maxUnsentBytesTotal: false,
        minBytesPerSecond: false,
        stallTimeoutMs: false,
      };
      expect(transportOptionsSchema.parse({ sse: none }).sse).toEqual(none);
    });

    it('refuses a limit that is none a stream can keep', () => {
      for (const maxUnsentBytes of [0, -1, 1.5, true, '4mb']) {
        expect(transportOptionsSchema.safeParse({ sse: { maxUnsentBytes } }).success).toBe(false);
      }
      for (const maxUnsentBytesTotal of [0, -1, 1.5, true]) {
        expect(transportOptionsSchema.safeParse({ sse: { maxUnsentBytesTotal } }).success).toBe(false);
      }
      for (const minBytesPerSecond of [-1, true, '8kb']) {
        expect(transportOptionsSchema.safeParse({ sse: { minBytesPerSecond } }).success).toBe(false);
      }
      for (const stallTimeoutMs of [-1, 1.5, true, 2_147_483_648]) {
        expect(transportOptionsSchema.safeParse({ sse: { stallTimeoutMs } }).success).toBe(false);
      }
    });

    it('refuses a negative or fractional sse.heartbeatMs', () => {
      expect(transportOptionsSchema.safeParse({ sse: { heartbeatMs: -1 } }).success).toBe(false);
      expect(transportOptionsSchema.safeParse({ sse: { heartbeatMs: 1.5 } }).success).toBe(false);
      expect(transportOptionsSchema.safeParse({ sse: { heartbeatMs: true } }).success).toBe(false);
    });

    it('refuses an sse.heartbeatMs longer than a timer keeps, which would fire every 1 ms', () => {
      expect(transportOptionsSchema.parse({ sse: { heartbeatMs: 2_147_483_647 } }).sse).toEqual({
        heartbeatMs: 2_147_483_647,
      });
      const tooLong = transportOptionsSchema.safeParse({ sse: { heartbeatMs: 2_592_000_000 } });
      expect(tooLong.success).toBe(false);
      expect(tooLong.error?.issues[0]?.message).toContain('at most 2147483647 ms');
    });
  });

  describe('full config', () => {
    it('should parse complete transport config with protocol preset', () => {
      const input: TransportOptionsInput = {
        platformDetection: { customOnly: false },
        protocol: 'legacy',
        persistence: {
          redis: { host: 'redis.example.com', port: 6380 },
        },
        distributedMode: 'auto',
        providerCaching: false,
      };

      const result = transportOptionsSchema.parse(input);

      expect(result.protocol).toBe('legacy');
      expect(result.persistence).not.toBe(false);
      expect(result.distributedMode).toBe('auto');
      expect(result.providerCaching).toBe(false);
    });

    it('should parse complete transport config with custom protocol', () => {
      const input: TransportOptionsInput = {
        protocol: {
          sse: true,
          streamable: true,
          json: true,
          stateless: true,
          legacy: true,
          strictSession: false,
        },
      };

      const result = transportOptionsSchema.parse(input);

      expect(result.protocol).toEqual({
        sse: true,
        streamable: true,
        json: true,
        stateless: true,
        legacy: true,
        strictSession: false,
      });
    });
  });
});

describe('expandProtocolConfig', () => {
  it('should return legacy preset for undefined', () => {
    const result = expandProtocolConfig(undefined);
    expect(result).toEqual(PROTOCOL_PRESETS.legacy);
  });

  it('should expand modern preset', () => {
    const result = expandProtocolConfig('modern');
    expect(result).toEqual({
      sse: true,
      streamable: true,
      json: false,
      stateless: false,
      legacy: false,
      strictSession: true,
    });
  });

  it('should expand legacy preset', () => {
    const result = expandProtocolConfig('legacy');
    expect(result).toEqual({
      sse: true,
      streamable: true,
      json: false,
      stateless: false,
      legacy: true,
      strictSession: true,
    });
  });

  it('should expand stateless-api preset', () => {
    const result = expandProtocolConfig('stateless-api');
    expect(result).toEqual({
      sse: false,
      streamable: false,
      json: false,
      stateless: true,
      legacy: false,
      strictSession: false,
    });
  });

  it('should expand full preset', () => {
    const result = expandProtocolConfig('full');
    expect(result).toEqual({
      sse: true,
      streamable: true,
      json: true,
      stateless: true,
      legacy: true,
      strictSession: false,
    });
  });

  it('should merge custom config with legacy defaults', () => {
    const result = expandProtocolConfig({ json: true });
    expect(result).toEqual({
      sse: true,
      streamable: true,
      json: true,
      stateless: false,
      legacy: true,
      strictSession: true,
    });
  });

  it('should use all custom values when provided', () => {
    const result = expandProtocolConfig({
      sse: false,
      streamable: false,
      json: true,
      stateless: true,
      legacy: false,
      strictSession: false,
    });
    expect(result).toEqual({
      sse: false,
      streamable: false,
      json: true,
      stateless: true,
      legacy: false,
      strictSession: false,
    });
  });
});

describe('toLegacyProtocolFlags', () => {
  it('should convert modern preset to legacy flags', () => {
    const result = toLegacyProtocolFlags('modern');
    expect(result).toEqual({
      enableLegacySSE: false,
      enableSseListener: true,
      enableStreamableHttp: true,
      enableStatelessHttp: false,
      enableStatefulHttp: false,
      requireSessionForStreamable: true,
    });
  });

  it('should convert legacy preset to legacy flags', () => {
    const result = toLegacyProtocolFlags('legacy');
    expect(result).toEqual({
      enableLegacySSE: true,
      enableSseListener: true,
      enableStreamableHttp: true,
      enableStatelessHttp: false,
      enableStatefulHttp: false,
      requireSessionForStreamable: true,
    });
  });

  it('should convert undefined (defaults to legacy) to legacy flags', () => {
    const result = toLegacyProtocolFlags(undefined);
    expect(result).toEqual({
      enableLegacySSE: true,
      enableSseListener: true,
      enableStreamableHttp: true,
      enableStatelessHttp: false,
      enableStatefulHttp: false,
      requireSessionForStreamable: true,
    });
  });

  it('should convert custom protocol config to legacy flags', () => {
    const result = toLegacyProtocolFlags({
      sse: false,
      streamable: false,
      json: true,
      stateless: true,
      legacy: true,
      strictSession: false,
    });
    expect(result).toEqual({
      enableLegacySSE: true,
      enableSseListener: false,
      enableStreamableHttp: false,
      enableStatelessHttp: true,
      enableStatefulHttp: true,
      requireSessionForStreamable: false,
    });
  });

  it('should convert stateless-api preset to legacy flags', () => {
    const result = toLegacyProtocolFlags('stateless-api');
    expect(result).toEqual({
      enableLegacySSE: false,
      enableSseListener: false,
      enableStreamableHttp: false,
      enableStatelessHttp: true,
      enableStatefulHttp: false,
      requireSessionForStreamable: false,
    });
  });

  it('should convert full preset to legacy flags', () => {
    const result = toLegacyProtocolFlags('full');
    expect(result).toEqual({
      enableLegacySSE: true,
      enableSseListener: true,
      enableStreamableHttp: true,
      enableStatelessHttp: true,
      enableStatefulHttp: true,
      requireSessionForStreamable: false,
    });
  });
});
