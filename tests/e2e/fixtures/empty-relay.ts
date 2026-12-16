import type { Page } from '@playwright/test';
import { WebSocketServer } from 'ws';

/**
 * A relay that answers at once and holds nothing: EOSE to every subscription, OK to every event,
 * and nothing stored.
 *
 * For specs that assert what Porwr shows for an account with nothing published, such as an empty
 * banner (#301). The shared test key's public profile is not ours: anyone can publish a kind 0 for
 * `'1'.repeat(64)`, and someone did, so a spec that reads it from the default public relays tests
 * whatever they last wrote. Pointing the fallback relays here makes the profile empty by
 * construction. Unlike `nak serve` (`relays.ts`) it needs nothing installed, and unlike the silent
 * relay it does not leave lookups to time out as unreachable.
 */
export interface EmptyRelay {
  url: string;
  /** The kinds each subscription asked for, in order, so a spec can show the page asked here. */
  requestedKinds: number[][];
  close(): Promise<void>;
}

export function startEmptyRelay(): Promise<EmptyRelay> {
  return new Promise((resolve, reject) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const requestedKinds: number[][] = [];

    server.on('connection', (socket) => {
      // Text frames only: nostr-tools sends every message as one.
      socket.on('message', (data: Buffer) => {
        let message: unknown;
        try {
          message = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }
        if (!Array.isArray(message)) return;
        const [type, id, ...rest] = message as [unknown, unknown, ...unknown[]];

        if (type === 'REQ' && typeof id === 'string') {
          requestedKinds.push(
            rest.flatMap((filter) => {
              const kinds: unknown = (filter as { kinds?: unknown } | null)?.kinds;
              return Array.isArray(kinds)
                ? kinds.filter((kind): kind is number => typeof kind === 'number')
                : [];
            }),
          );
          socket.send(JSON.stringify(['EOSE', id]));
        } else if (type === 'EVENT' && id && typeof id === 'object') {
          const eventId = (id as { id?: unknown }).id;
          if (typeof eventId === 'string') socket.send(JSON.stringify(['OK', eventId, true, '']));
        }
      });
    });

    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      if (typeof address !== 'object' || !address) {
        reject(new Error('the empty relay has no address'));
        return;
      }
      resolve({
        url: `ws://localhost:${address.port}`,
        requestedKinds,
        close: () =>
          new Promise((done) => {
            // A server only closes once its connections have, and the extension keeps them open.
            for (const client of server.clients) client.terminate();
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * Makes the relay the only fallback relay. Call it after `createVault` and before seeding an
 * account, as `silent-relay.spec.ts` does, so the account's first lookups already go here.
 */
export async function useOnlyRelay(page: Page, relay: EmptyRelay): Promise<void> {
  await page.evaluate(
    (url) => chrome.storage.local.set({ 'nostr:fallback-relays': [url] }),
    relay.url,
  );
}
