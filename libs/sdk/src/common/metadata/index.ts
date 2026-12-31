// Re-export DI metadata types for backwards compatibility
// ProviderScope is an enum (has runtime value); ProviderMetadata (with `perEndpoint`) is ./provider.metadata's
export { ProviderScope } from '@frontmcp/di';

export * from './front-mcp.metadata';
export * from './output-policy';
export type { InputPolicy, InputUndeclaredKeysPolicy } from './input-policy';
export * from './enabled.metadata';
export * from './materialized.metadata';
export * from './flow.metadata';
export * from './hook.metadata';
export * from './app.metadata';
export * from './provider.metadata';
export * from './auth-provider.metadata';
export * from './adapter.metadata';
export * from './plugin.metadata';
export * from './tool.metadata';
export * from './files.metadata';
export * from './idempotency.metadata';
export * from './discover.metadata';
export * from './tool-ui.metadata';
export * from './resource.metadata';
export * from './prompt.metadata';
export * from './logger.metadata';
export * from './agent.metadata';
export * from './skill.metadata';
export * from './job.metadata';
export * from './workflow.metadata';
export * from './channel.metadata';
export * from './event.metadata';
export * from './app-filter.metadata';
export * from './remote-client.metadata';
export * from './remote-primitive.metadata';
export * from './duty.metadata';
export * from './duty.resolved';
export * from './worker.metadata';
export * from './worker.resolved';
export * from './http-route.metadata';
