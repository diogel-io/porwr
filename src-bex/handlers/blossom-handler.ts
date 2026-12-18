import { finalizeEvent, getPublicKey } from 'nostr-tools';
import { sha256 } from '@noble/hashes/sha2.js';
import { storageService, NOSTR_ACTIVE, BLOSSOM_UPLOAD_STATUS } from '@/services/storage-service';
import { describeError, LogLevel, logService } from '@/services/log-service';
import {
  blossomUploadErrorForStatus,
  normalizeBlossomServer,
  type BlossomUploadErrorCode,
} from '@/services/blossom-server';
import {
  isSha256Hex,
  parseBlobList,
  type BlossomListErrorCode,
  type BlossomListPage,
} from '@/services/blossom-blobs';
import type { VaultData, StoredKey } from '@/types/bridge';
import type { HandlerResult } from '../types/background';
import { handleVaultGetData, handleVaultIsUnlocked } from './vault-handler';
import { accountPubkeyOf, isRemoteAccount, localSecretKeyOf } from '../services/account-key';

/** How long an upload or list authorisation is valid for (BUD-11 `expiration`). */
export const BLOSSOM_AUTH_TTL_SECONDS = 300;

/**
 * The `Authorization` header for one Blossom request: a BUD-11 kind 24242 token for one action
 * (`t`), on one server (`server`), expiring within minutes. Upload and list both build theirs here,
 * so the two stay the same.
 */
function blossomAuthorization(
  sk: Uint8Array,
  request: { verb: 'upload' | 'list'; hostname: string; content: string; tags?: string[][] },
): string {
  const now = Math.floor(Date.now() / 1000);
  const signedEvent = finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [
        ['t', request.verb],
        ...(request.tags ?? []),
        ['server', request.hostname],
        ['expiration', String(now + BLOSSOM_AUTH_TTL_SECONDS)],
      ],
      content: request.content,
    },
    sk,
  );
  return `Nostr ${btoa(JSON.stringify(signedEvent))}`;
}

export async function handleBlossomUpload(
  payload: {
    base64Data: string;
    fileType: string;
    blossomServer: string;
    uploadId?: string;
    accountPubkey?: string;
  },
  _origin: string = '',
): Promise<HandlerResult<string>> {
  void _origin;
  const { base64Data, fileType, blossomServer, uploadId, accountPubkey } = payload;

  const uploadStatusKey = uploadId ? `blossom:upload_status:${uploadId}` : BLOSSOM_UPLOAD_STATUS;

  if (!base64Data || !blossomServer) {
    return {
      success: false,
      error: 'Missing base64Data or blossomServer for upload',
    };
  }

  // The server URL comes from the page's payload, so it is checked here as well as in settings:
  // nothing is signed, and no file is sent, except over https (T21).
  const server = normalizeBlossomServer(blossomServer);
  if (!server.valid || !server.hostname || !server.url) {
    return { success: false, error: server.error ?? 'Invalid Blossom server URL' };
  }

  await storageService.set(uploadStatusKey, {
    uploading: true,
    error: null,
    url: null,
  });

  // What the stored status may say about a failure: a code, never the server's text (porwr#370).
  let failure: BlossomUploadErrorCode = 'failed';

  try {
    const storedKey = await getActiveStoredKey();
    if (!storedKey) {
      throw new Error('No active account found');
    }

    // A remote-signer account cannot sign the upload token here (#138).
    const sk = localSecretKeyOf(storedKey);
    // The page chose the server for this account. If another became active since, the token would
    // be signed by an account the image is not for, so nothing is sent (porwr#417).
    if (accountPubkey && getPublicKey(sk) !== accountPubkey) {
      throw new Error('The upload is for an account that is no longer active');
    }

    const binaryString = atob(base64Data);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    const hash = sha256(bytes);
    const hashHex = Array.from(hash)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');

    // Built from the validated URL, not the raw payload, so surrounding whitespace or casing in a
    // saved setting can't break the endpoints.
    // `normalizeBlossomServer` already drops a trailing slash (porwr#417).
    const normalizedServer = server.url;
    const uploadOptions = [
      { url: `${normalizedServer}/upload`, method: 'PUT' },
      { url: `${normalizedServer}/upload`, method: 'POST' },
      { url: `${normalizedServer}/`, method: 'PUT' },
      { url: `${normalizedServer}/`, method: 'POST' },
      { url: `${normalizedServer}/${hashHex}`, method: 'PUT' },
    ];

    // One BUD-11 authorisation per upload, reused for every endpoint tried: limited to this blob
    // (`x`), this server (`server`) and a short window (`expiration`).
    const authHeader = blossomAuthorization(sk, {
      verb: 'upload',
      hostname: server.hostname,
      content: 'Upload file',
      tags: [
        ['x', hashHex],
        ['size', bytes.length.toString()],
      ],
    });

    let uploadResultUrl = '';
    let lastError: Error | null = null;

    for (const option of uploadOptions) {
      try {
        logService.log(LogLevel.DEBUG, `[BEX] Attempting ${option.method} upload`, {
          url: option.url,
        });

        const response = await fetch(option.url, {
          // A redirect would resend the file and its signed authorisation to a destination nobody
          // chose; it fails instead (T21, #142).
          redirect: 'error',
          method: option.method,
          headers: {
            Authorization: authHeader,
            ...(fileType ? { 'Content-Type': fileType } : {}),
          },
          body: bytes,
        });

        if (response.ok) {
          logService.log(LogLevel.DEBUG, '[BEX] Upload successful', { url: option.url });

          if (response.status !== 204) {
            try {
              const responseText = await response.text();
              try {
                const json = JSON.parse(responseText) as { url?: string };
                if (json.url) {
                  uploadResultUrl = String(json.url);
                }
              } catch {
                if (responseText.startsWith('http')) {
                  uploadResultUrl = responseText.trim();
                }
              }
            } catch {
              // Ignore body read errors
            }
          }

          if (!uploadResultUrl && option.url === `${normalizedServer}/${hashHex}`) {
            uploadResultUrl = option.url;
          }

          if (uploadResultUrl) {
            break;
          }
        } else {
          const errorText = await response.text().catch(() => '');
          failure = blossomUploadErrorForStatus(response.status);
          lastError = new Error(
            `HTTP Error ${response.status}: ${response.statusText}. ${errorText.substring(0, 100)}`,
          );

          if ([413, 401, 403].includes(response.status)) {
            break;
          }
        }
      } catch (error: unknown) {
        failure = 'failed';
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }

    if (!uploadResultUrl) {
      throw lastError || new Error('Upload failed after multiple attempts');
    }
    // The extension shows images over https only (T32): a plaintext media URL would be reported as
    // uploaded and then never display.
    if (!isHttpsUrl(uploadResultUrl)) {
      failure = 'not_https';
      throw new Error('The Blossom server returned a media URL that is not https://');
    }

    await storageService.set(uploadStatusKey, {
      uploading: false,
      error: null,
      url: uploadResultUrl,
    });
    return { success: true, data: uploadResultUrl };
  } catch (error: unknown) {
    const finalError = error instanceof Error ? error : new Error(String(error));
    logService.log(LogLevel.ERROR, '[BEX] Error in blossom.upload', {
      error: describeError(finalError),
    });

    const activeAlias = await storageService.get<string>(NOSTR_ACTIVE);
    void logService.logException(
      'blossom.upload failed',
      finalError,
      activeAlias || 'unknown',
      'background',
    );

    // Local storage is readable by content scripts, so only the code is kept there. The reply goes
    // to Porwr's own page, which the user is looking at, and keeps the detail.
    await storageService.set(uploadStatusKey, {
      uploading: false,
      error: failure,
      url: null,
    });

    return { success: false, error: finalError.message };
  }
}

async function getActiveStoredKey(): Promise<StoredKey | null> {
  const isUnlockedResult = await handleVaultIsUnlocked({}, '');
  if (!isUnlockedResult.success || !isUnlockedResult.data) {
    return null;
  }

  const activeAlias = await storageService.get<string>(NOSTR_ACTIVE);

  if (!activeAlias) {
    const vaultDataRes = (await handleVaultGetData({}, '')) as HandlerResult<{
      vaultData?: VaultData;
    }>;
    if (vaultDataRes.success && vaultDataRes.data.vaultData) {
      const vaultData = vaultDataRes.data.vaultData;
      const accounts = vaultData.accounts || [];
      if (accounts.length > 0) {
        const fallbackAccount = accounts[0];
        if (fallbackAccount) {
          await storageService.set(NOSTR_ACTIVE, fallbackAccount.alias);
          return fallbackAccount;
        }
      }
    }
    return null;
  }

  const vaultRes = (await handleVaultGetData({}, '')) as HandlerResult<{ vaultData?: VaultData }>;
  if (vaultRes.success && vaultRes.data.vaultData) {
    return (
      vaultRes.data.vaultData.accounts?.find((account) => account.alias === activeAlias) || null
    );
  }

  return null;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** How many blobs Porwr asks a server for per page (BUD-12 `limit`). */
export const BLOSSOM_LIST_PAGE_LIMIT = 100;
/** The most of one list response Porwr reads; a larger one is refused. */
export const BLOSSOM_LIST_MAX_BYTES = 1024 * 1024;
/** The most descriptors Porwr keeps from one response, for a server that ignores `limit`. */
export const BLOSSOM_LIST_MAX_ITEMS = 500;
/** How long Porwr waits for each list request. */
export const BLOSSOM_LIST_TIMEOUT_MS = 8_000;

class BlossomListFailure extends Error {
  constructor(readonly code: BlossomListErrorCode) {
    super(code);
    this.name = 'BlossomListFailure';
  }
}

/** The code for a list request the server answered with `status`, other than 200. */
function listFailureForStatus(status: number, signed: boolean): BlossomListErrorCode {
  if ([404, 405, 501].includes(status)) return 'unsupported';
  if (status === 402 || status === 403 || (signed && status === 401)) return 'refused';
  return 'failed';
}

/** Reads at most `maxBytes` of a response body as text, or fails. */
async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw new BlossomListFailure('failed');

  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw new BlossomListFailure('failed');
    return text;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BlossomListFailure('failed');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** One `GET`, never following a redirect, given up after `BLOSSOM_LIST_TIMEOUT_MS`. */
async function getList(url: string, authorization?: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BLOSSOM_LIST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'GET',
      // A redirect would send the account's public key, and any token, to a host nobody chose.
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      signal: controller.signal,
    });
  } catch {
    // A network error, the timeout, or a refused redirect.
    throw new BlossomListFailure('unreachable');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lists the blobs `accountPubkey` keeps on `blossomServer` (BUD-12 `GET /list/<pubkey>`), for the
 * Media gallery on Porwr's own page (porwr#483).
 *
 * The request goes out unsigned. Only if the server answers 401 does Porwr sign one BUD-11 `list`
 * token, scoped to the server and expiring in `BLOSSOM_AUTH_TTL_SECONDS`, and ask once more (T21).
 * The token is built here; the page names only the server, the account and the cursor. The reply
 * carries checked descriptors or a code, never the server's text.
 */
export async function handleBlossomList(
  payload: { blossomServer: string; accountPubkey: string; cursor?: string },
  _origin: string = '',
): Promise<HandlerResult<BlossomListPage>> {
  void _origin;
  const fail = (code: BlossomListErrorCode): HandlerResult<BlossomListPage> => ({
    success: false,
    error: code,
    code,
  });

  // Everything the page sent is checked before anything leaves the device (T21).
  const server = normalizeBlossomServer(payload.blossomServer);
  if (!server.valid || !server.url || !server.hostname) return fail('not_https');
  const { accountPubkey, cursor } = payload;
  if (!isSha256Hex(accountPubkey)) return fail('failed');
  if (cursor !== undefined && !isSha256Hex(cursor)) return fail('failed');

  const storedKey = await getActiveStoredKey();
  // Listed only for the active account, as an upload is signed only by it (porwr#417).
  if (!storedKey || accountPubkeyOf(storedKey) !== accountPubkey) return fail('failed');

  const query = new URLSearchParams({ limit: String(BLOSSOM_LIST_PAGE_LIMIT) });
  if (cursor) query.set('cursor', cursor);
  const url = `${server.url}/list/${accountPubkey}?${query.toString()}`;

  try {
    let response = await getList(url);
    let signed = false;
    if (response.status === 401) {
      // A remote-signer account's key is not here to sign the token (#138).
      if (isRemoteAccount(storedKey)) {
        logListOutcome(server.hostname, response.status);
        return fail('needs_local_key');
      }
      const authorization = blossomAuthorization(localSecretKeyOf(storedKey), {
        verb: 'list',
        hostname: server.hostname,
        content: 'List blobs',
      });
      signed = true;
      response = await getList(url, authorization);
    }
    logListOutcome(server.hostname, response.status);
    if (response.status !== 200) return fail(listFailureForStatus(response.status, signed));

    let body: unknown;
    try {
      body = JSON.parse(await readCappedText(response, BLOSSOM_LIST_MAX_BYTES));
    } catch (error) {
      if (error instanceof BlossomListFailure) throw error;
      // Not JSON: often a web page served for a path the server does not know.
      return fail('unsupported');
    }
    if (!Array.isArray(body)) return fail('unsupported');

    const kept = body.slice(0, BLOSSOM_LIST_MAX_ITEMS);
    const blobs = parseBlobList(kept);
    // The cursor is the last hash the server listed, image or not, so no page is skipped.
    const lastHash = kept
      .map((item: unknown) => (item as { sha256?: unknown } | null)?.sha256)
      .findLast(isSha256Hex);
    const morePossible = kept.length >= BLOSSOM_LIST_PAGE_LIMIT;
    return {
      success: true,
      data: { blobs, ...(morePossible && lastHash ? { nextCursor: lastHash } : {}) },
    };
  } catch (error: unknown) {
    if (error instanceof BlossomListFailure) return fail(error.code);
    logService.log(LogLevel.ERROR, '[BEX] blossom.list failed', {
      host: server.hostname,
      error: describeError(error instanceof Error ? error : new Error(String(error))),
    });
    return fail('failed');
  }
}

/** The host and the status, and nothing the server said or the account's key. */
function logListOutcome(host: string, status: number): void {
  logService.log(LogLevel.DEBUG, '[BEX] blossom.list answered', { host, status });
}
