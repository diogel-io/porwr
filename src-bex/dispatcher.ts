import type { BridgeAction, BridgeRequestMap, BridgeResponsePayload } from '@/types/bridge';
import {
  handleVaultUnlock,
  handleVaultLock,
  handleVaultIsUnlocked,
  handleVaultCreate,
  handleVaultExport,
  handleVaultImport,
} from './handlers/vault-handler';
import { resetAutoLockTimer, startAutoLockTimer, stopAutoLockTimer } from './services/auto-lock';
import {
  dismissNotice,
  getCurrentRequest,
  getPendingCount,
  getRequestContent,
  listPendingRequests,
  markPresented,
  requeuePresented,
  submitDecision,
} from './services/request-queue';
import { getPageOrigin } from './services/page-origin-registry';
import {
  countSitesHoldingGrantsFor,
  disconnectSiteFor,
  listConnectedSitesFor,
} from './services/connected-sites';
import { getSiteAccount, switchSiteToActiveAccount } from './services/site-account';
import { createPubkey } from '@/types/pubkey';
import { ErrorCode } from '@/types/error-codes.d';
import { handleBlossomList, handleBlossomUpload } from './handlers/blossom-handler';
import { isBlossomListErrorCode } from '@/services/blossom-blobs';
import {
  handleBlossomBrowserGetStatus,
  handleBlossomBrowserList,
  handleBlossomBrowserProbe,
  handleBlossomBrowserRefresh,
} from './handlers/blossom-browser-handler';
import { isBlossomProbeErrorCode } from '@/services/blossom-server-probe';
import {
  handleRelayBrowserList,
  handleRelayBrowserGetStatus,
  handleRelayBrowserRefresh,
} from './handlers/relay-browser-handler';
import {
  handleDmRelaysGet,
  handleDmRelaysPublish,
  handleDmRelaysCheck,
  handleMessagesFetch,
  handleMessagesMarkRead,
  handleMessagesReadState,
  handleMessagesSend,
  handleSavedPeersAdd,
  handleSavedPeersGet,
  handleSavedPeersRemove,
} from './handlers/messaging';
import { handleAccountSignEvent } from './handlers/account-signing';
import { handleNip46AuthChallenges, handleNip46OpenAuthChallenge } from './handlers/nip46';
import { handleContactsRefresh } from './handlers/contacts';
import {
  handleAccountsAdd,
  handleAccountsRemove,
  handleAccountsRename,
  handleAccountsRevealSecret,
  handleAccountsExportEncrypted,
  handleAccountsImportEncrypted,
  handleAccountsAddRemote,
  handleVaultGetView,
} from './handlers/accounts';
import {
  handleNip47AuthorizationBegin,
  handleNip47AuthorizationComplete,
  handleNip47AuthorizationCancel,
  handleNip47AuthorizationOpen,
  handleNip47AuthorizationProbe,
  handleNip47ConnectionImport,
  handleNip47ConnectionRemove,
  handleNip47ConnectionSetActive,
  handleNip47ConnectionsList,
  handleNip47GetBalance,
  handleNip47GetInfo,
  handleNip47PayInvoice,
  handleNip47PaymentHistoryList,
} from './handlers/nip47';
import { handleWebLnGetInfo } from './handlers/webln';
import { nameWaitingRequests } from './services/approval-flow';

/**
 * Dispatches messages to the appropriate handlers.
 * This is used by both the Quasar BEX bridge and the direct chrome.runtime.onMessage listener.
 *
 * @param type The message type/event name
 * @param payload The message payload
 * @param origin The origin of the request (if applicable)
 * @returns The response payload
 */
export async function dispatchMessage<K extends BridgeAction>(
  type: K,
  payload: BridgeRequestMap[K],
  origin: string = '',
): Promise<BridgeResponsePayload<K> | null | undefined> {
  switch (type) {
    case 'ping':
      return 'pong' as BridgeResponsePayload<K>;

    // A site's own requests (`nostr.getPublicKey`, `nostr.signEvent`, encryption, WebLN `enable`
    // and `sendPayment`) have no case here. They are served over the page channel by
    // `background.ts`, which asks for approval and then calls the handler with the account the user
    // approved (diogel-io/workspace#227); `decideRouting` refuses them on this channel anyway.

    case 'vault.isUnlocked': {
      const result = await handleVaultIsUnlocked({}, origin);
      return (result.success ? result.data : false) as BridgeResponsePayload<K>;
    }

    case 'vault.unlock': {
      const unlockPayload = payload as BridgeRequestMap['vault.unlock'];
      const result = await handleVaultUnlock({ password: unlockPayload.password }, origin);
      if (result.success) {
        await resetAutoLockTimer();
        startAutoLockTimer();
        // The decrypted vault stays here; a page learns only that unlocking worked (#240).
        return { success: true } as BridgeResponsePayload<K>;
      }
      return {
        success: false,
        error: result.error,
        code: result.code,
      } as unknown as BridgeResponsePayload<K>;
    }

    case 'vault.lock': {
      await handleVaultLock({}, origin);
      stopAutoLockTimer();
      return { success: true } as BridgeResponsePayload<K>;
    }

    case 'vault.create': {
      const createPayload = payload as BridgeRequestMap['vault.create'];
      const result = await handleVaultCreate({ password: createPayload.password }, origin);
      if (result.success) {
        // A new vault is left unlocked, so it needs the same auto-lock an unlock starts. Without
        // this it stayed unlocked until a worker restart or a manual lock (#139).
        await resetAutoLockTimer();
        startAutoLockTimer();
        return {
          success: true,
          ...(result.data.encryptedVault ? { encryptedVault: result.data.encryptedVault } : {}),
        } as BridgeResponsePayload<K>;
      }
      return {
        success: false,
        error: result.error,
        code: result.code,
      } as unknown as BridgeResponsePayload<K>;
    }

    /**
     * The panel's own actions.
     *
     * These were registered only on the Quasar bridge, which `sendBexMessage` looks for at
     * `window.bridge` or `$q.bex` and does not find in an extension page — so every call fell back
     * to this dispatcher, hit no case, and returned null. The panel silently showed no requests at
     * all while the queue held them and the toolbar badge counted them (#177).
     */
    case 'nostr.requests.list':
      await nameWaitingRequests();
      return (await listPendingRequests()) as BridgeResponsePayload<K>;

    case 'nostr.requests.current':
      await nameWaitingRequests();
      return (await getCurrentRequest()) as BridgeResponsePayload<K>;

    case 'nostr.requests.count':
      return (await getPendingCount()) as BridgeResponsePayload<K>;

    case 'nostr.requests.content': {
      const contentPayload = payload as BridgeRequestMap['nostr.requests.content'];
      return getRequestContent(contentPayload.requestId) as BridgeResponsePayload<K>;
    }

    case 'nostr.requests.present': {
      const presentPayload = payload as BridgeRequestMap['nostr.requests.present'];
      await nameWaitingRequests();
      return (await markPresented(presentPayload.requestId)) as BridgeResponsePayload<K>;
    }

    case 'nostr.requests.respond': {
      const respondPayload = payload as BridgeRequestMap['nostr.requests.respond'];
      return (await submitDecision(respondPayload.requestId, {
        approved: respondPayload.approved,
        duration: respondPayload.duration,
      })) as BridgeResponsePayload<K>;
    }

    case 'nostr.requests.requeuePresented':
      await requeuePresented();
      return null;

    case 'nostr.requests.dismiss': {
      const dismissPayload = payload as BridgeRequestMap['nostr.requests.dismiss'];
      return (await dismissNotice(dismissPayload.requestId)) as BridgeResponsePayload<K>;
    }

    case 'pages.originForTab': {
      const tabPayload = payload as BridgeRequestMap['pages.originForTab'];
      return (getPageOrigin(tabPayload.tabId) ?? null) as BridgeResponsePayload<K>;
    }

    // One account's sites, and a disconnect for that account only (#309). A missing or malformed
    // account answers nothing rather than every account's sites.
    case 'sites.list': {
      const listPayload = payload as BridgeRequestMap['sites.list'];
      const account = createPubkey(
        typeof listPayload?.accountPubkey === 'string' ? listPayload.accountPubkey : '',
      );
      return (account ? await listConnectedSitesFor(account) : []) as BridgeResponsePayload<K>;
    }

    case 'sites.revoke': {
      const revokePayload = payload as BridgeRequestMap['sites.revoke'];
      const account = createPubkey(
        typeof revokePayload?.accountPubkey === 'string' ? revokePayload.accountPubkey : '',
      );
      return (
        account ? await disconnectSiteFor(revokePayload.origin, account) : false
      ) as BridgeResponsePayload<K>;
    }

    case 'sites.binding': {
      const bindingPayload = payload as BridgeRequestMap['sites.binding'];
      return (await getSiteAccount(bindingPayload.origin)) as BridgeResponsePayload<K>;
    }

    case 'sites.useActiveAccount': {
      const switchPayload = payload as BridgeRequestMap['sites.useActiveAccount'];
      return (await switchSiteToActiveAccount(switchPayload.origin)) as BridgeResponsePayload<K>;
    }

    case 'sites.countForAccount': {
      const countPayload = payload as BridgeRequestMap['sites.countForAccount'];
      return (await countSitesHoldingGrantsFor(
        countPayload.accountPubkey,
      )) as BridgeResponsePayload<K>;
    }

    case 'vault.getView': {
      try {
        const result = await handleVaultGetView();
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.add': {
      try {
        const result = await handleAccountsAdd(payload as BridgeRequestMap['accounts.add']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.rename': {
      try {
        const result = await handleAccountsRename(payload as BridgeRequestMap['accounts.rename']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.remove': {
      try {
        const result = await handleAccountsRemove(payload as BridgeRequestMap['accounts.remove']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.revealSecret': {
      try {
        const result = await handleAccountsRevealSecret(
          payload as BridgeRequestMap['accounts.revealSecret'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.exportEncrypted': {
      try {
        const result = await handleAccountsExportEncrypted(
          payload as BridgeRequestMap['accounts.exportEncrypted'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.importEncrypted': {
      try {
        const result = await handleAccountsImportEncrypted(
          payload as BridgeRequestMap['accounts.importEncrypted'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'vault.export': {
      const result = await handleVaultExport({}, origin);
      if (result.success) {
        return {
          success: true,
          encryptedData: result.data.encryptedData,
        } as BridgeResponsePayload<K>;
      }
      return {
        success: false,
        error: result.error,
        code: result.code,
      } as unknown as BridgeResponsePayload<K>;
    }

    case 'vault.import': {
      const importPayload = payload as BridgeRequestMap['vault.import'];
      const encryptedData = importPayload.encryptedData || importPayload.payload?.encryptedData;
      const password = importPayload.password || importPayload.payload?.password;
      if (!encryptedData) {
        return {
          success: false,
          error: 'Missing encrypted data',
          code: 'NOT_FOUND',
        } as unknown as BridgeResponsePayload<K>;
      }
      if (!password) {
        return {
          success: false,
          error: 'Missing password',
          code: ErrorCode.GEN_INVALID_INPUT,
        } as unknown as BridgeResponsePayload<K>;
      }
      const result = await handleVaultImport(
        // Only a literal `true` replaces a vault, so a missing or malformed flag never does (#485).
        { encryptedData, password, replaceExisting: importPayload.replaceExisting === true },
        origin,
      );
      if (result.success) {
        return { success: true } as BridgeResponsePayload<K>;
      }
      return {
        success: false,
        error: result.error,
        code: result.code,
      } as unknown as BridgeResponsePayload<K>;
    }

    case 'blossom.upload': {
      const blossomPayload = payload as BridgeRequestMap['blossom.upload'];
      const result = await handleBlossomUpload(
        {
          base64Data: blossomPayload.base64Data || '',
          fileType: blossomPayload.fileType || '',
          blossomServer: blossomPayload.blossomServer || '',
          ...(blossomPayload.uploadId ? { uploadId: blossomPayload.uploadId } : {}),
          ...(blossomPayload.accountPubkey ? { accountPubkey: blossomPayload.accountPubkey } : {}),
        },
        origin,
      );
      if (result.success) {
        return { success: true, url: result.data } as unknown as BridgeResponsePayload<K>;
      }
      return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
    }

    case 'blossom.list': {
      const listPayload = payload as BridgeRequestMap['blossom.list'];
      const result = await handleBlossomList(
        {
          blossomServer:
            typeof listPayload.blossomServer === 'string' ? listPayload.blossomServer : '',
          accountPubkey:
            typeof listPayload.accountPubkey === 'string' ? listPayload.accountPubkey : '',
          ...(typeof listPayload.cursor === 'string' ? { cursor: listPayload.cursor } : {}),
        },
        origin,
      );
      if (result.success) {
        return {
          success: true,
          blobs: result.data.blobs,
          ...(result.data.nextCursor ? { nextCursor: result.data.nextCursor } : {}),
        } as unknown as BridgeResponsePayload<K>;
      }
      // A code only: the server's own words never reach the page (porwr#370).
      return {
        success: false,
        code: isBlossomListErrorCode(result.code) ? result.code : 'failed',
      } as unknown as BridgeResponsePayload<K>;
    }

    case 'blossom.browser.list': {
      const result = await handleBlossomBrowserList();
      return (result.success ? result.data : []) as BridgeResponsePayload<K>;
    }

    case 'blossom.browser.getStatus': {
      const result = await handleBlossomBrowserGetStatus();
      return (result.success ? result.data : null) as BridgeResponsePayload<K>;
    }

    case 'blossom.browser.refresh': {
      const refreshPayload = payload as BridgeRequestMap['blossom.browser.refresh'];
      const result = await handleBlossomBrowserRefresh({ force: refreshPayload.force === true });
      return (result.success && result.data) as BridgeResponsePayload<K>;
    }

    case 'blossom.browser.probe': {
      const probePayload = payload as BridgeRequestMap['blossom.browser.probe'];
      const result = await handleBlossomBrowserProbe({
        blossomServer: probePayload.blossomServer,
      });
      if (result.success) {
        return {
          success: true,
          capabilities: result.data.capabilities,
          checkedAt: result.data.checkedAt,
        } as BridgeResponsePayload<K>;
      }
      // A code only: nothing a server said reaches the page (porwr#497).
      return {
        success: false,
        code: isBlossomProbeErrorCode(result.code) ? result.code : 'failed',
      } as BridgeResponsePayload<K>;
    }

    case 'activity.mark': {
      await resetAutoLockTimer();
      return true as BridgeResponsePayload<K>;
    }

    case 'relay.browser.list': {
      const result = await handleRelayBrowserList();
      if (result.success) {
        return result.data as BridgeResponsePayload<K>;
      }
      return [] as unknown as BridgeResponsePayload<K>;
    }

    case 'relay.browser.getStatus': {
      const result = await handleRelayBrowserGetStatus();
      if (result.success) {
        return result.data as BridgeResponsePayload<K>;
      }
      return null;
    }

    case 'relay.browser.refresh': {
      const result = await handleRelayBrowserRefresh(
        payload as BridgeRequestMap['relay.browser.refresh'],
      );
      if (result.success) {
        return true as BridgeResponsePayload<K>;
      }
      return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
    }

    case 'nip47.connections.list': {
      // An error, not an empty list: "this account has no wallets" and "you named no account" are
      // different answers, and the page must not show the first for the second (#304).
      try {
        const result = await handleNip47ConnectionsList(
          payload as BridgeRequestMap['nip47.connections.list'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.connections.import': {
      try {
        const result = await handleNip47ConnectionImport(
          payload as BridgeRequestMap['nip47.connections.import'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.connections.remove': {
      try {
        const result = await handleNip47ConnectionRemove(
          payload as BridgeRequestMap['nip47.connections.remove'],
        );
        if (result.success) {
          return true as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.connections.setActive': {
      try {
        const result = await handleNip47ConnectionSetActive(
          payload as BridgeRequestMap['nip47.connections.setActive'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.getInfo': {
      try {
        const result = await handleNip47GetInfo(payload as BridgeRequestMap['nip47.getInfo']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.getBalance': {
      try {
        const result = await handleNip47GetBalance(payload as BridgeRequestMap['nip47.getBalance']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.payInvoice': {
      try {
        const result = await handleNip47PayInvoice(payload as BridgeRequestMap['nip47.payInvoice']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.payments.list': {
      try {
        const result = await handleNip47PaymentHistoryList(
          payload as BridgeRequestMap['nip47.payments.list'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.authorization.begin': {
      try {
        const result = await handleNip47AuthorizationBegin(
          payload as BridgeRequestMap['nip47.authorization.begin'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.authorization.complete': {
      try {
        const result = await handleNip47AuthorizationComplete(
          payload as BridgeRequestMap['nip47.authorization.complete'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.authorization.probe': {
      try {
        const result = await handleNip47AuthorizationProbe(
          payload as BridgeRequestMap['nip47.authorization.probe'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.authorization.open': {
      try {
        const result = await handleNip47AuthorizationOpen(
          payload as BridgeRequestMap['nip47.authorization.open'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'accounts.addRemote': {
      try {
        const result = await handleAccountsAddRemote(
          payload as BridgeRequestMap['accounts.addRemote'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip46.authChallenges': {
      try {
        const result = await handleNip46AuthChallenges();
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip46.openAuthChallenge': {
      try {
        const result = await handleNip46OpenAuthChallenge(
          payload as BridgeRequestMap['nip46.openAuthChallenge'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'nip47.authorization.cancel': {
      try {
        const result = await handleNip47AuthorizationCancel(
          payload as BridgeRequestMap['nip47.authorization.cancel'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.dmRelays.get': {
      try {
        const result = await handleDmRelaysGet();
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.dmRelays.publish': {
      try {
        const result = await handleDmRelaysPublish(
          payload as BridgeRequestMap['messaging.dmRelays.publish'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.dmRelays.check': {
      try {
        const result = await handleDmRelaysCheck(
          payload as BridgeRequestMap['messaging.dmRelays.check'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.send': {
      try {
        const result = await handleMessagesSend(payload as BridgeRequestMap['messaging.send']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.fetch': {
      try {
        const result = await handleMessagesFetch(payload as BridgeRequestMap['messaging.fetch']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.readState': {
      try {
        const result = await handleMessagesReadState();
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.savedPeers.get': {
      try {
        const result = await handleSavedPeersGet();
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.savedPeers.add': {
      try {
        const result = await handleSavedPeersAdd(
          payload as BridgeRequestMap['messaging.savedPeers.add'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.savedPeers.remove': {
      try {
        const result = await handleSavedPeersRemove(
          payload as BridgeRequestMap['messaging.savedPeers.remove'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'contacts.refresh': {
      try {
        const result = await handleContactsRefresh(payload as BridgeRequestMap['contacts.refresh']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'account.signEvent': {
      try {
        const result = await handleAccountSignEvent(
          payload as BridgeRequestMap['account.signEvent'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'messaging.markRead': {
      try {
        const result = await handleMessagesMarkRead(
          payload as BridgeRequestMap['messaging.markRead'],
        );
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    case 'webln.getInfo': {
      try {
        const result = await handleWebLnGetInfo(payload as BridgeRequestMap['webln.getInfo']);
        if (result.success) {
          return result.data as BridgeResponsePayload<K>;
        }
        return { success: false, error: result.error } as unknown as BridgeResponsePayload<K>;
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        } as unknown as BridgeResponsePayload<K>;
      }
    }

    /**
     * Not an answer of `null` — no answer at all.
     *
     * These are different things and conflating them cost the panel its idle view. Several actions
     * legitimately answer `null`: the queue is empty, the tab has no known origin, the request
     * carries no content. `undefined` is reserved for "this router serves no such action", which is
     * the only case where the listener should stay silent (#195).
     */
    default:
      return undefined;
  }
}
