import { describe, it, expect, vi, beforeEach } from 'vitest';

const client = vi.hoisted(() => ({ lockGeneration: 0 }));
vi.mock('@/../src-bex/services/nip46-client', () => ({ nip46Client: client }));
vi.mock('@/services/log-service', () => ({
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
  logService: { log: vi.fn() },
}));

import {
  LOCKED_WHILE_WAITING,
  Nip46BusyError,
  REMOTE_SIGNER_CONCURRENCY,
  REMOTE_SIGNER_MAX_WAITING,
  REMOTE_SIGNER_MAX_WAITING_PER_ORIGIN,
  remoteSignerLoad,
  withRemoteSignerSlot,
} from '@/../src-bex/services/nip46-request-gate';
import { logService } from '@/services/log-service';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const SITE = 'https://site.example';

/** Lets every promise callback queued so far run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** An operation that stays with the signer until `finish` is called. */
const held = () => {
  let finish: (value: string) => void = () => undefined;
  const operation = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  return { operation, finish: (value = 'ok') => finish(value) };
};

/** Fills the account's places with the signer, and returns the operations holding them. */
const fill = (account = ALICE, origin = SITE) =>
  Array.from({ length: REMOTE_SIGNER_CONCURRENCY }, () => {
    const entry = held();
    void withRemoteSignerSlot(account, origin, entry.operation);
    return entry;
  });

describe('what is sent to a remote signer at once', () => {
  beforeEach(() => {
    client.lockGeneration = 0;
  });

  it('runs a request at once while a place is free, and frees it afterwards', async () => {
    await expect(withRemoteSignerSlot(ALICE, SITE, () => Promise.resolve('signed'))).resolves.toBe(
      'signed',
    );
    await expect(
      withRemoteSignerSlot(ALICE, SITE, () => Promise.reject(new Error('refused'))),
    ).rejects.toThrow('refused');

    expect(remoteSignerLoad(ALICE)).toEqual({ active: 0, waiting: 0 });
  });

  it('holds a request beyond the limit until one with the signer ends', async () => {
    const running = fill();
    const next = held();
    const result = withRemoteSignerSlot(ALICE, SITE, next.operation);
    await settle();

    expect(running.every((entry) => entry.operation.mock.calls.length === 1)).toBe(true);
    expect(next.operation).not.toHaveBeenCalled();
    expect(remoteSignerLoad(ALICE)).toEqual({ active: REMOTE_SIGNER_CONCURRENCY, waiting: 1 });

    running[0]?.finish();
    await settle();

    expect(next.operation).toHaveBeenCalledOnce();
    next.finish('later');
    await expect(result).resolves.toBe('later');

    running.slice(1).forEach((entry) => entry.finish());
    await settle();
    expect(remoteSignerLoad(ALICE)).toEqual({ active: 0, waiting: 0 });
  });

  it('refuses a site beyond its share of the waiting places, and leaves other sites room', async () => {
    const running = fill();
    const waiting = Array.from({ length: REMOTE_SIGNER_MAX_WAITING_PER_ORIGIN }, () => {
      const entry = held();
      void withRemoteSignerSlot(ALICE, SITE, entry.operation);
      return entry;
    });
    const refused = held();

    await expect(withRemoteSignerSlot(ALICE, SITE, refused.operation)).rejects.toBeInstanceOf(
      Nip46BusyError,
    );
    expect(refused.operation).not.toHaveBeenCalled();
    // A refusal is logged, with the site and which bound it met, as a full approval queue is.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(logService.log).toHaveBeenCalledExactlyOnceWith(2, expect.any(String), {
      origin: SITE,
      scope: 'origin',
    });

    const other = held();
    void withRemoteSignerSlot(ALICE, 'https://other.example', other.operation);
    expect(remoteSignerLoad(ALICE).waiting).toBe(REMOTE_SIGNER_MAX_WAITING_PER_ORIGIN + 1);

    // Nothing waiting was dropped to make room.
    [...running, ...waiting, other].forEach((entry) => entry.finish());
    for (let i = 0; i < 20; i += 1) {
      await settle();
      [...waiting, other].forEach((entry) => entry.finish());
    }
    expect(waiting.every((entry) => entry.operation.mock.calls.length === 1)).toBe(true);
    expect(remoteSignerLoad(ALICE)).toEqual({ active: 0, waiting: 0 });
  });

  it('refuses any site once the account has too many waiting', async () => {
    fill();
    for (let i = 0; i < REMOTE_SIGNER_MAX_WAITING; i += 1) {
      void withRemoteSignerSlot(ALICE, `https://site-${i}.example`, held().operation);
    }

    await expect(
      withRemoteSignerSlot(ALICE, 'https://new.example', held().operation),
    ).rejects.toBeInstanceOf(Nip46BusyError);
  });

  it('counts each account on its own', async () => {
    fill(BOB);
    const mine = held();
    void withRemoteSignerSlot(ALICE + '0', SITE, mine.operation);

    expect(mine.operation).toHaveBeenCalledOnce();
  });

  it('sends nothing for a request whose turn comes after the vault locked', async () => {
    const account = 'c'.repeat(64);
    const running = fill(account);
    const next = held();
    const result = withRemoteSignerSlot(account, SITE, next.operation);

    client.lockGeneration += 1;
    running.forEach((entry) => entry.finish());

    await expect(result).rejects.toThrow(LOCKED_WHILE_WAITING);
    expect(next.operation).not.toHaveBeenCalled();
    expect(remoteSignerLoad(account)).toEqual({ active: 0, waiting: 0 });
  });
});
