import { FrontMcp } from '@frontmcp/sdk';

import { serverConfig } from './config.js';

const rawPort = parseInt(process.env['PORT'] ?? '3124', 10);
const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3124;
const sqlitePath = process.env['CHANNELS_SQLITE_PATH'];
if (!sqlitePath) throw new Error('CHANNELS_SQLITE_PATH must name the SQLite file the instances share');

// One instance of the channels app on the SQLite file of `CHANNELS_SQLITE_PATH`: the e2e starts two of them on one file
@FrontMcp({
  ...serverConfig,
  sqlite: { path: sqlitePath },
  http: { port },
})
export default class WebhookInstanceServer {}
