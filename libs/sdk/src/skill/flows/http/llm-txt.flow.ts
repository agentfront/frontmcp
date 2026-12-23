// file: libs/sdk/src/skill/flows/http/llm-txt.flow.ts

/**
 * HTTP flow for GET /llm.txt endpoint.
 * Returns compact skill summaries in plain text format.
 */

import { internalZ as z } from '@frontmcp/lazy-zod';

import {
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  FlowHooksOf,
  httpInputSchema,
  httpRespond,
  HttpTextSchema,
  NO_STORE_HEADERS,
  normalizeEntryPrefix,
  normalizeScopeBase,
  type FlowPlan,
  type FlowRunOptions,
  type ScopeEntry,
  type ServerRequest,
} from '../../../common';
import { normalizeSkillsConfigOptions } from '../../../common/types/options/skills-http';
import { authorizeSkillHttpRequest } from '../../auth';
import { getSkillHttpCache } from '../../cache';
import { fromCachedDocument, llmTxtDigest, toCachedDocument } from '../../cache/skill-http-cache.catalog';
import { filterSkillsByAuthorities } from '../../skill-authorities.helper';
import { filterServableSkills, SKILLS_HTTP_SURFACE } from '../../skill-filter.helper';
import { formatSkillsForLlmCompact } from '../../skill-http.utils';

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  prefix: z.string(),
  /** The caller skill `authorities` are evaluated against. */
  authInfo: z.record(z.string(), z.unknown()),
});

const outputSchema = HttpTextSchema;

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'checkEnabled'],
  execute: ['generateContent'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'skills-http:llm-txt': FlowRunOptions<
      LlmTxtFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'skills-http:llm-txt' as const;
const { Stage } = FlowHooksOf<'skills-http:llm-txt'>(name);

/**
 * Flow for serving skill summaries at /llm.txt.
 *
 * This endpoint provides a compact, LLM-friendly summary of all available skills.
 * Each skill is listed with its name, description, tools, and tags.
 *
 * @example Response format
 * ```
 * # review-pr
 * Review a GitHub pull request
 * Tools: github_get_pr, github_add_comment
 * Tags: github, code-review
 *
 * ---
 *
 * # deploy-app
 * Deploy application to production
 * ```
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public', // Will use endpoint-specific auth if configured
  middleware: {
    method: 'GET',
    // What a document gives depends on the caller
    responseHeaders: NO_STORE_HEADERS,
  },
})
export default class LlmTxtFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('LlmTxtFlow');

  /**
   * Check if this flow should handle the request.
   * Matches GET requests to /llm.txt or configured path.
   */
  static canActivate(request: ServerRequest, scope: ScopeEntry): boolean {
    if (request.method !== 'GET') return false;

    const skillsConfig = scope.metadata.skillsConfig;
    if (!skillsConfig?.enabled) return false;

    const options = normalizeSkillsConfigOptions(skillsConfig);
    if (!options.normalizedLlmTxt.enabled) return false;

    const entryPrefix = normalizeEntryPrefix(scope.entryPath);
    const scopeBase = normalizeScopeBase(scope.routeBase);
    const basePath = `${entryPrefix}${scopeBase}`;
    const endpointPath = options.normalizedLlmTxt.path ?? '/llm.txt';

    // Support both /llm.txt and {basePath}/llm.txt
    const paths = new Set([endpointPath, `${basePath}${endpointPath}`]);

    return paths.has(request.path);
  }

  @Stage('checkIpFilter')
  async checkIpFilter() {
    enforceIpFilter(this.scope, this.tryGetContext()?.metadata.clientIp);
  }

  @Stage('acquireQuota')
  async acquireQuota() {
    await enforceGlobalRateLimit(this.scope, this.tryGetContext());
  }

  @Stage('checkEnabled')
  async checkEnabled() {
    const skillsConfig = this.scope.metadata.skillsConfig;
    if (!skillsConfig?.enabled) {
      this.respond(httpRespond.notFound('Skills HTTP endpoints not enabled'));
      return;
    }

    const options = normalizeSkillsConfigOptions(skillsConfig);
    if (!options.normalizedLlmTxt.enabled) {
      this.respond(httpRespond.notFound('llm.txt endpoint not enabled'));
      return;
    }

    const access = await authorizeSkillHttpRequest(this.scope, skillsConfig, this.rawInput.request, this.logger);
    if (!access.allowed) {
      this.respond({
        kind: 'text',
        status: access.status,
        body: access.error,
        contentType: 'text/plain; charset=utf-8',
        ...(access.headers ? { headers: access.headers } : {}),
      });
      return;
    }

    // `enabled` sources read the caller from the context, as they do for an MCP request
    this.tryGetContext()?.updateAuthInfo(access.authInfo);
    this.state.set({ prefix: options.prefix ?? '', authInfo: access.authInfo });
  }

  @Stage('generateContent')
  async generateContent() {
    const skillRegistry = this.scope.skills;

    if (!skillRegistry || !skillRegistry.hasAny()) {
      this.respond({
        kind: 'text',
        status: 200,
        body: '# No skills available\n\nNo skills have been registered on this server.',
        contentType: 'text/plain; charset=utf-8',
      });
      return;
    }

    // Get skills visible via HTTP, less those the caller's authorities don't admit. The cached
    // document lists every one of them, so it is only served to a caller the authorities and the
    // `skills:filter` flow let see all of them, and only when it was made from what these skills say now.
    const httpSkills = skillRegistry.getSkills({ includeHidden: false, visibility: 'http' });
    const skills = await filterServableSkills(
      this.scope,
      await filterSkillsByAuthorities(this.scope, httpSkills, this.state.required.authInfo),
      undefined,
      SKILLS_HTTP_SURFACE,
    );
    const cache = skills.length === httpSkills.length ? await getSkillHttpCache(this.scope) : undefined;
    const digest = cache ? llmTxtDigest(skills) : '';
    if (cache) {
      const cached = fromCachedDocument(await cache.getLlmTxt(), digest);
      if (cached) {
        this.respond({
          kind: 'text',
          status: 200,
          body: cached,
          contentType: 'text/plain; charset=utf-8',
        });
        return;
      }
    }

    if (skills.length === 0) {
      this.respond({
        kind: 'text',
        status: 200,
        body: '# No skills available\n\nNo skills are visible via HTTP on this server.',
        contentType: 'text/plain; charset=utf-8',
      });
      return;
    }

    const content = formatSkillsForLlmCompact(skills);

    // Store in cache
    if (cache) {
      await cache.setLlmTxt(toCachedDocument(content, digest));
    }

    this.respond({
      kind: 'text',
      status: 200,
      body: content,
      contentType: 'text/plain; charset=utf-8',
    });
  }
}
