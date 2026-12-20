/**
 * The Blossom server browser's requests to the background (porwr#497). Every answer is checked
 * here, so the modal only ever holds a catalogue entry, a capability map or a code.
 */
import { parseBlossomCapabilities, isBlossomProbeErrorCode } from './blossom-server-probe';
import { sendBexMessage } from './vault-service';
import type {
  BlossomDiscoveryState,
  BlossomProbeResult,
  BlossomServerCatalogEntry,
} from '@/types/blossom-server';

/** The known servers. Contacts no server. */
export async function listBlossomServerCatalog(): Promise<BlossomServerCatalogEntry[]> {
  try {
    const data: unknown = await sendBexMessage('blossom.browser.list');
    return Array.isArray(data) ? (data as BlossomServerCatalogEntry[]) : [];
  } catch {
    return [];
  }
}

/**
 * Asks the background to read published lists again when they are stale, or now with `force`.
 * Resolves true when a read is under way; follow it with `getBlossomDiscoveryStatus`.
 */
export async function refreshBlossomServerCatalog(force = false): Promise<boolean> {
  try {
    return (await sendBexMessage('blossom.browser.refresh', { force })) === true;
  } catch {
    // The list already shown stays; the next opening tries again.
    return false;
  }
}

export async function getBlossomDiscoveryStatus(): Promise<BlossomDiscoveryState | null> {
  try {
    const data: unknown = await sendBexMessage('blossom.browser.getStatus');
    return typeof data === 'object' && data !== null ? (data as BlossomDiscoveryState) : null;
  } catch {
    return null;
  }
}

/** Asks which BUDs `server` supports. Only called when the user opens that server. */
export async function probeBlossomServerCapabilities(server: string): Promise<BlossomProbeResult> {
  let response: unknown;
  try {
    response = await sendBexMessage('blossom.browser.probe', { blossomServer: server });
  } catch {
    return { success: false, code: 'failed' };
  }
  if (typeof response !== 'object' || response === null) return { success: false, code: 'failed' };
  const record = response as Record<string, unknown>;
  if (record.success === true) {
    const capabilities = parseBlossomCapabilities(record.capabilities);
    if (capabilities && typeof record.checkedAt === 'number') {
      return { success: true, capabilities, checkedAt: record.checkedAt };
    }
    return { success: false, code: 'failed' };
  }
  return { success: false, code: isBlossomProbeErrorCode(record.code) ? record.code : 'failed' };
}
