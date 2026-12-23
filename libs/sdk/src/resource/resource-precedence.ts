import type { ResourceEntry, ScopeEntry } from '../common';

type ServesUri = (scope: ScopeEntry, uri: string, params: Record<string, string>) => boolean;

const remoteContexts = new WeakSet<object>();
const servedUris = new WeakMap<object, ServesUri>();

/** Mark a context class whose reads a remote server answers: its resources serve the URIs that no other one does. */
export function markRemoteContext<T extends object>(contextClass: T): T {
  remoteContexts.add(contextClass);
  return contextClass;
}

/** Name the URIs a template of the SDK serves, when it matches more: a remote server's resource may serve the rest. */
export function serveOnly(template: object, servesUri: ServesUri): void {
  servedUris.set(template, servesUri);
}

export function isRemoteResource(resource: ResourceEntry): boolean {
  return remoteContexts.has(resource.record.provide as object);
}

/** Whether a template keeps a URI it matches from the remote resource that is listed under that URI. */
export function keepsUri(
  template: ResourceEntry,
  scope: ScopeEntry,
  uri: string,
  params: Record<string, string>,
): boolean {
  if (isRemoteResource(template)) return false;
  return servedUris.get(template.record.provide as object)?.(scope, uri, params) ?? true;
}
