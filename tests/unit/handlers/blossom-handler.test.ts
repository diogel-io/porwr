import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BLOSSOM_AUTH_TTL_SECONDS,
  BLOSSOM_LIST_MAX_BYTES,
  BLOSSOM_LIST_PAGE_LIMIT,
  handleBlossomList,
  handleBlossomUpload,
} from '@/../src-bex/handlers/blossom-handler';
import { logService } from '@/services/log-service';
import { handleVaultGetData, handleVaultIsUnlocked } from '@/../src-bex/handlers/vault-handler';
import { storageService, NOSTR_ACTIVE, BLOSSOM_UPLOAD_STATUS } from '@/services/storage-service';
import { finalizeEvent, getPublicKey } from 'nostr-tools';

// Mock dependencies
vi.mock('@/../src-bex/handlers/vault-handler', () => ({
  handleVaultIsUnlocked: vi.fn(),
  handleVaultGetData: vi.fn(),
}));

vi.mock('@/services/storage-service', () => ({
  storageService: {
    get: vi.fn(),
    set: vi.fn(),
  },
  NOSTR_ACTIVE: 'nostr_active_account',
  BLOSSOM_UPLOAD_STATUS: 'blossom_upload_status',
}));

vi.mock('nostr-tools', () => ({
  finalizeEvent: vi.fn(),
  getPublicKey: vi.fn(),
}));

vi.mock('@noble/hashes/utils.js', () => ({
  hexToBytes: vi.fn((hex) => Buffer.from(hex, 'hex')),
}));

vi.mock('@noble/hashes/sha2.js', () => ({
  sha256: vi.fn(() => new Uint8Array(32)),
}));

vi.mock('@/services/log-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/log-service')>();
  return {
    ...actual,
    logService: {
      ...actual.logService,
      log: vi.fn(),
      logException: vi.fn(),
    },
  };
});

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Mock global atob
global.atob = vi.fn((base64) => Buffer.from(base64, 'base64').toString('binary'));
// Mock global btoa
global.btoa = vi.fn((str) => Buffer.from(str, 'binary').toString('base64'));

describe('BlossomHandler', () => {
  const mockAccount = {
    id: 'test-pubkey',
    alias: 'test-alias',
    createdAt: String(Date.now()),
    account: {
      privkey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    },
  };

  const payload = {
    base64Data: 'SGVsbG8=', // "Hello"
    fileType: 'text/plain',
    blossomServer: 'https://blossom.example.com',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ url: 'https://blossom.example.com/file.txt' }),
      text: () => Promise.resolve(JSON.stringify({ url: 'https://blossom.example.com/file.txt' })),
    });
    vi.mocked(handleVaultIsUnlocked).mockResolvedValue({ success: true, data: true });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    vi.mocked(storageService.get).mockImplementation(((key: string) => {
      if (key === NOSTR_ACTIVE) return Promise.resolve('test-alias');
      return Promise.resolve(null);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any);
    vi.mocked(handleVaultGetData).mockResolvedValue({
      success: true,
      data: {
        vaultData: {
          accounts: [mockAccount],
        },
      },
    });
    vi.mocked(getPublicKey).mockReturnValue('test-pubkey');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(finalizeEvent).mockReturnValue({ id: 'event-id', sig: 'event-sig' } as any);
  });

  it('should upload successfully', async () => {
    const result = await handleBlossomUpload(payload);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toBe('https://blossom.example.com/file.txt');
    }
    expect(mockFetch).toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(storageService.set).toHaveBeenCalledWith(
      BLOSSOM_UPLOAD_STATUS,
      expect.objectContaining({
        uploading: false,
        url: 'https://blossom.example.com/file.txt',
      }),
      'session',
    );
  });

  it('refuses a remote-signer account, signing and sending nothing (#138)', async () => {
    vi.mocked(handleVaultGetData).mockResolvedValue({
      success: true,
      data: {
        vaultData: {
          accounts: [
            {
              id: 'test-pubkey',
              alias: 'test-alias',
              createdAt: String(Date.now()),
              account: {
                type: 'remote',
                nip46: {
                  remoteSignerPubkey: 'cd'.repeat(32),
                  relays: ['wss://relay.example.com'],
                  clientSecret: '11'.repeat(32),
                },
              },
            },
          ],
        },
      },
    });

    const result = await handleBlossomUpload(payload);

    expect(result.success).toBe(false);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(storageService.set).toHaveBeenLastCalledWith(
      BLOSSOM_UPLOAD_STATUS,
      expect.objectContaining({ uploading: false, error: 'failed' }),
      'session',
    );
    // Neither the user's key nor the connection's client key signs an upload token.
    expect(finalizeEvent).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('chooses no account when none is active: nothing is signed, sent or made active (#503)', async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    vi.mocked(storageService.get).mockResolvedValue(null as never);

    const result = await handleBlossomUpload(payload);

    expect(result.success).toBe(false);
    expect(finalizeEvent).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(storageService.set).not.toHaveBeenCalledWith(NOSTR_ACTIVE, expect.anything());
  });

  it('should return error when vault is locked', async () => {
    vi.mocked(handleVaultIsUnlocked).mockResolvedValue({ success: true, data: false });

    const result = await handleBlossomUpload(payload);

    expect(result.success).toBe(false);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(storageService.set).toHaveBeenCalledWith(
      BLOSSOM_UPLOAD_STATUS,
      expect.objectContaining({
        uploading: false,
        error: 'failed',
      }),
      'session',
    );
  });

  it('should handle fetch failure and retry', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Error',
        text: () => Promise.resolve('error'),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ url: 'https://blossom.example.com/retry.txt' }),
        text: () =>
          Promise.resolve(JSON.stringify({ url: 'https://blossom.example.com/retry.txt' })),
      });

    const result = await handleBlossomUpload(payload);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toBe('https://blossom.example.com/retry.txt');
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('should return error when all upload attempts fail', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Error',
      text: () => Promise.resolve('error'),
    });

    const result = await handleBlossomUpload(payload);

    expect(result.success).toBe(false);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(storageService.set).toHaveBeenCalledWith(
      BLOSSOM_UPLOAD_STATUS,
      expect.objectContaining({ uploading: false, error: 'failed' }),
      'session',
    );
  });

  describe('the stored status names a failure, never repeats it (porwr#370)', () => {
    const SERVER_TEXT = 'balance 4200 sats; contact admin@blossom.example.com';
    const refuse = (status: number) =>
      mockFetch.mockResolvedValue({
        ok: false,
        status,
        statusText: 'Refused',
        text: () => Promise.resolve(SERVER_TEXT),
      });
    const storedStatus = () =>
      // eslint-disable-next-line @typescript-eslint/unbound-method
      vi.mocked(storageService.set).mock.calls.at(-1)?.[1] as { error: unknown };

    it.each([
      [413, 'too_large'],
      [401, 'unauthorized'],
      [403, 'unauthorized'],
      [500, 'failed'],
    ])('records an HTTP %i refusal as %s, without the server’s text', async (status, code) => {
      refuse(status);

      const result = await handleBlossomUpload(payload);

      expect(result.success).toBe(false);
      expect(storedStatus().error).toBe(code);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(JSON.stringify(vi.mocked(storageService.set).mock.calls)).not.toContain('admin@');
    });

    it('records a media URL that is not https as not_https', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ url: 'http://blossom.example.com/x.png' })),
      });

      await handleBlossomUpload(payload);

      expect(storedStatus().error).toBe('not_https');
    });

    it('records a network failure as failed', async () => {
      mockFetch.mockRejectedValue(new TypeError('connect ECONNREFUSED 10.0.0.7:443'));

      await handleBlossomUpload(payload);

      expect(storedStatus().error).toBe('failed');
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(JSON.stringify(vi.mocked(storageService.set).mock.calls)).not.toContain('10.0.0.7');
    });
  });

  describe('the account the upload is for (porwr#417)', () => {
    it('uploads when the named account is still the active one', async () => {
      const result = await handleBlossomUpload({ ...payload, accountPubkey: 'test-pubkey' });

      expect(result.success).toBe(true);
      expect(finalizeEvent).toHaveBeenCalledTimes(1);
    });

    it('signs and sends nothing once another account has become active', async () => {
      const result = await handleBlossomUpload({ ...payload, accountPubkey: 'other-pubkey' });

      expect(result.success).toBe(false);
      expect(finalizeEvent).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('BUD-11 authorisation (diogel-io/workspace#142, T21)', () => {
    const tagsOf = (call: number) =>
      (vi.mocked(finalizeEvent).mock.calls[call]![0] as { tags: string[][] }).tags;

    it('signs one kind 24242 token with t, x, size, server and a short expiration', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);

      await handleBlossomUpload(payload);

      expect(finalizeEvent).toHaveBeenCalledTimes(1);
      const template = vi.mocked(finalizeEvent).mock.calls[0]![0] as {
        kind: number;
        content: string;
      };
      expect(template.kind).toBe(24242);
      expect(template.content).toBe('Upload file');
      const tags = tagsOf(0);
      expect(tags).toContainEqual(['t', 'upload']);
      expect(tags).toContainEqual(['x', '0'.repeat(64)]);
      expect(tags).toContainEqual(['size', '5']);
      expect(tags).toContainEqual(['server', 'blossom.example.com']);
      expect(tags).toContainEqual(['expiration', String(1_800_000_000 + BLOSSOM_AUTH_TTL_SECONDS)]);
      expect(tags.map(([name]) => name)).not.toContain('u');
      expect(tags.map(([name]) => name)).not.toContain('method');
      now.mockRestore();
    });

    it('reuses the one token for every endpoint it tries', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Error',
        text: () => Promise.resolve('error'),
      });

      await handleBlossomUpload(payload);

      expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
      expect(finalizeEvent).toHaveBeenCalledTimes(1);
      const headers = mockFetch.mock.calls.map(
        ([, init]) => (init as { headers: Record<string, string> }).headers.Authorization,
      );
      expect(new Set(headers).size).toBe(1);
    });

    it('builds every endpoint from the validated URL, not the raw setting', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Error',
        text: () => Promise.resolve('error'),
      });

      await handleBlossomUpload({ ...payload, blossomServer: '  https://Blossom.Example.COM  ' });

      const urls = mockFetch.mock.calls.map(([url]) => String(url));
      expect(urls[0]).toBe('https://blossom.example.com/upload');
      for (const url of urls) {
        expect(url.startsWith('https://blossom.example.com/')).toBe(true);
      }
    });

    it('fails an upload whose server answers with a non-https media URL', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ url: 'http://blossom.example.com/file.txt' })),
      });

      const result = await handleBlossomUpload(payload);

      expect(result.success).toBe(false);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(storageService.set).toHaveBeenLastCalledWith(
        BLOSSOM_UPLOAD_STATUS,
        expect.objectContaining({
          uploading: false,
          url: null,
          error: expect.stringContaining('https'),
        }),
        'session',
      );
    });

    it('never follows a redirect, which would resend the file elsewhere', async () => {
      await handleBlossomUpload(payload);

      for (const [, init] of mockFetch.mock.calls) {
        expect((init as RequestInit).redirect).toBe('error');
      }
    });

    it('names the server by its lowercase bare hostname', async () => {
      await handleBlossomUpload({ ...payload, blossomServer: 'https://Media.Example.ORG:8443/b/' });

      expect(tagsOf(0)).toContainEqual(['server', 'media.example.org']);
    });

    it.each(['http://blossom.example.com', 'ftp://blossom.example.com', 'not a url'])(
      'refuses %s before signing or sending anything',
      async (blossomServer) => {
        const result = await handleBlossomUpload({ ...payload, blossomServer });

        expect(result.success).toBe(false);
        expect(finalizeEvent).not.toHaveBeenCalled();
        expect(mockFetch).not.toHaveBeenCalled();
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(storageService.set).not.toHaveBeenCalled();
      },
    );
  });
});

describe('handleBlossomList (porwr#483)', () => {
  const PUBKEY = 'a'.repeat(64);
  const SERVER = 'https://blossom.example.com';
  const hash = (n: number) => n.toString(16).padStart(64, '0');
  const descriptor = (n: number, type = 'image/png') => ({
    url: `https://elsewhere.example/${hash(n)}.png`,
    sha256: hash(n),
    size: 1000 + n,
    type,
    uploaded: 1_700_000_000 + n,
  });
  const localAccount = {
    id: PUBKEY,
    alias: 'test-alias',
    createdAt: '0',
    account: { privkey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
  };
  const remoteAccount = {
    id: PUBKEY,
    alias: 'test-alias',
    createdAt: '0',
    account: { type: 'remote', nip46: {} },
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const status = (code: number, body = '') => new Response(body, { status: code });
  const list = (cursor?: string) =>
    handleBlossomList({
      blossomServer: SERVER,
      accountPubkey: PUBKEY,
      ...(cursor ? { cursor } : {}),
    });
  const fetchedUrl = (call: number) => String(mockFetch.mock.calls[call]![0]);
  const fetchedInit = (call: number) => mockFetch.mock.calls[call]![1] as RequestInit;
  const authorizationOf = (call: number) =>
    (fetchedInit(call).headers as Record<string, string>).Authorization;

  const useAccount = (account: unknown) => {
    vi.mocked(handleVaultGetData).mockResolvedValue({
      success: true,
      data: { vaultData: { accounts: [account] } },
    } as never);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    vi.mocked(handleVaultIsUnlocked).mockResolvedValue({ success: true, data: true });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    vi.mocked(storageService.get).mockImplementation(((key: string) =>
      Promise.resolve(key === NOSTR_ACTIVE ? 'test-alias' : null)) as never);
    useAccount(localAccount);
    vi.mocked(getPublicKey).mockReturnValue(PUBKEY);
    vi.mocked(finalizeEvent).mockReturnValue({ id: 'event-id', sig: 'event-sig' } as never);
  });

  it('lists without a token when the server answers without one', async () => {
    mockFetch.mockResolvedValueOnce(json([descriptor(1), descriptor(2, 'video/mp4')]));

    const result = await list();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(fetchedUrl(0)).toBe(`${SERVER}/list/${PUBKEY}?limit=${BLOSSOM_LIST_PAGE_LIMIT}`);
    expect(authorizationOf(0)).toBeUndefined();
    expect(fetchedInit(0).redirect).toBe('error');
    expect(finalizeEvent).not.toHaveBeenCalled();
    // Checked fields only; the descriptor's own url never travels on.
    expect(result).toEqual({
      success: true,
      data: {
        blobs: [
          { sha256: hash(1), type: 'image/png', size: 1001, uploaded: 1_700_000_001 },
          { sha256: hash(2), type: 'video/mp4', size: 1002, uploaded: 1_700_000_002 },
        ],
      },
    });
  });

  it('drops malformed descriptors', async () => {
    mockFetch.mockResolvedValueOnce(
      json([
        descriptor(1),
        { ...descriptor(2), sha256: 'not-a-hash' },
        { ...descriptor(3), size: '12' },
        { ...descriptor(4), uploaded: -1 },
        null,
        'text',
      ]),
    );

    const result = await list();

    expect(result.success && result.data.blobs.map((blob) => blob.sha256)).toEqual([hash(1)]);
  });

  it('sends the cursor, and offers the next page from the last hash of a full page', async () => {
    const page = Array.from({ length: BLOSSOM_LIST_PAGE_LIMIT }, (_, i) =>
      descriptor(i + 10, i === BLOSSOM_LIST_PAGE_LIMIT - 1 ? 'application/pdf' : 'image/png'),
    );
    mockFetch.mockResolvedValueOnce(json(page));

    const result = await list(hash(5));

    expect(fetchedUrl(0)).toContain(`cursor=${hash(5)}`);
    // The last blob listed, even one the gallery leaves out, so nothing is skipped.
    expect(result.success && result.data.nextCursor).toBe(hash(BLOSSOM_LIST_PAGE_LIMIT + 9));
  });

  it('offers no next page after a short page', async () => {
    mockFetch.mockResolvedValueOnce(json([descriptor(1)]));

    const result = await list();

    expect(result.success && result.data.nextCursor).toBeUndefined();
  });

  describe('when the server asks for authorisation (T21)', () => {
    it('signs one list token scoped to the server and expiring, and asks once more', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      mockFetch.mockResolvedValueOnce(status(401)).mockResolvedValueOnce(json([descriptor(1)]));

      const result = await list();

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(finalizeEvent).toHaveBeenCalledTimes(1);
      const template = vi.mocked(finalizeEvent).mock.calls[0]![0] as {
        kind: number;
        content: string;
        tags: string[][];
      };
      expect(template.kind).toBe(24242);
      expect(template.content).toBe('List blobs');
      expect(template.tags).toEqual([
        ['t', 'list'],
        ['server', 'blossom.example.com'],
        ['expiration', String(1_800_000_000 + BLOSSOM_AUTH_TTL_SECONDS)],
      ]);
      expect(authorizationOf(0)).toBeUndefined();
      expect(authorizationOf(1)).toMatch(/^Nostr /);
      expect(fetchedUrl(1)).toBe(fetchedUrl(0));
      expect(fetchedInit(1).redirect).toBe('error');
      now.mockRestore();
    });

    it.each([401, 402, 403])('reports refused when the signed request gets %i', async (code) => {
      mockFetch.mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(code));

      expect(await list()).toMatchObject({ success: false, code: 'refused' });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('signs nothing for a remote-signer account, and says why', async () => {
      useAccount(remoteAccount);
      mockFetch.mockResolvedValueOnce(status(401));

      expect(await list()).toMatchObject({ success: false, code: 'needs_local_key' });
      expect(finalizeEvent).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('lists for a remote-signer account on a server that needs no token', async () => {
      useAccount(remoteAccount);
      mockFetch.mockResolvedValueOnce(json([descriptor(1)]));

      expect(await list()).toMatchObject({ success: true });
    });
  });

  it.each([
    [404, 'unsupported'],
    [405, 'unsupported'],
    [501, 'unsupported'],
    [402, 'refused'],
    [403, 'refused'],
    [500, 'failed'],
    [429, 'failed'],
  ])('reports a %i as %s, without signing', async (code, expected) => {
    mockFetch.mockResolvedValueOnce(status(code, 'contact admin@blossom.example.com'));

    const result = await list();

    expect(result).toEqual({ success: false, error: expected, code: expected });
    expect(finalizeEvent).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('admin@');
  });

  it.each([
    ['a network error', new TypeError('connect ECONNREFUSED 10.0.0.7:443')],
    ['a timeout', new DOMException('The operation was aborted', 'AbortError')],
    ['a refused redirect', new TypeError('unexpected redirect')],
  ])('reports %s as unreachable', async (_name, error) => {
    mockFetch.mockRejectedValueOnce(error);

    const result = await list();

    expect(result).toMatchObject({ success: false, code: 'unreachable' });
    expect(JSON.stringify(result)).not.toContain('10.0.0.7');
  });

  it.each([
    ['a web page', new Response('<html>Not here</html>', { status: 200 })],
    ['an object', json({ blobs: [] })],
  ])('reports %s in place of a list as unsupported', async (_name, response) => {
    mockFetch.mockResolvedValueOnce(response);

    expect(await list()).toMatchObject({ success: false, code: 'unsupported' });
  });

  it('refuses a response larger than the cap', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(`[${' '.repeat(BLOSSOM_LIST_MAX_BYTES)}]`, { status: 200 }),
    );

    expect(await list()).toMatchObject({ success: false, code: 'failed' });
  });

  it.each([
    ['a server that is not https', { blossomServer: 'http://blossom.example.com' }, 'not_https'],
    ['a server that is not a URL', { blossomServer: 'not a url' }, 'not_https'],
    ['a malformed cursor', { cursor: '../../admin' }, 'failed'],
    ['a malformed account', { accountPubkey: 'npub1alice' }, 'failed'],
    ['an account that is not the active one', { accountPubkey: 'b'.repeat(64) }, 'failed'],
  ])('refuses %s before sending anything', async (_name, override, code) => {
    const result = await handleBlossomList({
      blossomServer: SERVER,
      accountPubkey: PUBKEY,
      ...override,
    });

    expect(result).toMatchObject({ success: false, code });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(finalizeEvent).not.toHaveBeenCalled();
  });

  it('refuses while the vault is locked', async () => {
    vi.mocked(handleVaultIsUnlocked).mockResolvedValue({ success: true, data: false });

    expect(await list()).toMatchObject({ success: false, code: 'failed' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('logs the host and status, not the account or the address', async () => {
    mockFetch.mockResolvedValueOnce(json([descriptor(1)]));

    await list();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    const logged = JSON.stringify(vi.mocked(logService.log).mock.calls);
    expect(logged).toContain('blossom.example.com');
    expect(logged).toContain('200');
    expect(logged).not.toContain(PUBKEY);
  });
});
