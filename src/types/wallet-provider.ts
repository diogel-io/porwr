/**
 * A wallet Porwr can connect to without the user pasting a connection string (#110).
 *
 * Each provider hosts an `/apps/new` page that takes the public key of a client secret Porwr
 * generated, asks the user to approve it, and posts the wallet service's public details back to the
 * window that opened it (`nwc:success`). This is a convention Alby Hub and Coinos share, not part of
 * NIP-47, so it is modelled per provider rather than assumed for any wallet.
 */
export const WALLET_PROVIDER_IDS = ['alby-hub', 'coinos'] as const;

export type WalletProviderId = (typeof WALLET_PROVIDER_IDS)[number];

/**
 * How the Wallet Management "Connect" action reaches a provider.
 *
 * - `authorize`: open the wallet's `/apps/new` approval page and wait for `nwc:success`.
 * - `paste`: the wallet has no approval page Porwr can open, so the action opens the paste flow
 *   with instructions instead (WC-16). Coinos v3 works this way (diogel-io/workspace#252).
 */
export type WalletConnectMode = 'authorize' | 'paste';

export interface KnownWalletService {
  readonly walletServicePubkey: string;
  readonly relay: string;
}

export interface WalletProvider {
  readonly id: WalletProviderId;
  readonly name: string;
  readonly defaultOrigin: string;
  readonly authorizationPath: string;
  /** Whether the user may point Porwr at their own instance, such as a self-hosted Alby Hub. */
  readonly allowsCustomOrigin: boolean;
  readonly connectMode: WalletConnectMode;
  /**
   * A wallet service whose pubkey and relay are fixed and published. When the popup's message is
   * lost, Porwr can still prove the connection was approved by asking this service directly.
   */
  readonly knownWalletService?: KnownWalletService;
}

/** The relay Coinos serves NWC on, in v2 and in v3. */
export const COINOS_RELAY = 'wss://relay.coinos.io';

/**
 * Coinos v2's single wallet service, which answers every v2 connection. Coinos v3 gives each
 * connection its own service key instead, so there is nothing fixed to probe there.
 */
export const COINOS_V2_WALLET_SERVICE: KnownWalletService = {
  walletServicePubkey: 'ba80990666ef0b6f4ba5059347beb13242921e54669e680064ca755256a1e3a6',
  relay: COINOS_RELAY,
};

export const WALLET_PROVIDERS: Readonly<Record<WalletProviderId, WalletProvider>> = {
  'alby-hub': {
    id: 'alby-hub',
    name: 'Alby Hub',
    defaultOrigin: 'https://my.albyhub.com',
    authorizationPath: '/apps/new',
    allowsCustomOrigin: true,
    connectMode: 'authorize',
  },
  coinos: {
    id: 'coinos',
    name: 'Coinos',
    defaultOrigin: 'https://coinos.io',
    authorizationPath: '/apps/new',
    allowsCustomOrigin: false,
    // Switches to `paste`, without `knownWalletService`, once coinos.io serves v3 (WC-16).
    connectMode: 'authorize',
    knownWalletService: COINOS_V2_WALLET_SERVICE,
  },
};

/**
 * @returns The provider id, or `null` when `input` names no provider Porwr supports.
 */
export function createWalletProviderId(input: unknown): WalletProviderId | null {
  return typeof input === 'string' && (WALLET_PROVIDER_IDS as readonly string[]).includes(input)
    ? (input as WalletProviderId)
    : null;
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!match) {
    return false;
  }
  const a = Number(match[1]);
  const b = Number(match[2]);
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function isPrivateIpv6(host: string): boolean {
  if (!host.startsWith('[') || !host.endsWith(']')) {
    return false;
  }
  const address = host.slice(1, -1);
  if (address === '::1') {
    return true;
  }
  // `URL` serialises IPv6 compressed and lower-case, so the first hextet is everything before the
  // first colon, and is empty when the address starts with `::`.
  const first = Number.parseInt(address.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/**
 * Whether `hostname`, as `URL.hostname` gives it, names a machine on the user's own network:
 * loopback, a single-label `.local` mDNS name such as `umbrel.local`, a `.home.arpa` name, or a
 * private, loopback or link-local IP address (workspace#149).
 *
 * Home servers such as Umbrel serve Alby Hub over plain `http:`, which Porwr accepts only for these.
 */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^[a-z0-9-]+\.local$/.test(host) ||
    host.endsWith('.home.arpa') ||
    isPrivateIpv4(host) ||
    isPrivateIpv6(host)
  );
}

/**
 * Whether Porwr would reach the wallet at `origin` without encryption, so the user should be told.
 */
export function isUnencryptedWalletOrigin(origin: string): boolean {
  try {
    return new URL(origin).protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Resolves the origin Porwr opens and accepts the `nwc:success` message from.
 *
 * A custom origin is honoured only for a provider that allows one, and is reduced to its origin so a
 * path or query in the user's input cannot change where the popup goes. It must be `https:`, or
 * `http:` for a host on the user's own network (`isLocalNetworkHost`), such as a Hub on Umbrel.
 *
 * @returns The origin, or `null` when `customOrigin` is not acceptable for this provider.
 */
export function resolveWalletProviderOrigin(
  provider: WalletProvider,
  customOrigin?: string | null,
): string | null {
  const trimmed = customOrigin?.trim();
  if (!trimmed) {
    return provider.defaultOrigin;
  }
  if (!provider.allowsCustomOrigin) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    const allowedScheme =
      url.protocol === 'https:' || (url.protocol === 'http:' && isLocalNetworkHost(url.hostname));
    return allowedScheme && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

/** The public parts of a connection that say which wallet service it talks to. */
export interface WalletServiceAddress {
  readonly walletServicePubkey: string;
  readonly relays: readonly string[];
}

function normalisedRelay(relay: string): string {
  return relay.trim().toLowerCase().replace(/\/+$/, '');
}

/**
 * Whether a connection talks to Coinos v2's shared wallet service.
 */
export function isCoinosV2Connection(connection: WalletServiceAddress): boolean {
  return (
    connection.walletServicePubkey.toLowerCase() === COINOS_V2_WALLET_SERVICE.walletServicePubkey
  );
}

/**
 * Whether a connection looks like a Coinos v3 one: it uses the Coinos relay, but not the v2 shared
 * wallet service, because v3 gives each connection its own service key.
 *
 * This is a guess from public values: a v3 connection string carries no lud16 or other mark of
 * Coinos, so another wallet on the Coinos relay matches too. That is why the message it selects
 * says "if it's a Coinos wallet". It decides only how a wallet that did not answer is explained
 * to the user (WC-17), never what Porwr sends or accepts.
 */
export function isCoinosV3Connection(connection: WalletServiceAddress): boolean {
  return (
    !isCoinosV2Connection(connection) &&
    connection.relays.some((relay) => normalisedRelay(relay) === COINOS_RELAY)
  );
}

/**
 * Whether Coinos has moved to v3, so its v2 connections may have stopped working (WC-18).
 */
export function isCoinosV2Retired(): boolean {
  return WALLET_PROVIDERS.coinos.connectMode === 'paste';
}

/**
 * What the user is told when a Coinos v3 wallet does not answer (WC-17). Coinos v3 answers NWC
 * requests from the user's own Coinos app, so a closed app is the usual reason. Shown only in
 * Porwr's own pages: a website is never told which wallet the user has (porwr#370).
 */
export const COINOS_APP_NOT_ANSWERING =
  "Your wallet didn't answer. If it's a Coinos wallet, Coinos answers only while its app is open, or with background mode turned on in Coinos. If you were paying, check your wallet before trying again.";

/**
 * What the user is told when a Coinos v2 connection does not answer after Coinos moved to v3
 * (WC-18).
 */
export const COINOS_V2_CONNECTION_RETIRED =
  'This Coinos connection may have stopped working after Coinos moved to its new version. Make a new connection in Coinos and paste it here. If you were paying, check Coinos before trying again.';
