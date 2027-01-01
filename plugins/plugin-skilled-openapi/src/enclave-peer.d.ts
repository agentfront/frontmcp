// Ambient declarations for the OPTIONAL `@enclave-vm` peers used by the codecall
// tool (`run_workflow`). They are lazy-imported at runtime: bundled (worker-safe
// source alias) on a V8-isolate target, resolved from node_modules on Node when
// installed, and a graceful "not available" error otherwise. Declaring them here
// lets the plugin typecheck/build without the (unpublished) packages installed,
// while keeping the import specifiers literal so a bundler can alias them.

declare module '@enclave-vm/ast' {
  export function transformAgentScript(
    code: string,
    config?: {
      wrapInMain?: boolean;
      transformCallTool?: boolean;
      transformLoops?: boolean;
      additionalIdentifiers?: string[];
    },
  ): string;
  export interface ValidationIssue {
    code: string;
    message: string;
    data?: Record<string, unknown>;
  }
  export interface ValidationResult {
    valid: boolean;
    issues: ValidationIssue[];
    ast?: unknown;
    parseError?: Error;
    preScanError?: Error;
  }
  export class JSAstValidator {
    constructor(rules?: unknown[]);
    validate(
      source: string,
      config?: {
        preScan?: { preset?: 'agentscript' | 'strict' | 'secure' | 'standard' | 'permissive' };
        maxIssues?: number;
      },
    ): Promise<ValidationResult>;
  }
  export class UnknownGlobalRule {
    constructor(options?: { allowedGlobals?: string[]; allowStandardGlobals?: boolean });
  }
  export function generateCode(ast: unknown): string;
}

declare module '@enclave-vm/core/worker' {
  export interface ExecutionContext {
    config: {
      maxToolCalls?: number;
      timeout?: number;
      maxSanitizeDepth?: number;
      maxSanitizeProperties?: number;
      sanitizeStackTraces?: boolean;
      toolBridge?: { mode?: 'string'; maxPayloadBytes?: number };
      maxConsoleCalls?: number;
      maxConsoleOutputBytes?: number;
    };
    stats: { duration: number; toolCallCount: number; iterationCount: number; startTime: number };
    abortController: AbortController;
    aborted: boolean;
    toolHandler?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  }
  export interface ExecutionResult<T = unknown> {
    success: boolean;
    value?: T;
    error?: { message: string; name?: string; code?: string };
    stats: { duration: number; toolCallCount: number; iterationCount: number; startTime: number; endTime?: number };
  }
  export class InterpreterAdapter {
    constructor(options?: {
      maxSteps?: number;
      maxCallDepth?: number;
      maxPendingCalls?: number;
      maxAllocationBytes?: number;
    });
    execute<T = unknown>(code: string, context: ExecutionContext): Promise<ExecutionResult<T>>;
    dispose(): void;
  }
}

declare module '@enclave-vm/browser' {
  export interface ExecutionResult<T = unknown> {
    success: boolean;
    value?: T;
    error?: { message: string; name: string; code?: string };
    stats: { duration: number; toolCallCount: number; iterationCount: number; startTime: number; endTime: number };
  }
  export interface SecureProxyLevelConfig {
    blockConstructor: boolean;
    blockPrototype: boolean;
    blockLegacyAccessors: boolean;
    proxyMaxDepth: number;
    throwOnBlocked: boolean;
  }
  export interface BrowserEnclaveOptions {
    securityLevel?: 'STRICT' | 'SECURE' | 'STANDARD' | 'PERMISSIVE';
    preset?: 'agentscript' | 'strict' | 'secure' | 'standard' | 'permissive';
    preScan?: { preset?: 'agentscript' | 'strict' | 'secure' | 'standard' | 'permissive' };
    validate?: boolean;
    transform?: boolean;
    timeout?: number;
    toolCallGraceMs?: number;
    maxToolCalls?: number;
    maxIterations?: number;
    memoryLimit?: number;
    maxSanitizeDepth?: number;
    maxSanitizeProperties?: number;
    sanitizeStackTraces?: boolean;
    maxConsoleCalls?: number;
    maxConsoleOutputBytes?: number;
    globals?: Record<string, unknown>;
    toolNamespaces?: Record<string, string[] | Record<string, string>>;
    allowFunctionsInGlobals?: boolean;
    secureProxyConfig?: Partial<SecureProxyLevelConfig>;
    customSerializablePatterns?: { id: string; description: string; detectBody: string }[];
    doubleIframe?: {
      enabled?: boolean;
      parentTimeoutBuffer?: number;
      parentValidation?: {
        validateOperationNames: boolean;
        maxOperationsPerSecond: number;
        blockSuspiciousSequences: boolean;
        rapidEnumerationThreshold: number;
        rapidEnumerationOverrides: Record<string, number>;
        suspiciousPatterns: { id: string; description: string; detect: (...args: never[]) => boolean }[];
      };
    };
  }
  export class BrowserEnclave {
    constructor(options?: BrowserEnclaveOptions);
    run<T = unknown>(
      code: string,
      toolHandler?: (toolName: string, args: Record<string, unknown>) => Promise<unknown>,
    ): Promise<ExecutionResult<T>>;
    dispose(): void;
  }
}
