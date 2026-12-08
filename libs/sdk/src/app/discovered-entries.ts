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
import { normalizeResource, normalizeResourceTemplate } from '../resource/resource.utils';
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
  try {
    return normalizeResource(entry).metadata.uri;
  } catch {
    return normalizeResourceTemplate(entry).metadata.uriTemplate;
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

/** The explicit entries, then the discovered ones whose name no explicit entry has; two discovered with one name fail. */
function merge<T>(kind: Kind, explicit: T[] | undefined, discovered: DiscoveredEntry<T>[] | undefined): T[] {
  const listed = explicit ?? [];
  if (!discovered?.length) return listed;
  const explicitNames = new Set(listed.map((entry) => nameOrRefuse(kind, entry)));
  const files = new Map<string, string>();
  const added: T[] = [];
  for (const { file, entry } of discovered) {
    const name = nameOrRefuse(kind, entry, file);
    const earlier = files.get(name);
    if (earlier) throw new DiscoveredEntryConflictError(kind, name, earlier, file);
    files.set(name, file);
    if (!explicitNames.has(name)) added.push(entry);
  }
  return [...listed, ...added];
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

/** The lists with every discovered entry appended, unchecked: for scans that only read entries' metadata. */
export function listsWithDiscovered<
  T extends { tools?: readonly unknown[]; resources?: readonly unknown[]; prompts?: readonly unknown[] },
>(metadata: T & { discover?: DiscoveredEntries }): T {
  const { discover } = metadata;
  if (!discover) return metadata;
  const entries = (list: DiscoveredEntry<unknown>[] | undefined) => (list ?? []).map(({ entry }) => entry);
  return {
    ...metadata,
    tools: [...(metadata.tools ?? []), ...entries(discover.tools)],
    resources: [...(metadata.resources ?? []), ...entries(discover.resources)],
    prompts: [...(metadata.prompts ?? []), ...entries(discover.prompts)],
  };
}
