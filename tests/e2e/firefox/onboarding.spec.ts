import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type firefox from 'selenium-webdriver/firefox.js';

import { VAULT_PASSWORD, expect, test, until } from '../fixtures/firefox';
import { TEST_ACCOUNT } from '../fixtures/vault';

/**
 * First-run onboarding in Firefox (#198).
 *
 * NFR-17 asks for equivalent core behaviour across both browsers, and this is the first thing any
 * user meets. It is also a vault transition inside the panel, which is the shape of the #147 and
 * #181 regressions — and the Firefox suite only began catching those once it exercised them from
 * inside the panel rather than from the full-tab login page.
 *
 * S17 is a choice of **New** or **Restore** since #482, so each path starts by choosing.
 */

/** From S17 to the step behind `testId`, the way the user gets there. */
const choose = async (driver: firefox.Driver, testId: string): Promise<void> => {
  await driver.wait(until.elementLocated({ css: '.sidebar-setup' }), 30_000, 'no setup view');
  // The choice holds no form of its own.
  expect(await driver.findElements({ css: '.sidebar-setup input[type="password"]' })).toHaveLength(
    0,
  );
  await (await driver.findElement({ css: `[data-testid="${testId}"]` })).click();
};

/** Runs `script` in the extension page and returns what it passes to `done`. */
const inPage = <T>(driver: firefox.Driver, script: string, ...args: unknown[]) =>
  driver.executeAsyncScript<T>(`const done = arguments[arguments.length - 1];${script}`, ...args);

/** Every stored vault's encrypted data. The panel page shares the background's IndexedDB. */
const storedVaults = (driver: firefox.Driver) =>
  inPage<string[]>(
    driver,
    'const open = indexedDB.open("DiogelDatabase");' +
      'open.onsuccess = () => {' +
      '  const read = open.result.transaction("vaults").objectStore("vaults").getAll();' +
      '  read.onsuccess = () => { open.result.close(); done(read.result.map((v) => v.encryptedData)); };' +
      '};',
  );
test.describe('onboarding in Firefox', () => {
  test('creates a vault in the panel and lands on the keys prompt', async ({
    driver,
    openExtensionPage,
  }) => {
    await openExtensionPage('/sidebar');
    await choose(driver, 'sidebar-setup-new');

    const fields = await driver.findElements({ css: '.sidebar-setup input[type="password"]' });
    expect(fields).toHaveLength(2);
    await fields[0]?.sendKeys(VAULT_PASSWORD);
    await fields[1]?.sendKeys(VAULT_PASSWORD);

    await (await driver.findElement({ css: '[data-testid="sidebar-create-submit"]' })).click();

    // S16: the vault exists and holds no keys. Reached without leaving the panel.
    await driver.wait(
      until.elementLocated({ css: '.sidebar-home__empty' }),
      30_000,
      'the panel never reached the keys prompt',
    );

    const strayed = await driver.findElements({ css: '.vault-card, .dashboard-navigation' });
    expect(strayed).toHaveLength(0);
  });

  test('shows no footer until the vault is unlocked', async ({ driver, openExtensionPage }) => {
    await openExtensionPage('/sidebar');
    await choose(driver, 'sidebar-setup-new');

    // Asserted alongside the state that is on screen: an absent footer proves nothing on its own,
    // since a blank page would satisfy it just as well.
    const fields = await driver.findElements({ css: '.sidebar-setup input[type="password"]' });
    expect(fields).toHaveLength(2);
    expect(await driver.findElements({ css: '.sidebar-footer' })).toHaveLength(0);

    await fields[0]?.sendKeys(VAULT_PASSWORD);
    await fields[1]?.sendKeys(VAULT_PASSWORD);
    await (await driver.findElement({ css: '[data-testid="sidebar-create-submit"]' })).click();

    await driver.wait(
      until.elementLocated({ css: '.sidebar-footer' }),
      30_000,
      'the footer never appeared once the vault was unlocked',
    );
  });

  test('restores a vault from a backup in the panel, and asks to unlock it (#482)', async ({
    driver,
    createVault,
    lockVault,
    openExtensionPage,
  }) => {
    // A backup holding one account, made in this profile, whose vault is then removed so the panel
    // starts from no vault.
    await createVault();
    const seeded = await inPage<unknown>(
      driver,
      'const account = arguments[0];' +
        'browser.runtime.sendMessage({ type: "accounts.add", payload: { alias: account.alias, privkey: account.privkey } })' +
        '  .then((added) => browser.storage.local.set({ "nostr:active": account.alias }).then(() => done(added)))' +
        '  .catch((e) => done("seed failed: " + String(e)));',
      TEST_ACCOUNT,
    );
    expect(seeded).toMatchObject({ id: TEST_ACCOUNT.pubkey });
    const [backup] = await storedVaults(driver);
    expect(backup).toBeTruthy();
    await lockVault();
    await inPage(
      driver,
      'const open = indexedDB.open("DiogelDatabase");' +
        'open.onsuccess = () => {' +
        '  const tx = open.result.transaction("vaults", "readwrite");' +
        '  tx.objectStore("vaults").clear();' +
        '  tx.oncomplete = () => { open.result.close(); done(true); };' +
        '};',
    );
    expect(await storedVaults(driver)).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), 'porwr-e2e-backup-'));
    const file = join(dir, 'diogel-vault-backup.json');
    await writeFile(file, JSON.stringify({ version: 1, encryptedData: backup, exportedAt: '' }));
    try {
      await openExtensionPage('/sidebar');
      const handles = await driver.getAllWindowHandles();
      await choose(driver, 'sidebar-setup-restore');

      // The file dialog is the browser's; WebDriver hands the file to the input directly.
      await (await driver.findElement({ css: '.sidebar-setup input[type="file"]' })).sendKeys(file);
      const password = await driver.findElement({
        css: '.sidebar-restore-vault input[type="password"]',
      });

      // A wrong password makes no vault, and says so.
      await password.sendKeys(`${VAULT_PASSWORD}-wrong`);
      await (await driver.findElement({ css: '[data-testid="sidebar-restore-submit"]' })).click();
      const error = await driver.wait(
        until.elementLocated({ css: '[data-testid="sidebar-restore-error"]' }),
        30_000,
        'no error for a wrong password',
      );
      expect(await error.getText()).toContain('No vault was created.');
      expect(await storedVaults(driver)).toEqual([]);

      // The right password restores it, and the panel asks to unlock it.
      await password.sendKeys(VAULT_PASSWORD);
      await (await driver.findElement({ css: '[data-testid="sidebar-restore-submit"]' })).click();
      await driver.wait(
        until.elementLocated({ css: '.sidebar-unlock' }),
        30_000,
        'the panel never offered to unlock the restored vault',
      );
      expect(await storedVaults(driver)).toEqual([backup]);

      // The keys came back with it.
      await (
        await driver.findElement({ css: '.sidebar-unlock input[type="password"]' })
      ).sendKeys(VAULT_PASSWORD);
      await (
        await driver.findElement({ css: '.sidebar-unlock__actions .q-btn:last-child' })
      ).click();
      // The backup does not say which account was active, so the panel asks (#502).
      const prompt = await driver.wait(
        until.elementLocated({ css: '[data-testid="sidebar-choose-account"]' }),
        30_000,
        'the panel never asked which restored account to use',
      );
      expect(await driver.findElements({ css: '.sidebar-home__account' })).toHaveLength(0);
      expect(
        await inPage<Record<string, unknown>>(
          driver,
          'browser.storage.local.get("nostr:active").then(done);',
        ),
      ).not.toHaveProperty('nostr:active');
      const [option] = await prompt.findElements({ css: '.sidebar-choose-account__option' });
      expect(await option?.getText()).toBe(TEST_ACCOUNT.alias);
      await option?.click();
      await driver.wait(
        until.elementLocated({ css: '.sidebar-home__account' }),
        30_000,
        'the restored account never appeared',
      );

      // No tab opened on the way.
      expect(await driver.getAllWindowHandles()).toHaveLength(handles.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
