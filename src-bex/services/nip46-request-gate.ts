/**
 * Bounds what is sent to a remote signer at once (#138).
 *
 * A request reaches a signer only after Porwr's approval, but an approval can be a standing grant,
 * and a site holding one may ask as often as it likes. Each request to a remote signer is a
 * publish to every relay of the connection and a wait of up to a minute, so the number in flight
 * is bounded here, as the approval queue bounds the number waiting for the user (D18):
 *
 * - at most `REMOTE_SIGNER_CONCURRENCY` requests per account are with the signer at once;
 * - the rest wait their turn, at most `REMOTE_SIGNER_MAX_WAITING_PER_ORIGIN` per site and
 *   `REMOTE_SIGNER_MAX_WAITING` per account;
 * - a request beyond either is refused with one fixed error, and a waiting one is never dropped
 *   to make room.
 *
 * A request still waiting when the vault locks is refused when its turn comes, so nothing is sent
 * to a signer after a lock.
 *
 * This bounds what a site can cause, which is every call made through `account-signer.ts`.
 * Connecting an account (`handlers/accounts.ts`) is the user's own act on Porwr's pages and does
 * not pass through here. The counts live in the worker's memory, as the requests themselves do: a
 * worker restart ends both.
 */

import { LogLevel, logService } from '@/services/log-service';

import { nip46Client } from './nip46-client';

export const REMOTE_SIGNER_CONCURRENCY = 4;
export const REMOTE_SIGNER_MAX_WAITING_PER_ORIGIN = 20;
export const REMOTE_SIGNER_MAX_WAITING = 40;

/** Thrown when a request would exceed a bound. The page sees only the message. */
export class Nip46BusyError extends Error {
  constructor() {
    super('Too many requests are waiting for the remote signer');
    this.name = 'Nip46BusyError';
  }
}

export const LOCKED_WHILE_WAITING = 'The vault was locked before the remote signer was asked';

interface Waiting {
  origin: string;
  start: () => void;
}

interface AccountGate {
  active: number;
  waiting: Waiting[];
}

const gates = new Map<string, AccountGate>();

const gateFor = (accountPubkey: string): AccountGate => {
  let gate = gates.get(accountPubkey);
  if (!gate) {
    gate = { active: 0, waiting: [] };
    gates.set(accountPubkey, gate);
  }
  return gate;
};

/** Run `operation` against the account's signer when a place is free, or refuse it. */
export function withRemoteSignerSlot<T>(
  accountPubkey: string,
  origin: string,
  operation: () => Promise<T>,
): Promise<T> {
  const gate = gateFor(accountPubkey);
  const locksBefore = nip46Client.lockGeneration;

  const run = async (): Promise<T> => {
    try {
      if (nip46Client.lockGeneration !== locksBefore) throw new Error(LOCKED_WHILE_WAITING);
      return await operation();
    } finally {
      gate.active -= 1;
      const next = gate.waiting.shift();
      if (next) {
        gate.active += 1;
        next.start();
      } else if (gate.active === 0) {
        gates.delete(accountPubkey);
      }
    }
  };

  if (gate.active < REMOTE_SIGNER_CONCURRENCY) {
    gate.active += 1;
    return run();
  }

  const fromOrigin = gate.waiting.filter((entry) => entry.origin === origin).length;
  if (
    gate.waiting.length >= REMOTE_SIGNER_MAX_WAITING ||
    fromOrigin >= REMOTE_SIGNER_MAX_WAITING_PER_ORIGIN
  ) {
    logService.log(LogLevel.WARN, '[Nip46] Refused a request because too many are waiting', {
      origin,
      scope: gate.waiting.length >= REMOTE_SIGNER_MAX_WAITING ? 'account' : 'origin',
    });
    return Promise.reject(new Nip46BusyError());
  }

  return new Promise<T>((resolve, reject) => {
    gate.waiting.push({ origin, start: () => void run().then(resolve, reject) });
  });
}

/** For tests: how many requests an account has with its signer and waiting. */
export function remoteSignerLoad(accountPubkey: string): { active: number; waiting: number } {
  const gate = gates.get(accountPubkey);
  return { active: gate?.active ?? 0, waiting: gate?.waiting.length ?? 0 };
}
