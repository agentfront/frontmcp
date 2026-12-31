import { App } from '@frontmcp/sdk';

import ConfirmActionPrompt from './prompts/confirm-action.prompt';
import ErrorExplanationPrompt from './prompts/error-explanation.prompt';
import ArchivedReportResource from './resources/archived-report.resource';
import BrokenReportResource from './resources/broken-report.resource';
import ConfirmationResource from './resources/confirmation.resource';
import ErrorCodesResource from './resources/error-codes.resource';
import ConfirmDeleteTool from './tools/confirm-delete.tool';
import GetTicketTool from './tools/get-ticket.tool';
import ImportTreeTool from './tools/import-tree.tool';
import LookupOrdersTool from './tools/lookup-orders.tool';
import PurgeCacheTool from './tools/purge-cache.tool';
import RelayCallTool from './tools/relay-call.tool';
import ReportFailureTool from './tools/report-failure.tool';
import SuccessfulTool from './tools/successful.tool';
import SummarizeTicketTool from './tools/summarize-ticket.tool';
import ThrowCustomErrorTool from './tools/throw-custom-error.tool';
import ThrowInternalErrorTool from './tools/throw-internal-error.tool';
import ThrowNotFoundTool from './tools/throw-not-found.tool';
import ThrowValidationErrorTool from './tools/throw-validation-error.tool';

@App({
  name: 'errors',
  tools: [
    ThrowValidationErrorTool,
    ThrowNotFoundTool,
    ThrowInternalErrorTool,
    ThrowCustomErrorTool,
    SuccessfulTool,
    GetTicketTool,
    SummarizeTicketTool,
    ConfirmDeleteTool,
    LookupOrdersTool,
    ReportFailureTool,
    PurgeCacheTool,
    RelayCallTool,
    ImportTreeTool,
  ],
  resources: [ErrorCodesResource, ConfirmationResource, ArchivedReportResource, BrokenReportResource],
  prompts: [ErrorExplanationPrompt, ConfirmActionPrompt],
})
export class ErrorsApp {}
