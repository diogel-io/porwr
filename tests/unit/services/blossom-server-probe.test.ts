import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  BLOSSOM_PROBE_TIMEOUT_MS,
  isBlossomProbeErrorCode,
  parseBlossomCapabilities,
  probeBlossomServer,
  unknownCapabilities,
} from '@/services/blossom-server-probe';

const SERVER = 'https://blossom.example';
const ZERO = '0'.repeat(64);

type Reply = { status: number; allow?: string } | 'fail';

/** Answers each `METHOD path` from `replies`; anything not listed fails as a network error would. */
function serve(replies: Record<string, Reply>) {
  const fetchMock = vi.fn((input: string, init: RequestInit) => {
    const path = input.slice(SERVER.length);
    const reply = replies[`${init.method} ${path}`] ?? 'fail';
    if (reply === 'fail') return Promise.reject(new TypeError('Failed to fetch'));
    const headers = new Headers(reply.allow === undefined ? {} : { Allow: reply.allow });
    return Promise.resolve({ status: reply.status, headers } as Response);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('probeBlossomServer', () => {
  it('reads BUD-01 feature discovery from the Allow header of each endpoint', async () => {
    const fetchMock = serve({
      'OPTIONS /upload': { status: 204, allow: 'PUT, HEAD, OPTIONS' },
      'OPTIONS /media': { status: 200, allow: 'put,head' },
      'OPTIONS /mirror': { status: 204, allow: 'OPTIONS' },
      'OPTIONS /report': { status: 204, allow: 'PUT' },
      [`OPTIONS /${ZERO}`]: { status: 204, allow: 'GET, HEAD, DELETE' },
      [`OPTIONS /list/${ZERO}`]: { status: 204, allow: 'OPTIONS' },
    });

    expect(await probeBlossomServer(SERVER)).toEqual({
      'BUD-02': 'supported',
      'BUD-04': 'unsupported',
      'BUD-05': 'supported',
      'BUD-06': 'supported',
      'BUD-09': 'supported',
      'BUD-12': 'supported',
      'BUD-13': 'unsupported',
    });
    // Everything was decided by OPTIONS, so no HEAD was sent.
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('reports BUD-12 unsupported only when neither of its endpoints is offered', async () => {
    serve({
      [`OPTIONS /${ZERO}`]: { status: 204, allow: 'GET' },
      [`OPTIONS /list/${ZERO}`]: { status: 204, allow: 'OPTIONS' },
    });
    expect((await probeBlossomServer(SERVER))?.['BUD-12']).toBe('unsupported');

    serve({ [`OPTIONS /${ZERO}`]: { status: 204, allow: 'GET' } });
    expect((await probeBlossomServer(SERVER))?.['BUD-12']).toBe('unknown');
  });

  it('falls back to header-less HEAD requests when the server sends no Allow', async () => {
    const fetchMock = serve({
      'OPTIONS /upload': { status: 204 },
      'OPTIONS /media': { status: 204 },
      'OPTIONS /mirror': { status: 204 },
      'HEAD /upload': { status: 401 },
      'HEAD /media': { status: 400 },
    });

    expect(await probeBlossomServer(SERVER)).toEqual({
      ...unknownCapabilities(),
      'BUD-06': 'supported',
    });
    const heads = fetchMock.mock.calls.filter(([, init]) => init.method === 'HEAD');
    expect(heads.map(([url]) => url)).toEqual([`${SERVER}/upload`, `${SERVER}/media`]);
  });

  it.each([200, 204, 401, 402, 403, 411, 413, 415])(
    'takes a HEAD answer of %i as support',
    async (status) => {
      serve({ 'HEAD /upload': { status }, 'HEAD /media': { status } });
      const capabilities = await probeBlossomServer(SERVER);
      expect(capabilities?.['BUD-06']).toBe('supported');
      expect(capabilities?.['BUD-05']).toBe('supported');
    },
  );

  it.each([400, 404, 405, 429, 500, 501, 503])(
    'learns nothing from a HEAD answer of %i',
    async (status) => {
      serve({ 'HEAD /upload': { status }, 'HEAD /media': { status } });
      expect(await probeBlossomServer(SERVER)).toEqual(unknownCapabilities());
    },
  );

  it('ignores an Allow header on a reply that is not 200 or 204, or that names no method', async () => {
    serve({
      'OPTIONS /upload': { status: 404, allow: 'PUT, HEAD' },
      'OPTIONS /report': { status: 204, allow: ' , ;' },
    });
    expect(await probeBlossomServer(SERVER)).toEqual(unknownCapabilities());
  });

  it('answers null when no request could be read', async () => {
    serve({});
    expect(await probeBlossomServer(SERVER)).toBeNull();
  });

  it('sends nothing that names the user, and refuses redirects', async () => {
    const fetchMock = serve({});
    await probeBlossomServer(SERVER);

    expect(fetchMock).toHaveBeenCalledTimes(8);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url.startsWith(`${SERVER}/`)).toBe(true);
      expect(['OPTIONS', 'HEAD']).toContain(init.method);
      expect(init.redirect).toBe('error');
      expect(init.credentials).toBe('omit');
      expect(init.referrerPolicy).toBe('no-referrer');
      expect(init.headers).toBeUndefined();
      expect(init.body).toBeUndefined();
    }
    // The hash and public-key paths carry a placeholder only.
    const paths = fetchMock.mock.calls.map(([url]) => url.slice(SERVER.length));
    expect(paths).toContain(`/${ZERO}`);
    expect(paths).toContain(`/list/${ZERO}`);
  });

  it('gives up on a server that never answers', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_input: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const probe = probeBlossomServer(SERVER);
    await vi.advanceTimersByTimeAsync(BLOSSOM_PROBE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(BLOSSOM_PROBE_TIMEOUT_MS);

    await expect(probe).resolves.toBeNull();
  });
});

describe('parseBlossomCapabilities', () => {
  it('accepts a complete map and drops anything extra', () => {
    const capabilities = { ...unknownCapabilities(), 'BUD-05': 'supported' };
    expect(parseBlossomCapabilities({ ...capabilities, extra: 'x' })).toEqual(capabilities);
  });

  it.each([null, 'text', {}, { ...unknownCapabilities(), 'BUD-02': 'yes' }])(
    'refuses %j',
    (value) => {
      expect(parseBlossomCapabilities(value)).toBeNull();
    },
  );
});

describe('isBlossomProbeErrorCode', () => {
  it('knows its own codes and nothing else', () => {
    expect(isBlossomProbeErrorCode('unreachable')).toBe(true);
    expect(isBlossomProbeErrorCode('server said no')).toBe(false);
    expect(isBlossomProbeErrorCode(undefined)).toBe(false);
  });
});
