/// <reference types="jest" />
/** The JSON Schema of the MCP Events extension (ext-events, commit 537c03d), as `schema/beta/schema.json` has it. */
import { join } from 'node:path';

import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { readFileSync } from '@frontmcp/utils';

const SCHEMA_FILE = join(__dirname, '../../event/__tests__/fixtures/ext-events-beta.schema.json');
const { $defs } = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')) as { $defs: Record<string, object> };

/** What the extension's schema says against `value` as one of its `$defs`; undefined when it passes. */
export function eventsSchemaProblem(definition: string, value: unknown): string | undefined {
  if (!(definition in $defs)) throw new Error(`the events schema has no definition ${definition}`);
  const validate = new AjvJsonSchemaValidator().getValidator({ $defs, $ref: `#/$defs/${definition}` });
  const { valid, errorMessage } = validate(value);
  return valid ? undefined : (errorMessage ?? 'invalid');
}

const STREAM_DEFINITIONS: Record<string, string> = {
  'notifications/events/active': 'EventsActiveNotification',
  'notifications/events/event': 'EventNotification',
  'notifications/events/heartbeat': 'EventsHeartbeatNotification',
  'notifications/events/error': 'EventsErrorNotification',
  'notifications/events/terminated': 'EventsTerminatedNotification',
};

/** The problems of the messages one `events/stream` was answered with. */
export function eventStreamProblems(messages: ReadonlyArray<{ method?: string; error?: unknown }>): string[] {
  return messages.flatMap((message) => {
    const answer = message.error ? 'JSONRPCErrorResponse' : 'StreamEventsResultResponse';
    const definition = message.method === undefined ? answer : STREAM_DEFINITIONS[message.method];
    const problem = definition ? eventsSchemaProblem(definition, message) : 'no message of a stream';
    return problem === undefined ? [] : [`${message.method ?? answer}: ${problem}`];
  });
}
