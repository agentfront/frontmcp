import { App } from '@frontmcp/sdk';

import AskAfterCancelTool from './tools/ask-after-cancel.tool';
import CancelProbeRunsTool from './tools/cancel-probe-runs.tool';

/** Fixture app for a task cancelled while it pauses for input (#1750). */
@App({ name: 'task-cancel', tools: [AskAfterCancelTool, CancelProbeRunsTool] })
export class TaskCancelApp {}
