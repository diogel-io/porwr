import { describe, it, expect } from 'vitest';
import { filterBlossomServers } from '@/utils/blossom-server-filters';
import type { BlossomServerCatalogEntry } from '@/types/blossom-server';

const entry = (hostname: string): BlossomServerCatalogEntry => ({
  url: `https://${hostname}`,
  hostname,
  isSeed: false,
  isDiscovered: true,
  createdAt: 1,
  updatedAt: 1,
});

const servers = [entry('blossom.primal.net'), entry('media.example'), entry('cdn.example')];

describe('filterBlossomServers', () => {
  it('returns every server for an empty search', () => {
    expect(filterBlossomServers(servers, '')).toEqual(servers);
    expect(filterBlossomServers(servers, '   ')).toEqual(servers);
    expect(filterBlossomServers(servers, null)).toEqual(servers);
    expect(filterBlossomServers(servers, undefined)).not.toBe(servers);
  });

  it('matches the hostname or the address, ignoring case', () => {
    expect(filterBlossomServers(servers, 'PRIMAL').map((s) => s.hostname)).toEqual([
      'blossom.primal.net',
    ]);
    expect(filterBlossomServers(servers, 'https://cdn')).toHaveLength(1);
    expect(filterBlossomServers(servers, '.example')).toHaveLength(2);
    expect(filterBlossomServers(servers, 'nothing')).toEqual([]);
  });

  it('copes with an entry missing a field', () => {
    const broken = { url: 'https://x.example' } as BlossomServerCatalogEntry;
    expect(filterBlossomServers([broken], 'x.example')).toEqual([broken]);
    expect(filterBlossomServers([{} as BlossomServerCatalogEntry], 'x')).toEqual([]);
  });
});
