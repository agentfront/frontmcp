/**
 * @file index.ts
 * @description Main barrel exports for @frontmcp/testing
 *
 * @example Quick Start with Fixtures
 * ```typescript
 * import { test, expect } from '@frontmcp/testing';
 *
 * test.use({
 *   server: './src/main.ts',
 *   port: 3003,
 * });
 *
 * test('server exposes tools', async ({ mcp }) => {
 *   const tools = await mcp.tools.list();
 *   expect(tools).toContainTool('my-tool');
 * });
 *
 * test('tool execution works', async ({ mcp }) => {
 *   const result = await mcp.tools.call('my-tool', { input: 'test' });
 *   expect(result).toBeSuccessful();
 * });
 * ```
 *
 * @example Manual Client Usage
 * ```typescript
 * import { McpTestClient, TestServer } from '@frontmcp/testing';
 *
 * const server = await TestServer.start({ command: 'npx tsx src/main.ts' });
 * const client = await McpTestClient.create({ baseUrl: server.info.baseUrl })
 *   .withTransport('streamable-http')
 *   .buildAndConnect();
 *
 * const tools = await client.tools.list();
 * console.log(tools);
 *
 * await client.disconnect();
 * await server.stop();
 * ```
 */

// ═══════════════════════════════════════════════════════════════════
// CLIENT
// ═══════════════════════════════════════════════════════════════════

export { McpTestClient } from './client/mcp-test-client';
export { McpTestClientBuilder } from './client/mcp-test-client.builder';
// The client side of the MCP files extension: FileInputs and transfers to a server's targets
export { fileInputOf, targetUrlOf, uploadToTarget, fetchDownload, type TestFile } from './client/file-transfer';
export type {
  McpTestClientConfig,
  McpResponse,
  McpErrorInfo,
  TestTransportType,
  TestAuthConfig,
  ToolResultWrapper,
  ResourceContentWrapper,
  PromptResultWrapper,
  LogEntry,
  LogLevel,
  RequestTrace,
  NotificationEntry,
  ProgressUpdate,
  ToolCallOptions,
  SessionInfo,
  AuthState,
} from './client/mcp-test-client.types';

// ═══════════════════════════════════════════════════════════════════
// TRANSPORT
// ═══════════════════════════════════════════════════════════════════

export type { McpTransport, TransportConfig, TransportState } from './transport/transport.interface';
export { StreamableHttpTransport } from './transport/streamable-http.transport';
export { SseTransport } from './transport/sse.transport';

// ═══════════════════════════════════════════════════════════════════
// AUTH
// ═══════════════════════════════════════════════════════════════════

export { TestTokenFactory } from '@frontmcp/auth/testing';
export type { CreateTokenOptions, TokenFactoryOptions } from '@frontmcp/auth/testing';
export { AuthHeaders } from './auth/auth-headers';
export { TestUsers, createTestUser } from './auth/user-fixtures';
export type { TestUserFixture } from './auth/user-fixtures';
export { MockOAuthServer } from '@frontmcp/auth/testing';
export type { MockOAuthServerOptions, MockOAuthServerInfo, MockTestUser } from '@frontmcp/auth/testing';
export { MockAPIServer } from './auth/mock-api-server';
export type {
  MockAPIServerOptions,
  MockAPIServerInfo,
  MockRoute,
  MockResponse,
  MockRequest,
  MockResponseHelper,
  MockRouteHandler,
} from './auth/mock-api-server';
export { MockCimdServer } from './auth/mock-cimd-server';
export type { MockCimdServerOptions, MockCimdServerInfo, MockCimdClientOptions } from './auth/mock-cimd-server';

// ═══════════════════════════════════════════════════════════════════
// SERVER
// ═══════════════════════════════════════════════════════════════════

export { TestServer } from './server/test-server';
export type { TestServerOptions, TestServerInfo } from './server/test-server';

// ═══════════════════════════════════════════════════════════════════
// HOST CONFORMANCE (http.hostFactory)
// ═══════════════════════════════════════════════════════════════════

export {
  describeHostConformance,
  hostConformanceSuite,
  HOST_CONFORMANCE_GROUPS,
  HostConformanceError,
} from './host-conformance';
export type {
  HostCapability,
  HostConformanceCase,
  HostConformanceGroup,
  HostConformanceOptions,
  HostConformanceSuite,
} from './host-conformance';

// ═══════════════════════════════════════════════════════════════════
// RUNTIME MATRIX (one suite on in-process, stdio, Node HTTP and Workers)
// ═══════════════════════════════════════════════════════════════════

export { describeRuntimes, RuntimeStartError, startRuntime, wranglerDevCommand } from './runtime-matrix';
export type {
  RuntimeConnectOptions,
  RuntimeContext,
  RuntimeMatrixOptions,
  RuntimeServer,
  StartedRuntime,
  TestRuntime,
} from './runtime-matrix';

// ═══════════════════════════════════════════════════════════════════
// WEBHOOK RECEIVER (MCP Events)
// ═══════════════════════════════════════════════════════════════════

export { WebhookReceiver } from './webhook/webhook-receiver';
export type {
  WebhookReceiverOptions,
  WebhookReceiverInfo,
  ReceivedWebhook,
  ReceivedWebhookKind,
} from './webhook/webhook-receiver';

// ═══════════════════════════════════════════════════════════════════
// CALL REPLAY
// ═══════════════════════════════════════════════════════════════════

export { replaySession, formatReplayReport } from './replay/replay-session';
export type { ReplayReport, ReplayedCall, ReplaySessionOptions, ReplayTarget } from './replay/replay-session';
export type { ReplayChange, ReplayError, ReplayOutcome, RecordedCall } from './replay/replay-diff';

// ═══════════════════════════════════════════════════════════════════
// ASSERTIONS
// ═══════════════════════════════════════════════════════════════════

export {
  McpAssertions,
  containsTool,
  containsResource,
  containsResourceTemplate,
  containsPrompt,
  isSuccessful,
  isError,
  hasTextContent,
  hasMimeType,
} from './assertions/mcp-assertions';

// ═══════════════════════════════════════════════════════════════════
// ERRORS
// ═══════════════════════════════════════════════════════════════════

export {
  TestClientError,
  ConnectionError,
  TimeoutError,
  McpProtocolError,
  ServerStartError,
  AssertionError,
  ReplayRecordingError,
} from './errors/index';

// ═══════════════════════════════════════════════════════════════════
// RE-EXPORTS FROM MCP SDK
// ═══════════════════════════════════════════════════════════════════

export type {
  DiscoverResult,
  InitializeResult,
  ListToolsResult,
  CallToolResult,
  ListResourcesResult,
  ReadResourceResult,
  ListResourceTemplatesResult,
  ListPromptsResult,
  GetPromptResult,
  Tool,
  Resource,
  ResourceTemplate,
  Prompt,
  // JSON-RPC types
  JSONRPCRequest,
  JSONRPCResponse,
} from './client/mcp-test-client.types';

// ═══════════════════════════════════════════════════════════════════
// FIXTURES (Primary API)
// ═══════════════════════════════════════════════════════════════════

export { test } from './fixtures';
export type {
  TestConfig,
  TestFixtures,
  AuthFixture,
  ServerFixture,
  TestFn,
  FixtureEachHook,
  TestWithFixtures,
  TestUser,
} from './fixtures';

// ═══════════════════════════════════════════════════════════════════
// EXPECT (Primary API)
// ═══════════════════════════════════════════════════════════════════

// Export the pre-typed expect with MCP matchers (Playwright-style approach)
// This provides proper typing without relying on global namespace augmentation
export { expect } from './expect';

// ═══════════════════════════════════════════════════════════════════
// CUSTOM MATCHERS
// ═══════════════════════════════════════════════════════════════════

export { mcpMatchers } from './matchers';
export type { McpMatchers } from './matchers';

// ═══════════════════════════════════════════════════════════════════
// INTERCEPTORS & MOCKING
// ═══════════════════════════════════════════════════════════════════

export { DefaultMockRegistry, DefaultInterceptorChain, mockResponse, interceptors } from './interceptor';

export type {
  InterceptorContext,
  InterceptorResult,
  RequestInterceptor,
  ResponseInterceptorContext,
  ResponseInterceptorResult,
  ResponseInterceptor,
  MockDefinition,
  MockRegistry,
  MockHandle,
  InterceptorChain,
} from './interceptor';

// ═══════════════════════════════════════════════════════════════════
// HTTP MOCKING (for offline testing)
// ═══════════════════════════════════════════════════════════════════

export { httpMock, httpResponse } from './http-mock';

export type {
  HttpMethod,
  HttpRequestMatcher,
  HttpMockResponse,
  HttpMockDefinition,
  HttpRequestInfo,
  HttpMockHandle,
  HttpInterceptor,
  HttpMockManager,
  HttpMockOptions,
} from './http-mock';

// ═══════════════════════════════════════════════════════════════════
// UI TESTING
// ═══════════════════════════════════════════════════════════════════

export { uiMatchers, UIAssertions } from './ui';

// ═══════════════════════════════════════════════════════════════════
// PLATFORM TESTING
// ═══════════════════════════════════════════════════════════════════

export type { TestPlatformType, PlatformMetaNamespace, TestClientInfo } from './platform';

export {
  getPlatformMetaNamespace,
  getPlatformMimeType,
  isOpenAIPlatform,
  isExtAppsPlatform,
  isUiPlatform,
  getToolsListMetaPrefixes,
  getToolCallMetaPrefixes,
  getForbiddenMetaPrefixes,
  getPlatformClientInfo,
  buildUserAgent,
  getPlatformUserAgent,
  PLATFORM_DETECTION_PATTERNS,
} from './platform';

// ═══════════════════════════════════════════════════════════════════
// EXAMPLE TOOLS (for E2E platform testing)
// ═══════════════════════════════════════════════════════════════════

export {
  // Tool configurations
  BASIC_UI_TOOL_CONFIG,
  FULL_UI_TOOL_CONFIG,
  basicUIToolInputSchema,
  basicUIToolOutputSchema,
  fullUIToolInputSchema,
  fullUIToolOutputSchema,
  // Execution helpers
  generateBasicUIToolOutput,
  generateFullUIToolOutput,
  // Expected meta keys
  EXPECTED_OPENAI_TOOLS_LIST_META_KEYS,
  EXPECTED_OPENAI_TOOL_CALL_META_KEYS,
  EXPECTED_EXTAPPS_TOOLS_LIST_META_KEYS,
  EXPECTED_EXTAPPS_TOOL_CALL_META_KEYS,
  EXPECTED_GENERIC_TOOLS_LIST_META_KEYS,
  EXPECTED_GENERIC_TOOL_CALL_META_KEYS,
} from './example-tools';

// ═══════════════════════════════════════════════════════════════════
// PERFORMANCE TESTING
// ═══════════════════════════════════════════════════════════════════

export {
  // Primary API
  perfTest,

  // Metrics Collection
  MetricsCollector,
  isGcAvailable,
  forceGc,
  forceFullGc,
  formatBytes,
  formatMicroseconds,
  formatDuration,

  // Leak Detection
  LeakDetector,
  assertNoLeak,
  createLeakDetector,

  // Fixtures
  createPerfFixtures,
  PerfFixturesImpl,
  getGlobalMeasurements,
  clearGlobalMeasurements,

  // Baseline Storage
  BaselineStore,
  parseBaselineFromComment,
  formatBaselineAsComment,
  getBaselineStore,

  // Regression Detection
  RegressionDetector,
  summarizeRegressions,
  getRegressionDetector,

  // Report Generation
  ReportGenerator,
  saveReports,
  createReportGenerator,
} from './perf';

// ═══════════════════════════════════════════════════════════════════
// RAW MCP CLIENT (for low-level e2e testing)
// ═══════════════════════════════════════════════════════════════════

export { McpClient, McpStdioClientTransport, isTcpPortListening } from './raw-client';

export type {
  // Memory & CPU Types
  MemoryMetrics,
  CpuMetrics,
  PerfSnapshot,

  // Measurement Types
  PerfMeasurement,
  PerfIssue,
  PerfThresholds,

  // Leak Detection Types
  LeakDetectionOptions,
  LeakDetectionResult,

  // Baseline & Regression Types
  MetricBaseline,
  TestBaseline,
  PerfBaseline,
  RegressionConfig,
  MetricRegression,
  RegressionResult,

  // Report Types
  PerfTestSummary,
  ProjectSummary,
  PerfReport,

  // Fixture Types
  PerfFixtures,
  PerfTestFixtures,
  PerfTestConfig,
  PerfTestFn,
  PerfTestWithFixtures,
} from './perf';
