import type { WebElement } from 'selenium-webdriver';

import { startEmptyRelay, type EmptyRelay } from '../fixtures/empty-relay';
import { expect, test, until } from '../fixtures/firefox';
import { PUT_PROTECTED_SOURCE } from '../fixtures/network-settings';

/**
 * The Media page's gallery in Firefox (porwr#483).
 *
 * WebDriver cannot stub requests, so this covers what needs none: a Blossom server that cannot be
 * reached. The gallery says so in Porwr's words, and the server field and Save above it still work.
 * The listing itself, paging and the signed `list` token are covered in Chromium
 * (`media-management.spec.ts`) and in the unit suite.
 *
 * The only relay is an empty one, so the account has no server list and the gallery uses the
 * vault's Blossom setting. Port 1 on the loopback address refuses connections at once.
 */

const TEST_ACCOUNT = {
  alias: 'e2e',
  privkey: '1'.repeat(64),
  pubkey: '4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa',
};
const UNREACHABLE = 'https://127.0.0.1:1';
const ALSO_UNREACHABLE = 'https://127.0.0.1:2';

let relay: EmptyRelay;

test.beforeEach(async () => {
  relay = await startEmptyRelay();
});

test.afterEach(async () => {
  await relay.close();
});

test('the gallery explains an unreachable server and leaves Save working', async ({
  driver,
  createVault,
}) => {
  await createVault();

  const seeded = await driver.executeAsyncScript<unknown>(
    PUT_PROTECTED_SOURCE +
      'const [account, relayUrl, server, done] = arguments;' +
      'putProtected({ "protected:fallback-relays": [relayUrl], "protected:blossom-server": server })' +
      '  .then(() => browser.runtime.sendMessage({ type: "accounts.add", payload: { alias: account.alias, privkey: account.privkey } }))' +
      '  .then((added) => browser.storage.local.set({ "nostr:active": account.alias }).then(() => done(added)))' +
      '  .catch((e) => done("seed failed: " + String(e)));',
    TEST_ACCOUNT,
    relay.url,
    UNREACHABLE,
  );
  expect(seeded).toMatchObject({ id: TEST_ACCOUNT.pubkey });

  // Opened from the extension tab already settled after creating the vault, as Quick Publish does:
  // `openExtensionPage` waits for the panel or the login card, which a dashboard page never shows.
  await driver.executeScript('location.hash = "#/media";');

  const statusText = async () =>
    (await driver.findElement({ css: '[data-testid="media-gallery-status"]' }).getText()).trim();
  await driver.wait(
    until.elementLocated({ css: '[data-testid="media-gallery-status"]' }),
    30_000,
    'the gallery never rendered',
  );
  await expect.poll(statusText, { timeout: 30_000 }).toBe('Could not reach 127.0.0.1.');
  expect(await driver.findElements({ css: '[data-testid="media-gallery-item"]' })).toHaveLength(0);

  // The field and Save above are untouched by the gallery's error.
  const field = await driver.findElement({ css: '[data-testid="blossom-server-card"] input' });
  expect(await field.isEnabled()).toBe(true);
  expect(await field.getAttribute('value')).toBe(UNREACHABLE);

  // Quasar's clear-and-type: select the text, then replace it.
  await driver.executeScript('const input = arguments[0]; input.select(); return true;', field);
  await field.sendKeys(ALSO_UNREACHABLE);
  const save: WebElement = await driver.findElement({
    xpath: '//*[@data-testid="blossom-server-card"]//button[contains(., "Save")]',
  });
  await driver.wait(until.elementIsEnabled(save), 10_000, 'Save never became available');
  await driver.executeScript('arguments[0].click();', save);

  await driver.wait(
    until.elementLocated({ xpath: '//*[contains(text(), "Blossom server saved")]' }),
    15_000,
    'the server was never saved',
  );
  expect(await field.getAttribute('value')).toBe(ALSO_UNREACHABLE);
  await expect.poll(statusText, { timeout: 30_000 }).toBe('Could not reach 127.0.0.1.');
});
