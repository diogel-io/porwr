import type { BlossomServerCatalogEntry } from '@/types/blossom-server';

/** The servers whose hostname or address contains `searchText`, ignoring case. */
export function filterBlossomServers(
  servers: readonly BlossomServerCatalogEntry[],
  searchText: string | null | undefined,
): BlossomServerCatalogEntry[] {
  const search = (searchText ?? '').toLowerCase().trim();
  if (!search) return [...servers];
  return servers.filter(
    (server) =>
      (server.hostname || '').toLowerCase().includes(search) ||
      (server.url || '').toLowerCase().includes(search),
  );
}
