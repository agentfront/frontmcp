import { App } from '@frontmcp/sdk';

import BundleFilesTool from './tools/bundle-files.tool';
import CountLinesTool from './tools/count-lines.tool';
import ExportReportTool from './tools/export-report.tool';
import RunCountTool from './tools/run-count.tool';
import SaveDocumentTool from './tools/save-document.tool';
import VerifyChecksumTool from './tools/verify-checksum.tool';

@App({
  name: 'files',
  tools: [SaveDocumentTool, CountLinesTool, VerifyChecksumTool, BundleFilesTool, ExportReportTool, RunCountTool],
})
export class FilesApp {}
