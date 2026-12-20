/**
 * Asks one Blossom server which BUDs it supports (porwr#497).
 *
 * Blossom has no server-information document. BUD-01 defines feature discovery instead: `OPTIONS`
 * on an endpoint path, answered with an `Allow` header naming the methods the server supports
 * there. Few servers send it yet, so where it is missing two header-less `HEAD` requests decide
 * BUD-06 and BUD-05, and every other BUD stays `unknown`.
 *
 * The probe is unauthenticated and names nobody: no `Authorization`, no cookies, no account public
 * key (the hash and pubkey paths use a fixed placeholder), no request body, and no response body
 * is read. A redirect is refused, so a server cannot point the probe at another host.
 */
import type {
  BlossomBud,
  BlossomCapabilities,
  BlossomCapabilityState,
  BlossomProbeErrorCode,
} from '@/types/blossom-server';

export const BLOSSOM_PROBE_TIMEOUT_MS = 5_000;

export const BLOSSOM_BUDS: readonly BlossomBud[] = [
  'BUD-02',
  'BUD-04',
  'BUD-05',
  'BUD-06',
  'BUD-09',
  'BUD-12',
  'BUD-13',
];

/** Stands in for a blob hash or a public key, so a probe never carries a real one. */
const PLACEHOLDER = '0'.repeat(64);

/**
 * The answers to a header-less `HEAD /upload` or `HEAD /media` that only a server implementing
 * the endpoint gives: it accepted the check, asked for authorisation or payment, or refused the
 * missing headers by name. Servers answer a path they do not know with 400 as often as 404, so no
 * other status says anything either way.
 */
const HEAD_SUPPORTED_STATUSES: ReadonlySet<number> = new Set([
  200, 204, 401, 402, 403, 411, 413, 415,
]);

export function unknownCapabilities(): BlossomCapabilities {
  return {
    'BUD-02': 'unknown',
    'BUD-04': 'unknown',
    'BUD-05': 'unknown',
    'BUD-06': 'unknown',
    'BUD-09': 'unknown',
    'BUD-12': 'unknown',
    'BUD-13': 'unknown',
  };
}

/** One request that sends nothing but its method and path, or null if no answer could be read. */
async function ask(method: 'OPTIONS' | 'HEAD', url: string): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BLOSSOM_PROBE_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
  } catch {
    // A network error, the timeout, a refused redirect, or a reply the browser's CORS check hid.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The methods an `OPTIONS` reply's `Allow` header names, or null when it names none. */
function allowedMethods(response: Response | null): ReadonlySet<string> | null {
  if (!response || (response.status !== 200 && response.status !== 204)) return null;
  const allow = response.headers?.get?.('allow');
  if (typeof allow !== 'string') return null;
  const methods = allow
    .split(',')
    .map((method) => method.trim().toUpperCase())
    .filter((method) => /^[A-Z]+$/.test(method));
  return methods.length > 0 ? new Set(methods) : null;
}

const stateOf = (methods: ReadonlySet<string> | null, method: string): BlossomCapabilityState =>
  methods ? (methods.has(method) ? 'supported' : 'unsupported') : 'unknown';

/** BUD-12 is two endpoints; a server with either supports part of it. */
function combine(a: BlossomCapabilityState, b: BlossomCapabilityState): BlossomCapabilityState {
  if (a === 'supported' || b === 'supported') return 'supported';
  if (a === 'unsupported' && b === 'unsupported') return 'unsupported';
  return 'unknown';
}

/**
 * Probes `serverUrl`, which the caller has already checked with `normalizeBlossomServer`.
 * Returns null when no request got a readable answer: the server could not be checked.
 */
export async function probeBlossomServer(serverUrl: string): Promise<BlossomCapabilities | null> {
  const paths = [
    '/upload',
    '/media',
    '/mirror',
    '/report',
    `/${PLACEHOLDER}`,
    `/list/${PLACEHOLDER}`,
  ] as const;
  const replies = await Promise.all(paths.map((path) => ask('OPTIONS', `${serverUrl}${path}`)));
  let answered = replies.some((reply) => reply !== null);
  const [upload, media, mirror, report, blob, list] = replies.map(allowedMethods);

  const capabilities: BlossomCapabilities = {
    'BUD-02': stateOf(upload ?? null, 'PUT'),
    'BUD-04': stateOf(mirror ?? null, 'PUT'),
    'BUD-05': stateOf(media ?? null, 'PUT'),
    'BUD-06': stateOf(upload ?? null, 'HEAD'),
    'BUD-09': stateOf(report ?? null, 'PUT'),
    'BUD-12': combine(stateOf(blob ?? null, 'DELETE'), stateOf(list ?? null, 'GET')),
    'BUD-13': stateOf(blob ?? null, 'PUT'),
  };

  const fallbacks: Array<[BlossomBud, string]> = [];
  if (capabilities['BUD-06'] === 'unknown') fallbacks.push(['BUD-06', '/upload']);
  if (capabilities['BUD-05'] === 'unknown') fallbacks.push(['BUD-05', '/media']);
  await Promise.all(
    fallbacks.map(async ([bud, path]) => {
      const reply = await ask('HEAD', `${serverUrl}${path}`);
      if (!reply) return;
      answered = true;
      if (HEAD_SUPPORTED_STATUSES.has(reply.status)) capabilities[bud] = 'supported';
    }),
  );

  return answered ? capabilities : null;
}

const CAPABILITY_STATES: ReadonlySet<string> = new Set(['supported', 'unsupported', 'unknown']);

/** `value` as a capability map with every BUD present and nothing else, or null. */
export function parseBlossomCapabilities(value: unknown): BlossomCapabilities | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const capabilities = unknownCapabilities();
  for (const bud of BLOSSOM_BUDS) {
    const state = record[bud];
    if (typeof state !== 'string' || !CAPABILITY_STATES.has(state)) return null;
    capabilities[bud] = state as BlossomCapabilityState;
  }
  return capabilities;
}

const PROBE_ERROR_CODES: ReadonlySet<string> = new Set<BlossomProbeErrorCode>([
  'not_https',
  'unknown_server',
  'unreachable',
  'failed',
]);

export const isBlossomProbeErrorCode = (value: unknown): value is BlossomProbeErrorCode =>
  typeof value === 'string' && PROBE_ERROR_CODES.has(value);
