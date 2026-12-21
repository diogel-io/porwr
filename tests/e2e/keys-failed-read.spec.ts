import type { Page } from '@playwright/test';

import { expect, test } from './fixtures/extension';
import { createVault, seedAccounts, TEST_ACCOUNT } from './fixtures/vault';

/**
 * An open Keys page never says there are no keys when the vault holds some (#504).
 *
 * The page used to take a failed vault read for an empty vault and show "No keys are registered
 * yet." It now shows that the accounts could not be read, with Try again. These drive the real page
 * and the real background.
 */

const SECOND_ACCOUNT = {
  alias: 'second',
  privkey: '2'.repeat(64),
  pubkey: '466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27',
};

const rows = (page: Page) => page.locator('.key-management-table tbody tr');
const readError = (page: Page) => page.getByTestId('accounts-read-error');

async function goTo(page: Page, hash: string): Promise<void> {
  await page.goto(page.url().replace(/#.*$/, `#${hash}`));
  await page.reload();
}

/** Moves within the app without reloading, as the menu and the breadcrumbs do. */
async function navigate(page: Page, hash: string): Promise<void> {
  await page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
}

/**
 * Makes the page's `vault.getView` calls fail until `restoreVaultReads` is called, as a background
 * that cannot answer would. Installed before the page loads, so it covers the first read too.
 */
async function failVaultReads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const flag = window as unknown as { failVaultReads: boolean };
    flag.failVaultReads = true;
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    (chrome.runtime as unknown as { sendMessage: unknown }).sendMessage = (...args: unknown[]) => {
      const message = args[0] as { type?: string } | undefined;
      const callback = args.find((arg) => typeof arg === 'function') as
        ((response: unknown) => void) | undefined;
      if (flag.failVaultReads && message?.type === 'vault.getView' && callback) {
        setTimeout(() => callback({ success: false, error: 'Could not read the vault' }), 0);
        return undefined;
      }
      return (original as (...rest: unknown[]) => unknown)(...args);
    };
  });
}

const restoreVaultReads = (page: Page) =>
  page.evaluate(() => {
    (window as unknown as { failVaultReads: boolean }).failVaultReads = false;
  });

test.describe('Keys page with a vault read that fails (#504)', () => {
  test('shows that the accounts could not be read, then lists them on Try again', async ({
    openPage,
  }) => {
    const page = await openPage('/login');
    await createVault(page);
    await seedAccounts(page, [TEST_ACCOUNT, SECOND_ACCOUNT]);
    await failVaultReads(page);
    await goTo(page, '/keys');

    await expect(readError(page)).toBeVisible();
    await expect(readError(page)).toContainText("Porwr couldn't read your accounts");
    await expect(page.getByText('No keys are registered yet.')).toHaveCount(0);
    await expect(page.locator('.key-management-table')).toHaveCount(0);

    await restoreVaultReads(page);
    await page.getByTestId('accounts-read-error-retry').click();

    await expect(readError(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(2);
  });

  test('keeps listing the keys after another Porwr page opens and the Keys page is revisited', async ({
    openPage,
    openPanel,
  }) => {
    const page = await openPage('/login');
    await createVault(page);
    await seedAccounts(page, [TEST_ACCOUNT, SECOND_ACCOUNT]);
    await goTo(page, '/keys');
    await expect(rows(page)).toHaveCount(2);

    // Another Porwr page connects, which replaces this page's connection to the background bridge.
    const panel = await openPanel();
    await expect(panel.locator('.sidebar-root')).toBeVisible();

    // Back to the list through the breadcrumb, as from the Backup page.
    await navigate(page, '#/keys/vault/backup');
    await expect(page.locator('.backup-vault-page')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Keys' })
      .click();
    await expect(rows(page)).toHaveCount(2);

    // And from another page, as through the menu.
    await navigate(page, '#/settings');
    await expect(page.locator('.key-management-table')).toHaveCount(0);
    await navigate(page, '#/keys');
    await expect(rows(page)).toHaveCount(2);
    await expect(readError(page)).toHaveCount(0);
  });
});
