import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { isProxy } from 'vue';
import useSettingsStore, { RemoteImagesSignalError } from '@/stores/settings-store';
import {
  NETWORK_SETTINGS_CHANGED_KEY,
  QUICK_PUBLISH_CLIENT_TAG,
  REMOTE_IMAGES_CHANGED_KEY,
  storageService,
} from '@/services/storage-service';
import {
  getStoredProfileSearchRelays,
  setStoredProfileSearchRelays,
} from '@/services/profile-search-relay-settings-service';
import { RELAY_SEEDS } from '@/data/relay-seeds';
import { logService } from '@/services/log-service';
import { PROFILE_SEARCH_RELAY_SEEDS } from '@/data/profile-search-relay-seeds';
import {
  PROTECTED_BLOSSOM_SERVER,
  PROTECTED_FALLBACK_RELAYS,
  PROTECTED_LOAD_REMOTE_IMAGES,
} from '@/services/protected-settings-keys';
import { protectedStore } from '../mocks/protected-settings';

// Mock storage service
vi.mock('@/services/storage-service', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    storageService: {
      getMultiple: vi.fn(),
      set: vi.fn(),
      onChanged: vi.fn(),
    },
  };
});

vi.mock('@/services/profile-search-relay-settings-service', () => ({
  getStoredProfileSearchRelays: vi.fn(),
  setStoredProfileSearchRelays: vi.fn(),
}));

describe('SettingsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    protectedStore.clear();
    vi.mocked(storageService.getMultiple).mockResolvedValue({});
    vi.mocked(getStoredProfileSearchRelays).mockResolvedValue(undefined);
  });

  const DEFAULT_FALLBACK_RELAYS = RELAY_SEEDS;
  const DEFAULT_PROFILE_SEARCH_RELAYS = PROFILE_SEARCH_RELAY_SEEDS;

  it('should initialize with seeded default fallback relays', () => {
    const store = useSettingsStore();
    expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);
  });

  it('should initialize with seeded default profile search relays', () => {
    const store = useSettingsStore();
    expect(store.profileSearchRelays).toEqual(DEFAULT_PROFILE_SEARCH_RELAYS);
  });

  it('leaves relay.nostr.band out of both default lists, as it no longer answers (#267)', () => {
    const store = useSettingsStore();
    expect(store.fallbackRelays).not.toContain('wss://relay.nostr.band');
    expect(store.profileSearchRelays).not.toContain('wss://relay.nostr.band');
  });

  it('should read stored fallback relays during getSettings', async () => {
    const storedRelays = ['wss://my-relay.com'];
    /* eslint-disable @typescript-eslint/unbound-method */
    protectedStore.set(PROTECTED_FALLBACK_RELAYS, storedRelays);

    const store = useSettingsStore();
    await store.getSettings();

    expect(store.fallbackRelays).toEqual(storedRelays);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('takes neither the relays nor the Blossom server from chrome.storage.local', async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    vi.mocked(storageService.getMultiple).mockResolvedValue({
      'nostr:fallback-relays': ['wss://planted.example'],
      'nostr:blossom-server': 'https://planted.example',
    });

    const store = useSettingsStore();
    await store.getSettings();

    expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);
    expect(store.blossomServer).toBe('https://blossom.primal.net');
  });

  it('reads both again from the protected store when another surface signals a change', async () => {
    const store = useSettingsStore();
    store.listenToStorageChanges();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const listener = vi.mocked(storageService.onChanged).mock.calls[0]![0];
    protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['wss://chosen.example']);
    protectedStore.set(PROTECTED_BLOSSOM_SERVER, 'https://chosen.example');

    // The old keys changing does nothing; the signal's own value is never used.
    listener(
      {
        'nostr:fallback-relays': { newValue: ['wss://planted.example'] },
        'nostr:blossom-server': { newValue: 'https://planted.example' },
      },
      'local',
    );
    await Promise.resolve();
    expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);

    listener({ [NETWORK_SETTINGS_CHANGED_KEY]: { newValue: ['wss://planted.example'] } }, 'local');

    await vi.waitFor(() => expect(store.fallbackRelays).toEqual(['wss://chosen.example']));
    expect(store.blossomServer).toBe('https://chosen.example');
  });

  it('should read stored profile search relays during getSettings', async () => {
    const storedRelays = ['wss://profiles.example.com/'];
    /* eslint-disable @typescript-eslint/unbound-method */
    protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['wss://my-relay.com']);
    vi.mocked(storageService.getMultiple).mockResolvedValue({});
    vi.mocked(getStoredProfileSearchRelays).mockResolvedValue(storedRelays);

    const store = useSettingsStore();
    await store.getSettings();

    expect(store.profileSearchRelays).toEqual(['wss://profiles.example.com']);
    expect(getStoredProfileSearchRelays).toHaveBeenCalled();
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('should survive repeated reads without mutation', async () => {
    const storedRelays = ['wss://my-relay.com'];
    /* eslint-disable @typescript-eslint/unbound-method */
    protectedStore.set(PROTECTED_FALLBACK_RELAYS, storedRelays);

    const store = useSettingsStore();
    await store.getSettings();
    expect(store.fallbackRelays).toEqual(storedRelays);

    // Second read
    await store.getSettings();
    expect(store.fallbackRelays).toEqual(storedRelays);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('should handle empty or invalid stored values safely', async () => {
    /* eslint-disable @typescript-eslint/unbound-method */
    protectedStore.set(PROTECTED_FALLBACK_RELAYS, []); // Empty list
    vi.mocked(storageService.getMultiple).mockResolvedValue({});

    const store = useSettingsStore();
    await store.getSettings();

    // Should keep default if stored is empty (as per implementation logic)
    expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);

    protectedStore.set(PROTECTED_FALLBACK_RELAYS, null); // Invalid value
    vi.mocked(storageService.getMultiple).mockResolvedValue({});

    await store.getSettings();
    expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('should handle empty profile search relay storage by using defaults', async () => {
    /* eslint-disable @typescript-eslint/unbound-method */
    protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['wss://my-relay.com']);
    vi.mocked(storageService.getMultiple).mockResolvedValue({});
    vi.mocked(getStoredProfileSearchRelays).mockResolvedValue([]);

    const store = useSettingsStore();
    await store.getSettings();

    expect(store.profileSearchRelays).toEqual(DEFAULT_PROFILE_SEARCH_RELAYS);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('should update storage when setting fallback relays', async () => {
    const store = useSettingsStore();
    const newRelays = ['wss://new-relay.com'];

    await store.setFallbackRelays(newRelays);

    expect(store.fallbackRelays).toEqual(newRelays);
    /* eslint-disable @typescript-eslint/unbound-method */
    expect(protectedStore.get(PROTECTED_FALLBACK_RELAYS)).toEqual(newRelays);
    // Other surfaces are told to read again by a signal that carries a time, never the relays.
    expect(storageService.set).toHaveBeenCalledWith(
      NETWORK_SETTINGS_CHANGED_KEY,
      expect.any(Number),
    );
    expect(storageService.set).toHaveBeenCalledTimes(1);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('should handle empty input for setFallbackRelays by reverting to defaults', async () => {
    const store = useSettingsStore();
    await store.setFallbackRelays([]);

    expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);
    /* eslint-disable @typescript-eslint/unbound-method */
    expect(protectedStore.get(PROTECTED_FALLBACK_RELAYS)).toEqual(DEFAULT_FALLBACK_RELAYS);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('should update storage when setting profile search relays', async () => {
    const store = useSettingsStore();
    const newRelays = ['wss://profiles.example.com/'];

    await store.setProfileSearchRelays(newRelays);

    expect(store.profileSearchRelays).toEqual(['wss://profiles.example.com']);
    /* eslint-disable @typescript-eslint/unbound-method */
    expect(setStoredProfileSearchRelays).toHaveBeenCalledWith(['wss://profiles.example.com']);
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  it('stores profile search relays as a plain array IndexedDB can clone (#263)', async () => {
    const store = useSettingsStore();

    await store.setProfileSearchRelays(['wss://profiles.example.com/']);
    await store.setProfileSearchRelays([]);

    const written = vi.mocked(setStoredProfileSearchRelays).mock.calls.map(([relays]) => relays);
    expect(written).toEqual([['wss://profiles.example.com'], DEFAULT_PROFILE_SEARCH_RELAYS]);
    expect(written.some((relays) => isProxy(relays))).toBe(false);
  });

  it('should add and remove profile search relays', async () => {
    const store = useSettingsStore();

    await store.addProfileSearchRelay('wss://profiles.example.com/');
    expect(store.profileSearchRelays).toContain('wss://profiles.example.com');

    await store.removeProfileSearchRelay('wss://profiles.example.com');
    expect(store.profileSearchRelays).not.toContain('wss://profiles.example.com');
  });

  describe('the Quick Publish client tag setting (#226)', () => {
    /* eslint-disable @typescript-eslint/unbound-method */
    it('is on by default, and stays on when nothing is stored', async () => {
      const store = useSettingsStore();
      expect(store.quickPublishClientTag).toBe(true);

      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      await store.getSettings();

      expect(store.quickPublishClientTag).toBe(true);
      expect(storageService.getMultiple).toHaveBeenCalledWith(
        expect.arrayContaining([QUICK_PUBLISH_CLIENT_TAG]),
      );
    });

    it('reads a stored false as off, and anything else as on', async () => {
      const store = useSettingsStore();

      vi.mocked(storageService.getMultiple).mockResolvedValue({
        [QUICK_PUBLISH_CLIENT_TAG]: false,
      });
      await store.getSettings();
      expect(store.quickPublishClientTag).toBe(false);

      vi.mocked(storageService.getMultiple).mockResolvedValue({ [QUICK_PUBLISH_CLIENT_TAG]: true });
      await store.getSettings();
      expect(store.quickPublishClientTag).toBe(true);
    });

    it('stores the choice so it survives a restart', async () => {
      const store = useSettingsStore();

      await store.setQuickPublishClientTag(false);

      expect(store.quickPublishClientTag).toBe(false);
      expect(storageService.set).toHaveBeenCalledWith(QUICK_PUBLISH_CLIENT_TAG, false);
    });

    it('follows a change made in another surface', () => {
      const store = useSettingsStore();
      store.listenToStorageChanges();
      const listener = vi.mocked(storageService.onChanged).mock.calls[0]![0];

      listener({ [QUICK_PUBLISH_CLIENT_TAG]: { newValue: false } }, 'local');
      expect(store.quickPublishClientTag).toBe(false);

      listener({ [QUICK_PUBLISH_CLIENT_TAG]: { newValue: true } }, 'local');
      expect(store.quickPublishClientTag).toBe(true);
    });
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  describe('the load remote images setting (diogel-io/workspace#148, T32)', () => {
    /* eslint-disable @typescript-eslint/unbound-method */
    beforeEach(() => {
      protectedStore.delete(PROTECTED_LOAD_REMOTE_IMAGES);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
    });

    it('is on by default, and stays on when nothing is stored', async () => {
      const store = useSettingsStore();
      expect(store.loadRemoteImages).toBe(true);

      await store.getSettings();

      expect(store.loadRemoteImages).toBe(true);
    });

    it('reads a stored false as off, and anything else as on', async () => {
      const store = useSettingsStore();

      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, false);
      await store.getSettings();
      expect(store.loadRemoteImages).toBe(false);

      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, 'false');
      await store.getSettings();
      expect(store.loadRemoteImages).toBe(true);
    });

    it('stores the choice in the protected store, and signals it without its value', async () => {
      const store = useSettingsStore();

      await store.setLoadRemoteImages(false);

      expect(store.loadRemoteImages).toBe(false);
      expect(protectedStore.get(PROTECTED_LOAD_REMOTE_IMAGES)).toBe(false);
      // Content-script storage gets only a timestamp, so the other surfaces know to re-read.
      expect(storageService.set).toHaveBeenCalledTimes(1);
      expect(storageService.set).toHaveBeenCalledWith(
        REMOTE_IMAGES_CHANGED_KEY,
        expect.any(Number),
      );
    });

    it('follows a change made in another surface, reading the protected store', async () => {
      const store = useSettingsStore();
      store.listenToStorageChanges();
      const listener = vi.mocked(storageService.onChanged).mock.calls[0]![0];

      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, false);
      listener({ [REMOTE_IMAGES_CHANGED_KEY]: { newValue: 1 } }, 'local');
      await vi.waitFor(() => expect(store.loadRemoteImages).toBe(false));

      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, true);
      listener({ [REMOTE_IMAGES_CHANGED_KEY]: { newValue: 2 } }, 'local');
      await vi.waitFor(() => expect(store.loadRemoteImages).toBe(true));
    });

    it('holds images back, without throwing, when the protected read fails', async () => {
      const store = useSettingsStore();
      store.listenToStorageChanges();
      const listener = vi.mocked(storageService.onChanged).mock.calls[0]![0];
      expect(store.loadRemoteImages).toBe(true);

      // A value the protected store cannot hand back, so the read rejects.
      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, () => undefined);
      listener({ [REMOTE_IMAGES_CHANGED_KEY]: { newValue: 3 } }, 'local');

      await vi.waitFor(() => expect(store.loadRemoteImages).toBe(false));
      expect(store.loadRemoteImagesRead).toBe(true);
      await expect(store.getSettings()).resolves.toBeUndefined();
      expect(store.loadRemoteImages).toBe(false);
    });

    it('makes one read for callers that ask at the same time', async () => {
      const store = useSettingsStore();
      const get = vi.spyOn(protectedStore, 'get');

      await Promise.all([store.refreshLoadRemoteImages(), store.refreshLoadRemoteImages()]);

      expect(get.mock.calls.filter(([key]) => key === PROTECTED_LOAD_REMOTE_IMAGES)).toHaveLength(
        1,
      );
      get.mockRestore();
    });

    it('reads again after a change, even while an earlier read is still in flight', async () => {
      const store = useSettingsStore();
      store.listenToStorageChanges();
      const listener = vi.mocked(storageService.onChanged).mock.calls[0]![0];

      // The first read sees the old value; the change lands before it finishes.
      const get = vi.spyOn(protectedStore, 'get').mockReturnValueOnce(true);
      const first = store.refreshLoadRemoteImages();
      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, false);
      listener({ [REMOTE_IMAGES_CHANGED_KEY]: { newValue: 4 } }, 'local');
      await first;
      get.mockRestore();

      await vi.waitFor(() => expect(store.loadRemoteImages).toBe(false));
    });

    it('reads again once it listens, so a change signalled before then is not missed', async () => {
      const store = useSettingsStore();
      // The surface's first read saw images on; another tab turned them off before it listened.
      await store.getSettings();
      expect(store.loadRemoteImages).toBe(true);
      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, false);

      store.listenToStorageChanges();

      await vi.waitFor(() => expect(store.loadRemoteImages).toBe(false));
    });

    it('retries the signal once when it cannot be sent', async () => {
      const store = useSettingsStore();
      vi.mocked(storageService.set).mockRejectedValueOnce(new Error('storage unavailable'));

      await store.setLoadRemoteImages(false);

      expect(storageService.set).toHaveBeenCalledTimes(2);
      expect(store.loadRemoteImages).toBe(false);
    });

    it('keeps the saved choice, and says the other surfaces were not told, when the signal fails', async () => {
      const store = useSettingsStore();
      vi.mocked(storageService.set).mockRejectedValue(new Error('storage unavailable'));

      await expect(store.setLoadRemoteImages(false)).rejects.toBeInstanceOf(
        RemoteImagesSignalError,
      );

      expect(store.loadRemoteImages).toBe(false);
      expect(protectedStore.get(PROTECTED_LOAD_REMOTE_IMAGES)).toBe(false);
      vi.mocked(storageService.set).mockReset();
    });

    it('changes nothing, and sends no signal, when the choice cannot be stored', async () => {
      const store = useSettingsStore();
      const set = vi.spyOn(protectedStore, 'set').mockImplementation(() => {
        throw new Error('quota exceeded');
      });

      await expect(store.setLoadRemoteImages(false)).rejects.toThrow('quota exceeded');

      expect(store.loadRemoteImages).toBe(true);
      expect(storageService.set).not.toHaveBeenCalled();
      set.mockRestore();
    });

    it('ignores a forged signal: the answer still comes from the protected store', async () => {
      const store = useSettingsStore();
      store.listenToStorageChanges();
      const listener = vi.mocked(storageService.onChanged).mock.calls[0]![0];

      protectedStore.set(PROTECTED_LOAD_REMOTE_IMAGES, false);
      listener({ [REMOTE_IMAGES_CHANGED_KEY]: { newValue: true } }, 'local');

      await vi.waitFor(() => expect(store.loadRemoteImages).toBe(false));
    });
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  describe('fallback relays (diogel-io/workspace#142, T19)', () => {
    /* eslint-disable @typescript-eslint/unbound-method */
    it('drops stored plaintext ws:// relays to public hosts when it loads', async () => {
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, [
        'ws://relay.example.com',
        'wss://relay.damus.io',
        'ws://localhost:7777',
      ]);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await store.getSettings();

      expect(store.fallbackRelays).toEqual(['wss://relay.damus.io', 'ws://localhost:7777']);
    });

    it('logs each dropped relay once, however often settings load', async () => {
      const log = vi.spyOn(logService, 'log');
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, [
        'ws://once.example.com',
        'wss://relay.damus.io',
      ]);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await store.getSettings();
      await store.getSettings();
      await useSettingsStore().getSettings();

      const drops = log.mock.calls.filter(
        ([, message, context]) =>
          String(message).includes('Dropped a stored plaintext') &&
          (context as { host?: string })?.host === 'once.example.com',
      );
      expect(drops).toHaveLength(1);
      log.mockRestore();
    });

    it('skips malformed stored entries instead of failing to load', async () => {
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, [42, null, 'wss://relay.damus.io']);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await expect(store.getSettings()).resolves.toBeUndefined();

      expect(store.fallbackRelays).toEqual(['wss://relay.damus.io']);
    });

    it('uses no relay, not the public seeds, when every stored relay is plaintext', async () => {
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['ws://relay.example.com']);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await store.getSettings();

      expect(store.fallbackRelays).toEqual([]);
    });

    it('uses the seeds for a list of https:// entries, which are unusable but not plaintext', async () => {
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['https://relay.example.com']);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await store.getSettings();

      expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);
    });

    it('still uses the seeds when the stored list holds nothing usable for another reason', async () => {
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['not a relay']);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await store.getSettings();

      expect(store.fallbackRelays).toEqual(DEFAULT_FALLBACK_RELAYS);
    });
    /* eslint-enable @typescript-eslint/unbound-method */
  });

  describe('loading once (diogel-io/workspace#142)', () => {
    it('does not reload settings for every read of a list the wss:// rule emptied', async () => {
      protectedStore.set(PROTECTED_FALLBACK_RELAYS, ['ws://only.example.com']);
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await expect(store.getFallbackRelays()).resolves.toEqual([]);
      await store.getFallbackRelays();
      await store.getProfileSearchRelays();

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(storageService.getMultiple).toHaveBeenCalledTimes(1);
    });
  });

  describe('profile search relays (diogel-io/workspace#142, T19)', () => {
    it('uses no relay, not the defaults, when every stored one is plaintext', async () => {
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      vi.mocked(getStoredProfileSearchRelays).mockResolvedValue(['ws://search.example.com']);
      const store = useSettingsStore();

      await store.getSettings();

      expect(store.profileSearchRelays).toEqual([]);
    });

    it('keeps the usable ones of a list that also held plaintext relays', async () => {
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      vi.mocked(getStoredProfileSearchRelays).mockResolvedValue([
        'ws://search.example.com',
        'wss://search.nos.today',
      ]);
      const store = useSettingsStore();

      await store.getSettings();

      expect(store.profileSearchRelays).toEqual(['wss://search.nos.today']);
    });
  });

  describe('Blossom server (diogel-io/workspace#142, T21)', () => {
    /* eslint-disable @typescript-eslint/unbound-method */
    it('saves an https:// server', async () => {
      const store = useSettingsStore();

      await store.setBlossomServer('https://media.example.org');

      // Kept without a trailing slash, as a kind 10063 `server` tag carries it (porwr#417).
      expect(store.blossomServer).toBe('https://media.example.org');
      expect(protectedStore.get(PROTECTED_BLOSSOM_SERVER)).toBe('https://media.example.org');
      expect(storageService.set).toHaveBeenCalledWith(
        NETWORK_SETTINGS_CHANGED_KEY,
        expect.any(Number),
      );
    });

    it.each([
      'http://media.example.org',
      'ftp://media.example.org',
      'https://user:pass@media.example.org',
      '',
    ])('refuses %j and leaves the setting unchanged', async (url) => {
      const store = useSettingsStore();
      const before = store.blossomServer;

      await expect(store.setBlossomServer(url)).rejects.toThrow();

      expect(store.blossomServer).toBe(before);
      expect(storageService.set).not.toHaveBeenCalled();
    });

    it('keeps a stored server that is not https://, rather than swapping in the default', async () => {
      protectedStore.set(PROTECTED_BLOSSOM_SERVER, 'http://media.example.org/');
      vi.mocked(storageService.getMultiple).mockResolvedValue({});
      const store = useSettingsStore();

      await store.getSettings();

      // Shown with its error on the Media page; the background refuses to upload to it.
      expect(store.blossomServer).toBe('http://media.example.org/');
      expect(storageService.set).not.toHaveBeenCalled();
    });
    /* eslint-enable @typescript-eslint/unbound-method */
  });
});
