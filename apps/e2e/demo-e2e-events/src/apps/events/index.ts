import { App } from '@frontmcp/sdk';

import { approvalNeeded } from './events/approval-needed.event';
import { auditLogged } from './events/audit-logged.event';
import { orderCreated } from './events/order-created.event';
import { ticketAssigned } from './events/ticket-assigned.event';
import { ticketUpdated } from './events/ticket-updated.event';
import PlaceOrderTool from './tools/place-order.tool';
import RequestApprovalTool from './tools/request-approval.tool';
import SubscriptionAuditTool from './tools/subscription-audit.tool';
import UpdateTicketTool from './tools/update-ticket.tool';

@App({
  name: 'events',
  description: 'MCP Events E2E: events clients subscribe to by webhook or poll, and tools that make them happen',
  events: [orderCreated, auditLogged, ticketUpdated, ticketAssigned, approvalNeeded],
  tools: [PlaceOrderTool, UpdateTicketTool, RequestApprovalTool, SubscriptionAuditTool],
})
export class EventsApp {}
