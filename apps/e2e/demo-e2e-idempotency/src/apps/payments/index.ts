import { App } from '@frontmcp/sdk';

import ChargeCardTool from './tools/charge-card.tool';
import ChargeCountTool from './tools/charge-count.tool';
import IssueReceiptTool from './tools/issue-receipt.tool';

@App({ name: 'payments', tools: [ChargeCardTool, ChargeCountTool, IssueReceiptTool] })
export class PaymentsApp {}
