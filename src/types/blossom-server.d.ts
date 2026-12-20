/** The BUDs the Blossom server browser can report on (porwr#497). */
export type BlossomBud = 'BUD-02' | 'BUD-04' | 'BUD-05' | 'BUD-06' | 'BUD-09' | 'BUD-12' | 'BUD-13';

/**
 * What a probe learned about one BUD. `unknown` means the server did not say: most servers
 * publish no feature list, so it is the usual answer, and never proof the BUD is missing.
 */
export type BlossomCapabilityState = 'supported' | 'unsupported' | 'unknown';

export type BlossomCapabilities = Record<BlossomBud, BlossomCapabilityState>;

export interface BlossomServerCatalogEntry {
  /** The server as `normalizeBlossomServer` serialises it: `https:` and no trailing slash. */
  url: string;
  hostname: string;
  /** From the list bundled with Porwr. */
  isSeed: boolean;
  /** Named by a kind 10063 list somebody else published. */
  isDiscovered: boolean;
  /** The last probe's answer, kept for `BLOSSOM_CAPABILITY_TTL_MS`. */
  capabilities?: BlossomCapabilities;
  capabilitiesCheckedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface BlossomDiscoveryState {
  id: string;
  lastDiscoveryAt?: number;
  isDiscoveryInProgress: boolean;
  /** When the run in progress began, so one a stopped worker left behind does not block the next. */
  discoveryStartedAt?: number;
  updatedAt: number;
}

/** Why a probe gave no capabilities. A code, never the server's own words. */
export type BlossomProbeErrorCode = 'not_https' | 'unknown_server' | 'unreachable' | 'failed';

export type BlossomProbeResult =
  | { success: true; capabilities: BlossomCapabilities; checkedAt: number }
  | { success: false; code: BlossomProbeErrorCode };
