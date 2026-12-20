import type { BrowserContext, Page, Request } from '@playwright/test';
import { finalizeEvent, generateSecretKey, SimplePool, verifyEvent } from 'nostr-tools';
import type { Event } from 'nostr-tools';
import { hexToBytes } from '@noble/hashes/utils.js';

import { expect, test } from './fixtures/relays';
import { createVault, seedAccount, TEST_ACCOUNT } from './fixtures/vault';
import { startEmptyRelay, useOnlyRelay, type EmptyRelay } from './fixtures/empty-relay';
import { BLOSSOM_SEEDS } from '../../src/data/blossom-seeds';

/**
 * Media Management edits the account's Blossom User Server List, kind 10063 (porwr#417).
 *
 * The page shows the list's first server, saves only when Save is pressed, refuses a URL ending in
 * a slash, and keeps the account's other servers after the new primary.
 */

const go = (page: Page, route: string) => page.goto(page.url().replace(/#.*$/, `#${route}`));

async function latest(relay: string, author: string): Promise<Event | null> {
  const pool = new SimplePool();
  try {
    return await pool.get([relay], { kinds: [10063], authors: [author] }, { maxWait: 3_000 });
  } finally {
    pool.close([relay]);
  }
}

async function publishServerList(relay: string, servers: string[]): Promise<void> {
  const event = finalizeEvent(
    {
      kind: 10063,
      created_at: Math.floor(Date.now() / 1000) - 60,
      content: '',
      tags: servers.map((server) => ['server', server]),
    },
    hexToBytes(TEST_ACCOUNT.privkey),
  );
  const pool = new SimplePool();
  try {
    await Promise.any(pool.publish([relay], event));
  } finally {
    pool.close([relay]);
  }
}

const SERVER_LIST_HELP =
  'Your Blossom server list (BUD-03) tells Nostr clients where to upload your media and where to find it. Putting your preferred address first makes clients treat it as your preferred server; any other servers stay on the list as mirrors.';

/** The hint the field used to carry under its label, removed in porwr#491. */
const OLD_FIELD_HINT = 'URL of the Blossom server for image uploads';

async function openMediaPage(page: Page, relay: string): Promise<void> {
  await createVault(page);
  // Point the app at the local relay before adding the account, as dm-relays.spec.ts does.
  await page.evaluate(
    (list) => chrome.storage.local.set({ 'nostr:fallback-relays': list }),
    [relay],
  );
  await seedAccount(page);
  // Opened fresh, so the page's first load of the list is the one asserted on (see dm-relays.spec.ts).
  const mediaPage = page.url().replace(/#.*$/, '#/media');
  await page.goto('about:blank');
  await page.goto(mediaPage);
}

test.describe('media management', () => {
  test('publishes the Blossom server as kind 10063 only when Save is pressed', async ({
    openPage,
    relays,
  }) => {
    const page = await openPage('/login');
    await openMediaPage(page, relays.plain);

    const card = page.getByTestId('blossom-server-card');
    const field = card.getByLabel('Blossom Server', { exact: true });
    const save = card.getByRole('button', { name: 'Save', exact: true });

    // No list yet: the vault default, without its old trailing slash.
    await expect(field).toHaveValue('https://blossom.primal.net', { timeout: 6_000 });
    await expect(card.getByTestId('blossom-server-not-published')).toBeVisible();
    // The field has no hint under its label (porwr#491).
    await expect(page.getByText(OLD_FIELD_HINT)).toHaveCount(0);

    await field.fill('https://threenine.blossom.band/');
    await expect(save).toBeDisabled();
    await field.fill('https://threenine.blossom.band');
    await expect(save).toBeEnabled();
    expect(await latest(relays.plain, TEST_ACCOUNT.pubkey)).toBeNull();

    await save.click();
    await expect(page.getByText('Blossom server saved')).toBeVisible({ timeout: 5_000 });

    const event = await latest(relays.plain, TEST_ACCOUNT.pubkey);
    expect(event).not.toBeNull();
    expect(verifyEvent(event!)).toBe(true);
    expect(event!.content).toBe('');
    expect(event!.tags).toEqual([['server', 'https://threenine.blossom.band']]);

    await page.reload();
    await expect(page.getByLabel('Blossom Server', { exact: true })).toHaveValue(
      'https://threenine.blossom.band',
      { timeout: 6_000 },
    );

    await go(page, '/settings');
    await expect(page.getByRole('heading', { name: 'Extension Settings', level: 1 })).toBeVisible();
    await expect(page.getByText('Blossom Server')).toHaveCount(0);
  });

  test('keeps the servers another client published after the new primary', async ({
    openPage,
    relays,
  }) => {
    await publishServerList(relays.plain, ['https://old.example', 'https://mirror.example']);
    const page = await openPage('/login');
    await openMediaPage(page, relays.plain);

    const card = page.getByTestId('blossom-server-card');
    const field = card.getByLabel('Blossom Server', { exact: true });
    await expect(field).toHaveValue('https://old.example', { timeout: 6_000 });

    await field.fill('https://new.example');
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Blossom server saved')).toBeVisible({ timeout: 5_000 });

    const event = await latest(relays.plain, TEST_ACCOUNT.pubkey);
    expect(event!.tags).toEqual([
      ['server', 'https://new.example'],
      ['server', 'https://old.example'],
      ['server', 'https://mirror.example'],
    ]);
  });
});

/**
 * The gallery below the server field (porwr#483).
 *
 * The account's Blossom server is `blossom.porwr.test`, a host that does not exist. Every request to
 * it, the background's `GET /list` and the page's thumbnails alike, is caught and answered here,
 * so the record is exactly what Porwr asked the server for and nothing leaves the machine.
 *
 * The account has published no server list: its only relay is an empty one, which needs nothing
 * installed, so the gallery lists from the vault's Blossom setting until Save publishes another.
 */
const BLOSSOM = 'https://blossom.porwr.test';
const OTHER_BLOSSOM = 'https://other.porwr.test';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const hash = (n: number) => n.toString(16).padStart(64, '0');
/** Blob `n`, uploaded `n` minutes after a fixed time, so a higher `n` is newer. */
const descriptor = (n: number, type = 'image/png') => ({
  url: `https://cdn.elsewhere.test/${hash(n)}.png`,
  sha256: hash(n),
  size: 2048,
  type,
  uploaded: 1_765_500_000 + n * 60,
});

interface BlossomStub {
  /** Every request to the stubbed hosts, in order. */
  requests: Request[];
}

/**
 * Answers `GET /list/<pubkey>` on `host` with `list`, or with `listStatus`, and every other path
 * with a one-pixel PNG. With `requireAuth`, an unsigned list request gets 401 first, as a server
 * that protects its list does.
 */
async function stubBlossom(
  context: BrowserContext,
  host: string,
  options: { list?: unknown[]; listStatus?: number; requireAuth?: boolean },
  stub: BlossomStub = { requests: [] },
): Promise<BlossomStub> {
  await context.route(`${host}/**`, async (route) => {
    const request = route.request();
    stub.requests.push(request);
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/list/')) {
      if (options.requireAuth && !(await request.headerValue('authorization'))) {
        return route.fulfill({ status: 401, body: 'auth required' });
      }
      if (options.listStatus) return route.fulfill({ status: options.listStatus, body: 'nope' });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(options.list ?? []),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'image/png',
      headers: { 'cache-control': 'no-store' },
      body: PNG,
    });
  });
  return stub;
}

/** Opens the Media page for the test account, with `server` as the vault's Blossom setting. */
async function openGallery(page: Page, relay: EmptyRelay, server = BLOSSOM): Promise<void> {
  await createVault(page);
  await useOnlyRelay(page, relay);
  await page.evaluate((url) => chrome.storage.local.set({ 'nostr:blossom-server': url }), server);
  await seedAccount(page);
  const mediaPage = page.url().replace(/#.*$/, '#/media');
  await page.goto('about:blank');
  await page.goto(mediaPage);
}

const listRequests = (stub: BlossomStub) =>
  stub.requests.filter((request) => new URL(request.url()).pathname.startsWith('/list/'));

test.describe('media gallery', () => {
  let relay: EmptyRelay;

  test.beforeEach(async () => {
    relay = await startEmptyRelay();
  });

  test.afterEach(async () => {
    await relay.close();
  });

  test('pages 13 images 12 at a time, newest first, loading each from the configured server', async ({
    openPage,
  }) => {
    const page = await openPage('/login');
    const stub = await stubBlossom(page.context(), BLOSSOM, {
      list: [
        ...Array.from({ length: 13 }, (_, i) => descriptor(i + 1)),
        descriptor(20, 'application/pdf'),
      ],
    });
    await openGallery(page, relay);

    const gallery = page.getByTestId('media-gallery');
    const thumbnails = gallery.getByRole('listitem').getByRole('img');
    const status = gallery.getByRole('status');
    await expect(thumbnails).toHaveCount(12, { timeout: 10_000 });
    await expect(status).toHaveText('Page 1');
    // The card is headed "Media", which also names the thumbnail list, with no hint under it
    // (porwr#495).
    await expect(
      gallery.getByRole('heading', { level: 2, name: 'Media', exact: true }),
    ).toBeVisible();
    await expect(gallery.getByRole('list', { name: 'Media', exact: true })).toBeVisible();
    await expect(page.getByText('Your images')).toHaveCount(0);
    await expect(page.getByText('Images this account has on')).toHaveCount(0);
    await expect(thumbnails.first()).toHaveAttribute('src', `${BLOSSOM}/${hash(13)}`);
    await expect(thumbnails.first()).toHaveAttribute('alt', /^Image uploaded .+, PNG, 2 KB$/);
    // View only: no link and nothing to press among the thumbnails.
    await expect(gallery.getByRole('list').getByRole('link')).toHaveCount(0);
    await expect(gallery.getByRole('list').getByRole('button')).toHaveCount(0);

    const previous = gallery.getByRole('button', { name: 'Previous' });
    const next = gallery.getByRole('button', { name: 'Next' });
    await expect(previous).toBeDisabled();
    await next.focus();
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('Page 2');
    await expect(thumbnails).toHaveCount(1);
    await expect(thumbnails.first()).toHaveAttribute('src', `${BLOSSOM}/${hash(1)}`);
    await expect(next).toBeDisabled();

    await previous.click();
    await expect(status).toHaveText('Page 1');
    await expect(thumbnails).toHaveCount(12);

    // One unsigned list request, from the background, for this account.
    const lists = listRequests(stub);
    expect(lists).toHaveLength(1);
    expect(lists[0]!.url()).toBe(`${BLOSSOM}/list/${TEST_ACCOUNT.pubkey}?limit=100`);
    expect(await lists[0]!.headerValue('authorization')).toBeNull();
    // The thumbnails came from the configured server, never the descriptor's own url, and the
    // non-image was never fetched.
    const fetched = stub.requests.map((request) => request.url());
    expect(fetched).not.toContain(`${BLOSSOM}/${hash(20)}`);
    for (const url of fetched) expect(url.startsWith(`${BLOSSOM}/`)).toBe(true);
  });

  test('signs a list token only when the server asks for one', async ({ openPage }) => {
    const page = await openPage('/login');
    const stub = await stubBlossom(page.context(), BLOSSOM, {
      list: [descriptor(1)],
      requireAuth: true,
    });
    await openGallery(page, relay);

    await expect(page.getByTestId('media-gallery').getByRole('img')).toHaveCount(1, {
      timeout: 10_000,
    });

    const lists = listRequests(stub);
    expect(lists).toHaveLength(2);
    expect(await lists[0]!.headerValue('authorization')).toBeNull();
    const header = (await lists[1]!.headerValue('authorization')) ?? '';
    expect(header.startsWith('Nostr ')).toBe(true);
    const token = JSON.parse(Buffer.from(header.slice(6), 'base64').toString('utf8')) as Event;
    expect(verifyEvent(token)).toBe(true);
    expect(token.kind).toBe(24242);
    expect(token.pubkey).toBe(TEST_ACCOUNT.pubkey);
    expect(token.tags).toContainEqual(['t', 'list']);
    expect(token.tags).toContainEqual(['server', 'blossom.porwr.test']);
    const expiration = Number(token.tags.find(([name]) => name === 'expiration')?.[1]);
    expect(expiration - token.created_at).toBe(300);
  });

  test('shows an empty state for an account with no images', async ({ openPage }) => {
    const page = await openPage('/login');
    await stubBlossom(page.context(), BLOSSOM, { list: [descriptor(1, 'video/mp4')] });
    await openGallery(page, relay);

    const gallery = page.getByTestId('media-gallery');
    await expect(gallery.getByRole('status')).toHaveText(
      'No images yet. Images you upload to this server will appear here.',
      { timeout: 10_000 },
    );
    await expect(gallery.getByRole('img')).toHaveCount(0);
  });

  test('explains a server that cannot list, keeps Save working, and reloads for the new server', async ({
    openPage,
  }) => {
    const page = await openPage('/login');
    const context = page.context();
    await stubBlossom(context, BLOSSOM, { listStatus: 404 });
    const other = await stubBlossom(context, OTHER_BLOSSOM, { list: [descriptor(7)] });
    await openGallery(page, relay);

    const gallery = page.getByTestId('media-gallery');
    const status = gallery.getByRole('status');
    await expect(status).toHaveText(
      'blossom.porwr.test does not support listing media (BUD-12), so Porwr cannot show your images here. Uploading to this server still works.',
      { timeout: 10_000 },
    );
    await expect(status).toHaveClass(/text-negative/);
    // The explanation links to the document that defines listing (porwr#498).
    const spec = status.getByRole('link', { name: 'BUD-12', exact: true });
    await expect(spec).toHaveAttribute(
      'href',
      'https://github.com/hzrd149/blossom/blob/master/buds/12.md',
    );
    await expect(spec).toHaveAttribute('target', '_blank');
    await expect(spec).toHaveAttribute('rel', 'noopener noreferrer');

    const card = page.getByTestId('blossom-server-card');
    const field = card.getByLabel('Blossom Server', { exact: true });
    await expect(field).toBeEnabled();
    await field.fill(OTHER_BLOSSOM);
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Blossom server saved')).toBeVisible({ timeout: 5_000 });

    // The gallery follows the saved server, and nothing from the old one remains.
    await expect(gallery.getByRole('status')).toHaveText('Page 1', { timeout: 10_000 });
    await expect(gallery.getByRole('img')).toHaveCount(1, { timeout: 10_000 });
    await expect(gallery.getByRole('img')).toHaveAttribute('src', `${OTHER_BLOSSOM}/${hash(7)}`);
    expect(listRequests(other)).toHaveLength(1);
  });
});

// An empty relay rather than `nak`, so this runs wherever the gallery tests do.
test.describe('Blossom server list explanation (porwr#489)', () => {
  let relay: EmptyRelay;

  test.beforeEach(async () => {
    relay = await startEmptyRelay();
  });

  test.afterEach(async () => {
    await relay.close();
  });

  test('explains the server list behind an information icon in the card (porwr#489)', async ({
    openPage,
  }) => {
    const page = await openPage('/login');
    await stubBlossom(page.context(), BLOSSOM, { list: [] });
    // An empty relay, so the account has no list and the not-published message shows.
    await openGallery(page, relay);

    const card = page.getByTestId('blossom-server-card');
    const info = card.getByTestId('blossom-server-help');
    const panel = page.locator('.card-notice__panel');

    await expect(card.getByTestId('blossom-server-not-published')).toBeVisible({ timeout: 6_000 });
    // The card has its own heading, apart from the field label (porwr#490).
    await expect(
      card.getByRole('heading', { level: 2, name: 'Blossom Media Server Configuration' }),
    ).toBeVisible();
    await expect(info).toBeVisible();
    await expect(info).toHaveAccessibleName('About your Blossom server list');
    await expect(info).toHaveAccessibleDescription(
      `About your Blossom server list. ${SERVER_LIST_HELP}`,
    );
    // The explanation is not in the card body; only the hidden description carries it.
    await expect(card.getByText(SERVER_LIST_HELP, { exact: true })).toBeHidden();
    // The field is labelled "Blossom Server" and has no hint under its label (porwr#491).
    await expect(card.getByText('Blossom Server', { exact: true })).toBeVisible();
    await expect(card.getByRole('textbox', { name: 'Blossom Server', exact: true })).toBeVisible();
    await expect(page.getByText(OLD_FIELD_HINT)).toHaveCount(0);

    // Top-right corner: the icon's right edge is near the card's, and above the field.
    const cardBox = (await card.boundingBox())!;
    const infoBox = (await info.boundingBox())!;
    const fieldBox = (await card.getByLabel('Blossom Server', { exact: true }).boundingBox())!;
    expect(cardBox.x + cardBox.width - (infoBox.x + infoBox.width)).toBeLessThan(48);
    expect(infoBox.y + infoBox.height).toBeLessThanOrEqual(fieldBox.y);

    await info.hover();
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('About your Blossom server list');
    await expect(panel).toContainText(SERVER_LIST_HELP);
    // Aligned right, so the panel stays on the page.
    const viewport = page.viewportSize()!;
    const panelBox = (await panel.boundingBox())!;
    expect(panelBox.x).toBeGreaterThanOrEqual(0);
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(viewport.width);
    await page.mouse.move(0, 0);
    await expect(panel).toBeHidden();

    await info.focus();
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  });
});

/**
 * The Blossom server browser beside the field (porwr#497).
 *
 * The relay serves one kind 10063 somebody else published, naming a usable server and two that
 * must never be listed. Every Blossom host is caught here: the bundled servers are made
 * unreachable, and `found.porwr.test` answers as live servers do today, with no `Allow` header and
 * a 401 to a header-less `HEAD /upload`. Nothing leaves the machine.
 */
const FOUND_BLOSSOM = 'https://found.porwr.test';

test.describe('Blossom server browser (porwr#497)', () => {
  let relay: EmptyRelay;

  test.beforeEach(async () => {
    const someoneElse = generateSecretKey();
    relay = await startEmptyRelay([
      finalizeEvent(
        {
          kind: 10063,
          created_at: Math.floor(Date.now() / 1000) - 60,
          content: '',
          tags: [
            ['server', FOUND_BLOSSOM],
            ['server', 'http://plain.porwr.test'],
            ['server', 'https://127.0.0.1'],
          ],
        },
        someoneElse,
      ),
    ]);
  });

  test.afterEach(async () => {
    await relay.close();
  });

  test('lists known servers, probes only the one opened, and publishes only on Save', async ({
    openPage,
  }) => {
    const page = await openPage('/login');
    const context = page.context();
    await stubBlossom(context, BLOSSOM, { list: [] });

    const probes: Request[] = [];
    await context.route(`${FOUND_BLOSSOM}/**`, async (route) => {
      const request = route.request();
      probes.push(request);
      const path = new URL(request.url()).pathname;
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204 });
      if (request.method() === 'HEAD' && path === '/upload') return route.fulfill({ status: 401 });
      return route.fulfill({ status: 400 });
    });
    const elsewhere: Request[] = [];
    for (const host of [...BLOSSOM_SEEDS, 'http://plain.porwr.test', 'https://127.0.0.1']) {
      await context.route(`${host}/**`, async (route) => {
        elsewhere.push(route.request());
        await route.abort();
      });
    }
    await openGallery(page, relay);

    const card = page.getByTestId('blossom-server-card');
    const field = card.getByLabel('Blossom Server', { exact: true });
    await expect(card.getByTestId('blossom-server-not-published')).toBeVisible({ timeout: 6_000 });
    await expect(field).toHaveValue(BLOSSOM);

    // Before the browser is opened, nobody else's list is asked for and no server is contacted.
    const othersLists = () =>
      relay.requestedFilters.filter(
        (filter) => JSON.stringify(filter.kinds) === '[10063]' && !('authors' in filter),
      );
    expect(othersLists()).toHaveLength(0);
    expect(probes).toHaveLength(0);
    expect(elsewhere).toHaveLength(0);

    await card.getByRole('button', { name: 'Find a Blossom server' }).click();
    const browser = page.getByTestId('blossom-browser');
    const rows = browser.getByTestId('blossom-browser-server');
    await expect(rows.filter({ hasText: 'blossom.primal.net' })).toBeVisible();
    await expect(rows.filter({ hasText: 'found.porwr.test' })).toBeVisible({ timeout: 15_000 });
    expect(othersLists()).toHaveLength(1);
    // A server that is not https, or that names a numeric host, is never listed.
    await expect(browser.getByText('plain.porwr.test')).toHaveCount(0);
    await expect(browser.getByText('127.0.0.1')).toHaveCount(0);
    // Listing probes nothing.
    expect(probes).toHaveLength(0);
    expect(elsewhere).toHaveLength(0);

    await browser.getByLabel('Search by hostname or address').fill('found');
    await expect(rows).toHaveCount(1);
    await rows.first().click();
    const detail = browser.getByTestId('blossom-browser-detail');
    // One chip only. Its text also carries the icon's ligature name, which is hidden from readers.
    await expect(detail.getByTestId('blossom-browser-supported')).toHaveCount(1);
    await expect(detail.getByTestId('blossom-browser-supported')).toContainText(
      'Upload checks (BUD-06)',
    );
    await expect(detail.getByTestId('blossom-browser-not-stated')).toContainText(
      'Uploads (BUD-02)',
    );

    // Only the opened server was asked, with nothing that names the account.
    expect(probes.length).toBeGreaterThan(0);
    expect(elsewhere).toHaveLength(0);
    for (const request of probes) {
      expect(['OPTIONS', 'HEAD']).toContain(request.method());
      expect(await request.headerValue('authorization')).toBeNull();
      expect(request.url()).not.toContain(TEST_ACCOUNT.pubkey);
    }

    // A server that cannot be reached ends in a clear state, and can still be chosen.
    await browser.getByLabel('Search by hostname or address').fill('primal');
    await rows.first().click();
    await expect(browser.getByTestId('blossom-browser-could-not-check')).toBeVisible({
      timeout: 15_000,
    });
    expect(
      elsewhere.every((request) => request.url().startsWith('https://blossom.primal.net/')),
    ).toBe(true);

    await browser.getByLabel('Search by hostname or address').fill('found');
    await rows.first().click();
    await browser.getByRole('button', { name: 'Use this server' }).click();
    await expect(browser).toBeHidden();
    await expect(field).toHaveValue(FOUND_BLOSSOM);

    // Choosing published nothing; Save does.
    const lists = () => relay.published.filter((event) => event.kind === 10063);
    expect(lists()).toHaveLength(0);
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Blossom server saved')).toBeVisible({ timeout: 5_000 });
    expect(lists()).toHaveLength(1);
    expect(lists()[0]!.tags).toEqual([['server', FOUND_BLOSSOM]]);
  });
});
