/**
 * Refreshes the Blossom server browser's catalogue (porwr#497), as `RelayBrowserOrchestrator` does
 * for relays: the bundled servers are put in place, then published kind 10063 lists are read when
 * the last read is stale or the user asked. No server is probed here; that happens one server at
 * a time, when the user opens it.
 */
import {
  getBlossomDiscoveryState,
  isBlossomDiscoveryRunning,
  isBlossomDiscoveryStale,
  loadSeedBlossomServers,
  updateBlossomDiscoveryState,
  upsertBlossomServer,
} from './blossom-server-catalog';
import { blossomDiscoveryRelays, discoverBlossomServers } from './blossom-server-discovery';
import { logService, LogLevel } from './log-service';

/** The call deciding whether to start, shared so two callers cannot both start a run. */
let starting: Promise<boolean> | null = null;
/** The run reading published lists, if one is under way in this context. */
let running: Promise<void> | null = null;

async function readPublishedLists(): Promise<void> {
  try {
    const result = await discoverBlossomServers(await blossomDiscoveryRelays());
    for (const server of result.servers) {
      await upsertBlossomServer(server, 'discovery');
    }
    if (result.error) {
      // Not stamped, so the next opening tries again.
      logService.log(LogLevel.WARN, '[BlossomServerBrowser] Discovery failed', {
        error: result.error,
      });
    } else {
      await updateBlossomDiscoveryState({ lastDiscoveryAt: Date.now() });
    }
  } catch (error) {
    logService.log(LogLevel.ERROR, '[BlossomServerBrowser] Refresh failed', {
      error: error instanceof Error ? error.name : 'Error',
    });
  } finally {
    await updateBlossomDiscoveryState({ isDiscoveryInProgress: false }).catch(() => undefined);
  }
}

async function begin(force: boolean): Promise<boolean> {
  if (running) return true;
  const state = await getBlossomDiscoveryState();
  if (isBlossomDiscoveryRunning(state)) return true;

  await loadSeedBlossomServers();
  if (!force && !isBlossomDiscoveryStale(state)) return false;

  // Marked before this resolves, so a caller that then reads the status sees the run.
  await updateBlossomDiscoveryState({
    isDiscoveryInProgress: true,
    discoveryStartedAt: Date.now(),
  });
  running = readPublishedLists().finally(() => {
    running = null;
  });
  return true;
}

/**
 * Starts reading published lists when the last read is stale, or now with `force`.
 * Resolves once the run is marked in progress, with whether one is under way; the run itself
 * carries on afterwards.
 */
export function startBlossomCatalogRefresh(force = false): Promise<boolean> {
  starting ??= begin(force).finally(() => {
    starting = null;
  });
  return starting;
}

/** Test seam: resolves when the run under way, if any, has finished. */
export function blossomCatalogRefreshFinished(): Promise<void> {
  return running ?? Promise.resolve();
}
