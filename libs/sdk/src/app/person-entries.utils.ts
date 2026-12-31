/**
 * What the remote apps that people sign in at as themselves (`remoteAuth: { mode: 'enterprise' }`) list for one caller.
 * These entries are in no registry, where the calls of others would find them: each request asks for its caller's.
 */
import { isAnonymousSubject } from '@frontmcp/auth';
import type { AuthInfo } from '@frontmcp/protocol';
import { NAMESPACED_NAME_SEPARATOR } from '@frontmcp/utils';

import { isAppGranted, type AppGrantScope } from '../auth/app-grant';
import type { AppEntry, PromptEntry, ScopeEntry, ToolEntry } from '../common';
import { callerOf } from '../common/utils/issuer-subject.utils';
import type { ResourceMatch } from '../resource/resource-precedence';
import type { AppRemoteInstance, RemoteEntries } from './instances/app.remote.instance';

type PersonScope = AppGrantScope & Pick<ScopeEntry, 'providers' | 'logger'>;
type Caller = Partial<AuthInfo> | undefined;
type PersonalApp = AppEntry & Pick<AppRemoteInstance, 'signsInPeople' | 'entriesFor'>;

/** Everything these apps list for the caller; an app they are not signed in at, or not granted, gives nothing. */
export async function personEntriesOf(scope: PersonScope, caller: Caller): Promise<RemoteEntries> {
  const lists = await Promise.all(
    personalAppsOf(scope, caller).map((app) =>
      app.entriesFor(caller).catch((error: Error) => {
        scope.logger.debug(`Remote app ${app.id} lists nothing for this caller: ${error.message}`);
        return undefined;
      }),
    ),
  );
  const found = lists.filter((list) => list !== undefined);
  return {
    tools: found.flatMap(({ tools }) => tools),
    resources: found.flatMap(({ resources }) => resources),
    prompts: found.flatMap(({ prompts }) => prompts),
  };
}

/**
 * The tool of that name (`mail.send`, or with its app `mail.mail.send`) such an app lists for the caller.
 * @throws RemoteAuthError when the name is in the namespace of an app their sign-in failed at
 */
export async function findPersonTool(scope: PersonScope, name: string, caller: Caller): Promise<ToolEntry | undefined> {
  const lists = await listsNaming(scope, name, caller);
  return lists.flatMap(({ tools }) => tools).find((tool) => tool.name === name || tool.fullName === name);
}

/** {@link findPersonTool} for a prompt. */
export async function findPersonPrompt(
  scope: PersonScope,
  name: string,
  caller: Caller,
): Promise<PromptEntry | undefined> {
  const lists = await listsNaming(scope, name, caller);
  return lists.flatMap(({ prompts }) => prompts).find((prompt) => prompt.name === name || prompt.fullName === name);
}

/**
 * The resource or template such an app lists for the caller that serves the URI.
 * @throws RemoteAuthError when none does and their sign-in failed at an app, whose resources nobody knows then
 */
export async function findPersonResource(
  scope: PersonScope,
  uri: string,
  caller: Caller,
): Promise<ResourceMatch | undefined> {
  const lists = await Promise.allSettled(personalAppsOf(scope, caller).map((app) => app.entriesFor(caller)));
  const resources = lists.flatMap((list) => (list.status === 'fulfilled' ? list.value.resources : []));
  const exact = resources.find((resource) => resource.uri === uri);
  if (exact) return { instance: exact, params: {} };
  for (const instance of resources) {
    const match = instance.matchUri(uri);
    if (match.matches) return { instance, params: match.params };
  }
  const failed = lists.find((list) => list.status === 'rejected');
  if (failed) throw failed.reason;
  return undefined;
}

/** What the apps whose names begin like `name` list for the caller. */
function listsNaming(scope: PersonScope, name: string, caller: Caller): Promise<RemoteEntries[]> {
  const beginsLike = ({ id, metadata }: PersonalApp) => {
    const namespace = 'namespace' in metadata ? metadata.namespace : undefined;
    return [id, namespace || metadata.name].some((prefix) => name.startsWith(prefix + NAMESPACED_NAME_SEPARATOR));
  };
  const apps = personalAppsOf(scope, caller).filter(beginsLike);
  return Promise.all(apps.map((app) => app.entriesFor(caller)));
}

/** These apps, for a caller who may be told of them: an anonymous one is answered as if there were none. */
function personalAppsOf(scope: PersonScope, caller: Caller): PersonalApp[] {
  if (isAnonymousSubject(callerOf(caller)?.sub)) return [];
  return (scope.providers?.getRegistries('AppRegistry') ?? [])
    .flatMap((registry) => registry.getApps())
    .filter((app): app is PersonalApp => (app as Partial<PersonalApp>).signsInPeople === true)
    .filter((app) => isAppGranted(scope, app.id, caller));
}

/** The caller in the raw input of an entry's flow. */
export function callerOfInput(rawInput: unknown): Caller {
  return (rawInput as { ctx?: { authInfo?: Partial<AuthInfo> } } | undefined)?.ctx?.authInfo;
}
