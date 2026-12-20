/**
 * The Blossom server browser's background actions (porwr#497). Only Porwr's own pages reach
 * them: none is on the page allowlist.
 */
import {
  freshCapabilities,
  getBlossomDiscoveryState,
  getBlossomServer,
  isBlossomDiscoveryRunning,
  listBlossomServers,
  loadSeedBlossomServers,
  saveBlossomCapabilities,
} from '@/services/blossom-server-catalog';
import { startBlossomCatalogRefresh } from '@/services/blossom-server-browser-orchestrator';
import { probeBlossomServer } from '@/services/blossom-server-probe';
import { normalizeBlossomServer } from '@/services/blossom-server';
import { logService, LogLevel } from '@/services/log-service';
import type {
  BlossomCapabilities,
  BlossomDiscoveryState,
  BlossomProbeErrorCode,
  BlossomServerCatalogEntry,
} from '@/types/blossom-server';
import type { HandlerResult } from '../types/background';

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Error');

/** The catalogue, with the bundled servers in place. Contacts nothing. */
export async function handleBlossomBrowserList(): Promise<
  HandlerResult<BlossomServerCatalogEntry[]>
> {
  try {
    await loadSeedBlossomServers();
    return { success: true, data: await listBlossomServers() };
  } catch (error) {
    logService.log(LogLevel.ERROR, '[BlossomBrowserHandler] Failed to list servers', {
      error: errorName(error),
    });
    return { success: false, error: 'Could not read the Blossom server catalogue' };
  }
}

export async function handleBlossomBrowserGetStatus(): Promise<
  HandlerResult<BlossomDiscoveryState | null>
> {
  try {
    const state = await getBlossomDiscoveryState();
    // A run a stopped worker left marked in progress is reported as over.
    return {
      success: true,
      data: state && { ...state, isDiscoveryInProgress: isBlossomDiscoveryRunning(state) },
    };
  } catch (error) {
    logService.log(LogLevel.ERROR, '[BlossomBrowserHandler] Failed to read discovery status', {
      error: errorName(error),
    });
    return { success: false, error: 'Could not read the Blossom discovery status' };
  }
}

/**
 * Starts reading published lists when they are stale, or now with `force`. Answers once the run
 * is marked in progress, with whether one is under way; the page polls the status to follow it.
 */
export async function handleBlossomBrowserRefresh(payload?: {
  force?: boolean;
}): Promise<HandlerResult<boolean>> {
  try {
    return { success: true, data: await startBlossomCatalogRefresh(payload?.force === true) };
  } catch (error) {
    logService.log(LogLevel.ERROR, '[BlossomBrowserHandler] Refresh failed', {
      error: errorName(error),
    });
    return { success: false, error: 'Could not refresh the Blossom server catalogue' };
  }
}

export type BlossomProbeHandlerResult = HandlerResult<{
  capabilities: BlossomCapabilities;
  checkedAt: number;
}>;

/** One probe per server at a time, however many times the page asks while it runs. */
const probesInFlight = new Map<string, Promise<BlossomProbeHandlerResult>>();

/**
 * Probes one server for the BUDs it supports, or answers from the last probe while it is recent.
 *
 * The server must be `https:` and already in the catalogue, so this action cannot be used to send
 * a request to a host the catalogue's checks would have refused. The answer is a capability map
 * or a code, never anything the server said.
 */
export async function handleBlossomBrowserProbe(payload: {
  blossomServer?: unknown;
}): Promise<BlossomProbeHandlerResult> {
  const fail = (code: BlossomProbeErrorCode): BlossomProbeHandlerResult => ({
    success: false,
    error: code,
    code,
  });

  const server = normalizeBlossomServer(
    typeof payload?.blossomServer === 'string' ? payload.blossomServer : '',
  );
  if (!server.valid || !server.url || !server.hostname) return fail('not_https');
  const { url, hostname } = server;

  const running = probesInFlight.get(url);
  if (running) return running;

  const probe = (async (): Promise<BlossomProbeHandlerResult> => {
    try {
      const entry = await getBlossomServer(url);
      if (!entry) return fail('unknown_server');

      const cached = freshCapabilities(entry);
      if (cached) return { success: true, data: cached };

      const capabilities = await probeBlossomServer(url);
      logService.log(LogLevel.DEBUG, '[BEX] blossom.browser.probe answered', {
        host: hostname,
        checked: capabilities !== null,
      });
      if (!capabilities) return fail('unreachable');

      const checkedAt = Date.now();
      await saveBlossomCapabilities(url, capabilities, checkedAt);
      return { success: true, data: { capabilities, checkedAt } };
    } catch (error) {
      logService.log(LogLevel.ERROR, '[BEX] blossom.browser.probe failed', {
        host: hostname,
        error: errorName(error),
      });
      return fail('failed');
    }
  })();

  probesInFlight.set(url, probe);
  try {
    return await probe;
  } finally {
    probesInFlight.delete(url);
  }
}
