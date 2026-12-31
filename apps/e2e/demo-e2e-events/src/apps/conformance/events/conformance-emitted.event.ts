import { z } from '@frontmcp/lazy-zod';
import { event } from '@frontmcp/sdk';

/** Test-only: an event whose region travels in a header too, for proxies that route by it. */
export const conformanceRouted = event({
  name: 'conformance.routed',
  description: 'Test-only: occurrences of one region',
  inputSchema: { region: z.string().meta({ 'x-mcp-header': 'Region' }) },
  payloadSchema: { seq: z.number().int(), topic: z.string() },
  match: (occurrence, args) => args.region === occurrence.data.topic,
});

/** Test-only: an emit-only event the `conformance_emit` tool publishes, offered in every mode. */
export const conformanceEmitted = event({
  name: 'conformance.emitted',
  description: 'Test-only: occurrences the conformance_emit tool publishes',
  inputSchema: { topic: z.string().optional().describe('Only occurrences of this topic') },
  payloadSchema: { seq: z.number().int(), topic: z.string() },
  match: (occurrence, args) => args.topic === undefined || args.topic === occurrence.data.topic,
});
