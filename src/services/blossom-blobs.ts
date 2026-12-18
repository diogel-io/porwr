/**
 * The blobs an account keeps on its Blossom server, as the Media gallery shows them (porwr#483).
 *
 * A server's `GET /list/<pubkey>` (BUD-12) answers with blob descriptors. Only the fields the
 * gallery needs are kept, and only once checked: a 64-character hex hash, a type, a size and an
 * upload time. The descriptor's own `url` is never read. A thumbnail's address is built from the
 * configured server and the hash, so an image loads only from that `https:` server (T32).
 */
import { normalizeBlossomServer } from './blossom-server';

export interface BlossomBlob {
  /** The blob's SHA-256, lowercase hex. */
  sha256: string;
  /** Its MIME type, lowercase. */
  type: string;
  /** Its size in bytes. */
  size: number;
  /** When it was uploaded, in Unix seconds. */
  uploaded: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A blob hash as BUD-01 writes it: 64 lowercase hex characters. */
export const isSha256Hex = (value: unknown): value is string =>
  typeof value === 'string' && SHA256_HEX.test(value);

const isWholeNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One descriptor's checked fields, or null when any of them is missing or malformed. */
export function parseBlobDescriptor(value: unknown): BlossomBlob | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { sha256, type, size, uploaded } = record;
  if (!isSha256Hex(sha256) || typeof type !== 'string' || type.length > 255) return null;
  if (!isWholeNonNegative(size) || !isWholeNonNegative(uploaded)) return null;
  return { sha256, type: type.trim().toLowerCase(), size, uploaded };
}

/** Every well-formed descriptor of a list response, in the server's order; the rest are dropped. */
export function parseBlobList(value: unknown): BlossomBlob[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const blob = parseBlobDescriptor(item);
    return blob ? [blob] : [];
  });
}

export const isImageBlob = (blob: BlossomBlob): boolean => blob.type.startsWith('image/');

/** The images among `blobs`, each hash once, newest first. */
export function galleryImages(blobs: readonly BlossomBlob[]): BlossomBlob[] {
  const seen = new Set<string>();
  const images: BlossomBlob[] = [];
  for (const blob of blobs) {
    if (!isImageBlob(blob) || seen.has(blob.sha256)) continue;
    seen.add(blob.sha256);
    images.push(blob);
  }
  // Stable, so blobs uploaded in the same second keep the server's order.
  return images.sort((a, b) => b.uploaded - a.uploaded);
}

/**
 * Where a thumbnail loads from: `<server>/<sha256>` (BUD-01 `GET /<sha256>`).
 *
 * Null unless the server is a valid `https:` Blossom server and the hash is well formed.
 */
export function blobAddress(server: string, sha256: string): string | null {
  const normalized = normalizeBlossomServer(server);
  if (!normalized.valid || !normalized.url || !isSha256Hex(sha256)) return null;
  return `${normalized.url}/${sha256}`;
}

/**
 * Why listing an account's blobs failed, as the background reports it to the page.
 *
 * A code, never the server's own words (as for uploads, porwr#370); the gallery turns it into a
 * message in Porwr's words.
 */
export type BlossomListErrorCode =
  /** The server does not offer `GET /list` (BUD-12 is optional), or answered with no list. */
  | 'unsupported'
  /** The server refused the request, after Porwr signed one where it asked for a signature. */
  | 'refused'
  /** The server could not be reached, took too long, or tried to redirect. */
  | 'unreachable'
  /** The server asks for a signature, and the account's key is with a remote signer. */
  | 'needs_local_key'
  /** The server is not an `https:` Blossom server. */
  | 'not_https'
  | 'failed';

const BLOSSOM_LIST_ERROR_CODES: ReadonlySet<string> = new Set<BlossomListErrorCode>([
  'unsupported',
  'refused',
  'unreachable',
  'needs_local_key',
  'not_https',
  'failed',
]);

export const isBlossomListErrorCode = (value: unknown): value is BlossomListErrorCode =>
  typeof value === 'string' && BLOSSOM_LIST_ERROR_CODES.has(value);

/** One page of a server's list: its checked blobs, and where the next page starts, if any. */
export interface BlossomListPage {
  blobs: BlossomBlob[];
  /** The last listed blob's hash, sent as `cursor` for the next page; absent at the end. */
  nextCursor?: string;
}
