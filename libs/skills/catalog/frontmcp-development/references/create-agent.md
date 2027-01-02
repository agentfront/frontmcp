---
name: create-agent
description: Create autonomous AI agents that use LLM reasoning to plan and invoke inner tools
---

# Creating an Autonomous Agent

Agents are autonomous AI entities that use an LLM to reason, plan, and invoke inner tools to accomplish goals. In FrontMCP, agents are TypeScript classes that extend `AgentContext`, decorated with `@Agent`, and registered on a `@FrontMcp` server or inside an `@App`.

## When to Use This Skill

### Must Use

- Building an autonomous AI entity that uses LLM reasoning to decide which tools to call
- Orchestrating multi-step workflows where the agent plans, acts, and iterates toward a goal
- Creating multi-agent swarms where peers can discover and call each other via the LLM

### Recommended

- Performing complex tasks that require chaining multiple inner tools with LLM-driven decisions
- Implementing structured multi-pass review (security pass, quality pass, synthesis)
- Composing nested sub-agents with different LLM configs for specialized subtasks

### Skip When

- You need a direct, deterministic function that executes a single action (see `create-tool`)
- You are building a reusable conversation template without autonomous execution (see `create-prompt`)
- You only need to expose readable data at a URI (see `create-resource`)

> **Decision:** Use this skill when the task requires autonomous LLM-driven reasoning, tool invocation, and iterative planning -- not a single deterministic action.

### @Agent vs @Tool Quick Comparison

| Aspect          | @Agent                          | @Tool                        |
| --------------- | ------------------------------- | ---------------------------- |
| Execution       | Autonomous LLM loop             | Direct function call         |
| Decision making | LLM chooses what to do          | Caller decides               |
| Inner tools     | Has its own tools it can invoke | No inner tools               |
| Use case        | Complex, multi-step workflows   | Single, well-defined actions |

## Class-Based Pattern

Create a class extending `AgentContext<In, Out>` and optionally override the `execute(input: In): Promise<Out>` method. The `@Agent` decorator requires `name`, `description`, and `llm` configuration.

```typescript
import { Agent, AgentContext, z } from '@frontmcp/sdk';

@Agent({
  name: 'code_reviewer',
  description: 'Reviews code changes and provides feedback',
  llm: {
    provider: 'anthropic', // Any supported provider — 'anthropic', 'openai', etc.
    model: 'claude-sonnet-4-20250514', // Any supported model for the chosen provider
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    diff: z.string().describe('The code diff to review'),
    language: z.string().optional().describe('Programming language'),
  },
  systemInstructions: 'You are an expert code reviewer. Focus on correctness, performance, and maintainability.',
})
class CodeReviewerAgent extends AgentContext {
  async execute(input: { diff: string; language?: string }) {
    // Default behavior: runs the agent loop automatically
    // The agent will use its LLM to analyze the diff and produce a review
    return super.execute(input);
  }
}
```

### Available Context Methods and Properties

`AgentContext` extends `ExecutionContextBase`, which provides:

**Agent-Specific Methods:**

- `execute(input: In): Promise<Out>` -- the main method; default runs the agent loop
- `completion(prompt: AgentPrompt, tools?, options?): Promise<AgentCompletion>` -- make a single LLM call; every completion of the default loop goes through it, with `options` from `completionOptions()`
- `completionOptions(): AgentCompletionOptions` -- (protected) the options the loop passes to every completion: `llm.temperature` and `llm.maxTokens` when set, else `{}`
- `streamCompletion(prompt: AgentPrompt, options?): AsyncIterable<AgentCompletionChunk>` -- stream an LLM response
- `executeTool(name, args): Promise<unknown>` -- (protected) run one of the tools the model is offered; every model tool call goes through it, so an override sees them all
- `invokeAgent(agentId, input): Promise<unknown>` -- (protected) call a nested agent, or a swarm agent this agent sees, and get its output
- `this.callTool(name, args?)` -- call a tool through its flow: the agent's own tools and nested agents' `invoke_<id>` tools first, then the server's

**Inherited Methods:**

- `this.get(token)` -- resolve a dependency from DI (throws if not found)
- `this.tryGet(token)` -- resolve a dependency from DI (returns `undefined` if not found)
- `this.fail(err)` -- abort execution, triggers error flow (never returns)
- `this.mark(stage)` -- set the active execution stage for debugging/tracking
- `this.fetch(input, init?)` -- HTTP fetch with context propagation
- `this.notify(message, level?)` -- send a log-level notification to the client, on the calling request's response stream (under MCP 2026-07-28 when the request asks for a log level, else once the session set one)
- `this.progress(progress, total?, message?)` -- send a progress notification to the client, on the calling request's response stream (needs the request's `progressToken`)

**Properties:**

- `this.input` -- the validated input object
- `this.output` -- the output (available after execute)
- `this.llmAdapter` -- the configured LLM adapter instance
- `this.signal` -- aborts when the call is cancelled or fails, a timeout included; the tools the model calls get it too, so a persistent question they wait on stops waiting. `timeout.executeMs` bounds the call; `execution.timeout` bounds the default run loop, and the call too when `timeout.executeMs` is unset, so an `execute()` override with `timeout.executeMs` set is bounded by `timeout.executeMs` alone
- `this.toolDefinitions` -- definitions of inner tools available to the agent
- `this.toolExecutor` -- executor for invoking inner tools
- `this.metadata` -- the options given to `@Agent`, with defaults applied (there is no `this.options`)
- `this.scope` -- the current scope instance
- `this.context` -- the execution context

## LLM Configuration

The `llm` field is required and configures which LLM provider and model the agent uses.

```typescript
@Agent({
  name: 'my_agent',
  description: 'An agent with LLM config',
  llm: {
    provider: 'anthropic',          // 'anthropic' or 'openai'
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' }, // read from env var
  },
})
```

The `apiKey` field accepts either an object `{ env: 'ENV_VAR_NAME' }` to read from environment variables, or a string value directly (not recommended for production).

`maxTokens` caps each reply. A final reply cut off at that limit (`finishReason: 'length'`) is still the agent's answer, but the run logs a warning and its result has `truncated: true`; raise `maxTokens` when you see it. A tool call cut off at the limit, or whose arguments are no JSON object, is not run: the model is told that it failed and can send it again. An adapter of your own marks such a call with `argumentsError`.

```typescript
// OpenAI example
llm: {
  provider: 'openai',
  model: 'gpt-4o',
  apiKey: { env: 'OPENAI_API_KEY' },
},
```

## Invocation and Hooks

Calling `invoke_<agent>` runs `tools:call-tool` for the agent's tool (the agent's `authorities`, `rateLimit`, `concurrency`, `timeout` and plugin fields apply there), then `agents:call-agent`, which runs the agent. Hooks on agent invocation run in that flow: `AgentCallHook` in a plugin, or `@AgentCallHook.Will(...)` / `.Did(...)` methods on the agent class. `this.context` and `CONTEXT`-scoped providers are available inside the agent, including a custom `execute()`. When two apps each have an agent with the same id, `<app>.invoke_<id>` runs the agent of that app.

## Custom execute() vs Default Agent Loop

By default, calling `execute()` runs the full agent loop: the LLM receives the input plus system instructions, decides which inner tools to call, processes results, and iterates until it produces a final answer.

Override `execute()` when you need custom orchestration logic:

```typescript
@Agent({
  name: 'structured_reviewer',
  description: 'Reviews code with a structured multi-pass approach',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    code: z.string().describe('Source code to review'),
  },
  outputSchema: {
    issues: z.array(
      z.object({
        severity: z.enum(['error', 'warning', 'info']),
        line: z.number(),
        message: z.string(),
      }),
    ),
    summary: z.string(),
  },
})
class StructuredReviewerAgent extends AgentContext {
  async execute(input: { code: string }) {
    this.mark('security-pass');
    const securityReview = await this.completion({
      messages: [{ role: 'user', content: `Review this code for security issues:\n${input.code}` }],
    });

    this.mark('quality-pass');
    const qualityReview = await this.completion({
      messages: [{ role: 'user', content: `Review this code for quality issues:\n${input.code}` }],
    });

    this.mark('synthesis');
    const finalReview = await this.completion({
      messages: [
        {
          role: 'user',
          content: `Combine these reviews into a structured report:\nSecurity: ${securityReview.content}\nQuality: ${qualityReview.content}`,
        },
      ],
    });

    return JSON.parse(finalReview.content);
  }
}
```

## completion() and streamCompletion()

Use `completion()` for a single LLM call that returns the full response, and `streamCompletion()` for streaming responses token by token.

```typescript
@Agent({
  name: 'summarizer',
  description: 'Summarizes text using LLM',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    text: z.string().describe('Text to summarize'),
  },
})
class SummarizerAgent extends AgentContext {
  async execute(input: { text: string }) {
    // Single completion call
    const result = await this.completion(
      {
        messages: [{ role: 'user', content: `Summarize this text:\n${input.text}` }],
      },
      {
        maxTokens: 500,
        temperature: 0.3,
      },
    );

    return result.content;
  }
}
```

Streaming example:

```typescript
async execute(input: { text: string }) {
  const stream = this.streamCompletion({
    messages: [{ role: 'user', content: `Analyze this text:\n${input.text}` }],
  });

  let fullResponse = '';
  for await (const chunk of stream) {
    fullResponse += chunk.delta;
    await this.notify(`Processing: ${fullResponse.length} chars`, 'debug');
  }

  return fullResponse;
}
```

## Inner Tools

The `tools` array in `@Agent` metadata defines tools that the agent itself can invoke during its reasoning loop. These are NOT exposed to external callers -- they are private to the agent.

```typescript
import { Agent, AgentContext, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'fetch_pr',
  description: 'Fetch pull request details from GitHub',
  inputSchema: {
    owner: z.string(),
    repo: z.string(),
    number: z.number(),
  },
})
class FetchPRTool extends ToolContext {
  async execute(input: { owner: string; repo: string; number: number }) {
    const response = await this.fetch(
      `https://api.github.com/repos/${input.owner}/${input.repo}/pulls/${input.number}`,
    );
    return response.json();
  }
}

@Tool({
  name: 'post_review_comment',
  description: 'Post a review comment on a PR',
  inputSchema: {
    owner: z.string(),
    repo: z.string(),
    number: z.number(),
    body: z.string(),
  },
})
class PostReviewCommentTool extends ToolContext {
  async execute(input: { owner: string; repo: string; number: number; body: string }) {
    await this.fetch(`https://api.github.com/repos/${input.owner}/${input.repo}/pulls/${input.number}/reviews`, {
      method: 'POST',
      body: JSON.stringify({ body: input.body, event: 'COMMENT' }),
    });
    return 'Comment posted';
  }
}

@Agent({
  name: 'pr_reviewer',
  description: 'Autonomously reviews GitHub pull requests',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    owner: z.string().describe('Repository owner'),
    repo: z.string().describe('Repository name'),
    prNumber: z.number().describe('PR number to review'),
  },
  systemInstructions: 'You are a senior code reviewer. Fetch the PR, analyze changes, and post a thorough review.',
  tools: [FetchPRTool, PostReviewCommentTool], // Inner tools the agent can use
})
class PRReviewerAgent extends AgentContext {
  // Default execute() runs the agent loop.
  // The agent will autonomously call FetchPRTool, analyze the diff,
  // and call PostReviewCommentTool to leave a review.
}
```

## Exports

`exports` shares some of the agent's own resources, prompts and providers with the scope it is registered in (the server, or its parent agent). There is no `exports.tools`: an agent's tools are private to its model, and `exports: { tools }` is refused when the agent is decorated. Register a tool clients should call in the app's `tools`.

```typescript
@Agent({
  name: 'data_pipeline',
  description: 'Data processing pipeline agent',
  llm: {
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: { env: 'OPENAI_API_KEY' },
  },
  tools: [ExtractTool, TransformTool, LoadTool], // The agent's model uses these
  providers: [WarehouseClient],
  resources: [PipelineStatusResource],
  prompts: [PipelineReportPrompt],
  exports: {
    resources: '*', // listed in resources/list, read with resources/read
    prompts: [PipelineReportPrompt], // listed in prompts/list, got with prompts/get
    providers: [WarehouseClient], // the app's tools can use this.get(WarehouseClient)
  },
})
class DataPipelineAgent extends AgentContext {}
```

Each export must be one of the agent's own `resources`, `prompts` or `providers`; otherwise the server refuses to start with `AgentConfigurationError`.

## Nested Agents (Sub-Agents)

Use the `agents` array to compose agents from smaller, specialized sub-agents. Each sub-agent has its own LLM config, inner tools, and system instructions. The parent's model is offered each one as an `invoke_<id>` tool next to its own tools, and the parent's code can call them with `this.invokeAgent('<id>', input)`. Nested agents are private: clients are not offered them. A call to one runs through its `invoke_<id>` tool's `tools:call-tool` flow in the parent's scope, also when the parent sets `execution.useToolFlow: false`, so the nested agent's `authorities`, `rateLimit`, `concurrency`, `timeout`, plugin gates and hooks apply as for a client's call. A `rateLimit` or `concurrency` declared only on a nested agent is enforced without a `throttle` option. Under `auth.consent`, the consent given to the parent agent covers its own tools and nested agents, which the consent screen never offers.

```typescript
@Agent({
  name: 'security_auditor',
  description: 'Audits code for security vulnerabilities',
  llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: { env: 'ANTHROPIC_API_KEY' } },
  systemInstructions: 'Focus on OWASP Top 10 vulnerabilities.',
  tools: [StaticAnalysisTool],
})
class SecurityAuditorAgent extends AgentContext {}

@Agent({
  name: 'performance_auditor',
  description: 'Audits code for performance issues',
  llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: { env: 'ANTHROPIC_API_KEY' } },
  systemInstructions: 'Focus on time complexity, memory leaks, and N+1 queries.',
  tools: [ProfilerTool],
})
class PerformanceAuditorAgent extends AgentContext {}

@Agent({
  name: 'code_auditor',
  description: 'Comprehensive code auditor that delegates to specialized sub-agents',
  llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: { env: 'ANTHROPIC_API_KEY' } },
  inputSchema: {
    repository: z.string().describe('Repository URL'),
    branch: z.string().default('main').describe('Branch to audit'),
  },
  agents: [SecurityAuditorAgent, PerformanceAuditorAgent], // Sub-agents
  tools: [CloneRepoTool, GenerateReportTool],
  systemInstructions:
    'Clone the repo, delegate security and performance audits to sub-agents, then compile a final report.',
})
class CodeAuditorAgent extends AgentContext {}
```

## Swarm Configuration

Swarm mode lets agents discover and call each other at runtime. The framework offers the orchestrator's LLM each peer it sees as that peer's `invoke_<id>` tool, so the LLM itself decides when to delegate -- there is no declarative routing table. The orchestrator's code can call a peer it sees with `this.invokeAgent('<id>', input)`.

### SwarmConfig Fields

| Field               | Type       | Default | Description                                                                          |
| ------------------- | ---------- | ------- | ------------------------------------------------------------------------------------ |
| `canSeeOtherAgents` | `boolean`  | `false` | If `true`, this agent can discover and call other agents in the same scope           |
| `visibleAgents`     | `string[]` | --      | Whitelist of agent IDs this agent is allowed to see (when `canSeeOtherAgents: true`) |
| `isVisible`         | `boolean`  | `true`  | If `false`, this agent is hidden from peers (never offered or callable by them)      |
| `maxCallDepth`      | `number`   | `3`     | Maximum agent-to-agent calls in one chain (1-10): `3` lets four agents run           |

There is no `role`, `handoff`, or `condition` field -- routing is driven by the orchestrator's LLM choosing among the visible `invoke_*` tools.

```typescript
@Agent({
  id: 'triage_agent',
  name: 'triage_agent',
  description: 'Triages incoming requests and delegates to specialists',
  llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: { env: 'ANTHROPIC_API_KEY' } },
  inputSchema: {
    request: z.string().describe('The incoming user request'),
  },
  // Coordinator sees other agents and can call them.
  swarm: {
    canSeeOtherAgents: true,
    visibleAgents: ['billing_agent', 'technical_agent'],
    maxCallDepth: 3,
  },
  systemInstructions:
    'Analyze the request and call invoke_billing_agent or invoke_technical_agent depending on the topic.',
})
class TriageAgent extends AgentContext {}

@Agent({
  id: 'billing_agent',
  name: 'billing_agent',
  description: 'Handles billing and payment inquiries',
  llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: { env: 'ANTHROPIC_API_KEY' } },
  // The arguments of its invoke_billing_agent tool: an agent without an inputSchema receives {}.
  inputSchema: { request: z.string().describe('The billing request') },
  tools: [LookupInvoiceTool, ProcessRefundTool],
  // Specialist is visible to peers but does not see others.
  swarm: { isVisible: true },
})
class BillingAgent extends AgentContext {}
```

### How Routing Works

- When the orchestrator agent runs its LLM loop, every peer it sees (in `visibleAgents` when set, never one with `isVisible: false`, never itself) is offered as a tool named `invoke_<id>`.
- The orchestrator's `systemInstructions` should describe when to call each peer; the LLM decides at runtime.
- Peers do not need any swarm config to be callable -- they only need `isVisible: true` (the default).
- Set `canSeeOtherAgents: false` (the default) on agents that should never be able to delegate.
- A peer call runs through the peer's `invoke_<id>` tool, so its `authorities`, `rateLimit`, `concurrency`, `timeout` and hooks apply.
- `this.invokeAgent('<id>', input)` on an agent that exists but isn't seen throws `AgentVisibilityError` (`AGENT_VISIBILITY_DENIED`); an unknown id throws `AgentNotFoundError`.

### Call Depth

`maxCallDepth` counts agent-to-agent calls in one chain, however they are made (the model, `invokeAgent()`, or `this.callTool('invoke_<id>')`): an agent called by a client that calls another makes call 1. The smallest `maxCallDepth` of the agents running applies, and agents without `swarm` count with the default of 3. It counts calls, not agents: with the default of 3, a chain of four agents runs (the one the client called and three more). A deeper call fails with `AgentCallDepthExceededError` (`AGENT_CALL_DEPTH_EXCEEDED`), which stops agents that call each other from looping forever.

## Function-Style Builder

For agents that do not need a class, use the `agent()` function builder. The handler is the agent's `execute()`: it receives the validated input and the agent's context, and returns the agent's output. It doesn't run the LLM loop; use a class extending `AgentContext` when the model should drive.

```typescript
import { agent, z } from '@frontmcp/sdk';

const QuickTruncator = agent({
  name: 'quick_truncator',
  description: 'Truncates text to a length',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    text: z.string().describe('Text to truncate'),
    maxLength: z.number().default(100).describe('Max length'),
  },
})((input) => ({ text: input.text.slice(0, input.maxLength) }));
```

Up to 1.8.7 the handler never ran: every call failed output validation with a list of Zod issues.

Register it the same way as a class agent: `agents: [QuickTruncator]`.

## Remote and ESM Loading

`Agent.esm()` and `Agent.remote()` exist, but startup refuses them with `ExternalEntryNotSupportedError`: per-entry `.esm()` and `.remote()` loading covers tools, resources and prompts only. Do not put them in `agents`. Instead:

- Declare the agent locally (`@Agent` class or `agent()`), and give it external tools with `Tool.esm()` / `Tool.remote()` in its `tools`:

```typescript
@Agent({
  name: 'researcher',
  description: 'Researches a topic',
  llm: { provider: 'openai', model: 'gpt-4o', apiKey: { env: 'OPENAI_API_KEY' } },
  tools: [Tool.esm('@my-org/tools@^1.0.0', 'web_search'), Tool.remote('https://example.com/mcp', 'fetch_page')],
})
class ResearcherAgent extends AgentContext {}
```

- To call an agent another FrontMCP server hosts, proxy the `invoke_<agent>` tool that server exposes: `Tool.remote('https://example.com/mcp', 'invoke_writer')`.

## Registration

Add agent classes (or function-style agents) to the `agents` array in `@FrontMcp` or `@App`.

```typescript
import { App, FrontMcp } from '@frontmcp/sdk';

@App({
  name: 'review-app',
  agents: [PRReviewerAgent, CodeAuditorAgent],
  tools: [HelperTool],
})
class ReviewApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [ReviewApp],
  agents: [QuickTruncator], // can also register agents directly on the server
})
class MyServer {}
```

## Nx Generator

Scaffold a new agent using the Nx generator:

```bash
nx generate @frontmcp/nx:agent
```

This creates the agent file, spec file, and updates barrel exports.

## Rate Limiting, Concurrency, and Timeout

Protect agents with throttling controls:

```typescript
@Agent({
  name: 'expensive_agent',
  description: 'An agent that performs expensive LLM operations',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    task: z.string(),
  },
  rateLimit: { maxRequests: 5, windowMs: 60_000 },
  concurrency: { maxConcurrent: 1 },
  timeout: { executeMs: 120_000 },
  tags: ['expensive', 'llm'],
})
class ExpensiveAgent extends AgentContext {
  async execute(input: { task: string }) {
    // At most 5 calls per minute, 1 concurrent, 2 minute timeout
    return super.execute(input);
  }
}
```

## Agent with Providers and Plugins

Agents can include their own providers and plugins for self-contained dependency management. The agent's tools can inject its providers without the app registering them too, and they also see the providers of the agent's app and the server. The hooks of its plugins and its providers run for its tools. Set `execution: { inheritPlugins: true }` to also run the plugins installed on the app and the server for the agent's tools (a plugin installed in both places runs once); then an `ApprovalPlugin` or `FeatureFlagPlugin` on the app also satisfies the startup check for the `approval` or `featureFlag` of the agent's tools.

```typescript
@Agent({
  name: 'database_agent',
  description: 'Agent that interacts with databases',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    query: z.string().describe('Natural language database query'),
  },
  tools: [RunSqlTool, ListTablesTool, DescribeTableTool],
  providers: [DatabaseProvider],
  plugins: [RememberPlugin],
  systemInstructions:
    'You have access to a database. List tables, describe schemas, and run SQL to answer the user query.',
})
class DatabaseAgent extends AgentContext {}
```

## Agent with Resources and Prompts

Agents can include resources and prompts scoped to the agent. The agent's model reads all of them, exported or not, with built-in tools: `list_resources` and `read_resource` when the agent declares resources, `list_prompts` and `get_prompt` when it declares prompts (an agent that declares neither gets no extra tool). Clients see them only when exported (`exports: { resources, prompts }`, see [Exports](#exports)).

- The built-in tools run through the agent scope's `resources:list-resources` / `resources:list-resource-templates`, `resources:read-resource`, `prompts:list-prompts` and `prompts:get-prompt` flows on the `agent` surface: the agent's plugin hooks, the entries' `authorities` (for the caller the agent runs for) and `availableWhen.surface` apply, also with `useToolFlow: false`.
- `read_resource({ uri })` returns the resource's text; several contents are each headed by their URI. `get_prompt({ name, arguments })` returns the prompt's description and its messages headed by role (`[user]`, `[assistant]`). Binary content (blobs, images, audio) is never sent: the model reads a one-line description such as `[binary content omitted: docs://logo (image/png, 512 bytes)]`.
- An unknown URI or prompt, or a denied authority, reaches the model as the tool's error (`{"error":"Resource not found: docs://missing"}`). The model reads of a failed tool call what a client that calls the tool is told: throw a `ToolError` (or `this.fail('<message>')`) for a message it should read. The message of any other error stays in the server log, and in production the model gets a masked one with the error ID.
- None of the agent's own tools may be named after a built-in tool it is offered: startup fails with `AgentConfigurationError`. A same-named tool of the parent scope (`inheritParentTools`) is not offered; the built-in wins.

```typescript
@Agent({
  name: 'docs_agent',
  description: 'Agent that manages documentation',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: { env: 'ANTHROPIC_API_KEY' },
  },
  inputSchema: {
    topic: z.string().describe('Topic to document'),
  },
  tools: [WriteFileTool, ReadFileTool],
  resources: [DocsTemplateResource],
  prompts: [TechnicalWritingPrompt],
  exports: { resources: '*', prompts: '*' },
})
class DocsAgent extends AgentContext {}
```

## What the Agent's Tools Can Call

A tool declared in `tools` runs in the agent's private scope. Its `this.callTool(name, args)` reaches what the agent's model may call, and nothing more:

- the agent's own tools, and its nested agents' `invoke_<id>` tools;
- with `execution.inheritParentTools: true`, the tools of the scope the agent is registered in (its app's and the server's), other than agents;
- with `swarm.canSeeOtherAgents: true`, the `invoke_<id>` tools of the other agents it sees (`swarm.visibleAgents`, and each one's `swarm.isVisible`).

By default the agent sees neither, so any other name is refused with `CalledToolError` (`innerCode: 'TOOL_NOT_FOUND'`). An agent's own tool wins a name clash. A call outside the agent runs the very tool the model is offered under that name (also by its full name `app.name`), through the `tools:call-tool` flow of the scope that serves the tool, as the model's own call does: on the agent surface and for the same caller, so its hooks, `authorities`, rate limits, `availableWhen.surface`, an anonymous caller's `publicAccess` and the caller's consent apply, and a tool whose `surface` leaves agents out is refused.

```typescript
@Tool({ name: 'escalate', inputSchema: { orderId: z.string() } })
class EscalateTool extends ToolContext {
  async execute({ orderId }: { orderId: string }) {
    const order = await this.callTool('get_order', { orderId }); // an app tool
    return this.callTool('invoke_refunds', { order: order.structuredContent }); // another agent
  }
}

@Agent({
  name: 'support',
  tools: [EscalateTool],
  execution: { inheritParentTools: true },
  swarm: { canSeeOtherAgents: true, visibleAgents: ['refunds'] },
  // ...
})
class SupportAgent extends AgentContext {}
```

## Execution Options

| Option                           | Default  | Effect                                                                                                                                                                                                                                              |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution.maxIterations`        | `10`     | Max tool-call rounds of the LLM loop; a model still calling tools after them fails the call with `AgentLoopExceededError` (`AGENT_LOOP_EXCEEDED`)                                                                                                   |
| `execution.timeout`              | `120000` | Max run time in ms; then the call fails with `AgentTimeoutError` (`AGENT_TIMEOUT`) and the loop stops (see below)                                                                                                                                   |
| `execution.inheritParentTools`   | `false`  | Also offer the model, and the agent's tools' `this.callTool()`, the tools of the scope the agent is registered in, other than agents and tools for an MCP Apps page only; they run through that scope's `tools:call-tool` flow                      |
| `execution.inheritPlugins`       | `false`  | Also run the app's and server's plugin hooks for the agent's own tools                                                                                                                                                                              |
| `execution.useToolFlow`          | `true`   | Own tools through its `tools:call-tool` flow (hooks, limits, authorization); `false` runs them directly, still checking their `enabled` and `authorities` and parsing their arguments with their `inputSchema`. Nested agents always use their flow |
| `execution.enableNotifications`  | `true`   | Send `Calling tool: <name>` and `Tool <name> failed: <message>` log messages (the failure's public message only); `false` also stops auto progress                                                                                                  |
| `execution.enableAutoProgress`   | `false`  | Send progress notifications during the loop; each value is higher than the last, and the last is `Agent completed` or `Agent failed: <public message>` however the run ends                                                                         |
| `execution.notificationInterval` | `1000`   | Least ms between two automatic progress updates; sooner ones are skipped, the last one is always sent                                                                                                                                               |
| `execution.enableStreaming`      | `false`  | Stream the model's text: with a request `progressToken`, each chunk is a `notifications/progress` (`progress` = chunk count, `message` = chunk, no `total`); the result is unchanged                                                                |

**How a run stops.** When `execution.timeout` passes, or the call is cancelled or fails (`timeout.executeMs` included), the loop stops: the model request in progress is aborted (the adapter receives `options.signal`, which the built-in OpenAI and Anthropic adapters pass to their SDK, and they retry nothing after it), and no model request or tool call starts after it. A tool call already running finishes, with its own `this.signal` aborted. A model request that fails fails the call with `AgentLlmError` (`AGENT_LLM_ERROR`, internal: the client sees `TOOL_EXECUTION_ERROR`), unless it fails with a FrontMCP error, which is kept. Up to 1.11.2 the loop kept running in the background after the timeout, and these failures were plain `TOOL_EXECUTION_ERROR`s.

Through that flow the agent's own tools get the `rateLimit`, `concurrency` and `timeout` they declare (else the `throttle` defaults), as the app's tools do; a `rateLimit` or `concurrency` there is enforced without a `throttle` option. The calls an agent makes during its run (its model's tool calls, its nested and swarm agents) run inside the `throttle.globalConcurrency` slot of the call that runs the agent.

### Streaming (`execution.enableStreaming`)

```typescript
@Agent({
  name: 'storyteller',
  description: 'Tells a story as it writes it',
  llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: { env: 'ANTHROPIC_API_KEY' } },
  inputSchema: { topic: z.string() },
  execution: { enableStreaming: true },
})
class StorytellerAgent extends AgentContext {}
```

- Streams only when the client sends `_meta.progressToken`; without it the agent runs unstreamed and sends nothing extra.
- Each chunk of the model's text is one `notifications/progress` on that token: `progress` counts chunks across the run (1, 2, 3, ...), `message` is the chunk, `total` is omitted. Text the model writes before calling tools is streamed too; tool calls run as usual (arguments come from the stream's final completion).
- The tool result is identical to an unstreamed run. An `outputSchema` agent streams text and validates once at the end (`INVALID_OUTPUT` after streaming if it doesn't match).
- Falls back to an unstreamed run when the adapter has no `streamCompletion()` (the built-in OpenAI/Anthropic adapters have one), or when the class overrides `completion()` but not `streamCompletion()`. A streamed run calls the model through `streamCompletion()`.
- `enableAutoProgress` sends no progress notifications in a streamed run (the token carries the text); its log messages still go out. Nested and swarm agents the model calls are not streamed.

## Common Patterns

| Pattern                  | Correct                                                                             | Incorrect                                                            | Why                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| LLM config               | `llm: { provider: 'anthropic', model: '...', apiKey: { env: 'KEY' } }`              | `llm: { provider: 'anthropic', apiKey: 'sk-hardcoded' }`             | Environment variable references prevent leaking secrets in code              |
| Inner tools vs app tools | `tools: [...]` on the agent for its model; `tools: [...]` on the `@App` for clients | `exports: { tools: [...] }` (refused: there is no such export)       | An agent's tools are private to its model; clients see the app's tools       |
| Custom execute           | Override `execute()` for multi-pass orchestration                                   | Putting all logic in system instructions                             | Custom `execute()` gives structured control over completion calls and stages |
| Sub-agents               | Use `agents: [SubAgent]` and `this.invokeAgent('sub_agent', input)`                 | Calling another agent's `execute()` directly, or `tools: [SubAgent]` | The `agents` array enables proper lifecycle, gates and scope isolation       |
| Swarm visibility         | `swarm: { canSeeOtherAgents: true, visibleAgents: ['peer'] }`                       | `swarm: { role, handoff }` (those fields do not exist)               | Routing is LLM-driven via `invoke_*` tools; only visibility is configurable  |

## Verification Checklist

### Configuration

- [ ] Agent class extends `AgentContext` and has `@Agent` decorator with `name`, `description`, and `llm`
- [ ] `inputSchema` is defined with a Zod raw shape (or another Standard Schema) for input validation
- [ ] Inner tools in `tools` array are valid `@Tool` classes
- [ ] Agent is registered in `agents` array of `@App` or `@FrontMcp`
- [ ] API key uses `{ env: 'VAR_NAME' }` pattern, not hardcoded strings

### Runtime

- [ ] Agent appears in MCP tool listing (agents surface as callable tools)
- [ ] LLM adapter connects successfully to the configured provider
- [ ] Inner tools are invoked correctly during the agent loop
- [ ] `this.completion()` and `this.streamCompletion()` return valid responses
- [ ] Visible peers and nested agents are offered as `invoke_<id>` tools to the orchestrator's model

## Troubleshooting

| Problem                                                         | Cause                                                                                                                     | Solution                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent not appearing in tool listing                             | Not registered in `agents` array                                                                                          | Add agent class to `@App` or `@FrontMcp` `agents` array                                                                                                                          |
| LLM authentication error                                        | API key not set or incorrect env variable                                                                                 | Verify the environment variable name in `apiKey: { env: '...' }` is set                                                                                                          |
| Inner tools not being called                                    | Tools not listed in `tools` array of `@Agent`                                                                             | Add tool classes to the `tools` field in the `@Agent` decorator                                                                                                                  |
| Agent times out                                                 | No timeout or rate limit configured                                                                                       | Add `timeout: { executeMs: 120_000 }` and `rateLimit` to `@Agent` options                                                                                                        |
| Agent call fails with `AGENT_TIMEOUT`                           | The model loop ran longer than `execution.timeout` (2 minutes by default); the loop was stopped                           | Raise `execution.timeout`, lower `maxIterations`, or make the tools faster                                                                                                       |
| Peer agent not callable                                         | Peer has `isVisible: false`, or orchestrator lacks `canSeeOtherAgents: true`, or peer is not in `visibleAgents` whitelist | Set `swarm.isVisible: true` on the peer and `swarm.canSeeOtherAgents: true` (and add the peer to `visibleAgents`) on the orchestrator                                            |
| `AGENT_CALL_DEPTH_EXCEEDED`                                     | Agents call each other deeper than `swarm.maxCallDepth` (default 3) allows                                                | Stop the loop in `systemInstructions`, or raise `maxCallDepth` (max 10) on every agent in the chain                                                                              |
| `AGENT_VISIBILITY_DENIED`                                       | `this.invokeAgent()` names an agent this agent doesn't see                                                                | Add it to `swarm.visibleAgents` (with `canSeeOtherAgents: true`), or nest it in `agents`                                                                                         |
| `AgentConfigurationError: ... has a tool named "read_resource"` | One of the agent's own tools takes the name of a built-in tool its model reads resources or prompts with                  | Rename the tool (`list_resources`, `read_resource`, `list_prompts` and `get_prompt` are taken when the agent declares resources or prompts)                                      |
| Agent's tool fails with `Provider "X" is not available`         | The provider is registered nowhere the agent's scope reaches                                                              | Register it in the agent's `providers`, its app's, or the server's: the agent's tools see all three                                                                              |
| Agent call fails with `INVALID_OUTPUT`                          | The model's reply does not match the agent's `outputSchema` (a value outside an enum, or text that is not JSON)           | Tighten the prompt or loosen the schema; the error message names the field, for example `output does not match outputSchema at priority`. The result never carries a stack trace |

## Examples

| Example                                                                            | Level        | Description                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`basic-agent-with-tools`](../examples/create-agent/basic-agent-with-tools.md)     | Basic        | An autonomous agent that uses inner tools to review GitHub pull requests.                                                                                                                                                                                      |
| [`custom-multi-pass-agent`](../examples/create-agent/custom-multi-pass-agent.md)   | Intermediate | An agent that overrides `execute()` to perform multi-pass LLM reasoning with `this.completion()`.                                                                                                                                                              |
| [`nested-agents-with-swarm`](../examples/create-agent/nested-agents-with-swarm.md) | Advanced     | Composing specialized agents into a swarm where an orchestrator can discover and call peers at runtime as `invoke_<id>` tools, plus a nested sub-agent and `this.invokeAgent()`. Routing is driven by the orchestrator's LLM, not a declarative handoff table. |

> See all examples in [`examples/create-agent/`](../examples/create-agent/)

## Reference

- [Agents Documentation](https://frontmcp.dev/reference/sdk/agent)
- Related skills: `create-tool`, `create-provider`, `create-prompt`, `create-resource`
