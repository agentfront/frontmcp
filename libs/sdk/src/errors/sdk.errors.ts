import { InternalMcpError, PublicMcpError } from './mcp.error';

/**
 * Thrown when a flow exits without producing output.
 */
export class FlowExitedWithoutOutputError extends InternalMcpError {
  constructor() {
    super('Flow exited without producing output', 'FLOW_EXITED_WITHOUT_OUTPUT');
  }
}

/**
 * A request whose entry could not be found together with its hooks, because the server's apps kept changing meanwhile, as
 * by updates of ESM packages. The entry did not run: the request can be sent again.
 */
export class EntryUpdatingError extends PublicMcpError {
  constructor() {
    super('The apps of the server are being updated', 'ENTRY_UPDATING', 503, undefined, {
      say: 'Send the request again: nothing of it ran.',
    });
  }

  override publicData(): { retryable: boolean } {
    return { retryable: true };
  }
}

/**
 * Thrown when no MCP server is found.
 */
export class ServerNotFoundError extends InternalMcpError {
  constructor() {
    super('Server not found', 'SERVER_NOT_FOUND');
  }
}

/**
 * Thrown when a config file is not found.
 */
export class ConfigNotFoundError extends InternalMcpError {
  constructor(path: string, triedPaths?: string[]) {
    const msg = triedPaths?.length
      ? `Config not found at "${path}". Tried: ${triedPaths.join(', ')}`
      : `Config not found at "${path}"`;
    super(msg, 'CONFIG_NOT_FOUND');
  }
}

/**
 * Thrown when session verification fails.
 */
export class SessionVerificationFailedError extends InternalMcpError {
  constructor() {
    super('Session verification failed', 'SESSION_VERIFICATION_FAILED');
  }
}

/**
 * Thrown when a context extension is not available.
 */
export class ContextExtensionNotAvailableError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(message: string, cause?: Error) {
    super(message, 'CONTEXT_EXTENSION_NOT_AVAILABLE');
    this.originalError = cause;
  }
}

/**
 * Thrown when scope configuration is invalid.
 */
export class ScopeConfigurationError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'SCOPE_CONFIGURATION_ERROR');
  }
}

/**
 * Thrown at startup when a production server that serves HTTP sets no `auth`: it would be open to anyone without
 * anyone choosing that. `auth: { mode: 'public' }` written in the config keeps an open server.
 */
export class AuthModeRequiredError extends InternalMcpError {
  constructor(scopes: readonly string[] = []) {
    const where = scopes.length > 0 ? ` (the splitByApp apps ${scopes.join(', ')} set none)` : '';
    super(
      `A production server must set auth explicitly${where}. Set auth in @FrontMcp: ` +
        "{ mode: 'transparent' }, 'local', 'remote' or 'static' to require a token, or { mode: 'public' } to keep " +
        'the server open to anyone.',
      'AUTH_MODE_REQUIRED',
    );
  }
}

/**
 * Thrown at startup by a production server with `storage: { memory: 'error' }` that keeps state in memory.
 */
export class InMemoryStateError extends InternalMcpError {
  constructor(description: string) {
    super(description, 'IN_MEMORY_STATE');
  }
}

/**
 * Thrown by `this.fetch()` for a destination `fetch.egress` refuses: a loopback, private, link-local or cloud metadata
 * address by default, or one a `deny` entry lists. Masked in production; the code stays.
 */
export class EgressDeniedError extends InternalMcpError {
  constructor(destination: string, reason: string) {
    super(`this.fetch() refused ${destination}: ${reason}`, 'EGRESS_DENIED');
  }
}

/**
 * Thrown when HA (High Availability) configuration is invalid or missing.
 */
export class HaConfigurationError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'HA_CONFIGURATION_ERROR');
  }
}

/**
 * Thrown when `CallRecorderPlugin.init()` is given options it cannot honour.
 */
export class CallRecorderConfigurationError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'CALL_RECORDER_CONFIGURATION_ERROR');
  }
}

/**
 * Thrown when an invoke state key is missing.
 */
export class InvokeStateMissingKeyError extends InternalMcpError {
  constructor(key: string) {
    super(`Invoke state missing key: "${key}"`, 'INVOKE_STATE_MISSING_KEY');
  }
}

/**
 * Thrown when a skill session operation fails.
 */
export class SkillSessionError extends InternalMcpError {
  constructor(operation: string, reason: string) {
    super(`Skill session ${operation} failed: ${reason}`, 'SKILL_SESSION_ERROR');
  }
}

/**
 * Thrown when a skill is invalid.
 */
export class InvalidSkillError extends InternalMcpError {
  constructor(name: string, details: string) {
    super(`Invalid skill "${name}": ${details}`, 'INVALID_SKILL');
  }
}

/**
 * Thrown when fetching skill instructions fails.
 */
export class SkillInstructionFetchError extends InternalMcpError {
  constructor(url: string, status: number, statusText: string) {
    super(
      `Failed to fetch skill instructions from "${url}": ${status} ${statusText}`,
      'SKILL_INSTRUCTION_FETCH_FAILED',
    );
  }
}

/**
 * Thrown when an instruction source is invalid.
 */
export class InvalidInstructionSourceError extends InternalMcpError {
  constructor() {
    super('Invalid instruction source', 'INVALID_INSTRUCTION_SOURCE');
  }
}

/**
 * Thrown when a user calls `SkillContext.loadInstructions()` or
 * `SkillContext.build()` directly on a skill that does not override them.
 *
 * Under the normal `@Skill`-decorator flow these methods are never invoked on
 * the user's class — the runtime drives loading via `SkillInstance` against
 * the decorator metadata. This error fires only when user code constructs a
 * `SkillContext` subclass manually (outside the decorator pipeline) and
 * forgets to provide an implementation.
 */
export class SkillContextNotImplementedError extends InternalMcpError {
  constructor(skillName: string, method: 'loadInstructions' | 'build') {
    super(
      `SkillContext.${method}() was called on skill "${skillName}" but no implementation ` +
        `was provided. When using @Skill, the runtime loads instructions via SkillInstance; ` +
        `this method only needs an implementation if you bypass the @Skill decorator pipeline.`,
      'SKILL_CONTEXT_NOT_IMPLEMENTED',
    );
  }
}

/**
 * Thrown when a serverless handler is not initialized.
 */
export class ServerlessHandlerNotInitializedError extends InternalMcpError {
  constructor() {
    super('Serverless handler is not initialized', 'SERVERLESS_HANDLER_NOT_INITIALIZED');
  }
}

/**
 * A feature needs a package the server does not install: an optional peer of `@frontmcp/sdk` since 2.0 (#1646).
 */
export class MissingPackageError extends InternalMcpError {
  readonly packageName: string;

  constructor(packageName: string, feature: string) {
    super(`${feature} needs the ${packageName} package: install it with npm i ${packageName}`, 'MISSING_PACKAGE');
    this.packageName = packageName;
  }
}

/**
 * Thrown when a required prompt argument is missing.
 * This is a PUBLIC error (400) since it represents user-facing input validation.
 */
export class MissingPromptArgumentError extends PublicMcpError {
  constructor(argName: string) {
    super(`Missing required argument: ${argName}`, 'MISSING_PROMPT_ARGUMENT', 400);
  }
}

/**
 * Thrown when a dynamic adapter has a name conflict.
 */
export class DynamicAdapterNameError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'DYNAMIC_ADAPTER_NAME_ERROR');
  }
}

/**
 * Thrown when an agent config key is not found.
 */
export class AgentConfigKeyNotFoundError extends InternalMcpError {
  constructor(path: string) {
    super(`Agent config key not found: "${path}"`, 'AGENT_CONFIG_KEY_NOT_FOUND');
  }
}

/**
 * Thrown when an agent tool execution fails.
 */
export class AgentToolExecutionError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'AGENT_TOOL_EXECUTION_ERROR');
  }
}

/**
 * Thrown when an agent method is not available.
 */
export class AgentMethodNotAvailableError extends InternalMcpError {
  constructor(method: string, name: string) {
    super(`Agent method "${method}" is not available on "${name}"`, 'AGENT_METHOD_NOT_AVAILABLE');
  }
}

/**
 * Thrown when the Upstash store of the `redis` option does not serve a feature.
 */
export class UpstashNotSupportedError extends InternalMcpError {
  constructor(feature: string) {
    super(`Upstash does not support: ${feature}`, 'UPSTASH_NOT_SUPPORTED');
  }
}

/**
 * Thrown when Upstash async initialization is required.
 */
export class UpstashAsyncInitRequiredError extends InternalMcpError {
  constructor(message?: string) {
    super(message || 'Upstash requires async initialization. Call init() before use.', 'UPSTASH_ASYNC_INIT_REQUIRED');
  }
}

/**
 * Thrown when a required config value is undefined.
 */
export class RequiredConfigUndefinedError extends InternalMcpError {
  constructor(path: string) {
    super(`Required configuration path "${path}" is undefined`, 'REQUIRED_CONFIG_UNDEFINED');
  }
}

/**
 * Thrown when a registry is accessed before initialization.
 */
export class RegistryNotInitializedError extends InternalMcpError {
  constructor(owner: string, registry: string) {
    super(`${owner}: "${registry}" registry is not initialized`, 'REGISTRY_NOT_INITIALIZED');
  }
}

/**
 * Thrown when an enclave execution fails.
 */
export class EnclaveExecutionError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(message: string, cause?: Error) {
    super(`Enclave execution failed: ${message}`, 'ENCLAVE_EXECUTION_FAILED');
    this.originalError = cause;
  }
}

/**
 * Thrown when a dynamic job is executed directly instead of through the enclave bridge.
 */
export class DynamicJobDirectExecutionError extends InternalMcpError {
  constructor(jobName?: string) {
    const msg = jobName
      ? `Dynamic job "${jobName}" must be executed through the enclave bridge`
      : 'Dynamic jobs must be executed through the enclave bridge';
    super(msg, 'DYNAMIC_JOB_DIRECT_EXECUTION');
  }
}

/**
 * Thrown when a flow stage receives missing or undefined input
 * (e.g., `request` is undefined in a well-known flow's parseInput stage).
 */
export class FlowInputMissingError extends InternalMcpError {
  readonly field: string;
  readonly flowName?: string;

  constructor(field: string, flowName?: string) {
    const msg = flowName
      ? `Flow "${flowName}" is missing required input: "${field}"`
      : `Flow input missing required field: "${field}"`;
    super(msg, 'FLOW_INPUT_MISSING');
    this.field = field;
    this.flowName = flowName;
  }
}
