import type { ResourceEntry, ToolEntry } from '../common';

/** The remote server that answers for each context class. */
const remoteContexts = new WeakMap<object, string>();

/** The templates that the SDK registers for these match more URIs than it serves. */
const SCHEMES_OF_THE_SDK = ['skill:', 'ui:'];

/**
 * Marks a context class whose calls or reads the remote server `server` answers: its resources serve the URIs that no
 * other one does.
 */
export function markRemoteContext<T extends object>(contextClass: T, server: string): T {
  remoteContexts.set(contextClass, server);
  return contextClass;
}

/** The remote server that answers for a tool or a resource, or `undefined` for one of this server. */
export function remoteServerOf(entry: Pick<ResourceEntry | ToolEntry, 'record'>): string | undefined {
  return remoteContexts.get(entry.record?.provide as object);
}

export function isRemoteResource(resource: ResourceEntry): boolean {
  return remoteServerOf(resource) !== undefined;
}

/** Whether a template keeps a URI that it matches from the remote resource that is listed under that URI. */
export function keepsUri(template: ResourceEntry, uri: string): boolean {
  return !isRemoteResource(template) && !SCHEMES_OF_THE_SDK.some((scheme) => uri.toLowerCase().startsWith(scheme));
}
