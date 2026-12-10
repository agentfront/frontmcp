import { App } from '@frontmcp/sdk';

import ChargeCardTool from './tools/charge-card.tool';
import ChargeCountTool from './tools/charge-count.tool';
import ChargeThenStopTool from './tools/charge-then-stop.tool';
import ConnectAfterChargeTool from './tools/connect-after-charge.tool';
import HookFailedChargeTool from './tools/hook-failed-charge.tool';
import IssueReceiptTool from './tools/issue-receipt.tool';
import LedgerUnitsAfterChargeTool from './tools/ledger-units-after-charge.tool';
import MisreportedChargeTool from './tools/misreported-charge.tool';
import ReceiptAfterChargeTool from './tools/receipt-after-charge.tool';
import ReceiptCardTool from './tools/receipt-card.tool';
import RepairedChargeTool from './tools/repaired-charge.tool';
import SeatsThenTipTool from './tools/seats-then-tip.tool';
import StampedQuoteTool from './tools/stamped-quote.tool';
import TipAfterFeeTool from './tools/tip-after-fee.tool';

@App({
  name: 'payments',
  tools: [
    ChargeCardTool,
    ChargeCountTool,
    ChargeThenStopTool,
    ConnectAfterChargeTool,
    HookFailedChargeTool,
    IssueReceiptTool,
    LedgerUnitsAfterChargeTool,
    MisreportedChargeTool,
    ReceiptAfterChargeTool,
    ReceiptCardTool,
    RepairedChargeTool,
    SeatsThenTipTool,
    StampedQuoteTool,
    TipAfterFeeTool,
  ],
})
export class PaymentsApp {}
