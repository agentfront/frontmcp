import { App } from '@frontmcp/sdk';

import ChargeCardTool from './tools/charge-card.tool';
import ChargeCountTool from './tools/charge-count.tool';
import IssueReceiptTool from './tools/issue-receipt.tool';
import MisreportedChargeTool from './tools/misreported-charge.tool';
import ReceiptCardTool from './tools/receipt-card.tool';
import StampedQuoteTool from './tools/stamped-quote.tool';

@App({
  name: 'payments',
  tools: [ChargeCardTool, ChargeCountTool, IssueReceiptTool, MisreportedChargeTool, ReceiptCardTool, StampedQuoteTool],
})
export class PaymentsApp {}
