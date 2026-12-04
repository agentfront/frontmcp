import { z } from '@frontmcp/lazy-zod';
import { createCounter } from '@frontmcp/observability';
import { App, FlowHooksOf, Plugin, Tool, ToolContext } from '@frontmcp/sdk';

import { finishedSpanStatuses } from './span-records';

const ListToolsHook = FlowHooksOf('tools:list-tools');

/** Whether `tools/list` fails, set by `set-listing-outage`. */
let listingBroken = false;

/** Fails `tools/list` after its span started, before its last stage, while the outage is on. */
@Plugin({ name: 'listing-outage' })
class ListingOutage {
  @ListToolsHook.Will('findTools')
  failWhenBroken() {
    if (listingBroken) throw new Error('the tool catalog is unavailable');
  }
}

@Tool({
  name: 'set-listing-outage',
  description: 'Make tools/list fail, or work again',
  inputSchema: { broken: z.boolean() },
})
class SetListingOutageTool extends ToolContext {
  async execute(input: { broken: boolean }) {
    listingBroken = input.broken;
    return { broken: listingBroken };
  }
}

@Tool({
  name: 'list-span-statuses',
  description: 'The status of every finished tools/list span',
  inputSchema: {},
})
class ListSpanStatusesTool extends ToolContext {
  async execute() {
    return { statuses: finishedSpanStatuses('tools/list') };
  }
}

@Tool({
  name: 'trace-id',
  description: "The trace id of this request's context",
  inputSchema: {},
})
class TraceIdTool extends ToolContext {
  async execute() {
    return { traceId: this.context.traceContext.traceId };
  }
}

const ordersPlaced = createCounter('desk_orders_placed_total', 'Orders placed at the help desk');

@Tool({
  name: 'place-order',
  description: 'Count one order on desk_orders_placed_total',
  inputSchema: {},
})
class PlaceOrderTool extends ToolContext {
  async execute() {
    ordersPlaced.inc();
    return { placed: true };
  }
}

/** Tools that exercise tracing, the trace context and /metrics. */
@App({
  name: 'telemetry-fixes',
  plugins: [ListingOutage],
  tools: [SetListingOutageTool, ListSpanStatusesTool, TraceIdTool, PlaceOrderTool],
})
export class TelemetryFixesApp {}
