import {
  FrontMcpPromptTokens,
  FrontMcpResourceTemplateTokens,
  FrontMcpResourceTokens,
  FrontMcpToolTokens,
  type DiscoveredEntries,
  type DiscoveredEntry,
  type PromptType,
  type ResourceType,
  type ToolType,
} from '../common';
import { DiscoveredEntryConflictError, InvalidDiscoveredEntryError } from '../errors/discovery.errors';
import { normalizePrompt } from '../prompt/prompt.utils';
import { isResourceTemplate, normalizeResource, normalizeResourceTemplate } from '../resource/resource.utils';
import { normalizeTool } from '../tool/tool.utils';

type Kind = 'tool' | 'resource' | 'prompt';

const TYPE_TOKENS: Record<Kind, symbol[]> = {
  tool: [FrontMcpToolTokens.type],
  resource: [FrontMcpResourceTokens.type, FrontMcpResourceTemplateTokens.type],
  prompt: [FrontMcpPromptTokens.type],
};

/** Whether a function is a decorated class or a builder function of `kind`: a class of another kind is not. */
function isOfKind(kind: Kind, entry: unknown): boolean {
  if (typeof entry !== 'function') return true;
  return TYPE_TOKENS[kind].some(
    (token) =>
      (entry as unknown as Record<symbol, unknown>)[token] !== undefined ||
      Reflect.getMetadata(token, entry) !== undefined,
  );
}

function nameOf(kind: Kind, entry: unknown): string {
  if (!isOfKind(kind, entry)) throw new Error(`it is not decorated as a ${kind}`);
  if (kind === 'tool') return normalizeTool(entry).metadata.name;
  if (kind === 'prompt') return normalizePrompt(entry).metadata.name;
  if (isResourceTemplate(entry)) return normalizeResourceTemplate(entry).metadata.uriTemplate;
  return normalizeResource(entry).metadata.uri;
}

/** An entry's name, or undefined when it has none to read. */
function nameIfAny(kind: Kind, entry: unknown): string | undefined {
  try {
    return nameOf(kind, entry);
  } catch {
    return undefined;
  }
}

function nameOrRefuse(kind: Kind, entry: unknown, file?: string): string {
  try {
    const name: unknown = nameOf(kind, entry);
    if (typeof name !== 'string' || name === '') throw new Error(`it declares no ${kind} name`);
    return name;
  } catch (error) {
    if (!file) throw error;
    throw new InvalidDiscoveredEntryError(kind, file, error instanceof Error ? error.message : String(error));
  }
}

/**
 * The explicit entries, then the discovered ones whose name no explicit entry has; two discovered with one name fail,
 * unless an explicit entry has that name.
 */
function merge<T>(kind: Kind, explicit: T[] | undefined, discovered: DiscoveredEntry<T>[] | undefined): T[] {
  const listed = explicit ?? [];
  if (!discovered?.length) return listed;
  const explicitNames = new Set(listed.map((entry) => nameOrRefuse(kind, entry)));
  const files = new Map<string, string>();
  const added: T[] = [];
  for (const { file, entry } of discovered) {
    const name = nameOrRefuse(kind, entry, file);
    if (explicitNames.has(name)) continue;
    const earlier = files.get(name);
    if (earlier) throw new DiscoveredEntryConflictError(kind, name, earlier, file);
    files.set(name, file);
    added.push(entry);
  }
  return [...listed, ...added];
}

/** The discovered entries no explicit entry overrides, unchecked: one without a readable name is kept. */
function notOverridden(
  kind: Kind,
  explicit: readonly unknown[] | undefined,
  discovered: DiscoveredEntry<unknown>[] | undefined,
) {
  const explicitNames = new Set((explicit ?? []).map((entry) => nameIfAny(kind, entry)));
  return (discovered ?? [])
    .map(({ entry }) => entry)
    .filter((entry) => {
      const name = nameIfAny(kind, entry);
      return name === undefined || !explicitNames.has(name);
    });
}

/** An app's tools, resources and prompts with its discovered entries added; explicit lists win on a name. */
export function withDiscoveredEntries(metadata: {
  tools?: ToolType[];
  resources?: ResourceType[];
  prompts?: PromptType[];
  discover?: DiscoveredEntries;
}): { tools: ToolType[]; resources: ResourceType[]; prompts: PromptType[] } {
  const { discover } = metadata;
  return {
    tools: merge('tool', metadata.tools, discover?.tools),
    resources: merge('resource', metadata.resources, discover?.resources),
    prompts: merge('prompt', metadata.prompts, discover?.prompts),
  };
}

/**
 * The lists with the discovered entries no explicit entry overrides appended, unchecked: for scans that only read
 * entries' metadata.
 */
export function listsWithDiscovered<
  T extends { tools?: readonly unknown[]; resources?: readonly unknown[]; prompts?: readonly unknown[] },
>(metadata: T & { discover?: DiscoveredEntries }): T {
  const { discover } = metadata;
  if (!discover) return metadata;
  return {
    ...metadata,
    tools: [...(metadata.tools ?? []), ...notOverridden('tool', metadata.tools, discover.tools)],
    resources: [...(metadata.resources ?? []), ...notOverridden('resource', metadata.resources, discover.resources)],
    prompts: [...(metadata.prompts ?? []), ...notOverridden('prompt', metadata.prompts, discover.prompts)],
  };
}
