import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BridgeAction } from '@/types/bridge';

/**
 * Executes every case in the dispatcher's switch, one per declared action.
 *
 * There are two other tests around this switch and this covers what neither can.
 * `bridge-action-routing.test.ts` reads the source and proves each declared action *has* a case,
 * which cannot show that the case calls the right thing: `case 'nip47.getBalance'` invoking
 * `handleNip47GetInfo` reads as correctly routed to a source scan, and there are 46 near-identical
 * cases for that to hide in. `dispatcher.test.ts` executes a dozen cases in depth. This one is the
 * breadth pass — every action reaches its own handler, with its payload, and touches nothing else
 * (#173).
 */

vi.mock('@/../src-bex/handlers/vault-handler', () => ({
  handleVaultUnlock: vi.fn(),
  handleVaultLock: vi.fn(),
  handleVaultIsUnlocked: vi.fn(),
  handleVaultCreate: vi.fn(),
  handleVaultGetData: vi.fn(),
  handleVaultUpdateData: vi.fn(),
  handleVaultExport: vi.fn(),
  handleVaultImport: vi.fn(),
}));
vi.mock('@/../src-bex/services/auto-lock', () => ({
  resetAutoLockTimer: vi.fn(),
  startAutoLockTimer: vi.fn(),
  stopAutoLockTimer: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/nip07', () => ({
  handleGetPublicKey: vi.fn(),
  handleGetRelays: vi.fn(),
  handleSignEvent: vi.fn(),
}));
vi.mock('@/../src-bex/services/request-queue', () => ({
  getCurrentRequest: vi.fn(),
  getPendingCount: vi.fn(),
  getRequestContent: vi.fn(),
  dismissNotice: vi.fn(),
  listPendingRequests: vi.fn(),
  markPresented: vi.fn(),
  requeuePresented: vi.fn(),
  submitDecision: vi.fn(),
}));
vi.mock('@/../src-bex/services/page-origin-registry', () => ({ getPageOrigin: vi.fn() }));
vi.mock('@/../src-bex/services/connected-sites', () => ({
  countSitesHoldingGrantsFor: vi.fn(),
  disconnectSiteFor: vi.fn(),
  listConnectedSitesFor: vi.fn(),
}));
vi.mock('@/../src-bex/services/site-account', () => ({
  getSiteAccount: vi.fn(),
  switchSiteToActiveAccount: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/blossom-handler', () => ({
  handleBlossomUpload: vi.fn(),
  handleBlossomList: vi.fn(),
}));
// Naming waiting requests is the approval flow's; here it is enough to see it run first.
vi.mock('@/../src-bex/services/approval-flow', () => ({ nameWaitingRequests: vi.fn() }));
vi.mock('@/../src-bex/handlers/nip04', () => ({
  handleNip04Encrypt: vi.fn(),
  handleNip04Decrypt: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/nip44', () => ({
  handleNip44Encrypt: vi.fn(),
  handleNip44Decrypt: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/blossom-browser-handler', () => ({
  handleBlossomBrowserList: vi.fn(),
  handleBlossomBrowserGetStatus: vi.fn(),
  handleBlossomBrowserRefresh: vi.fn(),
  handleBlossomBrowserProbe: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/relay-browser-handler', () => ({
  handleRelayBrowserList: vi.fn(),
  handleRelayBrowserGetStatus: vi.fn(),
  handleRelayBrowserRefresh: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/nip47', () => ({
  handleNip47ConnectionImport: vi.fn(),
  handleNip47ConnectionRemove: vi.fn(),
  handleNip47ConnectionSetActive: vi.fn(),
  handleNip47ConnectionsList: vi.fn(),
  handleNip47GetBalance: vi.fn(),
  handleNip47GetInfo: vi.fn(),
  handleNip47PayInvoice: vi.fn(),
  handleNip47PaymentHistoryList: vi.fn(),
  handleNip47AuthorizationBegin: vi.fn(),
  handleNip47AuthorizationComplete: vi.fn(),
  handleNip47AuthorizationCancel: vi.fn(),
  handleNip47AuthorizationOpen: vi.fn(),
  handleNip47AuthorizationProbe: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/messaging', () => ({
  handleDmRelaysGet: vi.fn(),
  handleDmRelaysPublish: vi.fn(),
  handleDmRelaysCheck: vi.fn(),
  handleMessagesSend: vi.fn(),
  handleMessagesFetch: vi.fn(),
  handleMessagesReadState: vi.fn(),
  handleMessagesMarkRead: vi.fn(),
  handleSavedPeersGet: vi.fn(),
  handleSavedPeersAdd: vi.fn(),
  handleSavedPeersRemove: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/account-signing', () => ({ handleAccountSignEvent: vi.fn() }));
vi.mock('@/../src-bex/handlers/contacts', () => ({ handleContactsRefresh: vi.fn() }));
vi.mock('@/../src-bex/handlers/accounts', () => ({
  handleVaultGetView: vi.fn(),
  handleAccountsAdd: vi.fn(),
  handleAccountsRename: vi.fn(),
  handleAccountsRemove: vi.fn(),
  handleAccountsRevealSecret: vi.fn(),
  handleAccountsExportEncrypted: vi.fn(),
  handleAccountsImportEncrypted: vi.fn(),
  handleAccountsAddRemote: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/nip46', () => ({
  handleNip46AuthChallenges: vi.fn(),
  handleNip46OpenAuthChallenge: vi.fn(),
}));
vi.mock('@/../src-bex/handlers/webln', () => ({
  handleWebLnEnable: vi.fn(),
  handleWebLnGetInfo: vi.fn(),
  handleWebLnSendPayment: vi.fn(),
}));

import { dispatchMessage } from '@/../src-bex/dispatcher';
import * as vault from '@/../src-bex/handlers/vault-handler';
import * as autoLock from '@/../src-bex/services/auto-lock';
import * as nip07 from '@/../src-bex/handlers/nip07';
import * as queue from '@/../src-bex/services/request-queue';
import * as pages from '@/../src-bex/services/page-origin-registry';
import * as sites from '@/../src-bex/services/connected-sites';
import * as siteAccount from '@/../src-bex/services/site-account';
import * as blossom from '@/../src-bex/handlers/blossom-handler';
import * as blossomBrowser from '@/../src-bex/handlers/blossom-browser-handler';
import * as nip04 from '@/../src-bex/handlers/nip04';
import * as nip44 from '@/../src-bex/handlers/nip44';
import * as relays from '@/../src-bex/handlers/relay-browser-handler';
import * as nip47 from '@/../src-bex/handlers/nip47';
import * as contacts from '@/../src-bex/handlers/contacts';
import * as webln from '@/../src-bex/handlers/webln';
import * as messaging from '@/../src-bex/handlers/messaging';
import * as accountSigning from '@/../src-bex/handlers/account-signing';
import * as accounts from '@/../src-bex/handlers/accounts';
import * as nip46 from '@/../src-bex/handlers/nip46';
import * as approvalFlow from '@/../src-bex/services/approval-flow';

const ORIGIN = 'https://example.com';
/** A real-shaped account: `sites.list` and `sites.revoke` refuse anything else (#309). */
const SITE_ACCOUNT = 'a'.repeat(64);

type Mock = ReturnType<typeof vi.fn>;

/** Every mocked handler, so a case reaching the wrong one can be detected. */
const allMocks = (): Array<[string, Mock]> =>
  Object.entries({
    ...vault,
    ...nip07,
    ...queue,
    ...pages,
    ...sites,
    ...siteAccount,
    ...blossom,
    ...blossomBrowser,
    ...nip04,
    ...nip44,
    ...relays,
    ...nip47,
    ...webln,
  }).filter(([, value]) => typeof value === 'function') as Array<[string, Mock]>;

const ok = (data: unknown): unknown => ({ success: true, data });

/**
 * Cases the dispatcher answers itself, calling no handler.
 *
 * They are exercised in `dispatcher.test.ts`; they are listed here so the completeness check below
 * can tell "covered elsewhere" from "not covered at all".
 */
const NO_HANDLER = new Set(['ping', 'activity.mark', 'vault.lock']);

interface Case {
  action: BridgeAction;
  payload?: unknown;
  handler: Mock;
  name: string;
  resolves?: unknown;
  expectArgs?: unknown[];
  expected: unknown;
}

const cases: Case[] = [
  {
    action: 'vault.isUnlocked',
    payload: {},
    handler: vi.mocked(vault.handleVaultIsUnlocked),
    name: 'handleVaultIsUnlocked',
    resolves: ok(true),
    expected: true,
  },
  {
    action: 'vault.unlock',
    payload: { password: 'pw' },
    handler: vi.mocked(vault.handleVaultUnlock),
    // The decrypted vault is not passed on: a page only learns that unlocking worked (#240).
    name: 'handleVaultUnlock',
    resolves: ok({ vaultData: { accounts: [{ account: { privkey: 'secret' } }] } }),
    expected: { success: true },
    expectArgs: [{ password: 'pw' }, ORIGIN],
  },
  {
    action: 'vault.create',
    payload: { password: 'pw', vaultData: { accounts: [], mnemonic: 'Generating...' } },
    // Only the password reaches the handler, even from an older page that still sends a vault (#244).
    handler: vi.mocked(vault.handleVaultCreate),
    name: 'handleVaultCreate',
    resolves: ok({ encryptedVault: 'blob' }),
    expected: { success: true, encryptedVault: 'blob' },
    expectArgs: [{ password: 'pw' }, ORIGIN],
  },
  {
    action: 'nostr.requests.list',
    handler: vi.mocked(queue.listPendingRequests),
    name: 'listPendingRequests',
    resolves: [{ id: 'r1' }],
    expected: [{ id: 'r1' }],
  },
  {
    action: 'nostr.requests.current',
    handler: vi.mocked(queue.getCurrentRequest),
    name: 'getCurrentRequest',
    resolves: { id: 'r1' },
    expected: { id: 'r1' },
  },
  {
    action: 'nostr.requests.count',
    handler: vi.mocked(queue.getPendingCount),
    name: 'getPendingCount',
    resolves: 3,
    expected: 3,
  },
  {
    action: 'nostr.requests.content',
    payload: { requestId: 'r1' },
    handler: vi.mocked(queue.getRequestContent),
    name: 'getRequestContent',
    resolves: 'content',
    expected: 'content',
    expectArgs: ['r1'],
  },
  {
    action: 'nostr.requests.present',
    payload: { requestId: 'r1' },
    handler: vi.mocked(queue.markPresented),
    name: 'markPresented',
    resolves: true,
    expected: true,
    expectArgs: ['r1'],
  },
  {
    action: 'nostr.requests.respond',
    payload: { requestId: 'r1', approved: true, duration: '8h' },
    handler: vi.mocked(queue.submitDecision),
    name: 'submitDecision',
    resolves: true,
    expected: true,
    expectArgs: ['r1', { approved: true, duration: '8h' }],
  },
  {
    action: 'nostr.requests.requeuePresented',
    handler: vi.mocked(queue.requeuePresented),
    name: 'requeuePresented',
    resolves: undefined,
    expected: null,
  },
  {
    action: 'nostr.requests.dismiss',
    payload: { requestId: 'r1' },
    handler: vi.mocked(queue.dismissNotice),
    name: 'dismissNotice',
    resolves: true,
    expected: true,
    expectArgs: ['r1'],
  },
  {
    action: 'pages.originForTab',
    payload: { tabId: 7 },
    handler: vi.mocked(pages.getPageOrigin),
    name: 'getPageOrigin',
    resolves: ORIGIN,
    expected: ORIGIN,
    expectArgs: [7],
  },
  {
    action: 'sites.list',
    payload: { accountPubkey: SITE_ACCOUNT },
    handler: vi.mocked(sites.listConnectedSitesFor),
    name: 'listConnectedSitesFor',
    resolves: [{ origin: ORIGIN }],
    expected: [{ origin: ORIGIN }],
    expectArgs: [SITE_ACCOUNT],
  },
  {
    action: 'sites.revoke',
    payload: { origin: ORIGIN, accountPubkey: SITE_ACCOUNT },
    handler: vi.mocked(sites.disconnectSiteFor),
    name: 'disconnectSiteFor',
    resolves: true,
    expected: true,
    expectArgs: [ORIGIN, SITE_ACCOUNT],
  },
  {
    action: 'sites.binding',
    payload: { origin: ORIGIN },
    handler: vi.mocked(siteAccount.getSiteAccount),
    name: 'getSiteAccount',
    resolves: { origin: ORIGIN },
    expected: { origin: ORIGIN },
    expectArgs: [ORIGIN],
  },
  {
    action: 'sites.useActiveAccount',
    payload: { origin: ORIGIN },
    handler: vi.mocked(siteAccount.switchSiteToActiveAccount),
    name: 'switchSiteToActiveAccount',
    resolves: { success: true },
    expected: { success: true },
    expectArgs: [ORIGIN],
  },
  {
    action: 'sites.countForAccount',
    payload: { accountPubkey: 'a' },
    handler: vi.mocked(sites.countSitesHoldingGrantsFor),
    name: 'countSitesHoldingGrantsFor',
    resolves: 2,
    expected: 2,
    expectArgs: ['a'],
  },
  {
    action: 'vault.getView',
    handler: vi.mocked(accounts.handleVaultGetView),
    name: 'handleVaultGetView',
    resolves: ok({ accounts: [{ id: 'a', alias: 'main', createdAt: 't' }] }),
    expected: { accounts: [{ id: 'a', alias: 'main', createdAt: 't' }] },
  },
  {
    action: 'accounts.add',
    payload: { alias: 'new' },
    handler: vi.mocked(accounts.handleAccountsAdd),
    name: 'handleAccountsAdd',
    resolves: ok({ id: 'a', alias: 'new', createdAt: 't' }),
    expected: { id: 'a', alias: 'new', createdAt: 't' },
    expectArgs: [expect.objectContaining({ alias: 'new' })],
  },
  {
    action: 'accounts.rename',
    payload: { currentAlias: 'a', newAlias: 'b' },
    handler: vi.mocked(accounts.handleAccountsRename),
    name: 'handleAccountsRename',
    resolves: ok({ id: 'a', alias: 'b', createdAt: 't' }),
    expected: { id: 'a', alias: 'b', createdAt: 't' },
    expectArgs: [expect.objectContaining({ currentAlias: 'a', newAlias: 'b' })],
  },
  {
    action: 'accounts.remove',
    payload: { accountPubkey: 'a' },
    handler: vi.mocked(accounts.handleAccountsRemove),
    name: 'handleAccountsRemove',
    resolves: ok(true),
    expected: true,
    expectArgs: [expect.objectContaining({ accountPubkey: 'a' })],
  },
  {
    action: 'accounts.revealSecret',
    payload: { accountPubkey: 'a', password: 'pw' },
    handler: vi.mocked(accounts.handleAccountsRevealSecret),
    name: 'handleAccountsRevealSecret',
    resolves: ok({ nsec: 'nsec1x' }),
    expected: { nsec: 'nsec1x' },
    expectArgs: [expect.objectContaining({ accountPubkey: 'a', password: 'pw' })],
  },
  {
    action: 'accounts.exportEncrypted',
    payload: { accountPubkey: 'a', password: 'pw', vaultPassword: 'vpw' },
    handler: vi.mocked(accounts.handleAccountsExportEncrypted),
    name: 'handleAccountsExportEncrypted',
    resolves: ok({ ncryptsec: 'ncryptsec1x', npub: 'npub1x' }),
    expected: { ncryptsec: 'ncryptsec1x', npub: 'npub1x' },
    expectArgs: [expect.objectContaining({ accountPubkey: 'a', password: 'pw' })],
  },
  {
    action: 'accounts.importEncrypted',
    payload: { ncryptsec: 'ncryptsec1x', password: 'pw', alias: 'restored' },
    handler: vi.mocked(accounts.handleAccountsImportEncrypted),
    name: 'handleAccountsImportEncrypted',
    resolves: ok({ id: 'a', alias: 'restored', createdAt: '' }),
    expected: { id: 'a', alias: 'restored', createdAt: '' },
    expectArgs: [expect.objectContaining({ ncryptsec: 'ncryptsec1x', alias: 'restored' })],
  },
  {
    action: 'accounts.addRemote',
    payload: { alias: 'phone', bunkerUri: 'bunker://x' },
    handler: vi.mocked(accounts.handleAccountsAddRemote),
    name: 'handleAccountsAddRemote',
    resolves: ok({ id: 'a', alias: 'phone', createdAt: '', kind: 'remote' }),
    expected: { id: 'a', alias: 'phone', createdAt: '', kind: 'remote' },
    expectArgs: [expect.objectContaining({ alias: 'phone', bunkerUri: 'bunker://x' })],
  },
  {
    action: 'nip46.authChallenges',
    payload: {},
    handler: vi.mocked(nip46.handleNip46AuthChallenges),
    name: 'handleNip46AuthChallenges',
    resolves: ok([]),
    expected: [],
  },
  {
    action: 'nip46.openAuthChallenge',
    payload: { challengeId: 'nip46-auth-1' },
    handler: vi.mocked(nip46.handleNip46OpenAuthChallenge),
    name: 'handleNip46OpenAuthChallenge',
    resolves: ok(true),
    expected: true,
    expectArgs: [expect.objectContaining({ challengeId: 'nip46-auth-1' })],
  },
  {
    action: 'vault.export',
    payload: {},
    handler: vi.mocked(vault.handleVaultExport),
    name: 'handleVaultExport',
    resolves: ok({ encryptedData: 'enc' }),
    expected: { success: true, encryptedData: 'enc' },
  },
  {
    action: 'vault.import',
    payload: { encryptedData: 'enc', password: 'pw' },
    handler: vi.mocked(vault.handleVaultImport),
    name: 'handleVaultImport',
    resolves: { success: true },
    expected: { success: true },
    expectArgs: [{ encryptedData: 'enc', password: 'pw', replaceExisting: false }, ORIGIN],
  },
  {
    action: 'blossom.upload',
    payload: { base64Data: 'd', fileType: 'image/png', blossomServer: 's' },
    handler: vi.mocked(blossom.handleBlossomUpload),
    name: 'handleBlossomUpload',
    resolves: ok('https://cdn.example/x'),
    expected: { success: true, url: 'https://cdn.example/x' },
  },
  {
    action: 'blossom.list',
    payload: { blossomServer: 's', accountPubkey: 'p', cursor: 'c' },
    handler: vi.mocked(blossom.handleBlossomList),
    name: 'handleBlossomList',
    resolves: ok({ blobs: [], nextCursor: 'n' }),
    expected: { success: true, blobs: [], nextCursor: 'n' },
    expectArgs: [{ blossomServer: 's', accountPubkey: 'p', cursor: 'c' }, ORIGIN],
  },
  {
    action: 'blossom.browser.list',
    handler: vi.mocked(blossomBrowser.handleBlossomBrowserList),
    name: 'handleBlossomBrowserList',
    resolves: ok([{ url: 'https://b' }]),
    expected: [{ url: 'https://b' }],
  },
  {
    action: 'blossom.browser.getStatus',
    handler: vi.mocked(blossomBrowser.handleBlossomBrowserGetStatus),
    name: 'handleBlossomBrowserGetStatus',
    resolves: ok({ id: 'global', isDiscoveryInProgress: false }),
    expected: { id: 'global', isDiscoveryInProgress: false },
  },
  {
    action: 'blossom.browser.refresh',
    payload: { force: true },
    handler: vi.mocked(blossomBrowser.handleBlossomBrowserRefresh),
    name: 'handleBlossomBrowserRefresh',
    resolves: ok(true),
    expected: true,
    expectArgs: [{ force: true }],
  },
  {
    action: 'blossom.browser.probe',
    payload: { blossomServer: 'https://b', accountPubkey: 'p' },
    handler: vi.mocked(blossomBrowser.handleBlossomBrowserProbe),
    name: 'handleBlossomBrowserProbe',
    resolves: ok({ capabilities: { 'BUD-06': 'supported' }, checkedAt: 3 }),
    expected: { success: true, capabilities: { 'BUD-06': 'supported' }, checkedAt: 3 },
    // Only the server travels: a probe names no account.
    expectArgs: [{ blossomServer: 'https://b' }],
  },
  {
    action: 'relay.browser.list',
    handler: vi.mocked(relays.handleRelayBrowserList),
    name: 'handleRelayBrowserList',
    resolves: ok([{ url: 'wss://r' }]),
    expected: [{ url: 'wss://r' }],
  },
  {
    action: 'relay.browser.getStatus',
    handler: vi.mocked(relays.handleRelayBrowserGetStatus),
    name: 'handleRelayBrowserGetStatus',
    resolves: ok({ online: 1 }),
    expected: { online: 1 },
  },
  {
    action: 'relay.browser.refresh',
    payload: { url: 'wss://r' },
    handler: vi.mocked(relays.handleRelayBrowserRefresh),
    name: 'handleRelayBrowserRefresh',
    resolves: { success: true },
    expected: true,
  },
  {
    action: 'nip47.connections.list',
    handler: vi.mocked(nip47.handleNip47ConnectionsList),
    name: 'handleNip47ConnectionsList',
    resolves: ok([{ id: 'w' }]),
    expected: [{ id: 'w' }],
  },
  {
    action: 'nip47.connections.import',
    payload: { uri: 'nostr+walletconnect://x' },
    handler: vi.mocked(nip47.handleNip47ConnectionImport),
    name: 'handleNip47ConnectionImport',
    resolves: ok({ id: 'w' }),
    expected: { id: 'w' },
  },
  {
    action: 'nip47.connections.remove',
    payload: { id: 'w' },
    handler: vi.mocked(nip47.handleNip47ConnectionRemove),
    name: 'handleNip47ConnectionRemove',
    resolves: { success: true },
    expected: true,
  },
  {
    action: 'nip47.connections.setActive',
    payload: { id: 'w' },
    handler: vi.mocked(nip47.handleNip47ConnectionSetActive),
    name: 'handleNip47ConnectionSetActive',
    resolves: ok({ id: 'w' }),
    expected: { id: 'w' },
  },
  {
    action: 'nip47.getInfo',
    payload: { id: 'w' },
    handler: vi.mocked(nip47.handleNip47GetInfo),
    name: 'handleNip47GetInfo',
    resolves: ok({ alias: 'node' }),
    expected: { alias: 'node' },
  },
  {
    action: 'nip47.getBalance',
    payload: { id: 'w' },
    handler: vi.mocked(nip47.handleNip47GetBalance),
    name: 'handleNip47GetBalance',
    resolves: ok({ balance: 1 }),
    expected: { balance: 1 },
  },
  {
    action: 'nip47.payInvoice',
    payload: { invoice: 'lnbc' },
    handler: vi.mocked(nip47.handleNip47PayInvoice),
    name: 'handleNip47PayInvoice',
    resolves: ok({ preimage: 'p' }),
    expected: { preimage: 'p' },
  },
  {
    action: 'nip47.payments.list',
    handler: vi.mocked(nip47.handleNip47PaymentHistoryList),
    name: 'handleNip47PaymentHistoryList',
    resolves: ok([]),
    expected: [],
  },
  {
    action: 'nip47.authorization.begin',
    payload: { provider: 'coinos' },
    handler: vi.mocked(nip47.handleNip47AuthorizationBegin),
    name: 'handleNip47AuthorizationBegin',
    resolves: ok({ pendingId: 'p' }),
    expected: { pendingId: 'p' },
  },
  {
    action: 'nip47.authorization.cancel',
    payload: { requestId: 'r' },
    handler: vi.mocked(nip47.handleNip47AuthorizationCancel),
    name: 'handleNip47AuthorizationCancel',
    resolves: ok(true),
    expected: true,
  },
  {
    action: 'nip47.authorization.complete',
    payload: { pendingId: 'p' },
    handler: vi.mocked(nip47.handleNip47AuthorizationComplete),
    name: 'handleNip47AuthorizationComplete',
    resolves: ok({ id: 'w' }),
    expected: { id: 'w' },
  },
  {
    action: 'nip47.authorization.probe',
    payload: { pendingId: 'p' },
    handler: vi.mocked(nip47.handleNip47AuthorizationProbe),
    name: 'handleNip47AuthorizationProbe',
    resolves: ok(null),
    expected: null,
  },
  {
    action: 'nip47.authorization.open',
    payload: { provider: 'coinos', requestId: 'r' },
    handler: vi.mocked(nip47.handleNip47AuthorizationOpen),
    name: 'handleNip47AuthorizationOpen',
    resolves: ok({ pendingId: 'p' }),
    expected: { pendingId: 'p' },
  },
  {
    action: 'messaging.dmRelays.get',
    handler: vi.mocked(messaging.handleDmRelaysGet),
    name: 'handleDmRelaysGet',
    resolves: ok({ relays: ['wss://dm'], updatedAt: 1 }),
    expected: { relays: ['wss://dm'], updatedAt: 1 },
  },
  {
    action: 'messaging.dmRelays.publish',
    payload: { relays: ['wss://dm'] },
    handler: vi.mocked(messaging.handleDmRelaysPublish),
    name: 'handleDmRelaysPublish',
    resolves: ok({ relays: ['wss://dm'], accepted: ['wss://dm'], rejected: [] }),
    expected: { relays: ['wss://dm'], accepted: ['wss://dm'], rejected: [] },
    expectArgs: [expect.objectContaining({ relays: ['wss://dm'] })],
  },
  {
    action: 'messaging.dmRelays.check',
    payload: { relays: ['wss://dm'] },
    handler: vi.mocked(messaging.handleDmRelaysCheck),
    name: 'handleDmRelaysCheck',
    resolves: ok({ checks: [{ url: 'wss://dm', status: 'keeps' }] }),
    expected: { checks: [{ url: 'wss://dm', status: 'keeps' }] },
    expectArgs: [expect.objectContaining({ relays: ['wss://dm'] })],
  },
  {
    action: 'messaging.send',
    payload: { clientMessageId: 'c1', recipient: 'b', content: 'hi' },
    handler: vi.mocked(messaging.handleMessagesSend),
    name: 'handleMessagesSend',
    resolves: ok({ status: 'recipient-not-ready' }),
    expected: { status: 'recipient-not-ready' },
    expectArgs: [expect.objectContaining({ clientMessageId: 'c1', recipient: 'b', content: 'hi' })],
  },
  {
    action: 'messaging.fetch',
    payload: { since: 5 },
    handler: vi.mocked(messaging.handleMessagesFetch),
    name: 'handleMessagesFetch',
    resolves: ok({ inbox: 'ready', messages: [], dropped: 0 }),
    expected: { inbox: 'ready', messages: [], dropped: 0 },
    expectArgs: [expect.objectContaining({ since: 5 })],
  },
  {
    action: 'messaging.readState',
    handler: vi.mocked(messaging.handleMessagesReadState),
    name: 'handleMessagesReadState',
    resolves: ok({ b: 7 }),
    expected: { b: 7 },
  },
  {
    action: 'messaging.markRead',
    payload: { peer: 'b', readAt: 7 },
    handler: vi.mocked(messaging.handleMessagesMarkRead),
    name: 'handleMessagesMarkRead',
    resolves: ok({ b: 7 }),
    expected: { b: 7 },
    expectArgs: [expect.objectContaining({ peer: 'b', readAt: 7 })],
  },
  {
    action: 'messaging.savedPeers.get',
    handler: vi.mocked(messaging.handleSavedPeersGet),
    name: 'handleSavedPeersGet',
    resolves: ok(['b']),
    expected: ['b'],
  },
  {
    action: 'messaging.savedPeers.add',
    payload: { peer: 'b' },
    handler: vi.mocked(messaging.handleSavedPeersAdd),
    name: 'handleSavedPeersAdd',
    resolves: ok(['b']),
    expected: ['b'],
    expectArgs: [expect.objectContaining({ peer: 'b' })],
  },
  {
    action: 'messaging.savedPeers.remove',
    payload: { peer: 'b' },
    handler: vi.mocked(messaging.handleSavedPeersRemove),
    name: 'handleSavedPeersRemove',
    resolves: ok([]),
    expected: [],
    expectArgs: [expect.objectContaining({ peer: 'b' })],
  },
  {
    action: 'contacts.refresh',
    payload: { force: true },
    handler: vi.mocked(contacts.handleContactsRefresh),
    name: 'handleContactsRefresh',
    resolves: ok({ accountPubkey: 'a' }),
    expected: { accountPubkey: 'a' },
    expectArgs: [expect.objectContaining({ force: true })],
  },
  {
    action: 'account.signEvent',
    payload: { accountPubkey: 'a', template: { kind: 1, content: '', tags: [] } },
    handler: vi.mocked(accountSigning.handleAccountSignEvent),
    name: 'handleAccountSignEvent',
    resolves: ok({ id: 'e', kind: 1 }),
    expected: { id: 'e', kind: 1 },
    expectArgs: [expect.objectContaining({ accountPubkey: 'a' })],
  },
  {
    action: 'webln.getInfo',
    payload: {},
    handler: vi.mocked(webln.handleWebLnGetInfo),
    name: 'handleWebLnGetInfo',
    resolves: ok({ node: {} }),
    expected: { node: {} },
  },
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('every declared action reaches its own handler', () => {
  it('leaves no case in the switch uncovered by the table', () => {
    // Without this the table silently stops growing: a new case is added, nothing here fails, and
    // the action ships unexercised. Read from source because the switch cannot enumerate itself.
    const source = readFileSync(resolve(__dirname, '../../src-bex/dispatcher.ts'), 'utf8');
    const caseLabels = [...source.matchAll(/case '([^']+)'/g)].map(([, action]) => action ?? '');

    expect(caseLabels.length).toBeGreaterThan(40);

    const listed = new Set<string>(cases.map((entry) => entry.action));
    const missing = caseLabels.filter((action) => !listed.has(action) && !NO_HANDLER.has(action));

    expect(missing).toEqual([]);
    expect(listed.size).toBe(cases.length);
  });

  it.each(cases)(
    'routes $action to $name',
    async ({ action, payload, handler, resolves, expected, expectArgs }) => {
      handler.mockResolvedValue(resolves);

      const result = await dispatchMessage(action, payload as never, ORIGIN);

      expect(handler).toHaveBeenCalledTimes(1);
      if (expectArgs) expect(handler).toHaveBeenCalledWith(...expectArgs);
      expect(result).toEqual(expected);
    },
  );

  it.each(cases)(
    'routes $action to nothing but $name',
    async ({ action, payload, handler, resolves }) => {
      handler.mockResolvedValue(resolves);

      await dispatchMessage(action, payload as never, ORIGIN);

      // A case calling the wrong handler is invisible to a source scan: the `case` label is right and
      // only the body is wrong. This is what catches it.
      const strays = allMocks()
        .filter(([, fn]) => fn !== handler && fn.mock.calls.length > 0)
        .map(([name]) => name);

      expect(strays).toEqual([]);
    },
  );
});

describe('dispatcher decisions that are not pass-through', () => {
  it('answers a failed Blossom probe with its code only (porwr#497)', async () => {
    const probe = vi.mocked(blossomBrowser.handleBlossomBrowserProbe);
    probe.mockResolvedValueOnce({ success: false, error: 'server words', code: 'unreachable' });
    await expect(
      dispatchMessage('blossom.browser.probe', { blossomServer: 's' } as never, ''),
    ).resolves.toEqual({ success: false, code: 'unreachable' });

    probe.mockResolvedValueOnce({ success: false, error: 'odd', code: 'not-a-probe-code' });
    await expect(
      dispatchMessage('blossom.browser.probe', { blossomServer: 's' } as never, ''),
    ).resolves.toEqual({ success: false, code: 'failed' });
  });

  it('answers a failed Blossom catalogue read with an empty list, no status, and no refresh', async () => {
    const failure = { success: false as const, error: 'db' };
    vi.mocked(blossomBrowser.handleBlossomBrowserList).mockResolvedValueOnce(failure);
    vi.mocked(blossomBrowser.handleBlossomBrowserGetStatus).mockResolvedValueOnce(failure);
    vi.mocked(blossomBrowser.handleBlossomBrowserRefresh).mockResolvedValueOnce(failure);

    await expect(dispatchMessage('blossom.browser.list', {} as never, '')).resolves.toEqual([]);
    await expect(dispatchMessage('blossom.browser.getStatus', {} as never, '')).resolves.toBeNull();
    await expect(
      dispatchMessage('blossom.browser.refresh', { force: 'yes' } as never, ''),
    ).resolves.toBe(false);
    expect(blossomBrowser.handleBlossomBrowserRefresh).toHaveBeenLastCalledWith({ force: false });
  });

  it('answers a failed Blossom list with its code only, never the handler text (porwr#483)', async () => {
    vi.mocked(blossom.handleBlossomList).mockResolvedValueOnce({
      success: false,
      error: 'server said something',
      code: 'refused',
    });
    await expect(
      dispatchMessage('blossom.list', { blossomServer: 's', accountPubkey: 'p' } as never, ''),
    ).resolves.toEqual({ success: false, code: 'refused' });

    vi.mocked(blossom.handleBlossomList).mockResolvedValueOnce({
      success: false,
      error: 'odd',
      code: 'not-a-list-code',
    });
    await expect(
      dispatchMessage('blossom.list', { blossomServer: 's', accountPubkey: 'p' } as never, ''),
    ).resolves.toEqual({ success: false, code: 'failed' });
  });

  it('answers no sites, and disconnects nothing, for a missing or malformed account (#309)', async () => {
    for (const accountPubkey of [undefined, '', 'npub1x']) {
      await expect(dispatchMessage('sites.list', { accountPubkey } as never, '')).resolves.toEqual(
        [],
      );
      await expect(
        dispatchMessage('sites.revoke', { origin: ORIGIN, accountPubkey } as never, ''),
      ).resolves.toBe(false);
    }
    // Never a vault-wide answer in place of one account's.
    expect(sites.listConnectedSitesFor).not.toHaveBeenCalled();
    expect(sites.disconnectSiteFor).not.toHaveBeenCalled();
  });

  it('stops the auto-lock timer when the vault is locked', async () => {
    vi.mocked(vault.handleVaultLock).mockResolvedValue({ success: true } as never);

    await expect(dispatchMessage('vault.lock', {} as never, ORIGIN)).resolves.toEqual({
      success: true,
    });
    expect(autoLock.stopAutoLockTimer).toHaveBeenCalledTimes(1);
  });

  it('starts the auto-lock timer only after an unlock that succeeded', async () => {
    vi.mocked(vault.handleVaultUnlock).mockResolvedValue({
      success: false,
      error: 'bad password',
    } as never);

    await dispatchMessage('vault.unlock', { password: 'wrong' } as never, ORIGIN);

    // A failed unlock must not open the unlocked window.
    expect(autoLock.startAutoLockTimer).not.toHaveBeenCalled();
  });

  // A site's own requests are served by `background.ts` over the page channel, which calls each
  // handler with the account the user approved. None of them is served here, where there is no
  // approval to carry an account from (diogel-io/workspace#227).
  it.each([
    'nostr.getPublicKey',
    'nostr.signEvent',
    'nostr.getRelays',
    'nostr.nip04.encrypt',
    'nostr.nip04.decrypt',
    'nostr.nip44.encrypt',
    'nostr.nip44.decrypt',
    'webln.enable',
    'webln.sendPayment',
  ] as const)('serves no site request %s, and calls no handler', async (action) => {
    await expect(
      dispatchMessage(action, { event: { kind: 1 }, pubkey: 'p' } as never, ORIGIN),
    ).resolves.toBeUndefined();

    const called = allMocks()
      .filter(([, fn]) => fn.mock.calls.length > 0)
      .map(([name]) => name);
    expect(called).toEqual([]);
  });

  // The panel is never given a request without its account when one can be named, whenever the
  // request reached the queue (diogel-io/workspace#227).
  it.each([
    ['nostr.requests.current', {}, () => queue.getCurrentRequest],
    ['nostr.requests.list', {}, () => queue.listPendingRequests],
    ['nostr.requests.present', { requestId: 'r1' }, () => queue.markPresented],
  ] as const)('names waiting requests before answering %s', async (action, payload, read) => {
    const order: string[] = [];
    vi.mocked(approvalFlow.nameWaitingRequests).mockImplementation(() => {
      order.push('name');
      return Promise.resolve();
    });
    vi.mocked(read()).mockImplementation((() => {
      order.push('read');
      return Promise.resolve(null);
    }) as never);

    await dispatchMessage(action, payload as never, ORIGIN);

    expect(order).toEqual(['name', 'read']);
  });

  it('refuses an import carrying no encrypted data, without calling the handler', async () => {
    await expect(dispatchMessage('vault.import', {} as never, ORIGIN)).resolves.toEqual({
      success: false,
      error: 'Missing encrypted data',
      code: 'NOT_FOUND',
    });
    expect(vault.handleVaultImport).not.toHaveBeenCalled();
  });

  it('refuses an import carrying no password, without calling the handler (#313)', async () => {
    await expect(
      dispatchMessage('vault.import', { encryptedData: 'enc' } as never, ORIGIN),
    ).resolves.toEqual({
      success: false,
      error: 'Missing password',
      code: 'GEN_INVALID_INPUT',
    });
    expect(vault.handleVaultImport).not.toHaveBeenCalled();
  });

  it('accepts an import whose encrypted data and password arrive nested', async () => {
    vi.mocked(vault.handleVaultImport).mockResolvedValue({ success: true } as never);

    await expect(
      dispatchMessage(
        'vault.import',
        { payload: { encryptedData: 'enc', password: 'pw' } } as never,
        ORIGIN,
      ),
    ).resolves.toEqual({ success: true });
    expect(vault.handleVaultImport).toHaveBeenCalledWith(
      { encryptedData: 'enc', password: 'pw', replaceExisting: false },
      ORIGIN,
    );
  });

  it('passes replaceExisting through only when it is literally true (#485)', async () => {
    vi.mocked(vault.handleVaultImport).mockResolvedValue({ success: true } as never);
    const send = (replaceExisting: unknown) =>
      dispatchMessage(
        'vault.import',
        { encryptedData: 'enc', password: 'pw', replaceExisting } as never,
        ORIGIN,
      );

    await send(true);
    expect(vault.handleVaultImport).toHaveBeenLastCalledWith(
      expect.objectContaining({ replaceExisting: true }),
      ORIGIN,
    );

    for (const notTrue of ['true', 1, {}, null, undefined, false]) {
      await send(notTrue);
      expect(vault.handleVaultImport).toHaveBeenLastCalledWith(
        expect.objectContaining({ replaceExisting: false }),
        ORIGIN,
      );
    }
  });

  it('passes a wrong-password refusal back with its code (#313)', async () => {
    vi.mocked(vault.handleVaultImport).mockResolvedValue({
      success: false,
      error: 'Invalid password',
      code: 'VLT_INVALID_PASSWORD',
    } as never);

    await expect(
      dispatchMessage('vault.import', { encryptedData: 'enc', password: 'wrong' } as never, ORIGIN),
    ).resolves.toEqual({ success: false, error: 'Invalid password', code: 'VLT_INVALID_PASSWORD' });
  });

  it('converts a thrown wallet error into an error object rather than propagating it', async () => {
    vi.mocked(nip47.handleNip47PayInvoice).mockRejectedValue(new Error('wallet offline'));

    await expect(
      dispatchMessage('nip47.payInvoice', { invoice: 'lnbc' } as never, ORIGIN),
    ).resolves.toEqual({
      success: false,
      error: 'wallet offline',
    });
  });
});

describe('messaging actions report failures to the page', () => {
  const messagingCases = cases.filter((entry) => entry.action.startsWith('messaging.'));

  it('covers every messaging action', () => {
    expect(messagingCases.map((entry) => entry.action).sort()).toEqual([
      'messaging.dmRelays.check',
      'messaging.dmRelays.get',
      'messaging.dmRelays.publish',
      'messaging.fetch',
      'messaging.markRead',
      'messaging.readState',
      'messaging.savedPeers.add',
      'messaging.savedPeers.get',
      'messaging.savedPeers.remove',
      'messaging.send',
    ]);
  });

  it.each(messagingCases)(
    'passes on a refusal from $name',
    async ({ action, payload, handler }) => {
      handler.mockResolvedValue({ success: false, error: 'refused' });

      await expect(dispatchMessage(action, payload as never, ORIGIN)).resolves.toEqual({
        success: false,
        error: 'refused',
      });
    },
  );

  it.each(messagingCases)(
    'turns an exception in $name into an error result',
    async ({ action, payload, handler }) => {
      handler.mockRejectedValue(new Error('Vault is locked'));

      await expect(dispatchMessage(action, payload as never, ORIGIN)).resolves.toEqual({
        success: false,
        error: 'Vault is locked',
      });
    },
  );
});
