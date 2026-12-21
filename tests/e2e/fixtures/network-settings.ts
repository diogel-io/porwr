import type { Page } from '@playwright/test';

/**
 * The fallback relays and the Blossom server, set as the settings pages set them.
 *
 * Both live in the extension's own IndexedDB (`protected:*` in `appSettings`), not in
 * `chrome.storage.local`, so a spec writes them there. The write is followed by the signal that
 * tells every open surface and the background to read them again; the signal carries a time only.
 *
 * `page` must be one of the extension's own pages.
 */

/**
 * The same write as a script for the Firefox specs, which run through WebDriver. It defines
 * `putProtected(entries)`, which returns a promise.
 */
export const PUT_PROTECTED_SOURCE =
  'function putProtected(entries) {' +
  '  return new Promise((resolve, reject) => {' +
  '    const open = indexedDB.open("DiogelDatabase");' +
  '    open.onerror = () => reject(open.error);' +
  '    open.onsuccess = () => {' +
  '      const tx = open.result.transaction("appSettings", "readwrite");' +
  '      for (const [key, value] of Object.entries(entries)) {' +
  '        tx.objectStore("appSettings").put({ key, value, updatedAt: new Date().toISOString() });' +
  '      }' +
  '      tx.oncomplete = () => { open.result.close(); resolve(); };' +
  '      tx.onerror = () => reject(tx.error);' +
  '    };' +
  '  }).then(() => browser.storage.local.set({ "settings:network-changed": Date.now() }));' +
  '}';

async function putProtected(page: Page, entries: Record<string, unknown>): Promise<void> {
  await page.evaluate(
    (values) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('DiogelDatabase');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('appSettings', 'readwrite');
          for (const [key, value] of Object.entries(values)) {
            tx.objectStore('appSettings').put({ key, value, updatedAt: new Date().toISOString() });
          }
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }).then(() => chrome.storage.local.set({ 'settings:network-changed': Date.now() })),
    entries,
  );
}

export const setFallbackRelays = (page: Page, relays: readonly string[]): Promise<void> =>
  putProtected(page, { 'protected:fallback-relays': [...relays] });

export const setBlossomServer = (page: Page, url: string): Promise<void> =>
  putProtected(page, { 'protected:blossom-server': url });
