import { webcrypto } from 'node:crypto';

import { describe, it, expect, beforeEach, vi } from 'vitest';

import type * as VaultModule from '@/../src-bex/vault';

// `tests/setup.ts` installs a mock WebCrypto for every file. This one needs the real thing: whether a
// key can be exported is exactly what is under test, and the mock exports anything.
Object.defineProperty(globalThis, 'crypto', {
  value: webcrypto,
  writable: true,
  configurable: true,
});

/**
 * The unlocked vault survives a worker restart without its key ever existing as bytes (#245).
 *
 * Real WebCrypto, so `extractable` is the browser's own answer. Session storage and the
 * `vaultSession` table are in-memory stand-ins with the real semantics: session storage is what a
 * browser restart wipes, IndexedDB is what outlives it. A fresh import of the vault module stands in
 * for a restarted service worker, which has lost every in-memory key.
 */

const state = vi.hoisted(() => ({
  session: new Map<string, unknown>(),
  vaults: new Map<string, { id: string; encryptedData: string; createdAt: string }>(),
  vaultSession: new Map<string, { id: string; key: CryptoKey; salt: Uint8Array }>(),
  /** Runs before a session row is written, for a test that needs something to happen meanwhile. */
  beforeSessionPut: null as null | (() => Promise<unknown>),
}));

vi.mock('@/services/database', () => ({
  db: {
    // Dexie runs the callback inside the transaction; the mock just runs it (#485).
    transaction: (_mode: string, _table: unknown, run: () => Promise<unknown>) => run(),
    vaults: {
      get: (id: string) => Promise.resolve(state.vaults.get(id)),
      put: (row: { id: string; encryptedData: string; createdAt: string }) => {
        state.vaults.set(row.id, row);
        return Promise.resolve(row.id);
      },
    },
    vaultSession: {
      get: (id: string) => Promise.resolve(state.vaultSession.get(id)),
      put: async (row: { id: string; key: CryptoKey; salt: Uint8Array }) => {
        const before = state.beforeSessionPut;
        state.beforeSessionPut = null;
        await before?.();
        state.vaultSession.set(row.id, row);
        return row.id;
      },
      delete: (id: string) => {
        state.vaultSession.delete(id);
        return Promise.resolve();
      },
    },
  },
}));

const sessionArea = {
  get: (keys: string[]) =>
    Promise.resolve(
      Object.fromEntries(
        keys.filter((key) => state.session.has(key)).map((key) => [key, state.session.get(key)]),
      ),
    ),
  set: (items: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(items)) state.session.set(key, value);
    return Promise.resolve();
  },
  remove: (keys: string | string[]) => {
    for (const key of [keys].flat()) state.session.delete(key);
    return Promise.resolve();
  },
};
vi.stubGlobal('chrome', { storage: { session: sessionArea, local: sessionArea } });

/** The vault module as a freshly started service worker sees it: no key in memory. */
const freshWorker = async (): Promise<typeof VaultModule> => {
  vi.resetModules();
  return import('@/../src-bex/vault');
};

const PASSWORD = 'correct horse battery staple';
const DATA = { accounts: [] };

beforeEach(() => {
  state.session.clear();
  state.vaults.clear();
  state.vaultSession.clear();
  state.beforeSessionPut = null;
});

/** Any 32-byte value written as base64: what a raw AES-256 key looked like before #245. */
const looksLikeRawKey = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  try {
    return atob(value).length === 32;
  } catch {
    return false;
  }
};

describe('the vault key (#245)', () => {
  it('cannot be exported, however it was derived', async () => {
    const { deriveNewKey, deriveKeyFromEncryptedVault, encryptWithKey } =
      await import('@/services/crypto');
    const { key, salt } = await deriveNewKey(PASSWORD);
    const { key: again } = await deriveKeyFromEncryptedVault(
      PASSWORD,
      await encryptWithKey(DATA, key, salt),
    );

    for (const derived of [key, again]) {
      expect(derived.extractable).toBe(false);
      await expect(crypto.subtle.exportKey('raw', derived)).rejects.toThrow();
    }
  });

  it('is never written to session storage, only a marker that the vault is unlocked', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);
    await vault.lockVault();
    await vault.unlockVault(PASSWORD);

    expect([...state.session.keys()]).toEqual(['vault:unlocked']);
    expect([...state.session.values()].some(looksLikeRawKey)).toBe(false);

    const kept = state.vaultSession.get('current');
    expect(Object.prototype.toString.call(kept?.key)).toBe('[object CryptoKey]');
    expect(kept?.key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', kept!.key)).rejects.toThrow();
  });
});

describe('keeping the vault unlocked (#245)', () => {
  it('survives a worker restart within the same browser session', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);

    const restarted = await freshWorker();
    expect(restarted.isVaultUnlocked()).toBe(false);
    await expect(restarted.restoreVaultState()).resolves.toBe(true);

    expect(restarted.isVaultUnlocked()).toBe(true);
    await expect(restarted.getVaultData()).resolves.toMatchObject({
      success: true,
      vaultData: DATA,
    });
  });

  // A restarted worker used to restore the key and only then check auto-lock, leaving a moment in
  // which a request could use an overdue key (#139).
  it('starts locked when auto-lock was due while the worker slept, and deletes the key', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);

    const restarted = await freshWorker();
    await expect(restarted.restoreVaultState(() => Promise.resolve(true))).resolves.toBe(false);

    expect(restarted.isVaultUnlocked()).toBe(false);
    await expect(restarted.getVaultData()).resolves.toMatchObject({ success: false });
    expect(state.vaultSession.size).toBe(0);
  });

  // A start-up that cannot say whether auto-lock was due restores nothing, and leaves no marker
  // saying "unlocked" over a background that is locked (#506).
  it('starts locked, with no key or marker left, when the auto-lock check fails', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);

    const restarted = await freshWorker();
    const onLocked = vi.fn();
    restarted.onVaultLocked(onLocked);
    await expect(
      restarted.restoreVaultState(() => Promise.reject(new Error('database down'))),
    ).resolves.toBe(false);

    expect(restarted.isVaultUnlocked()).toBe(false);
    expect(state.vaultSession.size).toBe(0);
    expect(state.session.has('vault:unlocked')).toBe(false);
    expect(onLocked).toHaveBeenCalledTimes(1);
  });

  // Pending wallet authorisations and decrypted messages listen for the lock; a worker that comes
  // back locked has to tell them too, or they outlive it (diogel-io/workspace#142).
  it('tells the lock listeners when it starts locked, but not when it restores the key', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);

    const overdue = await freshWorker();
    const onOverdue = vi.fn();
    overdue.onVaultLocked(onOverdue);
    await overdue.restoreVaultState(() => Promise.resolve(true));
    expect(onOverdue).toHaveBeenCalledTimes(1);

    // A create never writes over a vault (#485), so the second one starts from an empty table.
    state.vaults.clear();
    await (await freshWorker()).createNewVault(PASSWORD, DATA);
    const restored = await freshWorker();
    const onRestored = vi.fn();
    restored.onVaultLocked(onRestored);
    await restored.restoreVaultState(() => Promise.resolve(false));
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('tells the lock listeners even when clearing session storage fails', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);
    const onLocked = vi.fn();
    vault.onVaultLocked(onLocked);
    const remove = vi.spyOn(sessionArea, 'remove').mockRejectedValueOnce(new Error('storage down'));

    await vault.lockVault().catch(() => undefined);

    expect(vault.isVaultUnlocked()).toBe(false);
    expect(onLocked).toHaveBeenCalledTimes(1);
    remove.mockRestore();
  });

  it('deletes the persisted key even when removing the session marker fails', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);
    const remove = vi.spyOn(sessionArea, 'remove').mockRejectedValueOnce(new Error('storage down'));

    await vault.lockVault().catch(() => undefined);

    expect(state.vaultSession.size).toBe(0);
    remove.mockRestore();
  });

  it('tells the lock listeners when there is no session to restore', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);
    state.vaultSession.clear();

    const restarted = await freshWorker();
    const onLocked = vi.fn();
    restarted.onVaultLocked(onLocked);
    await expect(restarted.restoreVaultState()).resolves.toBe(false);

    expect(onLocked).toHaveBeenCalledTimes(1);
  });

  it('leaves an unlock that finished during start-up alone, though no session was found', async () => {
    const vault = await freshWorker();
    const onLocked = vi.fn();
    vault.onVaultLocked(onLocked);
    // The unlock completed in this worker before restoreVaultState looked; its session row is not
    // visible yet.
    await vault.createNewVault(PASSWORD, DATA);
    state.vaultSession.clear();

    await vault.restoreVaultState();

    expect(vault.isVaultUnlocked()).toBe(true);
    expect(onLocked).not.toHaveBeenCalled();
    expect(state.session.get('vault:unlocked')).toBe(true);
  });

  it('makes an unlock during start-up wait for the restore, so its session survives', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);
    const restarted = await freshWorker();
    const onLocked = vi.fn();
    restarted.onVaultLocked(onLocked);
    let decideOverdue: ((overdue: boolean) => void) | undefined;

    const restore = restarted.restoreVaultState(
      () => new Promise<boolean>((resolve) => (decideOverdue = resolve)),
    );
    // The restore is now waiting on the auto-lock question, part-way through.
    await vi.waitFor(() => expect(decideOverdue).toBeDefined());
    const unlock = restarted.unlockVault(PASSWORD);
    decideOverdue!(true);
    await restore;
    await unlock;

    // The restore's locked start ran first; the unlock then wrote a fresh session it never touched.
    expect(onLocked).toHaveBeenCalledTimes(1);
    expect(restarted.isVaultUnlocked()).toBe(true);
    expect(state.session.get('vault:unlocked')).toBe(true);
    expect(state.vaultSession.size).toBe(1);
  });

  it('starts locked through the lock listeners when restoring throws', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);
    const restarted = await freshWorker();
    const onLocked = vi.fn();
    restarted.onVaultLocked(onLocked);

    await expect(
      restarted.restoreVaultState(() => Promise.reject(new Error('timer state unreadable'))),
    ).resolves.toBe(false);

    expect(onLocked).toHaveBeenCalledTimes(1);
    expect(restarted.isVaultUnlocked()).toBe(false);
  });

  it('restores the key when auto-lock is not yet due', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);

    const restarted = await freshWorker();
    await expect(restarted.restoreVaultState(() => Promise.resolve(false))).resolves.toBe(true);
    expect(restarted.isVaultUnlocked()).toBe(true);
  });

  it('starts locked after a browser restart, and deletes the key that outlived it', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);
    state.session.clear(); // What a browser restart does to session storage.

    const restarted = await freshWorker();
    await expect(restarted.restoreVaultState()).resolves.toBe(false);

    expect(restarted.isVaultUnlocked()).toBe(false);
    expect(state.vaultSession.size).toBe(0);
  });

  it('never imports the raw key bytes an older version left in session storage', async () => {
    await (await freshWorker()).createNewVault(PASSWORD, DATA);
    state.session.set('vault:session-key', btoa('k'.repeat(32)));
    state.session.set('vault:session-salt', btoa('s'.repeat(32)));

    const restarted = await freshWorker();
    await expect(restarted.restoreVaultState()).resolves.toBe(false);

    expect(restarted.isVaultUnlocked()).toBe(false);
    expect(state.session.size).toBe(0);
    expect(state.vaultSession.size).toBe(0);
  });

  it('is cleared by locking', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);

    await vault.lockVault();

    expect(state.session.size).toBe(0);
    expect(state.vaultSession.size).toBe(0);
    await expect((await freshWorker()).restoreVaultState()).resolves.toBe(false);
  });

  it('is cleared by importing a vault', async () => {
    const vault = await freshWorker();
    const { encryptedVault } = (await vault.createNewVault(PASSWORD, DATA)) as {
      encryptedVault: string;
    };

    await vault.importVault(encryptedVault, PASSWORD, true);
    expect(state.vaultSession.size).toBe(0);
    expect(state.session.size).toBe(0);
  });

  it('survives a wrong password typed while the vault is open (porwr#367)', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);
    expect(state.vaultSession.size).toBe(1);

    await expect(vault.unlockVault('wrong password')).resolves.toMatchObject({
      success: false,
      error: 'Invalid password',
    });

    // One bad attempt does not lock an open vault, or delete what keeps it open across restarts.
    expect(vault.isVaultUnlocked()).toBe(true);
    expect(state.vaultSession.size).toBe(1);
    expect(state.session.size).toBe(1);
  });

  it('stays locked when the vault locks while a restarted worker restores it (porwr#367)', async () => {
    const before = await freshWorker();
    await before.createNewVault(PASSWORD, DATA);

    const vault = await freshWorker();
    const restoring = vault.restoreVaultState();
    await vault.lockVault();

    await expect(restoring).resolves.toBe(false);
    expect(vault.isVaultUnlocked()).toBe(false);
  });

  it('keeps the lock when an unlock was queued behind a restore it overtook (porwr#367)', async () => {
    const before = await freshWorker();
    await before.createNewVault(PASSWORD, DATA);

    // The restore is held at its auto-lock check, so the unlock below waits on it.
    let release: () => void = () => undefined;
    const held = new Promise<boolean>((resolve) => (release = () => resolve(false)));
    const vault = await freshWorker();
    const restoring = vault.restoreVaultState(() => held);

    const unlocking = vault.unlockVault(PASSWORD);
    await vault.lockVault();
    release();

    await expect(restoring).resolves.toBe(false);
    // The right password, but the lock was requested after this unlock began, so the lock stands.
    await expect(unlocking).resolves.toMatchObject({ success: false, error: 'Vault is locked' });
    expect(vault.isVaultUnlocked()).toBe(false);
    expect(state.vaultSession.size).toBe(0);
  });

  it('writes no session at all when the vault locks while the key is derived (porwr#367)', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);
    await vault.lockVault();
    let written = false;
    state.beforeSessionPut = () => Promise.resolve((written = true));

    const unlocking = vault.unlockVault(PASSWORD);
    await vault.lockVault();

    await expect(unlocking).resolves.toMatchObject({ success: false, error: 'Vault is locked' });
    // The overtaken unlock never opened the vault, even for a moment.
    expect(written).toBe(false);
    expect(state.vaultSession.size).toBe(0);
  });

  it('leaves nothing behind when the vault locks while the unlock writes its session (porwr#367)', async () => {
    const vault = await freshWorker();
    await vault.createNewVault(PASSWORD, DATA);
    await vault.lockVault();

    // The lock lands between the unlock deciding to write the session and the write finishing.
    state.beforeSessionPut = () => vault.lockVault();

    await expect(vault.unlockVault(PASSWORD)).resolves.toMatchObject({
      success: false,
      error: 'Vault is locked',
    });
    expect(vault.isVaultUnlocked()).toBe(false);
    expect(state.vaultSession.size).toBe(0);
    expect(state.session.size).toBe(0);
  });

  it('writes no session when the vault locks while a new vault is encrypted (porwr#385)', async () => {
    const vault = await freshWorker();
    let written = false;
    state.beforeSessionPut = () => Promise.resolve((written = true));

    const creating = vault.createNewVault(PASSWORD, DATA);
    await vault.lockVault();

    await expect(creating).resolves.toMatchObject({ success: true });
    expect(written).toBe(false);
    expect(vault.isVaultUnlocked()).toBe(false);
    expect(state.vaults.has('master')).toBe(true);
    expect(state.vaultSession.size).toBe(0);
    expect(state.session.size).toBe(0);
  });

  it('leaves nothing behind when the vault locks while a new vault writes its session (porwr#385)', async () => {
    const vault = await freshWorker();

    // The lock lands between the create deciding to write the session and the write finishing.
    state.beforeSessionPut = () => vault.lockVault();

    await expect(vault.createNewVault(PASSWORD, DATA)).resolves.toMatchObject({ success: true });
    expect(vault.isVaultUnlocked()).toBe(false);
    expect(state.vaults.has('master')).toBe(true);
    expect(state.vaultSession.size).toBe(0);
    expect(state.session.size).toBe(0);
    // A restarted worker finds nothing to restore, so the vault stays locked.
    const restarted = await freshWorker();
    await restarted.restoreVaultState();
    expect(restarted.isVaultUnlocked()).toBe(false);
  });

  it('keeps the lock when a create was queued behind a restore it overtook (porwr#385)', async () => {
    const before = await freshWorker();
    await before.createNewVault(PASSWORD, DATA);

    // The restore is held at its auto-lock check, so the create below waits on it.
    let release: () => void = () => undefined;
    const held = new Promise<boolean>((resolve) => (release = () => resolve(false)));
    const vault = await freshWorker();
    const restoring = vault.restoreVaultState(() => held);

    // A create never writes over a vault (#485); this one stands in for a first create.
    state.vaults.clear();
    const creating = vault.createNewVault(PASSWORD, DATA);
    await vault.lockVault();
    release();

    await expect(restoring).resolves.toBe(false);
    // The lock was requested after this create began, so the lock stands.
    await expect(creating).resolves.toMatchObject({ success: true });
    expect(vault.isVaultUnlocked()).toBe(false);
    expect(state.vaultSession.size).toBe(0);
  });
});
