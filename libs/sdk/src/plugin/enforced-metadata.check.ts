import { getMetadata } from '@frontmcp/di';

import type AgentRegistry from '../agent/agent.registry';
import type { AgentScope } from '../agent/agent.scope';
import { appIdOfEntry } from '../auth/app-grant';
import {
  FrontMcpPluginTokens,
  type AgentEntry,
  type FlowName,
  type HookEntry,
  type PluginType,
  type ResourceEntry,
  type ScopeEntry,
  type SkillEntry,
  type ToolEntry,
} from '../common';
import {
  describeMetadataEnforcer,
  getEnforcedMetadataKeys,
  isEnforcementRequested,
} from '../common/utils/enforced-metadata.utils';
import type HookRegistry from '../hooks/hook.registry';
import { hookClassOf } from '../hooks/hook.registry';
import type { JobRegistryInterface } from '../job/job.registry';
import type PromptRegistry from '../prompt/prompt.registry';
import type ResourceRegistry from '../resource/resource.registry';
import type SkillRegistry from '../skill/skill.registry';
import type ToolRegistry from '../tool/tool.registry';
import { normalizeTool } from '../tool/tool.utils';
import { appOwnerIdOf, hookOwnerIdOf } from '../utils/lineage.utils';
import type { WorkflowRegistryInterface } from '../workflow/workflow.registry';
import { normalizePlugin } from './plugin.utils';

/** The registries of one scope whose entries the check covers. */
export interface EnforcedMetadataScope {
  hooks: Pick<HookRegistry, 'getFlowHooksForOwner'>;
  tools: Pick<ToolRegistry, 'getTools' | 'lineageOf'>;
  resources: Pick<ResourceRegistry, 'getResources' | 'getResourceTemplates' | 'lineageOf'>;
  prompts: Pick<PromptRegistry, 'getPrompts' | 'lineageOf'>;
  agents: Pick<AgentRegistry, 'getAgents'>;
  skills: Pick<SkillRegistry, 'getSkills'> & Partial<Pick<SkillRegistry, 'lineageOf'>>;
}

/** Metadata keys a hook's plugin class declares with `@Plugin({ enforcesMetadata })`. */
export function keysEnforcedBy(hook: HookEntry): readonly string[] {
  const cls = hookClassOf(hook);
  if (typeof cls !== 'function') return [];
  const keys: unknown = getMetadata(FrontMcpPluginTokens.enforcesMetadata, cls);
  return Array.isArray(keys) ? (keys as string[]) : [];
}

/** Keys the plugins in a plugin list declare, nested plugins included. */
function keysEnforcedByPlugins(plugins: readonly PluginType[] | undefined, into = new Set<string>()): Set<string> {
  for (const plugin of plugins ?? []) {
    const { metadata } = normalizePlugin(plugin);
    for (const key of metadata.enforcesMetadata ?? []) into.add(key);
    keysEnforcedByPlugins(metadata.plugins, into);
  }
  return into;
}

/**
 * The metadata of the tools an agent can call: its private scope's tools (declared and contributed by
 * its plugins) once the agent is initialized, else the tools it declares.
 */
export function agentToolMetadata(agent: AgentEntry): ToolEntry['metadata'][] {
  const tools = (agent as { getAgentTools?: () => readonly ToolEntry[] }).getAgentTools?.();
  if (tools && tools.length > 0) return tools.map((tool) => tool.metadata);
  return (agent.metadata.tools ?? []).map((toolType) => normalizeTool(toolType).metadata);
}

/** The flows that serve an entry by name or URI: a plugin that gates it needs a hook on each. */
type ServingFlows = readonly [FlowName, ...FlowName[]];

const TOOL_FLOWS: ServingFlows = ['tools:call-tool'];
const RESOURCE_FLOWS: ServingFlows = ['resources:read-resource', 'resources:subscribe', 'completion:complete'];
const PROMPT_FLOWS: ServingFlows = ['prompts:get-prompt', 'completion:complete'];
/** An agent's model only reads the resources and gets the prompts of its private scope. */
const AGENT_RESOURCE_FLOWS: ServingFlows = ['resources:read-resource'];
const AGENT_PROMPT_FLOWS: ServingFlows = ['prompts:get-prompt'];

/** Whether the hooks of one flow enforce a key. */
type EnforcedIn = (flow: FlowName, key: string) => boolean;

/** An entry's requested keys that are not enforced in each of `flows`, with who enforces each, as startup-error lines. */
function problemsOf(label: string, metadata: unknown, flows: ServingFlows, isEnforcedIn: EnforcedIn): string[] {
  const fields = (metadata ?? {}) as Record<string, unknown>;
  return getEnforcedMetadataKeys().flatMap((key) => {
    if (!isEnforcementRequested(fields[key])) return [];
    const open = flows.filter((flow) => !isEnforcedIn(flow, key));
    if (open.length === 0) return [];
    const enforcer = describeMetadataEnforcer(key);
    // A plugin that covers the entry on some of its flows is installed: name the flows its hooks leave out
    const partly = open.length < flows.length ? `, with no hook on ${open.join(' and ')}` : '';
    return [`${label} declares '${key}'${enforcer ? ` (enforced by ${enforcer})` : ''}${partly}`];
  });
}

/**
 * Entries that declare metadata only a plugin enforces (`approval`, `featureFlag`, ...) while no hook
 * of a plugin that enforces it reaches them, as one line per entry and key.
 *
 * Coverage is read from the scope's hook registry the way the flows read it at request time: for
 * each entry, the hooks of every flow that serves it (`tools/call` for tools and agents;
 * `resources/read`, `resources/subscribe`, whose checks each update repeats, and completion for
 * resources and templates; `prompts/get` and completion for prompts; `skills:filter` for skills),
 * for the entry's hook owner. So a server-level plugin covers every entry, an app's plugin
 * covers its app, with `appliesTo: 'uncovered-apps'` the apps that have no instance of it, and with
 * `appliesTo: 'all-apps'` every app.
 * An agent's private scope is checked the same way against the hooks that scope's flows run: its own
 * tools (through its call-tool flow, so by no hook with `execution.useToolFlow: false`), the tools
 * its plugins contribute, its resources, prompts and nested agents, at any depth. Hidden entries are included.
 */
export function findUnenforcedMetadata(scope: EnforcedMetadataScope): string[] {
  return findUnenforcedInScope(scope, '', true);
}

/** The skills of an agent's private scope: it has none of its own (it reads the server's). */
const NO_SKILLS: EnforcedMetadataScope['skills'] = { getSkills: () => [] };

/**
 * {@link findUnenforcedMetadata} for one scope, its entries labelled after the agents they sit in
 * (`agentPath`); `toolsUseFlow` is false for the own tools of an agent that runs them directly.
 */
function findUnenforcedInScope(scope: EnforcedMetadataScope, agentPath: string, toolsUseFlow: boolean): string[] {
  const coveredBy = (ownerId: string | undefined) => coverageOf(scope.hooks, ownerId);
  const toolOwnerId = (tool: ToolEntry) => hookOwnerIdOf(scope.tools.lineageOf(tool) ?? [], tool.owner);

  const problems: string[] = [];
  const agentTools = new Set<ToolEntry>();

  for (const agent of scope.agents.getAgents(true)) {
    // `invoke_<agent>`, which the agent's `approval`, `featureFlag`... are copied onto (AgentInstance).
    const tool = (agent as { getToolInstance?: () => ToolEntry | null }).getToolInstance?.();
    if (tool) agentTools.add(tool);
    const ownerId = tool ? toolOwnerId(tool) : hookOwnerIdOf([], agent.owner);
    const agentLabel = `${agentPath}${agent.name}`;
    problems.push(...problemsOf(`Agent "${agentLabel}"`, agent.metadata, TOOL_FLOWS, coveredBy(ownerId)));

    const usesToolFlow = agent.metadata.execution?.useToolFlow !== false;
    const agentScope = (agent as { getAgentScope?: () => AgentScope | null }).getAgentScope?.();
    if (agentScope) {
      const { hooks, tools, resources, prompts, agents } = agentScope;
      const privateScope = { hooks, tools, resources, prompts, agents, skills: NO_SKILLS };
      problems.push(...findUnenforcedInScope(privateScope, `${agentLabel}.`, usesToolFlow));
      continue;
    }

    // Not initialized yet: the tools it declares, against the plugins it declares, and with
    // `execution.inheritPlugins` the hooks the server runs for the agent's owner.
    const agentPlugins = keysEnforcedByPlugins(agent.metadata.plugins);
    const inheritedPlugins: EnforcedIn =
      agent.metadata.execution?.inheritPlugins === true ? coveredBy(agent.owner.id) : () => false;
    for (const metadata of agentToolMetadata(agent)) {
      problems.push(
        ...problemsOf(
          `Tool "${agentLabel}.${metadata.name}"`,
          metadata,
          TOOL_FLOWS,
          (flow, key) => usesToolFlow && (agentPlugins.has(key) || inheritedPlugins(flow, key)),
        ),
      );
    }
  }

  for (const tool of scope.tools.getTools(true)) {
    if (agentTools.has(tool)) continue;
    const covered = toolsUseFlow ? coveredBy(toolOwnerId(tool)) : () => false;
    problems.push(...problemsOf(`Tool "${agentPath}${tool.name}"`, tool.metadata, TOOL_FLOWS, covered));
  }
  const isAgentScope = agentPath !== '';
  const resourceProblems = (kind: string, resource: ResourceEntry) =>
    problemsOf(
      `${kind} "${agentPath}${resource.name}"`,
      resource.metadata,
      isAgentScope ? AGENT_RESOURCE_FLOWS : RESOURCE_FLOWS,
      coveredBy(appOwnerIdOf(scope.resources.lineageOf(resource) ?? [], resource.owner)),
    );
  for (const resource of scope.resources.getResources(true)) {
    problems.push(...resourceProblems('Resource', resource));
  }
  for (const template of scope.resources.getResourceTemplates()) {
    problems.push(...resourceProblems('Resource template', template));
  }
  for (const prompt of scope.prompts.getPrompts(true)) {
    const ownerId = appOwnerIdOf(scope.prompts.lineageOf(prompt) ?? [], prompt.owner);
    const flows = isAgentScope ? AGENT_PROMPT_FLOWS : PROMPT_FLOWS;
    problems.push(...problemsOf(`Prompt "${agentPath}${prompt.name}"`, prompt.metadata, flows, coveredBy(ownerId)));
  }
  for (const skill of scope.skills.getSkills(true)) {
    problems.push(...unenforcedInSkill(scope, skill));
  }
  return problems;
}

/**
 * {@link findUnenforcedMetadata} for one skill. Every flow that serves a skill asks `skills:filter`, which gives an app's
 * hooks the skills they run for. The flow leaves out a skill with problems: one that an external provider serves, or
 * that was registered at run time, came after the check at startup.
 */
export function unenforcedInSkill(scope: Pick<EnforcedMetadataScope, 'hooks' | 'skills'>, skill: SkillEntry): string[] {
  const ownerId = appOwnerIdOf(scope.skills.lineageOf?.(skill) ?? [], skill.owner);
  return problemsOf(`Skill "${skill.name}"`, skill.metadata, ['skills:filter'], coverageOf(scope.hooks, ownerId));
}

/** Whether the hooks each flow runs for the entries of `ownerId` enforce a key. */
function coverageOf(hooks: EnforcedMetadataScope['hooks'], ownerId: string | undefined): EnforcedIn {
  return (flow, key) => hooks.getFlowHooksForOwner(flow, ownerId).some((hook) => keysEnforcedBy(hook).includes(key));
}

/**
 * {@link findUnenforcedMetadata} for jobs and workflows, which are registered after the other entries. A job is served by
 * `jobs:execute-job`, each attempt and workflow step; no flow serves a workflow by name, so no plugin gates one.
 */
export function findUnenforcedJobMetadata(
  scope: Pick<ScopeEntry, 'apps' | 'providers'> & Pick<EnforcedMetadataScope, 'hooks'>,
  jobs: Pick<JobRegistryInterface, 'getJobs'>,
  workflows: Pick<WorkflowRegistryInterface, 'getWorkflows'>,
): string[] {
  return [
    ...jobs.getJobs(true).flatMap((job) => {
      const covered = coverageOf(scope.hooks, appIdOfEntry(scope, job));
      return problemsOf(`Job "${job.name}"`, job.metadata, ['jobs:execute-job'], covered);
    }),
    ...workflows
      .getWorkflows(true)
      .flatMap(({ name, metadata }) => problemsOf(`Workflow "${name}"`, metadata, ['jobs:execute-job'], () => false)),
  ];
}
