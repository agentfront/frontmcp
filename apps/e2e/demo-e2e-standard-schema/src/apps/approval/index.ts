import { App } from '@frontmcp/sdk';

import {
  ApproveTripArkTypeTool,
  ApproveTripJsonSchemaTool,
  ApproveTripTypeBoxTool,
  ApproveTripValibotTool,
  ApproveTripZodTool,
} from './approve-trip.tools';

@App({
  name: 'approval',
  tools: [
    ApproveTripZodTool,
    ApproveTripValibotTool,
    ApproveTripArkTypeTool,
    ApproveTripTypeBoxTool,
    ApproveTripJsonSchemaTool,
  ],
})
export class ApprovalApp {}
