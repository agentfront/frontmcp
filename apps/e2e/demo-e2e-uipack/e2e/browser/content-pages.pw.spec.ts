/**
 * Playwright: the content pages @frontmcp/uipack builds for a tool result, which load their library from esm.sh.
 * - The PDF page draws each page with PDF.js 6 on its canvas.
 * - The Mermaid page draws with Mermaid 12 in the classic look of Mermaid 11.
 */
import { expect, test } from '@playwright/test';

import { buildMermaidHtml, buildPdfHtml } from '@frontmcp/uipack';

import { serveHtml, stopServer } from './helpers';

/** A one-page PDF, 200 by 100 points, with a filled rectangle. */
function onePagePdf(): string {
  const stream = '0 0 1 rg 10 10 180 80 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1').toString('base64');
}

test.afterEach(async () => {
  await stopServer();
});

test('the PDF page draws the page with PDF.js 6', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(await serveHtml(buildPdfHtml(onePagePdf())));

  const canvas = page.locator('#pdf-container canvas');
  await expect(canvas).toHaveCount(1, { timeout: 30_000 });
  // 1.5 times the 200 by 100 point page
  await expect(canvas).toHaveJSProperty('width', 300);
  expect(errors).toEqual([]);
});

test('the Mermaid page draws in the classic look', async ({ page }) => {
  await page.goto(await serveHtml(buildMermaidHtml('graph TD; A-->B')));

  await expect(page.locator('pre.mermaid svg [data-look="classic"]').first()).toBeAttached({ timeout: 30_000 });
  await expect(page.locator('pre.mermaid svg [data-look="neo"]')).toHaveCount(0);
});
