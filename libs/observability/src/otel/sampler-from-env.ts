import { diag } from '@opentelemetry/api';
import type * as SdkTrace from '@opentelemetry/sdk-trace';

/** The sampler classes of `@opentelemetry/sdk-trace`, which the caller loads (an optional peer). */
export type SdkTraceSamplers = Pick<
  typeof SdkTrace,
  'AlwaysOnSampler' | 'AlwaysOffSampler' | 'ParentBasedSampler' | 'TraceIdRatioBasedSampler'
>;

const DEFAULT_RATIO = 1;

function ratioFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env['OTEL_TRACES_SAMPLER_ARG']?.trim();
  const ratio = raw ? Number(raw) : NaN;
  if (Number.isNaN(ratio) || ratio < 0 || ratio > 1) {
    diag.error(
      `OTEL_TRACES_SAMPLER_ARG="${raw ?? ''}" is not a ratio between 0 and 1, defaulting to ${DEFAULT_RATIO}.`,
    );
    return DEFAULT_RATIO;
  }
  return ratio;
}

/**
 * The span sampler `OTEL_TRACES_SAMPLER` (and `OTEL_TRACES_SAMPLER_ARG` for a ratio) names, as OpenTelemetry's NodeSDK
 * reads them. A `TracerProvider` of `@opentelemetry/sdk-trace` 3 reads no environment, so a provider FrontMCP builds
 * itself passes this as its `sampler`. `undefined` when the variable is unset or unknown: the provider's default,
 * parent-based and always on.
 */
export function samplerFromEnv(
  sdkTrace: SdkTraceSamplers,
  // A browser bundle may define no `process`: no variables then
  env: NodeJS.ProcessEnv = typeof process === 'undefined' ? {} : process.env,
): SdkTrace.Sampler | undefined {
  const name = env['OTEL_TRACES_SAMPLER']?.trim();
  switch (name) {
    case undefined:
    case '':
      return undefined;
    case 'always_on':
      return new sdkTrace.AlwaysOnSampler();
    case 'always_off':
      return new sdkTrace.AlwaysOffSampler();
    case 'traceidratio':
      return new sdkTrace.TraceIdRatioBasedSampler(ratioFromEnv(env));
    case 'parentbased_always_on':
      return new sdkTrace.ParentBasedSampler({ root: new sdkTrace.AlwaysOnSampler() });
    case 'parentbased_always_off':
      return new sdkTrace.ParentBasedSampler({ root: new sdkTrace.AlwaysOffSampler() });
    case 'parentbased_traceidratio':
      return new sdkTrace.ParentBasedSampler({ root: new sdkTrace.TraceIdRatioBasedSampler(ratioFromEnv(env)) });
    default:
      diag.error(`Unknown OTEL_TRACES_SAMPLER value "${name}", using the default sampler.`);
      return undefined;
  }
}
