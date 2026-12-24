import type { ResourceEntry, ScopeEntry } from '../common';
import type ResourceRegistry from './resource.registry';

type ServesUri<Answer> = (scope: ScopeEntry, uri: string, params: Record<string, string>) => Answer;

/** `lookUp` answers for what only a source outside the server knows, such as an external skills provider. */
interface ServedUris {
  serves: ServesUri<boolean>;
  lookUp?: ServesUri<Promise<boolean>>;
}

export interface ResourceMatch {
  instance: ResourceEntry;
  params: Record<string, string>;
}

const remoteContexts = new WeakSet<object>();
const servedUris = new WeakMap<object, ServedUris>();

/** Mark a context class whose reads a remote server answers: its resources serve the URIs that no other one does. */
export function markRemoteContext<T extends object>(contextClass: T): T {
  remoteContexts.add(contextClass);
  return contextClass;
}

/** Name the URIs a template of the SDK serves, when it matches more: another resource or template may serve the rest. */
export function serveOnly(template: object, uris: ServedUris): void {
  servedUris.set(template, uris);
}

export function isRemoteResource(resource: ResourceEntry): boolean {
  return remoteContexts.has(resource.record.provide as object);
}

const servedUrisOf = (template: ResourceEntry) => servedUris.get(template.record.provide as object);

/** Whether a template keeps a URI it matches from the remote resource that is listed under that URI. */
export function keepsUri({ instance, params }: ResourceMatch, uri: string): boolean {
  if (isRemoteResource(instance)) return false;
  return servedUrisOf(instance)?.serves(instance.providers.getActiveScope(), uri, params) ?? true;
}

/**
 * `findResourceForUri` for a request. `loadRemote` lists what the remote servers have when no resource of this server
 * serves the URI, and a template that has to look up what it serves comes before a remote resource.
 */
export async function resolveResourceForUri(
  resources: Pick<ResourceRegistry, 'findResourceForUri' | 'matchTemplatesByUri'>,
  uri: string,
  loadRemote?: () => Promise<unknown>,
): Promise<ResourceMatch | undefined> {
  let found = resources.findResourceForUri(uri);
  if (found && keepsUri(found, uri)) return found;
  if (loadRemote && !(found && isRemoteResource(found.instance))) {
    await loadRemote();
    found = resources.findResourceForUri(uri);
  }
  if (!found || !isRemoteResource(found.instance)) return found;
  for (const match of resources.matchTemplatesByUri(uri)) {
    const lookUp = servedUrisOf(match.instance)?.lookUp;
    if (await lookUp?.(match.instance.providers.getActiveScope(), uri, match.params)) return match;
  }
  return found;
}
