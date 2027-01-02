import type { BrowserContext, Page } from '@playwright/test';

import { expect, test } from './fixtures/extension';
import { createVault, seedAccounts, TEST_ACCOUNT } from './fixtures/vault';

/**
 * An open Porwr page keeps reading the accounts across a service-worker restart (#506).
 *
 * The browser stops an idle MV3 worker and starts it again for the next message. A restarted worker
 * used to answer that message before it had restored the unlocked vault, so the page was told the
 * vault was locked while session storage said it was unlocked, and the Keys page showed "No keys
 * are registered yet." These drive the real page and the real background.
 */

const SECOND_ACCOUNT = {
  alias: 'second',
  privkey: '2'.repeat(64),
  pubkey: '466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27',
};

const rows = (page: Page) => page.locator('.key-management-table tbody tr');

/** Moves within the app without reloading, as the menu and the breadcrumbs do. */
async function navigate(page: Page, hash: string): Promise<void> {
  await page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
}

/**
 * Stops the MV3 worker over CDP (Playwright cannot) and leaves it stopped, as the browser leaves an
 * idle one. Nothing wakes it here: the page's next call does, which is the moment under test.
 */
async function stopWorker(context: BrowserContext, page: Page): Promise<void> {
  const client = await context.newCDPSession(page);
  await client.send('ServiceWorker.enable');
  await client.send('ServiceWorker.stopAllWorkers');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await client.detach();
}

/**
 * Keeps the `vaultSession` table busy for `ms`, from the page, which shares the background's
 * IndexedDB. The restarted worker reads that table to restore the unlocked vault, so its restore
 * cannot finish until this lets go. Without it the worker sometimes restores before its first
 * message is handled, and the moment under test is missed. Not awaited: it runs while the test goes on.
 */
async function delayVaultRestore(page: Page, ms: number): Promise<void> {
  await page.evaluate(
    (holdFor) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('DiogelDatabase');
        open.onerror = () => reject(open.error ?? new Error('open failed'));
        open.onsuccess = () => {
          const store = open.result
            .transaction('vaultSession', 'readwrite')
            .objectStore('vaultSession');
          const until = Date.now() + holdFor;
          // A transaction stays open only while it has requests, so it is kept asking.
          const hold = (): void => {
            const request = store.get('current');
            request.onsuccess = () => {
              if (Date.now() < until) hold();
              else open.result.close();
            };
          };
          hold();
          // Resolved once the table is held, not once it is released.
          resolve();
        };
      }),
    ms,
  );
}

test.describe('an open page across a worker restart (#506)', () => {
  test('the first calls to a restarted worker see the unlocked vault', async ({
    openPage,
    context,
  }) => {
    const page = await openPage('/login');
    await createVault(page);
    await seedAccounts(page, [TEST_ACCOUNT, SECOND_ACCOUNT]);

    await stopWorker(context, page);
    await delayVaultRestore(page, 1_500);

    // Both reach the worker while it is still starting.
    const [unlocked, view] = await page.evaluate(() =>
      Promise.all([
        chrome.runtime.sendMessage({ type: 'vault.isUnlocked' }) as Promise<unknown>,
        chrome.runtime.sendMessage({ type: 'vault.getView', payload: {} }) as Promise<{
          accounts?: { id: string }[];
        }>,
      ]),
    );

    expect(unlocked).toBe(true);
    expect(view.accounts?.map((account) => account.id)).toEqual([
      TEST_ACCOUNT.pubkey,
      SECOND_ACCOUNT.pubkey,
    ]);
  });

  test('the Keys page lists the keys when its read wakes the worker', async ({
    openPage,
    context,
  }) => {
    const page = await openPage('/login');
    await createVault(page);
    await seedAccounts(page, [TEST_ACCOUNT, SECOND_ACCOUNT]);
    await navigate(page, '#/keys');
    await expect(rows(page)).toHaveCount(2);

    await navigate(page, '#/settings');
    await expect(page.locator('.key-management-table')).toHaveCount(0);
    // Let the Settings page finish its own calls: one still in flight would wake the worker again
    // before the Keys page asks, and the read under test would no longer be the first.
    await page.waitForTimeout(3_000);

    await stopWorker(context, page);
    await delayVaultRestore(page, 1_500);
    await navigate(page, '#/keys');
    // The list from the earlier visit is still drawn until the read comes back, so wait it out:
    // asserting at once would pass on those rows.
    await page.waitForTimeout(3_000);

    await expect(rows(page)).toHaveCount(2);
    await expect(page.getByText('No keys are registered yet.')).toHaveCount(0);
    await expect(page.getByTestId('accounts-read-error')).toHaveCount(0);
  });
});
