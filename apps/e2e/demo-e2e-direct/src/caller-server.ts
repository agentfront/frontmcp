import { FrontMcp } from '@frontmcp/sdk';

import { callerConfig } from './caller-config.js';

const port = parseInt(process.env['PORT'] ?? '3118', 10);

@FrontMcp({ ...callerConfig, http: { port } })
export default class CallerServer {}
