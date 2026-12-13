/**
 * `samplerFromEnv()`: the sampler `OTEL_TRACES_SAMPLER` names, which a `TracerProvider` of `@opentelemetry/sdk-trace` 3
 * no longer reads itself (`BasicTracerProvider` of 2.x did).
 */
import * as sdkTrace from '@opentelemetry/sdk-trace';

import { samplerFromEnv } from '../otel';

function named(env: NodeJS.ProcessEnv): string | undefined {
  return samplerFromEnv(sdkTrace, env)?.toString();
}

describe('samplerFromEnv', () => {
  it('keeps the default sampler when OTEL_TRACES_SAMPLER is unset or unknown', () => {
    expect(samplerFromEnv(sdkTrace, {})).toBeUndefined();
    expect(samplerFromEnv(sdkTrace, { OTEL_TRACES_SAMPLER: 'sometimes' })).toBeUndefined();
  });

  it.each([
    ['always_on', {}, 'AlwaysOnSampler'],
    ['always_off', {}, 'AlwaysOffSampler'],
    ['traceidratio', { OTEL_TRACES_SAMPLER_ARG: '0.25' }, 'TraceIdRatioBased{0.25}'],
    ['parentbased_always_on', {}, 'ParentBased{root=AlwaysOnSampler'],
    ['parentbased_always_off', {}, 'ParentBased{root=AlwaysOffSampler'],
    ['parentbased_traceidratio', { OTEL_TRACES_SAMPLER_ARG: '0.1' }, 'ParentBased{root=TraceIdRatioBased{0.1}'],
  ])('builds %s', (name, env, expected) => {
    expect(named({ OTEL_TRACES_SAMPLER: name, ...env })).toContain(expected);
  });

  it('samples every trace when the ratio is missing or outside 0 to 1', () => {
    expect(named({ OTEL_TRACES_SAMPLER: 'traceidratio' })).toBe('TraceIdRatioBased{1}');
    expect(named({ OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '1.5' })).toBe('TraceIdRatioBased{1}');
  });

  it('keeps the default sampler in a browser bundle that defines no process', () => {
    const saved = globalThis.process;
    let sampler: unknown = 'not run';
    expect(Reflect.deleteProperty(globalThis, 'process')).toBe(true);
    try {
      sampler = samplerFromEnv(sdkTrace);
    } catch (error) {
      sampler = error;
    } finally {
      globalThis.process = saved;
    }
    expect(sampler).toBeUndefined();
  });
});
