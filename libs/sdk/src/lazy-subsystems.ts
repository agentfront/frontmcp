// The CommonJS build's `./subsystems` (see esbuild.cjs.config.js): a subsystem loads the first time one of its exports is read.
{
  const defineLazyExports = (load: () => Record<string, unknown>, names: readonly string[]): void => {
    let loaded: Record<string, unknown> | undefined;
    for (const name of names) {
      Object.defineProperty(exports, name, { enumerable: true, get: () => (loaded ??= load())[name] });
    }
  };

  defineLazyExports(
    () => require('./remote-mcp'),
    [
      'CapabilityCache',
      'CircuitBreaker',
      'CircuitBreakerManager',
      'CircuitOpenError',
      'HealthCheckManager',
      'HealthChecker',
      'McpClientService',
      'buildRemotePromptRecord',
      'buildRemoteResourceRecord',
      'buildRemoteResourceTemplateRecord',
      'buildRemoteToolRecord',
      'createRemotePromptContextClass',
      'createRemotePromptInstance',
      'createRemoteResourceContextClass',
      'createRemoteResourceInstance',
      'createRemoteResourceTemplateInstance',
      'createRemoteToolContextClass',
      'createRemoteToolInstance',
      'isAuthError',
      'isConnectionError',
      'isTransientError',
      'withRetry',
    ],
  );
  defineLazyExports(
    () => require('./remote-mcp/mcp-stateless-client.adapter'),
    ['McpStatelessClientAdapter', 'negotiateRemoteProtocol'],
  );
  defineLazyExports(
    () => require('./esm-loader'),
    [
      'DEFAULT_NPM_REGISTRY',
      'ESM_SH_BASE_URL',
      'EsmCacheManager',
      'EsmModuleLoader',
      'MANIFEST_PRIMITIVE_KEYS',
      'VersionPoller',
      'VersionResolver',
      'buildEsmPromptRecord',
      'buildEsmResourceRecord',
      'buildEsmShUrl',
      'buildEsmToolRecord',
      'compareVersions',
      'createEsmPromptContextClass',
      'createEsmPromptInstance',
      'createEsmResourceContextClass',
      'createEsmResourceInstance',
      'createEsmToolContextClass',
      'createEsmToolInstance',
      'esmRegistryAuthSchema',
      'frontMcpPackageManifestSchema',
      'getRegistryUrl',
      'isNewerVersion',
      'isPackageSpecifier',
      'isValidRange',
      'isValidVersion',
      'maxSatisfying',
      'normalizeEsmExport',
      'parsePackageSpecifier',
      'resolveRegistryToken',
      'satisfiesRange',
    ],
  );
  defineLazyExports(
    () => require('./job'),
    [
      'JobRegistry',
      'JobInstance',
      'JobPermissionGuard',
      'JobExecutionManager',
      'JobAdmission',
      'JobEmitter',
      'JobRunResource',
      'jobRunUri',
      'mayAccessRun',
    ],
  );
  defineLazyExports(
    () => require('./job/tools'),
    ['ExecuteJobTool', 'GetJobStatusTool', 'CancelJobTool', 'ListJobsTool', 'RegisterJobTool'],
  );
  defineLazyExports(
    () => require('./workflow'),
    ['WorkflowRegistry', 'WorkflowInstance', 'WorkflowEngine', 'WorkflowStepExecutor', 'WorkflowEmitter'],
  );
  defineLazyExports(
    () => require('./workflow/tools'),
    [
      'ExecuteWorkflowTool',
      'GetWorkflowStatusTool',
      'ListWorkflowsTool',
      'RegisterWorkflowTool',
      'RemoveWorkflowTool',
      'UpdateWorkflowTool',
    ],
  );
  defineLazyExports(
    () => require('./transport/adapters/streamable-http-transport'),
    ['RecreateableStreamableHTTPServerTransport'],
  );
  defineLazyExports(() => require('./transport/adapters/sse-transport'), ['RecreateableSSEServerTransport']);
  defineLazyExports(() => require('#sse-transport'), ['SSEServerTransport']);
  defineLazyExports(
    () => require('./transport/event-stores'),
    ['createEventStore', 'MemoryEventStore', 'RedisEventStore'],
  );
  defineLazyExports(
    () => require('./channel'),
    [
      'ChannelInstance',
      'ChannelRegistry',
      'ChannelEmitter',
      'ChannelNotificationService',
      'ChannelEventBus',
      'ChannelReplyTool',
    ],
  );
  defineLazyExports(
    () => require('./event'),
    [
      'EventInstance',
      'EventRegistry',
      'MAX_OPEN_STREAMS',
      'MAX_POLL_LEASES',
      'POLL_LEASE_INTERVALS',
      'POLL_LEASE_MIN_MS',
      'POLL_LEASE_SWEEP_INTERVAL_MS',
      'SUBSCRIPTION_SWEEP_INTERVAL_MS',
      'SUSPEND_AFTER_FAILURES',
      'SUSPEND_AFTER_MS',
      'SUSPEND_AFTER_WAITING',
      'pollLeaseMs',
    ],
  );
  defineLazyExports(
    () => require('./skill-client'),
    ['SkillsExtensionClient', 'SkillVerificationError', 'skillEntryProblems'],
  );
  defineLazyExports(
    () => require('./event-client'),
    [
      'EventsClient',
      'createEventWebhookReceiver',
      'EventRequestError',
      'EventsNotSupportedError',
      'httpEventsTransport',
      'EventSubscriptionTerminatedError',
      'DuplicateEventSubscriptionError',
      'NoCompatibleDeliveryModeError',
    ],
  );
  defineLazyExports(() => require('./files/memory-file-storage'), ['MemoryFileStorage']);
  defineLazyExports(() => require('./manifest/bundled-files'), ['registerBundledFiles']);
  defineLazyExports(() => require('./background-run/handed-over-run'), ['handedOverWork', 'isSealedRun']);
  defineLazyExports(() => require('./clock/server-clock'), ['ServerClock']);
  defineLazyExports(() => require('./notification/session-messages'), ['SessionMessageReader', 'SessionMessageSender']);
}
