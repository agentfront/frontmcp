import { expect, test } from '@playwright/test';

import { gotoSection } from './helpers';

test.describe('AI Tools', () => {
  test.beforeEach(async ({ page }) => {
    await gotoSection(page, 'ai-tools');
  });

  test('a name the model was given keeps its tool across a switch to another server and back', async ({ page }) => {
    const names = page.locator('[data-testid="ai-tool-names"]');
    await expect(names).toHaveText('notes_add', { timeout: 15_000 });

    await page.locator('[data-testid="ai-server-ops"]').click();
    await expect(names).toHaveText('ops_ping', { timeout: 15_000 });

    // The notes server now also lists a tool named like the name notes.add was given
    await page.locator('[data-testid="ai-add-shadow"]').click();
    await expect(page.locator('[data-testid="ai-notes-count"]')).toHaveText('2', { timeout: 15_000 });

    await page.locator('[data-testid="ai-server-notes"]').click();
    await expect(names).toHaveText(/^notes_add,notes_add_\w+$/, { timeout: 15_000 });

    await page.locator('[data-testid="ai-call-name"]').fill('notes_add');
    await page.locator('[data-testid="ai-call"]').click();
    await expect(page.locator('[data-testid="ai-call-result"]')).toHaveText('added: x', { timeout: 10_000 });
  });
});
