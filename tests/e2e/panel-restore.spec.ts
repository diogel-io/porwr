import type { Page, Worker } from '@playwright/test';

import { expect, test } from './fixtures/extension';
import {
  createVault,
  lockVault,
  seedAccount,
  TEST_ACCOUNT,
  VAULT_PASSWORD,
} from './fixtures/vault';

/**
 * Restoring a vault from the panel on first run (#482).
 *
 * Someone moving to a new machine with a backup used to have to create a throwaway vault and
 * restore over it from the Keys page. These drive the panel's own restore step and read the
 * `vaults` table in the background, which is the only place that shows whether a vault was made.
 *
 * Each test makes its backup in the same profile and then removes the stored vault, so the panel
 * starts from no vault with a real backup in hand. The backup holds an account, so the keys can be
 * seen to come back.
 */

/** Every stored vault's encrypted data, read in the service worker. Empty when there is none. */
const storedVaults = (background: Worker) =>
  background.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open('DiogelDatabase');
        open.onerror = () => reject(open.error ?? new Error('open failed'));
        open.onsuccess = () => {
          const read = open.result.transaction('vaults').objectStore('vaults').getAll();
          read.onerror = () => reject(read.error ?? new Error('read failed'));
          read.onsuccess = () => {
            open.result.close();
            resolve((read.result as { encryptedData: string }[]).map((v) => v.encryptedData));
          };
        };
      }),
  );

/** Removes the stored vault, leaving the profile as a fresh install would see it. */
const forgetVault = (background: Worker) =>
  background.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('DiogelDatabase');
        open.onerror = () => reject(open.error ?? new Error('open failed'));
        open.onsuccess = () => {
          const tx = open.result.transaction('vaults', 'readwrite');
          tx.objectStore('vaults').clear();
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error ?? new Error('clear failed'));
        };
      }),
  );

/** A backup file, in the shape Backup writes. */
const backupFile = (encryptedData: string) => ({
  name: 'diogel-vault-backup.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({ version: 1, encryptedData, exportedAt: '2026-12-17' })),
});

/**
 * Forgets which account was active, as a new browser would not know it. The vault is not the only
 * thing a fresh profile lacks: `nostr:active` lives in local storage, outside the vault (#502).
 */
const forgetActiveAccount = (background: Worker) =>
  background.evaluate(() => chrome.storage.local.remove('nostr:active'));

/** Makes a backup holding one account, then removes the vault it came from. */
async function backupThenForget(
  openPage: (hash: string) => Promise<Page>,
  background: Worker,
): Promise<string> {
  const page = await openPage('/login');
  await createVault(page);
  await seedAccount(page);
  const [backup] = await storedVaults(background);
  await lockVault(page);
  await forgetVault(background);
  await forgetActiveAccount(background);
  await page.close();
  expect(backup).toBeTruthy();
  expect(await storedVaults(background)).toEqual([]);
  return backup!;
}

/** From S17 to S20, the way the user gets there. */
async function chooseRestore(panel: Page): Promise<void> {
  await expect(panel.locator('.sidebar-setup')).toBeVisible();
  await panel.getByRole('button', { name: 'Restore a vault from a backup' }).click();
  await expect(panel.getByRole('heading', { name: 'Restore your vault' })).toBeFocused();
}

async function restoreBackup(panel: Page, encryptedData: string, password: string): Promise<void> {
  await panel.locator('.sidebar-setup input[type="file"]').setInputFiles(backupFile(encryptedData));
  await panel.getByLabel("Backup's password", { exact: true }).fill(password);
  await panel.getByRole('button', { name: 'Restore', exact: true }).click();
}

test.describe('restoring a vault from the panel (#482)', () => {
  test('refuses a wrong password, then restores, asks to unlock, and the keys are back', async ({
    openPage,
    background,
    context,
  }) => {
    const backup = await backupThenForget(openPage, background);
    const panel = await openPage('/sidebar');
    const tabsBefore = context.pages().length;

    await chooseRestore(panel);
    const restore = panel.getByRole('button', { name: 'Restore', exact: true });
    await expect(restore).toBeDisabled();

    // A wrong password is refused in place, and no vault is made.
    await restoreBackup(panel, backup, `${VAULT_PASSWORD}-wrong`);
    await expect(panel.getByTestId('sidebar-restore-error')).toContainText(
      'That password does not open this backup. No vault was created.',
    );
    expect(await storedVaults(background)).toEqual([]);
    // The password is cleared, so the button waits for it again.
    await expect(panel.getByLabel("Backup's password", { exact: true })).toHaveValue('');
    await expect(restore).toBeDisabled();

    // The right one restores it, locked, and the panel asks for that password.
    await panel.getByLabel("Backup's password", { exact: true }).fill(VAULT_PASSWORD);
    await restore.click();
    await expect(panel.getByText('Your vault was restored.')).toBeVisible();
    await expect(panel.locator('.sidebar-unlock')).toBeVisible({ timeout: 20_000 });
    expect(await storedVaults(background)).toEqual([backup]);

    await panel.getByLabel('Password', { exact: true }).fill(VAULT_PASSWORD);
    await panel.getByRole('button', { name: 'Unlock', exact: true }).click();
    // The backup does not say which account was active, so the panel asks (#502).
    await expect(panel.getByTestId('sidebar-choose-account')).toBeVisible({ timeout: 15_000 });
    await panel.getByRole('button', { name: TEST_ACCOUNT.alias, exact: true }).click();
    await expect(panel.locator('.sidebar-home__account')).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText('No active account')).toHaveCount(0);

    // All of it in the panel.
    expect(panel.url()).toContain('#/sidebar');
    expect(context.pages()).toHaveLength(tabsBefore);
  });

  /**
   * #502. The backup holds its accounts but not which one was active, and a new browser has none,
   * so after unlocking the panel span on "Loading accounts..." under a header that said "No
   * account configured". It now asks the user to choose, and shows the account they chose.
   */
  test('after restoring in a fresh profile, asks which account to use instead of spinning', async ({
    openPage,
    background,
  }) => {
    const backup = await backupThenForget(openPage, background);
    const panel = await openPage('/sidebar');

    await chooseRestore(panel);
    await restoreBackup(panel, backup, VAULT_PASSWORD);
    await expect(panel.locator('.sidebar-unlock')).toBeVisible({ timeout: 20_000 });
    await panel.getByLabel('Password', { exact: true }).fill(VAULT_PASSWORD);
    await panel.getByRole('button', { name: 'Unlock', exact: true }).click();

    const choose = panel.getByTestId('sidebar-choose-account');
    await expect(choose).toBeVisible({ timeout: 15_000 });
    await expect(choose.getByRole('heading', { name: 'Choose an account' })).toBeFocused();
    await expect(panel.getByText('Loading accounts...')).toHaveCount(0);
    // "No account configured" is for a vault with no accounts, and this one has one.
    const header = panel.locator('.account-switcher__alias');
    await expect(header).toHaveText('Choose an account');
    await expect(panel.getByText('No account configured')).toHaveCount(0);

    // Nothing was chosen for the user.
    expect(
      await background.evaluate(() => chrome.storage.local.get('nostr:active')),
    ).not.toHaveProperty('nostr:active');

    await choose.getByRole('button', { name: TEST_ACCOUNT.alias, exact: true }).click();

    await expect(panel.locator('.sidebar-home__account')).toBeVisible({ timeout: 15_000 });
    await expect(choose).toHaveCount(0);
    await expect(header).toHaveText(TEST_ACCOUNT.alias);
    expect(await background.evaluate(() => chrome.storage.local.get('nostr:active'))).toEqual({
      'nostr:active': TEST_ACCOUNT.alias,
    });
  });

  test('refuses a file that is not a Porwr backup and makes no vault', async ({
    openPage,
    background,
  }) => {
    await backupThenForget(openPage, background);
    const panel = await openPage('/sidebar');

    await chooseRestore(panel);
    await restoreBackup(panel, 'not-a-vault', VAULT_PASSWORD);

    await expect(panel.getByTestId('sidebar-restore-error')).toContainText(
      'This file is not a Porwr vault backup, or it is damaged. No vault was created.',
    );
    expect(await storedVaults(background)).toEqual([]);
    await expect(panel.locator('.sidebar-setup')).toBeVisible();
  });

  test('goes back to the choice, by keyboard, and New is still there', async ({ openPage }) => {
    const panel = await openPage('/sidebar');

    await panel.getByRole('button', { name: 'Restore a vault from a backup' }).focus();
    await panel.keyboard.press('Enter');
    await expect(panel.getByRole('heading', { name: 'Restore your vault' })).toBeFocused();

    await panel.getByRole('button', { name: 'Back', exact: true }).focus();
    await panel.keyboard.press('Enter');
    await expect(panel.getByRole('heading', { name: 'Set up Porwr' })).toBeFocused();
    await expect(panel.getByRole('button', { name: 'Create a new vault' })).toBeVisible();
  });

  test('fits the panel at its 320px floor', async ({ openPage }) => {
    const panel = await openPage('/sidebar');
    await panel.setViewportSize({ width: 320, height: 640 });

    await chooseRestore(panel);
    const overflow = await panel.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

/**
 * A vault made in another tab while the panel still shows set-up (#485).
 *
 * The panel last read "no vault", so it still offers New and Restore. Neither may write over the
 * vault that is now there: the background refuses, and the panel moves on to unlocking it.
 */
test.describe('a vault made behind an open panel (#485)', () => {
  const FIRST_PASSWORD = 'first-vault-password';

  /** Creates and locks a vault in a tab of its own, the way a second window would. */
  async function createVaultElsewhere(openPage: (hash: string) => Promise<Page>): Promise<void> {
    const tab = await openPage('/login');
    await createVault(tab, FIRST_PASSWORD);
    await lockVault(tab);
    await tab.close();
  }

  test('New is refused and the panel asks to unlock the vault that is there', async ({
    openPage,
    background,
  }) => {
    const panel = await openPage('/sidebar');
    await expect(panel.locator('.sidebar-setup')).toBeVisible();
    await createVaultElsewhere(openPage);
    const [first] = await storedVaults(background);
    expect(first).toBeTruthy();

    // The panel still shows set-up: it has not looked again.
    await panel.getByRole('button', { name: 'Create a new vault' }).click();
    await panel.getByLabel('Password', { exact: true }).fill(VAULT_PASSWORD);
    await panel.getByLabel('Confirm password', { exact: true }).fill(VAULT_PASSWORD);
    await panel.getByRole('button', { name: 'Create vault', exact: true }).click();

    await expect(
      panel.getByText('A vault is already set up here, so nothing was changed.'),
    ).toBeVisible();
    await expect(panel.locator('.sidebar-unlock')).toBeVisible({ timeout: 20_000 });
    expect(await storedVaults(background)).toEqual([first]);

    // The vault that was there still opens with its own password.
    await panel.getByLabel('Password', { exact: true }).fill(FIRST_PASSWORD);
    await panel.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(panel.locator('.sidebar-unlock')).toHaveCount(0, { timeout: 15_000 });
  });

  test('Restore is refused and the backup does not replace the vault that is there', async ({
    openPage,
    background,
  }) => {
    const backup = await backupThenForget(openPage, background);
    const panel = await openPage('/sidebar');
    await chooseRestore(panel);
    await createVaultElsewhere(openPage);
    const [first] = await storedVaults(background);

    await restoreBackup(panel, backup, VAULT_PASSWORD);

    await expect(panel.locator('.sidebar-unlock')).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByText('Your vault was restored.')).toHaveCount(0);
    expect(await storedVaults(background)).toEqual([first]);
  });
});
