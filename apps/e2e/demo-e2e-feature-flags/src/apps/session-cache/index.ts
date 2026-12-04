import { z } from '@frontmcp/lazy-zod';
import FeatureFlagPlugin, { type FeatureFlagAdapter, type FeatureFlagContext } from '@frontmcp/plugin-feature-flags';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

/** Answers every flag `true`, and counts how often it is asked. */
class CountingAdapter implements FeatureFlagAdapter {
  evaluations = 0;

  async initialize(): Promise<void> {
    // nothing to connect
  }

  async isEnabled(flagKey: string, context: FeatureFlagContext): Promise<boolean> {
    return (await this.evaluateFlags([flagKey], context)).get(flagKey) === true;
  }

  async getVariant(flagKey: string, context: FeatureFlagContext) {
    const enabled = await this.isEnabled(flagKey, context);
    return { name: enabled ? 'on' : 'off', value: enabled, enabled };
  }

  async evaluateFlags(flagKeys: string[], _context?: FeatureFlagContext): Promise<Map<string, boolean>> {
    this.evaluations += 1;
    return new Map(flagKeys.map((key) => [key, true]));
  }

  async destroy(): Promise<void> {
    // nothing to release
  }
}

const adapter = new CountingAdapter();

const outputSchema = z.object({ enabled: z.boolean(), evaluations: z.number() });

/** Reads a flag through `this.featureFlags`, and says how often the adapter has been asked so far. */
@Tool({
  name: 'session-cached-flag',
  description: 'Read a flag cached for the session, and the adapter evaluation count',
  inputSchema: {},
  outputSchema,
})
class SessionCachedFlagTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    const enabled = await this.featureFlags.isEnabled('cached-flag');
    return { enabled, evaluations: adapter.evaluations };
  }
}

/** A FeatureFlagPlugin with `cacheStrategy: 'session'`: an answer lasts the session, not one request. */
@App({
  name: 'session-cache',
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'custom',
      adapterInstance: adapter,
      cacheStrategy: 'session',
      cacheTtlMs: 60_000,
    }),
  ],
  tools: [SessionCachedFlagTool],
})
export class SessionCacheApp {}
