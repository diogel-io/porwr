import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { HandlerResult } from '../types/background';
import type {
  BeginNip47AuthorizationRequest,
  CompleteNip47AuthorizationRequest,
  ImportNip47ConnectionRequest,
  Nip47AccountRequest,
  Nip47AuthorizationOpened,
  Nip47AuthorizationStart,
  Nip47AuthorizedWalletService,
  Nip47Command,
  Nip47BalanceResponse,
  Nip47Connection,
  Nip47ConnectionRequest,
  Nip47ConnectionSummary,
  Nip47InfoResponse,
  Nip47PayInvoiceRequest,
  Nip47PayInvoiceResponse,
  Nip47PaymentHistoryEntry,
  CancelNip47AuthorizationRequest,
  Nip47AuthorizationCancelled,
  OpenNip47AuthorizationRequest,
  ProbeNip47AuthorizationRequest,
} from '@/types/nip47';
import type { VaultData } from '@/types/bridge';
import { parseNwcUri, buildNip47ConnectionId } from '@/services/nip47-uri';
import {
  buildAuthorizationUrl,
  parseAuthorizationMessage,
  validateAuthorizedWalletService,
} from '@/services/nip47-authorization';
import {
  postWalletConnectOutcome,
  type WalletConnectOutcome,
} from '@/services/wallet-connect-channel';
import {
  COINOS_APP_NOT_ANSWERING,
  COINOS_V2_CONNECTION_RETIRED,
  WALLET_PROVIDERS,
  createWalletProviderId,
  isCoinosV2Connection,
  isCoinosV2Retired,
  isCoinosV3Connection,
  resolveWalletProviderOrigin,
} from '@/types/wallet-provider';
import { createPubkey } from '@/types/pubkey';
import { mutateWalletVault, readWalletVault } from '../services/wallet-vault';
import {
  findNip47Connection,
  listNip47Connections,
  removeNip47Connection,
  setActiveNip47Connection,
  summarizeNip47Connection,
  upsertNip47Connection,
} from '../services/nip47-connection-store';
import {
  allowedWalletRelays,
  nip47Client,
  Nip47ResponseTimeoutError,
} from '../services/nip47-client';
import {
  appendNip47PaymentHistory,
  listNip47PaymentHistory,
} from '../services/nip47-payment-history-store';
import { parseBolt11AmountMsat, previewInvoice } from '@/services/nip47-invoice';
import {
  bindPendingNip47AuthorizationPopup,
  claimPendingNip47Authorization,
  clearPendingNip47Authorizations,
  findPendingNip47AuthorizationByPopup,
  onExpiredPendingNip47Popups,
  savePendingNip47Authorization,
  takePendingNip47Authorization,
  type PendingNip47Authorization,
} from '../services/nip47-pending-authorization-store';
import { isVaultUnlocked, onVaultLocked, onVaultUnlocked } from '../vault';
import { armWalletRelay } from '../services/wallet-relay-arm';
import { describeError, LogLevel, logService } from '@/services/log-service';

// A wallet approval in progress when the vault locks, whether starting or finishing, is abandoned:
// pending client secrets go with the key rather than waiting out their TTL in session storage, and
// the counter lets an approval already under way see that a lock came (#142, T22).
let vaultLocks = 0;
const LOCKED_DURING_AUTHORIZATION =
  'The vault locked while the wallet connection was being set up. Unlock and try again.';
const CANCELLED_AUTHORIZATION = 'The wallet connection was cancelled.';
const EXPIRED_AUTHORIZATION = 'This wallet connection request has expired. Start again.';
const EVICTED_AUTHORIZATION =
  'Too many wallet connections were started at once, so this one was stopped. Try again.';
const notCancelled = (): boolean => false;
export const LOCKED_BEFORE_PAYMENT =
  'The vault locked before the payment was sent. Unlock and try again.';

/**
 * Payment history the locked vault could not take (porwr#368).
 *
 * A payment published just before the vault locked still completes at the wallet, but its entry
 * cannot be written until the vault opens again. Held here, in memory only, and written on the next
 * unlock; a worker restart before then loses it, and the wallet keeps its own record. Entries hold
 * only what history stores, an invoice preview, never the invoice.
 */
const heldPaymentHistory: Nip47PaymentHistoryEntry[] = [];

async function writePaymentHistory(entries: Nip47PaymentHistoryEntry[]): Promise<void> {
  await mutateWalletVault((latestVaultData) => ({
    vaultData: entries.reduce(appendNip47PaymentHistory, latestVaultData),
    data: true,
  }));
}

/**
 * Record a payment, never letting the record decide what the caller is told.
 *
 * A failed write is logged, without the invoice, and held for the next unlock when the vault is
 * locked. A completed payment reported as failed is one the site may try again, and pay twice.
 */
async function recordPaymentHistory(entry: Nip47PaymentHistoryEntry): Promise<void> {
  try {
    await writePaymentHistory([entry]);
  } catch (error: unknown) {
    const locked = !isVaultUnlocked();
    if (locked) heldPaymentHistory.push(entry);
    logService.log(LogLevel.WARN, '[NIP47] Could not record a payment in history', {
      status: entry.status,
      held: locked,
      error: describeError(error),
    });
  }
}

onVaultUnlocked(() => {
  if (heldPaymentHistory.length === 0) return;
  const entries = heldPaymentHistory.splice(0);
  void writePaymentHistory(entries).catch((error: unknown) => {
    heldPaymentHistory.unshift(...entries);
    logService.log(LogLevel.WARN, '[NIP47] Could not record held payments in history', {
      count: entries.length,
      error: describeError(error),
    });
  });
});

/** Test seam: drop any held history. Not used by production code. */
export function __resetHeldPaymentHistoryForTests(): void {
  heldPaymentHistory.length = 0;
}

/**
 * Background-owned authorizations being settled right now, by `pendingId` (workspace#85). Settling
 * takes the pending entry before asking the wallet, so a page that stops waiting meanwhile finds
 * nothing to cancel in the store; this lets it still close the popup and stop the save.
 */
const settling = new Map<
  string,
  { windowId: number; requestId: string; cancelled: boolean; committed: boolean }
>();

/**
 * Wallet Connections requests cancelled before the background had bound their popup, so the open
 * still in progress can drop it (workspace#85). Kept small: an entry is removed when its open
 * checks it, and the oldest go first.
 */
const cancelledRequests = new Set<string>();
const MAX_CANCELLED_REQUESTS = 20;

/**
 * Whether a stored claim was left by an earlier run of the background: one this run would be
 * settling is in `settling`. Firefox can unload the event page mid-settlement (workspace#85).
 */
function claimLeftByRestart(pendingId: string): boolean {
  return !settling.has(pendingId);
}

function rememberCancelledRequest(requestId: string): void {
  cancelledRequests.add(requestId);
  while (cancelledRequests.size > MAX_CANCELLED_REQUESTS) {
    cancelledRequests.delete(cancelledRequests.values().next().value!);
  }
}
onVaultLocked(() => {
  vaultLocks += 1;
  // No wallet relay connection outlives the key, as the DM pool does not (#373).
  nip47Client.close();
  void clearPendingNip47Authorizations().then((abandoned) => closeAbandonedPopups(abandoned));
});
// A popup that outlived its authorization's expiry is closed when the store drops the entry.
onExpiredPendingNip47Popups((expired) => {
  void closeAbandonedPopups(expired, EXPIRED_AUTHORIZATION);
});

/**
 * Closes the wallet popups the background opened for authorizations that were abandoned, by a lock
 * or by too many starting at once, and reports why (workspace#85).
 */
async function closeAbandonedPopups(
  abandoned: PendingNip47Authorization[],
  message: string = LOCKED_DURING_AUTHORIZATION,
): Promise<void> {
  for (const { popup } of abandoned) {
    if (popup) {
      postWalletConnectOutcome(popup.requestId, { status: 'error', message });
      await closePopupWindow(popup.windowId);
    }
  }
}

/**
 * The account a wallet action names, checked against the vault.
 *
 * Every wallet action must say which account it is for (#304). A missing or unknown account is an
 * error rather than a fallback to the active one: falling back is how one wallet came to serve
 * every account.
 */
export function requireWalletAccount(
  vaultData: VaultData,
  payload: Partial<Nip47AccountRequest> | undefined,
): string {
  const pubkey = createPubkey(
    typeof payload?.accountPubkey === 'string' ? payload.accountPubkey : '',
  );
  if (!pubkey) {
    throw new Error('accountPubkey must be a hex public key');
  }
  if (!(vaultData.accounts ?? []).some((account) => account.id === pubkey)) {
    throw new Error('Account not found');
  }
  return pubkey;
}

function requireConnection(
  vaultData: VaultData,
  accountPubkey: string,
  connectionId: string,
): Nip47Connection {
  const connection = findNip47Connection(vaultData, accountPubkey, connectionId);
  if (!connection) {
    throw new Error('NIP-47 connection not found');
  }
  return connection;
}

/**
 * A stored connection Porwr may contact. One saved before relays had to be `wss:` (#142) may name
 * only plaintext relays; it fails here, before any lookup or request, with a message that says how
 * to fix it. Removing such a connection still works, through `requireConnection`.
 */
function requireUsableConnection(
  vaultData: VaultData,
  accountPubkey: string,
  connectionId: string,
): Nip47Connection {
  const connection = requireConnection(vaultData, accountPubkey, connectionId);
  allowedWalletRelays(connection);
  return connection;
}

function buildPaymentHistoryEntry(params: {
  connection: Nip47Connection;
  invoice: string;
  status: Nip47PaymentHistoryEntry['status'];
  paymentHash?: string;
  feesPaidMsat?: number;
  error?: string;
}): Nip47PaymentHistoryEntry {
  const amountMsat = parseBolt11AmountMsat(params.invoice);
  return {
    id: crypto.randomUUID(),
    accountPubkey: params.connection.accountPubkey,
    connectionId: params.connection.id,
    connectionLabel: params.connection.label,
    invoicePreview: previewInvoice(params.invoice),
    status: params.status,
    createdAt: new Date().toISOString(),
    ...(amountMsat !== undefined ? { amountMsat } : {}),
    ...(params.paymentHash ? { paymentHash: params.paymentHash } : {}),
    ...(params.feesPaidMsat !== undefined ? { feesPaidMsat: params.feesPaidMsat } : {}),
    ...(params.error ? { error: params.error } : {}),
  };
}

export async function handleNip47ConnectionsList(
  payload: Nip47AccountRequest,
): Promise<HandlerResult<Nip47ConnectionSummary[]>> {
  const vaultData = await readWalletVault();
  const accountPubkey = requireWalletAccount(vaultData, payload);
  return {
    success: true,
    data: listNip47Connections(vaultData, accountPubkey).map(summarizeNip47Connection),
  };
}

export async function handleNip47ConnectionImport(
  payload: ImportNip47ConnectionRequest,
): Promise<HandlerResult<Nip47ConnectionSummary>> {
  const parsed = parseNwcUri(payload.uri);
  const clientPubkey = getPublicKey(hexToBytes(parsed.clientSecret));
  const id = buildNip47ConnectionId(parsed.walletServicePubkey, clientPubkey);

  const connection = await mutateWalletVault((vaultData) => {
    const accountPubkey = requireWalletAccount(vaultData, payload);
    const now = new Date().toISOString();
    const existing = findNip47Connection(vaultData, accountPubkey, id);
    const nextConnection: Nip47Connection = {
      id,
      accountPubkey,
      label: payload.label?.trim() || existing?.label || parsed.lud16 || 'Nostr Wallet Connect',
      walletServicePubkey: parsed.walletServicePubkey,
      clientSecret: parsed.clientSecret,
      clientPubkey,
      relays: parsed.relays,
      ...(parsed.lud16
        ? { lud16: parsed.lud16 }
        : existing?.lud16
          ? { lud16: existing.lud16 }
          : {}),
      capabilities: existing?.capabilities ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      isActive: existing?.isActive ?? true,
    };

    return {
      vaultData: upsertNip47Connection(vaultData, nextConnection),
      data: nextConnection,
    };
  });

  return { success: true, data: summarizeNip47Connection(connection) };
}

export async function handleNip47ConnectionRemove(
  payload: Nip47ConnectionRequest,
): Promise<HandlerResult<boolean>> {
  await mutateWalletVault((vaultData) => {
    const accountPubkey = requireWalletAccount(vaultData, payload);
    return {
      vaultData: removeNip47Connection(vaultData, accountPubkey, payload.connectionId),
      data: true,
    };
  });
  return { success: true, data: true };
}

export async function handleNip47ConnectionSetActive(
  payload: Nip47ConnectionRequest,
): Promise<HandlerResult<Nip47ConnectionSummary>> {
  const activeConnection = await mutateWalletVault((vaultData) => {
    const accountPubkey = requireWalletAccount(vaultData, payload);
    const updatedVaultData = setActiveNip47Connection(
      vaultData,
      accountPubkey,
      payload.connectionId,
    );
    return {
      vaultData: updatedVaultData,
      data: requireConnection(updatedVaultData, accountPubkey, payload.connectionId),
    };
  });

  return { success: true, data: summarizeNip47Connection(activeConnection) };
}

export async function handleNip47GetInfo(
  payload: Nip47ConnectionRequest,
): Promise<HandlerResult<Nip47InfoResponse>> {
  const vaultData = await readWalletVault();
  const accountPubkey = requireWalletAccount(vaultData, payload);
  const connection = requireUsableConnection(vaultData, accountPubkey, payload.connectionId);

  const info = await nip47Client.getInfo(connection);
  await recordWalletInfo(accountPubkey, payload.connectionId, info);
  return { success: true, data: info };
}

/** Stores what the wallet's info event advertises against its connection. */
async function recordWalletInfo(
  accountPubkey: string,
  connectionId: string,
  info: Nip47InfoResponse,
): Promise<void> {
  await mutateWalletVault((latestVaultData) => {
    // Removed while the wallet was answering: nothing to record against.
    const latestConnection = findNip47Connection(latestVaultData, accountPubkey, connectionId);
    if (!latestConnection) return { vaultData: latestVaultData, data: true };
    const updatedConnection: Nip47Connection = {
      ...latestConnection,
      capabilities: info.capabilities,
      encryption: info.encryption,
      lastInfoCheckedAt: info.checkedAt,
      updatedAt: new Date().toISOString(),
    };

    return {
      vaultData: upsertNip47Connection(latestVaultData, updatedConnection),
      data: true,
    };
  });
}

/**
 * How long a wallet's advertised encryption is trusted before the info event is read again, so a
 * wallet that starts offering NIP-44 is not held to NIP-04 indefinitely (#142).
 */
export const WALLET_INFO_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * After a failed refresh, how long a connection that has a recorded encryption waits before trying
 * again, so an unreachable info relay doesn't add its full lookup time to every request (#142).
 */
export const WALLET_INFO_RETRY_MS = 10 * 60 * 1000;
const failedRefreshAt = new Map<string, number>();

function isRecent(checkedAt: string | undefined, now: number = Date.now()): boolean {
  const at = checkedAt ? Date.parse(checkedAt) : NaN;
  return Number.isFinite(at) && now - at < WALLET_INFO_MAX_AGE_MS && at <= now;
}

export const WALLET_INFO_UNAVAILABLE =
  "Porwr couldn't read this wallet's info event, so it can't tell which encryption the wallet " +
  'accepts. Nothing was sent. Check that the wallet is online and try again.';

/**
 * The connection with the encryption schemes its wallet advertises, read from the wallet's info
 * event the first time they are needed (diogel-io/workspace#142, T22). A connection imported from
 * a URI has never fetched it.
 *
 * Fails closed: when the info event can't be read, nothing is sent. NIP-47 has the client read it
 * before using a connection, and guessing NIP-04 would send a NIP-44 wallet a request it can't
 * decrypt. The result is stored, and read again once it is a day old.
 */
async function withNegotiatedEncryption(
  accountPubkey: string,
  connection: Nip47Connection,
): Promise<Nip47Connection> {
  if (connection.encryption !== undefined && isRecent(connection.lastInfoCheckedAt)) {
    return connection;
  }
  const lastFailure = failedRefreshAt.get(connection.id);
  if (
    connection.encryption !== undefined &&
    lastFailure !== undefined &&
    Date.now() - lastFailure < WALLET_INFO_RETRY_MS
  ) {
    return connection;
  }
  let info: Nip47InfoResponse;
  try {
    info = await nip47Client.getInfo(connection);
  } catch (error: unknown) {
    // A scheme the wallet once advertised is still a real advertisement: keep using it until the
    // info event can be read again, rather than refusing a connection that worked.
    if (connection.encryption !== undefined) {
      failedRefreshAt.set(connection.id, Date.now());
      return connection;
    }
    // Class and code only: a relay library's message can echo the relay URL it was given.
    logService.log(LogLevel.WARN, '[NIP-47] Could not read the wallet info event', {
      error: describeError(error),
    });
    throw new Error(WALLET_INFO_UNAVAILABLE, { cause: error });
  }
  failedRefreshAt.delete(connection.id);
  await recordWalletInfo(accountPubkey, connection.id, info);
  return { ...connection, capabilities: info.capabilities, encryption: info.encryption };
}

/**
 * A wallet that did not answer, explained in terms of the wallet when Porwr can tell why (WC-17,
 * WC-18). It is still a `Nip47ResponseTimeoutError`, so a website is told only that the wallet did
 * not answer in time, and a payment is never reported to it as failed.
 */
export class WalletNotAnsweringError extends Nip47ResponseTimeoutError {
  constructor(message: string) {
    super();
    this.message = message;
  }
}

/**
 * Replaces a timeout from a Coinos wallet with a message that says why it may not have answered.
 * Any other error, and a timeout from any other wallet, is returned unchanged.
 */
export function explainWalletTimeout(connection: Nip47Connection, error: unknown): unknown {
  if (!(error instanceof Nip47ResponseTimeoutError) || error instanceof WalletNotAnsweringError) {
    return error;
  }
  if (isCoinosV3Connection(connection)) {
    return new WalletNotAnsweringError(COINOS_APP_NOT_ANSWERING);
  }
  if (isCoinosV2Retired() && isCoinosV2Connection(connection)) {
    return new WalletNotAnsweringError(COINOS_V2_CONNECTION_RETIRED);
  }
  return error;
}

export async function handleNip47GetBalance(
  payload: Nip47ConnectionRequest,
): Promise<HandlerResult<Nip47BalanceResponse>> {
  const vaultData = await readWalletVault();
  const accountPubkey = requireWalletAccount(vaultData, payload);
  const connection = requireUsableConnection(vaultData, accountPubkey, payload.connectionId);

  const negotiated = await withNegotiatedEncryption(accountPubkey, connection);
  try {
    const balance = await nip47Client.getBalance(negotiated);
    return { success: true, data: balance };
  } catch (error: unknown) {
    throw explainWalletTimeout(negotiated, error);
  }
}

export async function handleNip47PayInvoice(
  payload: Nip47PayInvoiceRequest,
): Promise<HandlerResult<Nip47PayInvoiceResponse>> {
  // Taken before the first await. Negotiating encryption can read the wallet's info event over the
  // network, and a lock meanwhile must stop the payment: the client secret is already in memory, and
  // a new relay pool would carry it to the wallet regardless (porwr#368).
  const locksBefore = vaultLocks;
  const vaultData = await readWalletVault();
  const accountPubkey = requireWalletAccount(vaultData, payload);
  const stored = requireUsableConnection(vaultData, accountPubkey, payload.connectionId);

  const invoice = payload.invoice.trim();
  if (!invoice) {
    throw new Error('Lightning invoice is required');
  }

  // Negotiated first, so the check below sees what the wallet advertises: a connection imported
  // from a URI has no capabilities until its info event is read (#142).
  const connection = await withNegotiatedEncryption(accountPubkey, stored);

  // Defense-in-depth: the UI only offers payment when the wallet has advertised
  // pay_invoice support, but enforce it here too in case this handler is ever
  // invoked directly.
  // Negotiation has read the info event by now, so an empty list means the wallet advertises no
  // methods, not that they are unknown (#142).
  if (!connection.capabilities.includes('pay_invoice')) {
    throw new Error('This wallet connection does not advertise pay_invoice support.');
  }

  let notSent = false;
  let payment: Nip47PayInvoiceResponse;
  try {
    payment = await nip47Client.payInvoice(connection, invoice, {
      beforePublish: () => {
        if (vaultLocks !== locksBefore) {
          notSent = true;
          throw new Error(LOCKED_BEFORE_PAYMENT);
        }
      },
    });
  } catch (caught: unknown) {
    const error = explainWalletTimeout(connection, caught);
    // A payment refused before it was sent is not a payment, and the vault is locked anyway.
    if (!notSent) {
      await recordPaymentHistory(
        buildPaymentHistoryEntry({
          connection,
          invoice,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    throw error;
  }

  await recordPaymentHistory(
    buildPaymentHistoryEntry({
      connection,
      invoice,
      status: 'succeeded',
      ...(payment.paymentHash ? { paymentHash: payment.paymentHash } : {}),
      ...(payment.feesPaidMsat !== undefined ? { feesPaidMsat: payment.feesPaidMsat } : {}),
    }),
  );
  return { success: true, data: payment };
}

export async function handleNip47PaymentHistoryList(
  payload: Nip47AccountRequest,
): Promise<HandlerResult<Nip47PaymentHistoryEntry[]>> {
  const vaultData = await readWalletVault();
  const accountPubkey = requireWalletAccount(vaultData, payload);
  return {
    success: true,
    data: listNip47PaymentHistory(vaultData, accountPubkey),
  };
}

/** The app name a wallet shows the user on its approval page. */
const AUTHORIZATION_APP_NAME = 'Porwr';

/**
 * Starts connecting a wallet without a pasted connection string (#110).
 *
 * Generates the client secret here and keeps it in the background; the page gets only the public
 * key and the wallet page to open.
 */
export async function handleNip47AuthorizationBegin(
  payload: BeginNip47AuthorizationRequest,
): Promise<HandlerResult<Nip47AuthorizationStart>> {
  // The account is fixed now, when the popup opens, not when the wallet answers: the user may
  // switch account while signing in to the wallet, and the connection is for the one they began with.
  const accountPubkey = requireWalletAccount(await readWalletVault(), payload);

  const providerId = createWalletProviderId(payload.provider);
  if (!providerId) {
    throw new Error('Unsupported wallet provider');
  }
  const provider = WALLET_PROVIDERS[providerId];
  // A wallet with no approval page Porwr can open is connected by pasting its connection string
  // (WC-16). Refused here too, so a page from before the switch cannot open one.
  if (provider.connectMode !== 'authorize') {
    throw new Error(`${provider.name} is connected by pasting a connection string`);
  }
  const origin = resolveWalletProviderOrigin(provider, payload.customOrigin);
  if (!origin) {
    throw new Error(
      `Enter the https:// address of your ${provider.name}, or its http:// address on your home network`,
    );
  }

  const locksBefore = vaultLocks;
  const clientSecret = bytesToHex(generateSecretKey());
  const clientPubkey = getPublicKey(hexToBytes(clientSecret));
  let evicted: PendingNip47Authorization[] = [];
  const pending = await savePendingNip47Authorization(
    {
      pendingId: crypto.randomUUID(),
      accountPubkey,
      providerId,
      origin,
      clientSecret,
      clientPubkey,
    },
    Date.now(),
    (dropped) => {
      evicted = dropped;
    },
  );
  // Pushed out to make room: close any popup the background opened for one, and say so, rather
  // than leave it open with nothing able to settle it (workspace#85).
  await closeAbandonedPopups(evicted, EVICTED_AUTHORIZATION);
  // The vault locked while this was being saved: the lock's clear-out may have run first, so this
  // entry is removed here, and no popup opens for an approval the lock abandoned.
  if (vaultLocks !== locksBefore) {
    await takePendingNip47Authorization(pending.pendingId);
    throw new Error(LOCKED_DURING_AUTHORIZATION);
  }

  return {
    success: true,
    data: {
      pendingId: pending.pendingId,
      clientPubkey,
      origin,
      authorizationUrl: buildAuthorizationUrl(provider, origin, clientPubkey, {
        name: AUTHORIZATION_APP_NAME,
      }),
    },
  };
}

async function requirePendingAuthorization(pendingId: string): Promise<PendingNip47Authorization> {
  const pending = await takePendingNip47Authorization(pendingId);
  if (!pending) {
    throw new Error('This wallet connection request has expired. Start again.');
  }
  return pending;
}

function buildAuthorizedConnection(
  pending: PendingNip47Authorization,
  service: Nip47AuthorizedWalletService,
): Nip47Connection {
  const now = new Date().toISOString();
  return {
    id: buildNip47ConnectionId(service.walletServicePubkey, pending.clientPubkey),
    accountPubkey: pending.accountPubkey,
    label: WALLET_PROVIDERS[pending.providerId].name,
    walletServicePubkey: service.walletServicePubkey,
    clientSecret: pending.clientSecret,
    clientPubkey: pending.clientPubkey,
    relays: service.relays,
    ...(service.lud16 ? { lud16: service.lud16 } : {}),
    capabilities: [],
    createdAt: now,
    updatedAt: now,
    isActive: true,
  };
}

async function saveAuthorizedConnection(
  connection: Nip47Connection,
  capabilities: Nip47Command[],
  checkedAt: string,
  locksBefore: number,
  cancelled: () => boolean = notCancelled,
  onCommit?: () => void,
): Promise<Nip47ConnectionSummary> {
  const saved = await mutateWalletVault((vaultData) => {
    // Checked inside the vault mutation, so the decision and the write go together: a lock after
    // this point makes the write itself fail (`updateVaultData`), and one before it is seen here.
    if (vaultLocks !== locksBefore) throw new Error(LOCKED_DURING_AUTHORIZATION);
    if (cancelled()) throw new Error(CANCELLED_AUTHORIZATION);
    // Past this point the write goes ahead; a cancel can no longer stop it (workspace#85).
    onCommit?.();
    // Removed while the user was in the wallet's popup: saving would recreate wallet data for an
    // account that no longer exists.
    requireWalletAccount(vaultData, connection);
    const nextConnection: Nip47Connection = {
      ...connection,
      capabilities,
      lastInfoCheckedAt: checkedAt,
    };
    return { vaultData: upsertNip47Connection(vaultData, nextConnection), data: nextConnection };
  });
  return summarizeNip47Connection(saved);
}

/**
 * Finishes a connection from the wallet service details the wallet posted back to the page.
 *
 * The connection is saved only once the wallet service answers on the relays it named; otherwise
 * nothing is stored and the pending secret is gone either way.
 */
export async function handleNip47AuthorizationComplete(
  payload: CompleteNip47AuthorizationRequest,
): Promise<HandlerResult<Nip47ConnectionSummary>> {
  const locksBefore = vaultLocks;
  await readWalletVault();
  const pending = await requirePendingAuthorization(payload.pendingId);
  return completePendingAuthorization(pending, payload, locksBefore);
}

async function completePendingAuthorization(
  pending: PendingNip47Authorization,
  payload: Partial<Nip47AuthorizedWalletService>,
  locksBefore: number,
  cancelled: () => boolean = notCancelled,
  onCommit?: () => void,
): Promise<HandlerResult<Nip47ConnectionSummary>> {
  const service = validateAuthorizedWalletService(payload);
  if (!service) {
    throw new Error('The wallet sent connection details Porwr could not use');
  }

  const connection = buildAuthorizedConnection(pending, service);
  const info = await nip47Client.getInfo(connection);
  // A lock while the wallet answered abandoned this approval, even if the vault is unlocked again.
  if (vaultLocks !== locksBefore) throw new Error(LOCKED_DURING_AUTHORIZATION);
  if (cancelled()) throw new Error(CANCELLED_AUTHORIZATION);
  return {
    success: true,
    data: await saveAuthorizedConnection(
      { ...connection, encryption: info.encryption },
      info.capabilities,
      info.checkedAt,
      locksBefore,
      cancelled,
      onCommit,
    ),
  };
}

const POPUP_WIDTH = 420;
const POPUP_HEIGHT = 680;

/**
 * Starts connecting a wallet with the background, not a Porwr page, owning the wallet's popup
 * (workspace#85).
 *
 * In Firefox, a popup a Porwr page opens loses `window.opener` as soon as it loads the wallet, and
 * the page's handle to it becomes a dead object, so neither the wallet's message nor the popup
 * closing would ever be seen. Here the background opens the popup with `windows.create`, which no
 * popup blocker applies to, and records its window and tab. The outcome arrives later, from the
 * wallet page's relay (`handleNip47AuthorizationRelay`) or the window closing
 * (`handleNip47AuthorizationPopupClosed`), and is posted back over `wallet-connect-channel`.
 */
export async function handleNip47AuthorizationOpen(
  payload: OpenNip47AuthorizationRequest,
): Promise<HandlerResult<Nip47AuthorizationOpened>> {
  if (typeof payload.requestId !== 'string' || payload.requestId.length === 0) {
    throw new Error('Missing wallet connection request');
  }
  if (cancelledRequests.delete(payload.requestId)) {
    throw new Error(CANCELLED_AUTHORIZATION);
  }
  const started = await handleNip47AuthorizationBegin(payload);
  if (!started.success) {
    return started;
  }
  const { pendingId, authorizationUrl } = started.data;

  let windowId: number | undefined;
  let tabId: number | undefined;
  try {
    const created = await chrome.windows.create({
      url: authorizationUrl,
      type: 'popup',
      width: POPUP_WIDTH,
      height: POPUP_HEIGHT,
    });
    windowId = created?.id;
    tabId =
      created?.tabs?.[0]?.id ??
      (windowId === undefined ? undefined : (await chrome.tabs.query({ windowId }))[0]?.id);
    if (windowId === undefined || tabId === undefined) {
      throw new Error('Porwr could not open the wallet window');
    }
    // A lock while the window opened removed the pending entry; nothing is left to approve.
    if (
      !(await bindPendingNip47AuthorizationPopup(pendingId, {
        windowId,
        tabId,
        requestId: payload.requestId,
      }))
    ) {
      throw new Error(LOCKED_DURING_AUTHORIZATION);
    }
    // Wallet Connections gave up while this was opening, so nobody is waiting for it.
    if (cancelledRequests.delete(payload.requestId)) {
      throw new Error(CANCELLED_AUTHORIZATION);
    }
  } catch (error: unknown) {
    await takePendingNip47Authorization(pendingId);
    if (windowId !== undefined) {
      await closePopupWindow(windowId);
    }
    throw error;
  }

  // Closed before it was bound: its `windows.onRemoved` found nothing to settle and will not fire
  // again, so settle it now rather than leave Wallet Connections waiting.
  if (!(await popupWindowIsOpen(windowId))) {
    await handleNip47AuthorizationPopupClosed(windowId);
  } else {
    // The page may have finished loading before the popup was bound, so its tab may never report
    // `complete` again.
    await armWalletRelay(tabId);
  }

  return { success: true, data: { pendingId } };
}

async function popupWindowIsOpen(windowId: number): Promise<boolean> {
  try {
    await chrome.windows.get(windowId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Abandons a background-owned authorization whose page stopped waiting for it, and closes its
 * popup (workspace#85). Called when Wallet Connections times out or goes away, so a wallet window
 * the user never closed does not stay open on its own.
 */
export async function handleNip47AuthorizationCancel(
  payload: CancelNip47AuthorizationRequest,
): Promise<HandlerResult<Nip47AuthorizationCancelled>> {
  const { requestId } = payload;
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw new Error('Missing wallet connection request');
  }
  // An expired entry still in the store counts: Wallet Connections waits a little past the expiry
  // before it gives up, and its popup must still be closed.
  const bound = await findPendingNip47AuthorizationByPopup({ requestId }, Date.now(), {
    includeExpired: true,
  });
  // Claimed, but not by this background: it was suspended or restarted while settling, so nothing
  // will finish it. Drop it and close its popup.
  // Checked again as it is removed, so a claim reclaimed meanwhile is left to the settling path.
  if (
    bound?.popup &&
    bound.claimed &&
    (await takePendingNip47Authorization(bound.pendingId, Date.now(), {
      when: (entry) => Boolean(entry.claimed) && claimLeftByRestart(entry.pendingId),
    }))
  ) {
    await closePopupWindow(bound.popup.windowId);
    return { success: true, data: 'closed' };
  }
  if (bound?.popup && !bound.claimed) {
    // Removed only while still unclaimed, in one step: one a settling path claimed meanwhile is
    // left to it and handled below.
    const taken = await takePendingNip47Authorization(bound.pendingId, Date.now(), {
      when: (entry) => !entry.claimed,
    });
    if (taken || bound.expiresAt <= Date.now()) {
      await closePopupWindow(bound.popup.windowId);
      return { success: true, data: 'closed' };
    }
  }
  // Already claimed and being settled: stop it before it saves, and close the popup. Once its
  // vault write has begun it can no longer be stopped, so it is left to finish and report.
  const inProgress = [...settling.values()].find((record) => record.requestId === requestId);
  if (inProgress) {
    await closePopupWindow(inProgress.windowId);
    if (inProgress.committed) {
      return { success: true, data: 'committed' };
    }
    inProgress.cancelled = true;
    return { success: true, data: 'closed' };
  }
  // Not bound yet: the open still in progress drops it when it gets there.
  rememberCancelledRequest(requestId);
  return { success: true, data: 'not-open' };
}

async function closePopupWindow(windowId: number): Promise<void> {
  try {
    await chrome.windows.remove(windowId);
  } catch {
    // Already closed by the user.
  }
}

/**
 * Finishes a background-owned authorization from the `nwc:success` details Porwr's content script
 * relayed from the wallet's page (workspace#85).
 *
 * The browser fills in `sender`, and it is what this decides on: the message counts only from the
 * top frame of the very tab the background opened for a pending authorization, while that tab shows
 * the wallet's exact origin. The details are then checked and the wallet asked for `get_info`, as
 * for a message a Porwr page received (`handleNip47AuthorizationComplete`).
 *
 * @returns Whether the message was for a pending authorization. Anything else is ignored.
 */
export async function handleNip47AuthorizationRelay(
  sender: { tabId: number; frameId: number; url: string },
  message: unknown,
): Promise<boolean> {
  if (sender.frameId !== 0) {
    return false;
  }
  const pending = await findPendingNip47AuthorizationByPopup({ tabId: sender.tabId });
  if (!pending?.popup) {
    return false;
  }
  let senderOrigin: string;
  try {
    senderOrigin = new URL(sender.url).origin;
  } catch {
    return false;
  }
  const service = parseAuthorizationMessage(senderOrigin, message, pending.origin);
  if (!service) {
    return false;
  }

  const { requestId, windowId } = pending.popup;
  const locksBefore = vaultLocks;
  // Claimed before anything is awaited on the wallet, so the popup closing meanwhile finds it taken
  // and only this outcome is posted. The claim stays stored until the result is final.
  const claimed = await claimPendingNip47Authorization(
    pending.pendingId,
    Date.now(),
    claimLeftByRestart,
  );
  if (!claimed) {
    return false;
  }
  const record = { windowId, requestId, cancelled: false, committed: false };
  settling.set(claimed.pendingId, record);
  let outcome: WalletConnectOutcome;
  try {
    await readWalletVault();
    const result = await completePendingAuthorization(
      claimed,
      service,
      locksBefore,
      () => record.cancelled,
      () => {
        record.committed = true;
      },
    );
    outcome = result.success
      ? { status: 'connected', connection: result.data }
      : { status: 'error', message: result.error };
  } catch (error: unknown) {
    outcome = { status: 'error', message: error instanceof Error ? error.message : String(error) };
  } finally {
    // The stored claim goes first: while it exists, its in-memory record must too, or a cancel
    // checking it meanwhile would take it for one a restart left behind.
    await takePendingNip47Authorization(claimed.pendingId);
    settling.delete(claimed.pendingId);
  }
  // Nobody is waiting for a cancelled one.
  if (!record.cancelled) {
    postWalletConnectOutcome(requestId, outcome);
  }
  await closePopupWindow(windowId);
  return true;
}

/**
 * Settles a background-owned authorization whose popup closed before the wallet's page relayed a
 * result (workspace#85).
 *
 * Checks with the wallet directly where it can (Coinos), as Porwr's pages do when their popup
 * closes. A popup closed after its result arrived finds nothing pending and is ignored.
 */
export async function handleNip47AuthorizationPopupClosed(windowId: number): Promise<void> {
  const pending = await findPendingNip47AuthorizationByPopup({ windowId });
  if (!pending?.popup) {
    return;
  }
  const { requestId } = pending.popup;
  const locksBefore = vaultLocks;
  // A relayed result claimed it first: that path posts the outcome.
  const claimed = await claimPendingNip47Authorization(
    pending.pendingId,
    Date.now(),
    claimLeftByRestart,
  );
  if (!claimed) {
    return;
  }
  const record = { windowId, requestId, cancelled: false, committed: false };
  settling.set(claimed.pendingId, record);
  let outcome: WalletConnectOutcome;
  try {
    await readWalletVault();
    const result = await probePendingAuthorization(
      claimed,
      locksBefore,
      () => record.cancelled,
      () => {
        record.committed = true;
      },
    );
    outcome =
      result.success && result.data
        ? { status: 'connected', connection: result.data }
        : { status: 'no-response' };
  } catch (error: unknown) {
    outcome = { status: 'error', message: error instanceof Error ? error.message : String(error) };
  } finally {
    // The stored claim goes first: while it exists, its in-memory record must too, or a cancel
    // checking it meanwhile would take it for one a restart left behind.
    await takePendingNip47Authorization(claimed.pendingId);
    settling.delete(claimed.pendingId);
  }
  if (!record.cancelled) {
    postWalletConnectOutcome(requestId, outcome);
  }
}

function parseMethods(value: unknown): Nip47Command[] {
  return Array.isArray(value)
    ? value.filter((item): item is Nip47Command => typeof item === 'string' && item.length > 0)
    : [];
}

/**
 * Checks whether the user approved Porwr when the wallet's popup closed without a message.
 *
 * Only possible for a provider whose wallet service pubkey and relay are fixed (Coinos): Porwr asks
 * that service for `get_info` with the pending key. Any answer other than `UNAUTHORIZED` means the
 * wallet recognised the key, so the connection is saved. No answer, or `UNAUTHORIZED`, saves nothing.
 *
 * @returns The saved connection, or `null` when the wallet did not approve it.
 */
export async function handleNip47AuthorizationProbe(
  payload: ProbeNip47AuthorizationRequest,
): Promise<HandlerResult<Nip47ConnectionSummary | null>> {
  const locksBefore = vaultLocks;
  await readWalletVault();
  const pending = await requirePendingAuthorization(payload.pendingId);
  return probePendingAuthorization(pending, locksBefore);
}

async function probePendingAuthorization(
  pending: PendingNip47Authorization,
  locksBefore: number,
  cancelled: () => boolean = notCancelled,
  onCommit?: () => void,
): Promise<HandlerResult<Nip47ConnectionSummary | null>> {
  const known = WALLET_PROVIDERS[pending.providerId].knownWalletService;
  if (!known) {
    return { success: true, data: null };
  }

  const connection = buildAuthorizedConnection(pending, {
    walletServicePubkey: known.walletServicePubkey,
    relays: [known.relay],
  });

  let methods: Nip47Command[];
  // The probe uses the wallet's advertised encryption when its info event can be read (#142). When
  // it can't, the probe goes as NIP-04, which is what NIP-47 says no info event means, rather than
  // dropping an approval the user has just given in the wallet. The saved connection then records
  // no encryption, so its first request reads the info event again.
  let encryption: string[] | undefined;
  try {
    encryption = (await nip47Client.getInfo(connection)).encryption;
  } catch {
    encryption = undefined;
  }
  try {
    const response = await nip47Client.sendRequest(
      encryption === undefined ? connection : { ...connection, encryption },
      { method: 'get_info', params: {} },
    );
    if (response.error?.code === 'UNAUTHORIZED') {
      return { success: true, data: null };
    }
    methods = parseMethods(response.result?.methods);
  } catch {
    return { success: true, data: null };
  }
  // Locked while the wallet answered: the approval was abandoned, so nothing is saved.
  if (vaultLocks !== locksBefore || cancelled()) return { success: true, data: null };

  try {
    return {
      success: true,
      data: await saveAuthorizedConnection(
        encryption === undefined ? connection : { ...connection, encryption },
        methods,
        new Date().toISOString(),
        locksBefore,
        cancelled,
        onCommit,
      ),
    };
  } catch (error: unknown) {
    // A lock while saving abandons the approval, which for a probe means nothing was saved.
    if (
      error instanceof Error &&
      (error.message === LOCKED_DURING_AUTHORIZATION ||
        error.message === CANCELLED_AUTHORIZATION ||
        error.message === 'Vault is locked')
    ) {
      return { success: true, data: null };
    }
    throw error;
  }
}
