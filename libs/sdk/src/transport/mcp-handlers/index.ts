import { McpError as ProtocolMcpError, type McpServer } from '@frontmcp/protocol';

import { type AnswerLogger } from '../../errors';
import { isInterimSignal } from '../../errors/mcp-answer';
import { servesSkillResources } from '../../skill/sep-2640/sep-2640.serving';
import callToolRequestHandler from './call-tool-request.handler';
import completeRequestHandler from './complete-request.handler';
import eventsListRequestHandler from './events-list-request.handler';
import eventsPollRequestHandler from './events-poll-request.handler';
import eventsStreamRequestHandler from './events-stream-request.handler';
import eventsSubscribeRequestHandler from './events-subscribe-request.handler';
import eventsUnsubscribeRequestHandler from './events-unsubscribe-request.handler';
import getPromptRequestHandler from './get-prompt-request.handler';
import initializeRequestHandler from './initialize-request.handler';
import initializedNotificationHandler from './Initialized-notification.hanlder';
import listPromptsRequestHandler from './list-prompts-request.handler';
import listResourceTemplatesRequestHandler from './list-resource-templates-request.handler';
import listResourcesRequestHandler from './list-resources-request.handler';
import listToolsRequestHandler from './list-tools-request.handler';
import loggingSetLevelRequestHandler from './logging-set-level-request.handler';
import { answerContextOf, protocolErrorOf, type ClientCapabilitiesSource } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import readResourceRequestHandler from './read-resource-request.handler';
import resourcesDirectoryReadRequestHandler from './resources-directory-read-request.handler';
import rootsListChangedNotificationHandler from './roots-list-changed-notification.handler';
import skillsGetRequestHandler from './skills-get-request.handler';
import skillsListRequestHandler from './skills-list-request.handler';
import skillsLoadRequestHandler from './skills-load-request.handler';
import { OLD_SKILLS_LOAD_METHOD, OLD_SKILLS_SEARCH_METHOD } from './skills-mcp.types';
import skillsSearchRequestHandler from './skills-search-request.handler';
import subscribeRequestHandler from './subscribe-request.handler';
import tasksCancelRequestHandler from './tasks-cancel-request.handler';
import tasksGetRequestHandler from './tasks-get-request.handler';
import tasksListRequestHandler from './tasks-list-request.handler';
import tasksResultRequestHandler from './tasks-result-request.handler';
import unsubscribeRequestHandler from './unsubscribe-request.handler';

/** Read the JSON-RPC method literal a handler's request schema is bound to. */
export function methodOfSchema(schema: unknown): string | undefined {
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  const method = shape?.['method'] as { value?: unknown; _def?: { values?: unknown[] } } | undefined;
  if (typeof method?.value === 'string') return method.value;
  const values = method?._def?.values;
  return Array.isArray(values) && typeof values[0] === 'string' ? values[0] : undefined;
}

/** The request context the protocol server gives a handler, without the related task id it reads from `_meta`. */
export function requestHandlerContext<Context>(context: Context): Context {
  if (typeof context !== 'object' || context === null || !('taskId' in context)) return context;
  const { taskId: _relatedTaskId, ...rest } = context as Record<string, unknown>;
  return rest as Context;
}

/**
 * Register a handler on a session's protocol server. The server calls a handler of a client notification only when it
 * was set with `setNotificationHandler`, and passes it no request context: it gets `notificationContext` instead.
 */
export function registerMcpHandler(
  server: Pick<McpServer, 'setRequestHandler' | 'setNotificationHandler'>,
  schema: McpHandler['requestSchema'],
  handle: (message: never, context: never) => unknown,
  notificationContext: object = {},
): void {
  if (!methodOfSchema(schema)?.startsWith('notifications/')) {
    server.setRequestHandler(
      schema as never,
      ((request: never, context: never) => handle(request, requestHandlerContext(context))) as never,
    );
    return;
  }
  server.setNotificationHandler(schema as never, async (notification) => {
    await handle(notification as never, notificationContext as never);
  });
}

export function createMcpHandlers(options: McpHandlerOptions) {
  // List handlers are ALWAYS registered, independent of capability advertisement.
  // The underlying flows (ToolsListFlow / ResourcesListFlow / PromptsListFlow,
  // registered on the scope at boot regardless of metadata) return empty arrays
  // when the registry is empty, matching the MCP spec contract for list methods.
  //
  // Issue #407: previously these handlers were gated on `serverOptions.capabilities.{tools|resources|prompts}`,
  // which is itself gated on `registry.hasAny()`. Empty registries therefore
  // produced no list handler and `mcp.tools.list()` / `resources.list()` /
  // `prompts.list()` failed with JSON-RPC -32601 "Method not found".
  //
  // Capability advertisement (and gating of call/read/get/subscribe/unsubscribe)
  // remains decoupled — clients that speculatively probe list endpoints get a
  // clean empty result; clients that follow capability advertisement strictly
  // are still informed about which entity types are actually available.
  const listHandlers = [
    listToolsRequestHandler(options),
    listResourcesRequestHandler(options),
    listResourceTemplatesRequestHandler(options),
    listPromptsRequestHandler(options),
  ];

  const toolsHandler = options.serverOptions?.capabilities?.tools ? [callToolRequestHandler(options)] : [];
  const resourcesHandler = options.serverOptions?.capabilities?.resources
    ? [readResourceRequestHandler(options), subscribeRequestHandler(options), unsubscribeRequestHandler(options)]
    : [];

  const promptsHandler = options.serverOptions?.capabilities?.prompts ? [getPromptRequestHandler(options)] : [];

  // Completion handler is available when there are actual prompts or
  // resources to complete against, AND the `completions` capability is
  // advertised. Per MCP spec, `completion/complete` supports both
  // `ref/prompt` and `ref/resource`. Issue #407: since `getCapabilities()`
  // for prompts/resources is now always-on (so the SDK accepts the
  // always-registered list handlers), we can no longer use those flags as
  // a proxy for "there is anything to complete". Gate on the actual scope
  // registries' `hasAny()` instead.
  const hasPromptsOrResources = options.scope?.prompts?.hasAny() || options.scope?.resources?.hasAny();
  const completionHandler =
    hasPromptsOrResources && options.serverOptions?.capabilities?.completions ? [completeRequestHandler(options)] : [];

  // Logging handler is available when logging capability is enabled
  // Per MCP 2025-11-25 spec, servers MAY provide logging capability
  const loggingHandler = options.serverOptions?.capabilities?.logging ? [loggingSetLevelRequestHandler(options)] : [];

  // Skills handlers are available when the scope serves skills: it has some, or a plugin registers
  // them at runtime (a session opened before they load still gets the methods).
  // The search and the load are FrontMCP's own methods, also under their names of 1.x; skills/list, skills/get and
  // resources/directory/read are the SEP-2640 extension's, served with the skill:// resources they point at
  const skillRegistry = options.scope?.skills;
  const servesSkills = skillRegistry?.servesSkills?.() ?? skillRegistry?.hasAny();
  const skillsHandler = servesSkills
    ? [
        skillsSearchRequestHandler(options),
        skillsSearchRequestHandler(options, OLD_SKILLS_SEARCH_METHOD),
        skillsLoadRequestHandler(options),
        skillsLoadRequestHandler(options, OLD_SKILLS_LOAD_METHOD),
      ]
    : [];
  const skillsExtensionHandlers =
    servesSkills && servesSkillResources(options.scope)
      ? [
          skillsListRequestHandler(options),
          skillsGetRequestHandler(options),
          resourcesDirectoryReadRequestHandler(options),
        ]
      : [];

  // `events/list` (MCP Events, SEP-3415) is served once an event is offered in a delivery mode this server performs
  const eventsHandler = options.scope?.events?.servesEvents() ? [eventsListRequestHandler(options)] : [];
  const eventPollHandler = options.scope?.events?.performs('poll') ? [eventsPollRequestHandler(options)] : [];
  const eventStreamHandler = options.scope?.events?.performs('push') ? [eventsStreamRequestHandler(options)] : [];
  const eventSubscriptionHandlers = options.scope?.events?.subscriptions
    ? [eventsSubscribeRequestHandler(options), eventsUnsubscribeRequestHandler(options)]
    : [];

  // Tasks handlers per MCP 2025-11-25 tasks spec. Only registered when the
  // `tasks` capability is advertised (driven by tool-level `execution.taskSupport`).
  const tasksHandler = (options.serverOptions?.capabilities as Record<string, unknown> | undefined)?.['tasks']
    ? [
        tasksGetRequestHandler(options),
        tasksResultRequestHandler(options),
        tasksCancelRequestHandler(options),
        tasksListRequestHandler(options),
      ]
    : [];

  const handlers: McpHandler[] = [
    // initializeRequestHandler reads `composeInstructions` from `options` so
    // the response reflects dynamic skill registrations made after boot.
    initializeRequestHandler(options),
    initializedNotificationHandler(options),
    rootsListChangedNotificationHandler(options),
    ...listHandlers,
    ...toolsHandler,
    ...resourcesHandler,
    ...promptsHandler,
    ...completionHandler,
    ...loggingHandler,
    ...skillsHandler,
    ...skillsExtensionHandlers,
    ...eventsHandler,
    ...eventSubscriptionHandlers,
    ...eventPollHandler,
    ...eventStreamHandler,
    ...tasksHandler,
  ] as McpHandler[];
  return handlers.map((handler) => answeringErrors(handler, options.scope?.logger, options.scope?.notifications));
}

/**
 * Every request handler answers an error through `toMcpAnswer`: one that throws a FrontMCP error or a plain error
 * itself, outside its own `try`, still answers with the error's JSON-RPC code and `data.code`, masked in production.
 * A protocol error and a request for client input pass as they are.
 */
function answeringErrors(handler: McpHandler, logger?: AnswerLogger, sessions?: ClientCapabilitiesSource): McpHandler {
  const method = methodOfSchema(handler.requestSchema);
  if (!method || method.startsWith('notifications/')) return handler;
  return {
    ...handler,
    handler: async (request, ctx) => {
      try {
        return await handler.handler(request, ctx);
      } catch (error) {
        if (error instanceof ProtocolMcpError || isInterimSignal(error)) throw error;
        throw protocolErrorOf(error, answerContextOf(method, ctx, { ...(logger ? { logger } : {}), sessions }));
      }
    },
  };
}

// export function hookMcpHandlers(gateway: FrontMcpInterface, handlers: McpHandler[]): McpHandler[] {
//   return handlers;
// }
