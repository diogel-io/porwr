import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sendBexMessageMock } = vi.hoisted(() => ({ sendBexMessageMock: vi.fn() }));

vi.mock('@/services/vault-service', () => ({ sendBexMessage: sendBexMessageMock }));

import { listBlossomBlobs } from '@/services/blossom-list-service';

/** The Media gallery's call to the background (porwr#483). */

const PUBKEY = 'a'.repeat(64);
const HASH = 'b'.repeat(64);
const BLOB = { sha256: HASH, type: 'image/png', size: 10, uploaded: 1 };

beforeEach(() => {
  sendBexMessageMock.mockReset();
});

describe('listBlossomBlobs', () => {
  it('asks the background for one page, with the cursor when there is one', async () => {
    sendBexMessageMock.mockResolvedValue({ success: true, blobs: [BLOB], nextCursor: HASH });

    const result = await listBlossomBlobs({
      server: 'https://blossom.example.com',
      pubkey: PUBKEY,
      cursor: HASH,
    });

    expect(sendBexMessageMock).toHaveBeenCalledWith('blossom.list', {
      blossomServer: 'https://blossom.example.com',
      accountPubkey: PUBKEY,
      cursor: HASH,
    });
    expect(result).toEqual({ ok: true, page: { blobs: [BLOB], nextCursor: HASH } });
  });

  it('sends no cursor for the first page', async () => {
    sendBexMessageMock.mockResolvedValue({ success: true, blobs: [] });

    const result = await listBlossomBlobs({
      server: 'https://blossom.example.com',
      pubkey: PUBKEY,
    });

    expect(sendBexMessageMock.mock.calls[0]![1]).not.toHaveProperty('cursor');
    expect(result).toEqual({ ok: true, page: { blobs: [] } });
  });

  it('checks the blobs again on this side', async () => {
    sendBexMessageMock.mockResolvedValue({
      success: true,
      blobs: [BLOB, { sha256: 'x', type: 'image/png', size: 1, uploaded: 1 }],
    });

    const result = await listBlossomBlobs({ server: 'https://s.example', pubkey: PUBKEY });

    expect(result).toEqual({ ok: true, page: { blobs: [BLOB] } });
  });

  it('passes a known failure code through', async () => {
    sendBexMessageMock.mockResolvedValue({ success: false, code: 'unsupported' });

    expect(await listBlossomBlobs({ server: 'https://s.example', pubkey: PUBKEY })).toEqual({
      ok: false,
      code: 'unsupported',
    });
  });

  it.each([
    ['an unknown code', { success: false, code: 'Server on fire' }],
    ['no answer', undefined],
    ['a malformed answer', { success: true, blobs: 'none' }],
  ])('reads %s as failed', async (_name, answer) => {
    sendBexMessageMock.mockResolvedValue(answer);

    expect(await listBlossomBlobs({ server: 'https://s.example', pubkey: PUBKEY })).toEqual({
      ok: false,
      code: 'failed',
    });
  });

  it('reads a background that did not answer as failed', async () => {
    sendBexMessageMock.mockRejectedValue(new Error('Background did not respond'));

    expect(await listBlossomBlobs({ server: 'https://s.example', pubkey: PUBKEY })).toEqual({
      ok: false,
      code: 'failed',
    });
  });
});
