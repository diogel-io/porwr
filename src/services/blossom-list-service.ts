/**
 * Lists the active account's blobs on its Blossom server, for the Media gallery (porwr#483).
 *
 * The request runs in the background, which checks the server, signs a `list` token only if the
 * server asks for one, and answers with checked descriptors or a code. Nothing the server said
 * reaches this page.
 */
import { sendBexMessage } from './vault-service';
import {
  isBlossomListErrorCode,
  parseBlobList,
  type BlossomListErrorCode,
  type BlossomListPage,
} from './blossom-blobs';

export type BlossomListResult =
  { ok: true; page: BlossomListPage } | { ok: false; code: BlossomListErrorCode };

export async function listBlossomBlobs(input: {
  server: string;
  pubkey: string;
  cursor?: string;
}): Promise<BlossomListResult> {
  let response: unknown;
  try {
    response = await sendBexMessage('blossom.list', {
      blossomServer: input.server,
      accountPubkey: input.pubkey,
      ...(input.cursor ? { cursor: input.cursor } : {}),
    });
  } catch {
    return { ok: false, code: 'failed' };
  }

  if (typeof response !== 'object' || response === null) return { ok: false, code: 'failed' };
  const record = response as Record<string, unknown>;
  if (record.success === true && Array.isArray(record.blobs)) {
    const nextCursor = typeof record.nextCursor === 'string' ? record.nextCursor : undefined;
    return {
      ok: true,
      page: { blobs: parseBlobList(record.blobs), ...(nextCursor ? { nextCursor } : {}) },
    };
  }
  return { ok: false, code: isBlossomListErrorCode(record.code) ? record.code : 'failed' };
}
