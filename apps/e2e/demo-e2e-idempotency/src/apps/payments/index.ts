import { App } from '@frontmcp/sdk';

import ChargeCardTool from './tools/charge-card.tool';
import ChargeCountTool from './tools/charge-count.tool';
import HookFailedChargeTool from './tools/hook-failed-charge.tool';
import IssueReceiptTool from './tools/issue-receipt.tool';
import MisreportedChargeTool from './tools/misreported-charge.tool';
import ReceiptCardTool from './tools/receipt-card.tool';
import RepairedChargeTool from './tools/repaired-charge.tool';
import StampedQuoteTool from './tools/stamped-quote.tool';

@App({
  name: 'payments',
  tools: [
    ChargeCardTool,
    ChargeCountTool,
    HookFailedChargeTool,
    IssueReceiptTool,
    MisreportedChargeTool,
    ReceiptCardTool,
    RepairedChargeTool,
    StampedQuoteTool,
  ],
})
export class PaymentsApp {}
