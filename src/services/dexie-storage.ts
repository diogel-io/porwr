import type {
  AccountSummary,
  AddAccountRequest,
  AddRemoteAccountRequest,
  EncryptedKeyExport,
  ImportEncryptedRequest,
} from '@/types/accounts';
import { getVaultView, isVaultUnlocked, readVaultUnlocked, sendBexMessage } from './vault-service';
import { NOSTR_ACTIVE, storageService } from './storage-service';

/**
 * Accounts, from a page's side (#240).
 *
 * Every change is a narrow request the background carries out on the decrypted vault: a page reads
 * a view with no secrets in it and never writes the vault back. The active alias lives in extension
 * storage, not the vault, and is read and set here directly.
 */

const fail = (response: unknown, fallback: string): never => {
  const error =
    response &&
    typeof response === 'object' &&
    'error' in response &&
    typeof response.error === 'string'
      ? response.error
      : fallback;
  throw new Error(error);
};

/**
 * The vault's accounts by alias, or `{}` for a locked vault.
 *
 * A read that fails throws rather than answering `{}` (#504). An empty answer means "this vault holds
 * no accounts", and a page that took a failed read for one told the user they had no keys while the
 * vault held them. The lock check is the strict one for the same reason: `isVaultUnlocked` answers
 * `false` when it could not ask, which would read as a locked vault.
 *
 * With `failIfLocked`, a locked vault throws too (#506). It is for a caller that already knows the
 * vault is unlocked, from the session marker: a background that then says "locked" disagrees with
 * it, and has told that caller nothing about the accounts.
 */
export async function get(
  options: { failIfLocked?: boolean } = {},
): Promise<Record<string, AccountSummary>> {
  if (!(await readVaultUnlocked())) {
    if (options.failIfLocked) {
      throw new Error('The background reports the vault as locked');
    }
    return {};
  }
  const view = await getVaultView();
  return Object.fromEntries(view.accounts.map((account) => [account.alias, account]));
}

export async function getActive(): Promise<string | undefined> {
  return await storageService.get<string>(NOSTR_ACTIVE);
}

export async function setActive(alias: string): Promise<void> {
  await storageService.set(NOSTR_ACTIVE, alias);
}

/**
 * Adds an account and makes it active. With `privkey` (hex) it imports that key, which crosses into
 * the background once and is never read back; without it, the background generates a key.
 */
export async function save(request: AddAccountRequest): Promise<AccountSummary> {
  if (!(await isVaultUnlocked())) {
    throw new Error('Vault is locked. Cannot save key.');
  }
  const response = await sendBexMessage('accounts.add', request);
  if (!response || typeof response !== 'object' || !('id' in response)) {
    return fail(response, 'Failed to save the key');
  }
  await setActive(response.alias);
  return response;
}

export async function renameAlias(currentAlias: string, newAlias: string): Promise<void> {
  if (!(await isVaultUnlocked())) {
    throw new Error('Vault is locked. Cannot rename key.');
  }
  const response = await sendBexMessage('accounts.rename', { currentAlias, newAlias });
  if (!response || typeof response !== 'object' || !('id' in response)) {
    fail(response, 'Failed to rename the key');
  }
}

export async function remove(id: string): Promise<void> {
  if (!(await isVaultUnlocked())) {
    throw new Error('Vault is locked. Cannot remove key.');
  }
  const response = await sendBexMessage('accounts.remove', { accountPubkey: id });
  if (typeof response !== 'boolean') {
    fail(response, 'Failed to remove the key');
  }
}

/**
 * One account's nsec, for the user's explicit "show private key", once the vault password has been
 * given again (#141). The only path by which a private key reaches a page; callers hold it no
 * longer than they show it.
 */
export async function revealSecret(accountPubkey: string, password: string): Promise<string> {
  const response = await sendBexMessage('accounts.revealSecret', { accountPubkey, password });
  if (!response || typeof response !== 'object' || !('nsec' in response)) {
    return fail(response, 'Failed to reveal the key');
  }
  return response.nsec;
}

/**
 * One account's key as a NIP-49 `ncryptsec`, encrypted in the background with `password`. The page
 * never receives the nsec (#141).
 */
export async function exportEncryptedKey(
  accountPubkey: string,
  password: string,
  vaultPassword: string,
): Promise<EncryptedKeyExport> {
  const response = await sendBexMessage('accounts.exportEncrypted', {
    accountPubkey,
    password,
    vaultPassword,
  });
  if (!response || typeof response !== 'object' || !('ncryptsec' in response)) {
    return fail(response, 'Failed to export the key');
  }
  return response;
}

/**
 * Connects an account held by a NIP-46 remote signer from its `bunker://` URI, and makes it active
 * (#138). The background makes the client key and talks to the signer; no private key is involved.
 */
export async function connectRemoteSigner(
  request: AddRemoteAccountRequest,
): Promise<AccountSummary> {
  if (!(await isVaultUnlocked())) {
    throw new Error('Vault is locked. Cannot connect a remote signer.');
  }
  const response = await sendBexMessage('accounts.addRemote', request);
  if (!response || typeof response !== 'object' || !('id' in response)) {
    return fail(response, 'Failed to connect the remote signer');
  }
  await setActive(response.alias);
  return response;
}

/** Imports a NIP-49 `ncryptsec`, decrypted in the background, and makes it active. */
export async function importEncryptedKey(request: ImportEncryptedRequest): Promise<AccountSummary> {
  if (!(await isVaultUnlocked())) {
    throw new Error('Vault is locked. Cannot import key.');
  }
  const response = await sendBexMessage('accounts.importEncrypted', request);
  if (!response || typeof response !== 'object' || !('id' in response)) {
    return fail(response, 'Failed to import the key');
  }
  await setActive(response.alias);
  return response;
}
