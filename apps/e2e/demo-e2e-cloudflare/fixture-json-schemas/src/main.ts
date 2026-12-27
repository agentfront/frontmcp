import 'reflect-metadata';

import { Type } from '@sinclair/typebox';

import { App, FrontMcp, jsonSchema, Tool, ToolContext } from '@frontmcp/sdk';

interface Trip {
  city: string;
  days?: number;
}

const tripSchema = jsonSchema<Trip>({
  type: 'object',
  properties: {
    city: { type: 'string', pattern: '^[^,]+(,\\s*[^,]+)*$' },
    days: { type: 'integer', minimum: 1, multipleOf: 1 },
  },
  required: ['city'],
  additionalProperties: false,
});

@Tool({ name: 'plan_trip', description: 'Plan a trip', inputSchema: tripSchema, outputSchema: tripSchema })
class PlanTripTool extends ToolContext {
  async execute({ city, days }: Trip): Promise<Trip> {
    // More than 30 days break the outputSchema
    return { city, days: days && days > 30 ? 0.5 : days };
  }
}

@Tool({
  name: 'plan_trip_typebox',
  description: 'Plan a trip, with a TypeBox schema',
  inputSchema: Type.Object({ city: Type.String({ minLength: 2 }), days: Type.Optional(Type.Integer({ minimum: 1 })) }),
})
class PlanTripTypeBoxTool extends ToolContext {
  async execute({ city, days }: Trip) {
    return { city, days };
  }
}

@Tool({ name: 'approve_trip', description: 'Ask for approval with a JSON Schema form', inputSchema: {} })
class ApproveTripTool extends ToolContext {
  async execute() {
    const form = jsonSchema<{ approver: string }>({
      type: 'object',
      properties: { approver: { type: 'string', pattern: '^[A-Z][a-z]+$' } },
      required: ['approver'],
    });
    const answer = await this.elicit('Who approves the trip?', form);
    return { status: answer.status, approver: answer.content?.approver };
  }
}

@App({ id: 'trips', name: 'trips', tools: [PlanTripTool, PlanTripTypeBoxTool, ApproveTripTool] })
class TripsApp {}

/** Questions of protocol 2026-07-28 keep nothing in Redis, but a Worker with elicitation starts only with one. */
const UNUSED_REDIS_COMMANDS =
  'get set del exists expire ttl incr decr incrby mget eval scan publish subscribe unsubscribe on removeListener quit disconnect duplicate';
const redisClient = {
  ...Object.fromEntries(
    UNUSED_REDIS_COMMANDS.split(' ').map((command) => [
      command,
      () => {
        throw new Error(`The fixture has no Redis: ${command}`);
      },
    ]),
  ),
  ping: async () => 'PONG',
};

@FrontMcp({
  info: { name: 'cf-json-schemas-fixture', version: '1.0.0' },
  apps: [TripsApp],
  auth: { mode: 'public' },
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  elicitation: { enabled: true, redis: { client: redisClient } },
})
class JsonSchemasServer {}

export default JsonSchemasServer;
