import {
  httpRespond,
  HttpRoute,
  HttpRouteContext,
  WorkflowTriggerPrincipal,
  type FrontMcpLogger,
  type HttpOutput,
  type HttpRouteType,
  type ScopeEntry,
  type ServerRequest,
} from '../../common';
import { type WorkflowEntry } from '../../common/entries/workflow.entry';
import { InvalidInputError, JobNotAuthorizedError } from '../../errors';
import { jobExecutionManagerOf } from '../../job/job-run-access';
import { type SignedRequestClaims } from '../../signed-request/signed-request.claims';
import { resolveWorkflowWebhook, type ResolvedWorkflowWebhook } from './workflow-triggers';
import { keptNoBodyBytes } from './workflow-webhook.signature';

/** A webhook route, with the workflow it starts. */
export interface WorkflowWebhookRoute {
  target: HttpRouteType;
  workflow: string;
  method: 'GET' | 'POST';
  path: string;
}

/**
 * The routes of a scope's webhook workflows (`webhookWorkflows()`), one for each workflow and method, served by the
 * `http:route` flow (the IP filter, the global rate limit, then the route). They share the scope's `claims`, and each
 * workflow has a secret of its own, so a signed request starts one run of one workflow.
 */
export function workflowWebhookRoutes(
  workflows: readonly WorkflowEntry[],
  claims: SignedRequestClaims,
): WorkflowWebhookRoute[] {
  return workflows.flatMap((workflow) => {
    const webhook = resolveWorkflowWebhook(workflow);
    return webhook.methods.map((method) => ({
      target: webhookRoute(workflow.name, webhook, method, claims),
      workflow: workflow.name,
      method,
      path: webhook.path,
    }));
  });
}

function webhookRoute(
  workflowName: string,
  webhook: ResolvedWorkflowWebhook,
  method: 'GET' | 'POST',
  claims: SignedRequestClaims,
): HttpRouteType {
  @HttpRoute({ method, path: webhook.path, auth: 'public' })
  class WorkflowWebhookRouteContext extends HttpRouteContext {
    handle(): Promise<HttpOutput> {
      return startWebhookRun(this.request, this.scope, this.logger, { workflowName, webhook, claims });
    }
  }
  return WorkflowWebhookRouteContext;
}

interface WebhookTarget {
  workflowName: string;
  webhook: ResolvedWorkflowWebhook;
  claims: SignedRequestClaims;
}

const decoder = new TextDecoder();

/**
 * Start a run of the workflow for a webhook request: a JSON body within `maxBodyBytes`, signed with the workflow's
 * secret, as its input, under the workflow's `create` and `execute` rules for the role `webhook:<workflow>`. The
 * request is claimed once its signature is right, before anything else is read from it: whatever the claimed one is
 * answered, the same request sent again gets 401.
 */
async function startWebhookRun(
  request: ServerRequest,
  scope: ScopeEntry,
  logger: FrontMcpLogger,
  { workflowName, webhook, claims }: WebhookTarget,
): Promise<HttpOutput> {
  const hasBody = request.method !== 'GET';
  if (hasBody && mediaTypeOf(request.headers['content-type']) !== 'application/json') {
    return problem(415, 'The body must be application/json');
  }
  // The signature covers the raw bytes, so a body the host kept no bytes of can't be checked
  if (hasBody && keptNoBodyBytes(request)) {
    logger.warn(`Webhook of workflow "${workflowName}" refused a body whose raw bytes the server did not keep`);
    return problem(415, 'The body must be application/json, read by the server as sent');
  }
  const body = (hasBody && request.bodyBytes) || new Uint8Array();
  if (body.length > webhook.maxBodyBytes) return problem(413, 'Payload too large');

  const manager = jobExecutionManagerOf(scope);
  const workflow = scope.workflows?.findByName(workflowName);
  const jobs = scope.jobs;
  const current = currentWebhookOf(workflow);
  if (!manager || !workflow || !jobs || !current) return problem(503, 'Workflows are not available');

  const endpoint = { kind: 'workflow', name: workflowName } as const;
  const refusal = await claims.take(endpoint, { headers: request.headers, body }, current.secret);
  if (refusal) {
    logger.warn(`Webhook of workflow "${workflowName}" refused a request: ${refusal}`);
    if (refusal === 'too many') return problem(429, 'Too many requests; retry later');
    if (refusal === 'unavailable') return problem(503, 'The request was not taken; sign it again and retry later');
    return httpRespond.unauthorized();
  }

  const input = jsonObjectOf(body);
  if (!input) return problem(400, 'The body must be a JSON object');

  const principal = new WorkflowTriggerPrincipal('webhook', workflowName);
  try {
    const run = await manager.executeWorkflow(workflow, jobs, {
      background: true,
      authInfo: principal.toAuthInfo(),
      authoritiesContextBuilder: scope.authoritiesContextBuilder,
      workflowInput: input,
    });
    return httpRespond.json({ runId: run.runId, state: run.state }, { status: 202 });
  } catch (error) {
    if (error instanceof JobNotAuthorizedError) {
      logger.warn(
        `Webhook of workflow "${workflowName}": its create or execute rules don't allow the role ` +
          `"${principal.role}"; add it to those rules' roles to let the webhook start runs`,
      );
      return httpRespond.forbidden();
    }
    if (error instanceof InvalidInputError) {
      return httpRespond.json({ error: error.message, issues: error.validationErrors }, { status: 400 });
    }
    throw error;
  }
}

/** The webhook of the workflow a request would start, so the secret that signs it is that workflow's own. */
function currentWebhookOf(workflow: WorkflowEntry | undefined): ResolvedWorkflowWebhook | undefined {
  if (workflow?.metadata.trigger !== 'webhook') return undefined;
  try {
    return resolveWorkflowWebhook(workflow);
  } catch {
    return undefined;
  }
}

function problem(status: number, error: string): HttpOutput {
  return httpRespond.json({ error }, { status });
}

function mediaTypeOf(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

/** The body as a JSON object: `{}` when it is empty, undefined when it is not an object. */
function jsonObjectOf(body: Uint8Array): Record<string, unknown> | undefined {
  if (body.length === 0) return {};
  try {
    const value: unknown = JSON.parse(decoder.decode(body));
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
