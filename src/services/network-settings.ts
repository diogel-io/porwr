/**
 * The fallback relays and the Blossom server, as stored.
 *
 * Both live in the protected store, which no content script or web page can open (T29). The relays
 * decide whose answer Porwr believes about an account, and the Blossom server is one Porwr signs
 * tokens for, so neither may be set from inside a website's renderer.
 *
 * Values are returned as stored: each caller validates what it reads. The protected store has no
 * change event, so a write also sets `NETWORK_SETTINGS_CHANGED_KEY`, which tells the other
 * surfaces and the background to read again.
 */

import {
  getProtected,
  PROTECTED_BLOSSOM_SERVER,
  PROTECTED_FALLBACK_RELAYS,
  setProtected,
} from './protected-settings';
import { NETWORK_SETTINGS_CHANGED_KEY, storageService } from './storage-service';

export const readStoredFallbackRelays = (): Promise<unknown> =>
  getProtected<unknown>(PROTECTED_FALLBACK_RELAYS);

export const readStoredBlossomServer = (): Promise<unknown> =>
  getProtected<unknown>(PROTECTED_BLOSSOM_SERVER);

const signalChange = (): Promise<void> =>
  storageService.set(NETWORK_SETTINGS_CHANGED_KEY, Date.now());

export async function writeFallbackRelays(relays: readonly string[]): Promise<void> {
  // A plain copy: IndexedDB cannot clone a reactive proxy (#263).
  await setProtected(PROTECTED_FALLBACK_RELAYS, [...relays]);
  await signalChange();
}

export async function writeBlossomServer(url: string): Promise<void> {
  await setProtected(PROTECTED_BLOSSOM_SERVER, url);
  await signalChange();
}
