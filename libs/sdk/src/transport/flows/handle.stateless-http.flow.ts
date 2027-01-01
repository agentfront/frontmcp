import { internalZ as z } from '@frontmcp/lazy-zod';
import { RequestSchema } from '@frontmcp/protocol';

import {
  Flow,
  FlowBase,
  FlowHooksOf,
  httpInputSchema,
  httpOutputSchema,
  ServerRequestTokens,
  type Authorization,
  type FlowPlan,
  type FlowRunOptions,
  type PlatformDetectionConfig,
  type ServerRequest,
  type StatelessRequestMode,
} from '../../common';
import { InvalidMcpRequestError, TransportServiceNotAvailableError } from '../../errors';
import { applyMachineIdHeader } from '../../ha/ha-headers';
import { errorMessageForLog, requestTextForLog } from '../../logger/request-text';
import { detectPlatformFromUserAgent } from '../../notification/notification.service';
import { detectSkillsOnlyMode } from '../../skill/skill-mode.utils';
import { mcpRefusal, requestIdOf } from '../mcp-refusal';

export const plan = {
  pre: ['applyNodeHeaders', 'parseInput', 'selectRequestMode', 'router'],
  execute: ['handleRequest'],
  post: [],
  finalize: ['cleanup'],
} as const satisfies FlowPlan<string>;

/** The platform and skills-only mode a stateless request asked for: its minted session's, else its User-Agent's and query's. */
export function statelessRequestModeOf(
  request: ServerRequest,
  platformDetection?: PlatformDetectionConfig,
): StatelessRequestMode {
  const minted = (request[ServerRequestTokens.auth] as Authorization | undefined)?.session?.payload;
  const userAgent = request.headers?.['user-agent'];
  const detected = detectPlatformFromUserAgent(
    typeof userAgent === 'string' ? userAgent : undefined,
    platformDetection,
  );
  const platformType = minted?.platformType ?? (detected !== 'unknown' ? detected : undefined);
  const skillsOnlyMode = minted?.skillsOnlyMode || detectSkillsOnlyMode(request.query);
  return { ...(platformType && { platformType }), ...(skillsOnlyMode && { skillsOnlyMode: true as const }) };
}

export const stateSchema = z.object({
  token: z.string().optional(),
  isAuthenticated: z.boolean(),
  requestType: z.enum(['initialize', 'message']).optional(),
});

const name = 'handle:stateless-http' as const;
const { Stage } = FlowHooksOf(name);

declare global {
  interface ExtendFlows {
    'handle:stateless-http': FlowRunOptions<
      HandleStatelessHttpFlow,
      typeof plan,
      typeof httpInputSchema,
      typeof httpOutputSchema,
      typeof stateSchema
    >;
  }
}

@Flow({
  name,
  plan,
  access: 'authorized',
  inputSchema: httpInputSchema,
  outputSchema: httpOutputSchema,
})
export default class HandleStatelessHttpFlow extends FlowBase<typeof name> {
  name = name;

  @Stage('applyNodeHeaders')
  async applyNodeHeaders() {
    applyMachineIdHeader(this.rawInput.response);
  }

  @Stage('parseInput')
  async parseInput() {
    const { request } = this.rawInput;
    const logger = this.scope.logger.child('HandleStatelessHttpFlow');

    // Check if we have auth info
    const auth = request[ServerRequestTokens.auth] as Authorization | undefined;
    const token = auth?.token;
    const isAuthenticated = !!token && token.length > 0;

    logger.verbose('parseInput', { isAuthenticated, hasToken: !!token });

    this.state.set(
      stateSchema.parse({
        token: token || undefined,
        isAuthenticated,
      }),
    );
  }

  @Stage('selectRequestMode')
  async selectRequestMode() {
    const { request } = this.rawInput;
    const mode = statelessRequestModeOf(request, this.scope.metadata.transport?.platformDetection);
    (request as unknown as Record<PropertyKey, unknown>)[ServerRequestTokens.requestMode] = mode;
  }

  @Stage('router')
  async router() {
    const { request } = this.rawInput;
    const logger = this.scope.logger.child('HandleStatelessHttpFlow');
    const body = request.body as { method?: string } | undefined;
    const method = body?.method;

    // Use method-based detection for routing (more permissive than strict schema)
    // The actual schema validation happens in the MCP SDK's transport layer
    if (method === 'initialize') {
      this.state.set('requestType', 'initialize');
      logger.verbose('router: requestType=initialize, method=POST');
    } else if (method && RequestSchema.safeParse(request.body).success) {
      this.state.set('requestType', 'message');
      logger.verbose(`router: requestType=message, method=${requestTextForLog(method)}`);
    } else {
      logger.warn('router: invalid request, no valid method');
      this.respond(mcpRefusal(new InvalidMcpRequestError(), { id: requestIdOf(request.body) }));
    }
  }

  @Stage('handleRequest')
  async handleRequest() {
    const transportService = this.scope.transportService;
    if (!transportService) {
      throw new TransportServiceNotAvailableError();
    }
    const logger = this.scope.logger.child('HandleStatelessHttpFlow');
    const { request, response } = this.rawInput;
    const { isAuthenticated, requestType } = this.state;

    logger.verbose(`handleRequest: serving ${isAuthenticated ? 'authenticated' : 'anonymous'} stateless request`);

    // Each request gets its own transport and MCP server, so an answer only reaches the request that asked for it
    const transport = await transportService.createStatelessTransport(response);

    logger.verbose(`handleRequest: requestType=${requestType}, forwarding to transport`);

    try {
      if (requestType === 'initialize') {
        await transport.initialize(request, response);
      } else {
        await transport.handleRequest(request, response);
      }
    } catch (error) {
      logger.error('handleRequest: transport failed', {
        requestType,
        error:
          error instanceof Error ? { name: error.name, message: errorMessageForLog(error) } : errorMessageForLog(error),
      });
      throw error;
    } finally {
      await transport.destroy().catch(() => undefined);
    }

    this.handled();
  }
}
