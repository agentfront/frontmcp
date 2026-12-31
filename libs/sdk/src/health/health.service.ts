/**
 * @file health.service.ts
 * @description Core health and readiness orchestrator.
 */

import { getRuntimeContext, isProduction, sha256Hex, SharedRun } from '@frontmcp/utils';

import type { HealthOptionsInterface, HealthProbeDefinition, ServerInfoOptions } from '../common';
import { createRemoteAppProbe, createTransportSessionProbe, type HealthResultProvider } from './health.probes';
import type { CatalogInfo, HealthProbe, HealthProbeResult, HealthzResponse, ReadyzResponse } from './health.types';

const processStartTime = Date.now();

/**
 * Minimal scope interface for auto-discovery.
 * Avoids importing the full Scope class to prevent circular dependencies.
 */
export interface HealthScopeView {
  readonly transportService?: {
    pingSessionStore(): Promise<boolean>;
  };
  readonly tools: {
    getTools(includeHidden?: boolean): Array<{ name: string }>;
  };
  readonly resources: {
    getResources(includeHidden?: boolean): unknown[];
  };
  readonly prompts: {
    getPrompts(includeHidden?: boolean): unknown[];
  };
  readonly skills: {
    getSkills(includeHidden?: boolean): unknown[];
  };
  readonly agents: {
    getAgents(): unknown[];
  };
  readonly apps: {
    getApps(): Array<{
      readonly id: string;
      readonly isRemote: boolean;
      /** Whether only a person's own sign-in opens a connection to it, so the server has none to check. */
      readonly signsInPeople?: boolean;
      getMcpClient?(): { getHealthStatus(appId: string): unknown };
    }>;
  };
  readonly haManager?: {
    isStarted(): boolean;
    isNodeAlive(nodeId: string): Promise<boolean>;
    getNodeId(): string;
  };
  /** Checks plugins add with `scope.registerHealthProbe()`, read again at every check. */
  readonly healthProbes?: readonly HealthProbeDefinition[];
}

export class HealthService {
  private readonly probeSources: Array<() => readonly HealthProbe[]> = [];
  private readonly config: HealthOptionsInterface;
  private readonly serverInfo: ServerInfoOptions;
  private scopeView?: HealthScopeView;
  /** The readiness check that runs now, which every request that comes meanwhile is answered with. */
  private readonly readinessCheck = new SharedRun<ReadyzResponse>();

  constructor(config: HealthOptionsInterface, serverInfo: ServerInfoOptions) {
    this.config = config;
    this.serverInfo = serverInfo;
  }

  // ============================================
  // PROBE REGISTRATION
  // ============================================

  /**
   * Register a health probe.
   */
  registerProbe(probe: HealthProbe): void {
    this.probeSources.push(() => [probe]);
  }

  /**
   * Register a list of probes that every check reads again, so a probe added to it or removed from it later counts.
   */
  registerProbeSource(source: () => readonly HealthProbe[]): void {
    this.probeSources.push(source);
  }

  /**
   * Auto-discover and register probes from scope infrastructure.
   *
   * Walks the scope's stores and registries to create built-in probes:
   * - Session store (if transport persistence is configured)
   * - Remote MCP apps (via existing HealthCheckManager)
   * - Probes plugins register on the scope, at any time
   * - User-defined probes from config
   */
  autoDiscoverProbes(scope: HealthScopeView): void {
    this.scopeView = scope;

    // Session store probe
    if (scope.transportService) {
      this.registerProbe(createTransportSessionProbe(scope.transportService));
    }

    // Remote app probes
    for (const app of scope.apps.getApps()) {
      if (app.isRemote && !app.signsInPeople && typeof app.getMcpClient === 'function') {
        const client = app.getMcpClient();
        if (client && typeof client.getHealthStatus === 'function') {
          this.registerProbe(createRemoteAppProbe(app.id, client as HealthResultProvider));
        }
      }
    }

    // HA probe (distributed mode only)
    if (scope.haManager?.isStarted()) {
      const ha = scope.haManager;
      this.registerProbe({
        name: 'ha',
        check: async () => {
          const alive = await ha.isNodeAlive(ha.getNodeId());
          return {
            status: alive ? 'healthy' : 'unhealthy',
            details: { nodeId: ha.getNodeId(), heartbeatActive: alive },
          };
        },
      });
    }

    this.registerProbeSource(() => scope.healthProbes ?? []);

    // User-defined probes
    const userProbes = (this.config.probes ?? []) as HealthProbeDefinition[];
    for (const probe of userProbes) {
      if (probe && typeof probe.check === 'function' && typeof probe.name === 'string') {
        this.registerProbe({ name: probe.name, check: () => probe.check() });
      }
    }
  }

  // ============================================
  // HEALTHZ (LIVENESS)
  // ============================================

  /**
   * Get liveness response. Synchronous, no I/O. `runtime` goes with the details (`health.includeDetails`).
   */
  getHealthz(): HealthzResponse {
    const ctx = this.resolveIncludeDetails() ? getRuntimeContext() : undefined;
    return {
      status: 'ok',
      server: {
        name: this.serverInfo.name ?? 'unknown',
        version: this.serverInfo.version ?? 'unknown',
      },
      ...(ctx && {
        runtime: { platform: ctx.os, runtime: ctx.runtime, deployment: ctx.deployment, env: ctx.env },
      }),
      uptime: (Date.now() - processStartTime) / 1000,
    };
  }

  // ============================================
  // READYZ (READINESS)
  // ============================================

  /**
   * Get readiness response. Runs all probes in parallel with per-probe timeout; requests that come while they run
   * share the answer.
   */
  getReadyz(): Promise<ReadyzResponse> {
    return this.readinessCheck.join(() => this.checkReadiness());
  }

  private async checkReadiness(): Promise<ReadyzResponse> {
    const start = Date.now();
    const timeoutMs = this.config.readyz?.timeoutMs ?? 5000;
    const includeDetails = this.resolveIncludeDetails();

    // Run all probes in parallel with timeout
    const results = await Promise.all(
      this.getProbes().map(async (probe) => {
        const result = await this.runProbeWithTimeout(probe, timeoutMs);
        return { name: probe.name, result };
      }),
    );

    // Compute aggregate status
    const hasUnhealthy = results.some((r) => r.result.status === 'unhealthy');
    const catalog = this.computeCatalogInfo();

    const response: ReadyzResponse = {
      status: hasUnhealthy ? 'not_ready' : 'ready',
      totalLatencyMs: Date.now() - start,
      catalog,
    };

    if (includeDetails) {
      const probes: Record<string, HealthProbeResult> = {};
      for (const { name, result } of results) {
        probes[name] = result;
      }
      response.probes = probes;
    }

    return response;
  }

  /**
   * Get the number of registered probes.
   */
  getProbeCount(): number {
    return this.getProbes().length;
  }

  /**
   * Get the probes the next check runs (used for aggregation across scopes).
   */
  getProbes(): readonly HealthProbe[] {
    return this.probeSources.flatMap((source) => source());
  }

  /**
   * Set the scope view for catalog computation (used for composite services).
   */
  setScopeView(scope: HealthScopeView): void {
    this.scopeView = scope;
  }

  // ============================================
  // PRIVATE HELPERS
  // ============================================

  private async runProbeWithTimeout(probe: HealthProbe, timeoutMs: number): Promise<HealthProbeResult> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<HealthProbeResult>((resolve) => {
        timeoutId = setTimeout(
          () =>
            resolve({
              status: 'unhealthy',
              latencyMs: timeoutMs,
              error: `Probe timed out after ${timeoutMs}ms`,
            }),
          timeoutMs,
        );
      });

      return await Promise.race([probe.check(), timeoutPromise]);
    } catch (err) {
      return {
        status: 'unhealthy',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  private computeCatalogInfo(): CatalogInfo {
    if (!this.scopeView) {
      return {
        toolsHash: '',
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0,
        skillCount: 0,
        agentCount: 0,
      };
    }

    const tools = this.scopeView.tools.getTools(true);
    const toolNames = tools.map((t) => t.name).sort();
    const toolsHash = sha256Hex(toolNames.join(','));

    return {
      toolsHash,
      toolCount: tools.length,
      resourceCount: this.scopeView.resources.getResources(true).length,
      promptCount: this.scopeView.prompts.getPrompts(true).length,
      skillCount: this.scopeView.skills.getSkills(true).length,
      agentCount: this.scopeView.agents.getAgents().length,
    };
  }

  private resolveIncludeDetails(): boolean {
    if (this.config.includeDetails !== undefined) {
      return this.config.includeDetails;
    }
    return !isProduction();
  }
}
