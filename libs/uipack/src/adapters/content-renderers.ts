/**
 * Content Renderers
 *
 * Content-type-specific HTML generators using CDN imports.
 *
 * @packageDocumentation
 */

import { buildShell } from '../shell/builder';
import type { ShellConfig } from '../shell/types';
import { escapeHtml, safeJsonForScript } from '../utils';
import { detectContentType } from './content-detector';

const CHART_JS_CDN = 'https://esm.sh/chart.js@4/auto';
const MERMAID_CDN = 'https://esm.sh/mermaid@12/dist/mermaid.esm.min.mjs';
// A PDF page is drawn on at most 16M pixels, as in PDF.js's viewer, and a document on at most 128M
const PDF_MAX_PAGE_PIXELS = 2 ** 24;
const PDF_MAX_TOTAL_PIXELS = 2 ** 27;

/** The tool a page belongs to, and its server: with `serverName`, the page keeps its saved state under both names. */
export type ContentPageOwner = Pick<ShellConfig, 'toolName' | 'serverName'>;

/** The names a page is built with; without a server's name, `contentType` stands for the tool, as in 1.x. */
function pageNames(contentType: string, owner: ContentPageOwner | undefined): ContentPageOwner {
  return owner?.serverName ? { toolName: owner.toolName, serverName: owner.serverName } : { toolName: contentType };
}

/**
 * Build HTML for a Chart.js chart.
 */
export function buildChartHtml(chartJson: Record<string, unknown>, owner?: ContentPageOwner): string {
  const chartData = safeJsonForScript(chartJson);

  const content = `
<canvas id="chart" style="max-width:100%;max-height:max(80vh,400px);"></canvas>
<script type="module">
import Chart from '${CHART_JS_CDN}';
const ctx = document.getElementById('chart').getContext('2d');
new Chart(ctx, ${chartData});
</script>`;

  const result = buildShell(content, {
    ...pageNames('chart', owner),
    csp: {
      resourceDomains: ['https://esm.sh'],
      connectDomains: ['https://esm.sh'],
    },
  });

  return result.html;
}

/**
 * Build HTML for a Mermaid diagram.
 */
export function buildMermaidHtml(mermaidCode: string, owner?: ContentPageOwner): string {
  const escaped = escapeHtml(mermaidCode);

  const content = `
<pre class="mermaid">${escaped}</pre>
<script type="module">
import mermaid from '${MERMAID_CDN}';
mermaid.initialize({ startOnLoad: true, theme: 'default', look: 'classic', layout: 'dagre' });
</script>`;

  const result = buildShell(content, {
    ...pageNames('mermaid', owner),
    csp: {
      resourceDomains: ['https://esm.sh'],
      connectDomains: ['https://esm.sh'],
    },
  });

  return result.html;
}

/**
 * Build HTML for a PDF rendered via PDF.js canvas (sandbox-safe).
 */
export function buildPdfHtml(base64: string, owner?: ContentPageOwner): string {
  const content = `
<div id="pdf-container" style="width:100%;overflow:auto;text-align:center;"></div>
<script type="module">
import * as pdfjsLib from 'https://esm.sh/pdfjs-dist@6/build/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://esm.sh/pdfjs-dist@6/build/pdf.worker.min.mjs';

const base64 = ${safeJsonForScript(base64)};
const binaryStr = atob(base64);
const bytes = new Uint8Array(binaryStr.length);
for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);

const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
const container = document.getElementById('pdf-container');
let pixelsLeft = ${PDF_MAX_TOTAL_PIXELS};
for (let i = 1; i <= pdf.numPages; i++) {
  const page = await pdf.getPage(i);
  const unscaled = page.getViewport({ scale: 1 });
  const scale = Math.min(1.5, Math.sqrt(${PDF_MAX_PAGE_PIXELS} / (unscaled.width * unscaled.height)));
  const viewport = page.getViewport({ scale });
  pixelsLeft -= Math.ceil(viewport.width) * Math.ceil(viewport.height);
  if (pixelsLeft < 0) {
    const note = document.createElement('p');
    note.textContent = 'Pages ' + i + ' to ' + pdf.numPages + ' are not shown: the document is too large to draw.';
    container.appendChild(note);
    break;
  }
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  canvas.style.marginBottom = '8px';
  container.appendChild(canvas);
  await page.render({ canvas, viewport }).promise;
}
</script>`;

  const result = buildShell(content, {
    ...pageNames('pdf', owner),
    csp: {
      resourceDomains: ['https://esm.sh'],
      connectDomains: ['https://esm.sh'],
    },
  });

  return result.html;
}

/**
 * Auto-detect content type and wrap in appropriate HTML.
 *
 * @param value - The raw template output
 * @param owner - The tool that rendered it, and its server
 * @returns HTML string or undefined if value is plain text/json (no wrapping needed)
 */
export function wrapDetectedContent(value: unknown, owner?: ContentPageOwner): string | undefined {
  const contentType = detectContentType(value);

  switch (contentType) {
    case 'chart':
      return buildChartHtml(value as Record<string, unknown>, owner);
    case 'mermaid':
      return buildMermaidHtml(value as string, owner);
    case 'pdf':
      return buildPdfHtml(value as string, owner);
    case 'html':
      // Return undefined so the caller wraps HTML fragments in buildShell
      // (chart/mermaid/pdf already include buildShell wrapping)
      return undefined;
    default:
      return undefined;
  }
}
