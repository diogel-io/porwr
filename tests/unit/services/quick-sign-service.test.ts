import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isProxy, reactive } from 'vue';
import { get, getActive } from '@/services/dexie-storage';
import { LogLevel, logService } from '@/services/log-service';
import { isVaultUnlocked, sendBexMessage } from '@/services/vault-service';
import {
  buildQuickSignPreviewEvent,
  QUICK_PUBLISH_CLIENT_TAG,
  getQuickSignAvailability,
  listQuickSignAccountRelayUrls,
  listQuickSignAccounts,
  QUICK_SIGN_SUPPORTED_KINDS,
  quickSignEvent,
  validateQuickSignContent,
  validateQuickSignInput,
} from '@/services/quick-sign-service';

vi.mock('@/services/dexie-storage', () => ({
  get: vi.fn(),
  getActive: vi.fn(),
}));

vi.mock('@/services/vault-service', () => ({
  isVaultUnlocked: vi.fn(),
  sendBexMessage: vi.fn(),
}));

const { relayListAnswerMock, poolCloseMock, poolPublishMock, verifyEventMock, signAsAccountMock } =
  vi.hoisted(() => ({
    relayListAnswerMock: vi.fn(),
    poolCloseMock: vi.fn(),
    poolPublishMock: vi.fn(),
    verifyEventMock: vi.fn(),
    signAsAccountMock: vi.fn(),
  }));

// QuickSign has the background sign as the chosen account (#240); this stands in for it.
vi.mock('@/services/account-signing-client', () => ({ signAsAccount: signAsAccountMock }));

const { settingsStoreMock } = vi.hoisted(() => {
  const mock = {
    fallbackRelays: ['wss://seed-relay.example'],
    getSettings: vi.fn(async () => undefined),
    getFallbackRelays: vi.fn(async () => mock.fallbackRelays),
  };
  return { settingsStoreMock: mock };
});

vi.mock('@/stores/settings-store', () => ({
  default: () => settingsStoreMock,
}));

vi.mock('nostr-tools', async () => {
  const actual = await vi.importActual<typeof import('nostr-tools')>('nostr-tools');
  return {
    ...actual,
    verifyEvent: verifyEventMock,
    SimplePool: vi.fn().mockImplementation(function MockSimplePool(this: unknown) {
      return {
        // Stands in for one relay answering the kind 10002 lookup: the answer is the event, or null
        // for none; a rejection is a relay that could not be reached (#285).
        subscribeEose: (
          relays: string[],
          filter: unknown,
          params: {
            onevent?: (event: unknown) => void;
            onclose?: (closes: { url: string; reason: string }[]) => void;
          },
        ) => {
          Promise.resolve()
            .then(() => relayListAnswerMock(relays, filter))
            .then(
              (event) => {
                if (event) params.onevent?.(event);
                params.onclose?.(
                  relays.map((url) => ({ url, reason: 'closed automatically on eose' })),
                );
              },
              () =>
                params.onclose?.(relays.map((url) => ({ url, reason: 'relay connection failed' }))),
            );
          return { close: vi.fn() };
        },
        close: poolCloseMock,
        publish: poolPublishMock,
      };
    }),
  };
});

describe('quick-sign-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    verifyEventMock.mockReturnValue(true);
    vi.mocked(isVaultUnlocked).mockResolvedValue(true);
    vi.mocked(sendBexMessage).mockResolvedValue({
      success: true,
      event: {
        id: 'signed-event-id',
        pubkey: 'f'.repeat(64),
        created_at: 1735689600,
        kind: 1,
        tags: [],
        content: 'hello nostr',
        sig: 'f'.repeat(128),
      },
    } as unknown as Awaited<ReturnType<typeof sendBexMessage>>);
    signAsAccountMock.mockImplementation(
      (
        pubkey: string,
        template: { kind: number; content: string; tags: string[][]; created_at?: number },
      ) =>
        Promise.resolve({
          ...template,
          id: 'signed-event-id',
          pubkey,
          created_at: template.created_at ?? 1,
          sig: 'f'.repeat(128),
        }),
    );
    vi.mocked(getActive).mockResolvedValue('alpha');
    vi.mocked(get).mockResolvedValue({
      alpha: {
        id: 'f'.repeat(64),
        alias: 'alpha',
        createdAt: '2026-01-01',
      },
    });
    settingsStoreMock.fallbackRelays = ['wss://seed-relay.example'];
    poolPublishMock.mockImplementation(() => [Promise.resolve('ok')]);
  });

  it('returns success publish status when all selected relays publish successfully', async () => {
    const logSpy = vi.spyOn(logService, 'log');

    const result = await quickSignEvent(
      { kind: 1, content: 'hello', tags: [], created_at: 1735689600, pubkey: 'f'.repeat(64) },
      true,
      ['wss://relay-a.example', 'wss://relay-b.example'],
      'alpha',
    );

    expect(result.success).toBe(true);
    expect(result.publishStatus).toBe('success');
    expect(result.relayResults).toEqual([
      { relayUrl: 'wss://relay-a.example', success: true },
      { relayUrl: 'wss://relay-b.example', success: true },
    ]);
    expect(logSpy).toHaveBeenCalledWith(
      LogLevel.INFO,
      '[QuickSign] Event publish completed',
      expect.objectContaining({
        operation: 'quick-sign',
        account: 'alpha',
        kind: 1,
        relayCount: 2,
        result: 'success',
      }),
    );
  });

  it('returns partial-failure publish status when some relays fail', async () => {
    poolPublishMock
      .mockImplementationOnce(() => [Promise.resolve('ok')])
      .mockImplementationOnce(() => [Promise.reject(new Error('permission denied'))]);

    const result = await quickSignEvent(
      { kind: 1, content: 'hello', tags: [], created_at: 1735689600, pubkey: 'f'.repeat(64) },
      true,
      ['wss://relay-a.example', 'wss://relay-b.example'],
      'alpha',
    );

    expect(result.success).toBe(true);
    expect(result.publishStatus).toBe('partial-failure');
    expect(result.relayResults).toEqual([
      { relayUrl: 'wss://relay-a.example', success: true },
      {
        relayUrl: 'wss://relay-b.example',
        success: false,
        error: 'permission denied',
      },
    ]);
  });

  it('preserves relay permission errors on total publish failure', async () => {
    poolPublishMock
      .mockImplementationOnce(() => [Promise.reject(new Error('permission denied'))])
      .mockImplementationOnce(() => [Promise.reject(new Error('relay unavailable'))]);

    const result = await quickSignEvent(
      { kind: 1, content: 'hello', tags: [], created_at: 1735689600, pubkey: 'f'.repeat(64) },
      true,
      ['wss://relay-a.example', 'wss://relay-b.example'],
      'alpha',
    );

    expect(result.success).toBe(false);
    expect(result.publishStatus).toBe('failed');
    expect(result.relayResults).toEqual([
      { relayUrl: 'wss://relay-a.example', success: false, error: 'permission denied' },
      { relayUrl: 'wss://relay-b.example', success: false, error: 'relay unavailable' },
    ]);
  });

  it('signs nothing, and says so, when the accounts cannot be read (#504)', async () => {
    vi.mocked(get).mockRejectedValueOnce(new Error('No response from background'));

    const result = await quickSignEvent(
      { kind: 1, content: 'hello', tags: [], created_at: 1735689600, pubkey: 'f'.repeat(64) },
      true,
      ['wss://relay-a.example'],
      'alpha',
    );

    expect(result).toMatchObject({
      success: false,
      publishStatus: 'not-attempted',
      error: 'Could not read the accounts.',
    });
    expect(signAsAccountMock).not.toHaveBeenCalled();
    expect(poolPublishMock).not.toHaveBeenCalled();
  });

  it('returns failed publish status when all relays fail', async () => {
    poolPublishMock.mockImplementation(() => [Promise.reject(new Error('relay unavailable'))]);

    const result = await quickSignEvent(
      { kind: 1, content: 'hello', tags: [], created_at: 1735689600, pubkey: 'f'.repeat(64) },
      true,
      ['wss://relay-a.example', 'wss://relay-b.example'],
      'alpha',
    );

    expect(result.success).toBe(false);
    expect(result.publishStatus).toBe('failed');
    expect(result.code).toBeDefined();
    expect(result.relayResults).toHaveLength(2);
    expect(result.relayResults.every((relayResult) => relayResult.success === false)).toBe(true);
  });

  it('keeps signing failures distinct from publishing failures', async () => {
    vi.mocked(get).mockResolvedValueOnce({}); // No accounts found

    const result = await quickSignEvent(
      { kind: 1, content: 'hello', tags: [], created_at: 1735689600, pubkey: 'f'.repeat(64) },
      true,
      ['wss://relay-a.example'],
      'alpha',
    );

    expect(result.success).toBe(false);
    expect(result.publishStatus).toBe('not-attempted');
    expect(result.relayResults).toEqual([]);
    expect(poolPublishMock).not.toHaveBeenCalled();
  });

  it('sends the background plain tags when the event is reactive, so Firefox can clone it (#411)', async () => {
    const tags = [
      ['t', 'diogel'],
      ['client', 'Diogel Porwr'],
    ];
    const event = reactive({
      kind: 1,
      content: 'Working hard, building things',
      tags,
      created_at: 1735689600,
      pubkey: 'f'.repeat(64),
    });

    const result = await quickSignEvent(event, true, ['wss://relay-a.example'], 'alpha');

    expect(result.success).toBe(true);
    const template = signAsAccountMock.mock.calls[0]![1] as { tags: string[][] };
    expect(template.tags).toEqual(tags);
    expect(isProxy(template.tags)).toBe(false);
    for (const tag of template.tags) {
      expect(isProxy(tag)).toBe(false);
    }
    expect(() => structuredClone(template)).not.toThrow();
  });

  it('logs safe quick-sign metadata without event content or secrets', async () => {
    const logSpy = vi.spyOn(logService, 'log');

    await quickSignEvent(
      {
        kind: 1,
        content: 'sensitive body',
        tags: [],
        created_at: 1735689600,
        pubkey: 'f'.repeat(64),
      },
      true,
      ['wss://relay-a.example'],
      'alpha',
    );

    const publishLog = logSpy.mock.calls.find(
      ([, message]) => message === '[QuickSign] Event publish completed',
    );
    expect(publishLog).toBeTruthy();
    const context = publishLog?.[2] as Record<string, unknown>;
    expect(context).toMatchObject({
      operation: 'quick-sign',
      account: 'alpha',
      kind: 1,
      relayCount: 1,
    });
    expect(context).not.toHaveProperty('content');
    expect(context).not.toHaveProperty('sig');
    expect(context).not.toHaveProperty('privkey');
  });

  it('returns locked state when vault is locked', async () => {
    vi.mocked(isVaultUnlocked).mockResolvedValue(false);

    await expect(getQuickSignAvailability(false)).resolves.toEqual({ state: 'locked' });
  });

  it('returns no-account state when no active account exists', async () => {
    vi.mocked(getActive).mockResolvedValue(undefined);

    await expect(getQuickSignAvailability(false)).resolves.toEqual({ state: 'no-account' });
  });

  it('returns no-relay state when publish requested and no relay selection exists', async () => {
    await expect(getQuickSignAvailability(true, [])).resolves.toEqual({ state: 'no-relay' });
  });

  it('returns ready state for valid account and one relay context', async () => {
    await expect(getQuickSignAvailability(true, ['wss://relay.example'])).resolves.toEqual({
      state: 'ready',
    });
  });

  it('returns ready state for valid account and multiple relay context', async () => {
    await expect(
      getQuickSignAvailability(true, ['wss://relay-a.example', 'wss://relay-b.example']),
    ).resolves.toEqual({ state: 'ready' });
  });

  it('validates missing account, malformed JSON and empty relay selection', () => {
    const result = validateQuickSignInput(
      {
        accountAlias: ' ',
        kind: 1,
        content: 'hello nostr',
        tags: [],
      },
      {
        relayUrls: [],
      },
    );

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Signing account is required.');
    expect(result.errors).toContain('Select at least one relay to publish.');
  });

  it('declares supported kinds as 1 and 30023 only', () => {
    expect(QUICK_SIGN_SUPPORTED_KINDS).toEqual([1, 30023]);
  });

  it('accepts valid kind 1 input', () => {
    const result = validateQuickSignInput({
      accountAlias: 'alpha',
      kind: 1,
      content: 'hello nostr',
      tags: [{ type: 't', value: 'tag-value' }],
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('accepts valid kind 30023 input', () => {
    const result = validateQuickSignInput({
      accountAlias: 'alpha',
      kind: 30023,
      content: 'Long form content body',
      tags: [{ type: 'a', value: '30023:pubkey:slug' }],
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('rejects unsupported kind', () => {
    const result = validateQuickSignInput({
      accountAlias: 'alpha',
      kind: 7 as unknown as 1,
      content: 'hello nostr',
      tags: [],
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Event kind is not supported by quick-sign.');
  });

  it('accepts markdown for kind 1', () => {
    const result = validateQuickSignInput({
      accountAlias: 'alpha',
      kind: 1,
      content: '# Heading\n- item\n[text](https://example.com)\n`inline`',
      tags: [],
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('accepts kind 1 normal multiline plain text with comparison operators', () => {
    const result = validateQuickSignContent(1, 'first line\nsecond line\n1 < 2 and 3 > 2');

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('accepts markdown for kind 30023', () => {
    const result = validateQuickSignContent(
      30023,
      '# Heading\n- item\n[text](https://example.com)',
    );

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('rejects raw html for kind 30023 content helper', () => {
    const result = validateQuickSignContent(30023, '<article>Body</article>');

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Event content cannot contain raw HTML tags.');
  });

  it('rejects raw html for kind 1 content helper', () => {
    const result = validateQuickSignContent(1, 'hello<br />world');

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Event content cannot contain raw HTML tags.');
  });

  it('rejects content with raw html', () => {
    const result = validateQuickSignInput({
      accountAlias: 'alpha',
      kind: 30023,
      content: '<b>hello</b>',
      tags: [],
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Event content cannot contain raw HTML tags.');
  });

  it('rejects unsupported tag type and empty tag value', () => {
    const result = validateQuickSignInput({
      accountAlias: 'alpha',
      kind: 30023,
      content: 'hello nostr',
      tags: [
        { type: 't', value: 'ok' },
        { type: 'x' as 't', value: '' },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Tag #2 has unsupported type.');
    expect(result.errors).toContain('Tag #2 value is required.');
  });

  it('builds preview event with sanitized pubkey and generated signature fields', () => {
    vi.setSystemTime(new Date('2026-05-20T00:00:00.000Z'));

    const prepared = buildQuickSignPreviewEvent('pubkey-test', {
      accountAlias: 'alpha',
      kind: 1,
      content: 'hello nostr',
      tags: [{ type: 'e', value: '123' }],
    });

    expect(prepared.validation.valid).toBe(true);
    expect(prepared.event).toMatchObject({
      kind: 1,
      content: 'hello nostr',
      pubkey: 'pubkey-test',
      // The NIP-89 client tag is on by default (#226).
      tags: [
        ['e', '123'],
        ['client', 'Diogel Porwr'],
      ],
      created_at: Math.floor(new Date('2026-05-20T00:00:00.000Z').getTime() / 1000),
    });
    expect('id' in prepared.event).toBe(false);
    expect('sig' in prepared.event).toBe(false);
    vi.useRealTimers();
  });

  describe('the NIP-89 client tag (#226)', () => {
    const input = (kind: 1 | 30023) => ({
      accountAlias: 'alpha',
      kind,
      content: kind === 1 ? 'hello nostr' : '# A long read',
      tags: [
        { type: 't' as const, value: 'nostr' },
        { type: 'p' as const, value: 'a'.repeat(64) },
      ],
    });
    const clientTags = (tags: string[][]) => tags.filter((tag) => tag[0] === 'client');

    it.each([1, 30023] as const)(
      'adds exactly one client tag to a kind %i note, after the user’s tags',
      (kind) => {
        const { event } = buildQuickSignPreviewEvent('pubkey-test', input(kind), {
          clientTag: true,
        });

        expect(event.tags).toEqual([
          ['t', 'nostr'],
          ['p', 'a'.repeat(64)],
          ['client', 'Diogel Porwr'],
        ]);
        expect(clientTags(event.tags)).toEqual([[...QUICK_PUBLISH_CLIENT_TAG]]);
      },
    );

    it('adds it when no option is given, because it is on by default', () => {
      const { event } = buildQuickSignPreviewEvent('pubkey-test', input(1));

      expect(clientTags(event.tags)).toHaveLength(1);
    });

    it.each([1, 30023] as const)(
      'adds no client tag to a kind %i note when the setting is off',
      (kind) => {
        const { event } = buildQuickSignPreviewEvent('pubkey-test', input(kind), {
          clientTag: false,
        });

        expect(clientTags(event.tags)).toEqual([]);
        expect(event.tags).toEqual([
          ['t', 'nostr'],
          ['p', 'a'.repeat(64)],
        ]);
      },
    );

    it('shows the tag in the preview the user approves', () => {
      const prepared = buildQuickSignPreviewEvent('pubkey-test', input(1));

      expect(JSON.parse(prepared.normalizedJson).tags).toContainEqual(['client', 'Diogel Porwr']);
    });

    it('never lets the user add a second client tag of their own', () => {
      const result = validateQuickSignInput({
        ...input(1),
        tags: [{ type: 'client' as 't', value: 'Someone Else' }],
      });

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Tag #1 has unsupported type.');
    });
  });

  it('lists quick sign accounts', async () => {
    await expect(listQuickSignAccounts()).resolves.toEqual([
      {
        label: `alpha (${'f'.repeat(64)})`,
        value: 'alpha',
        npub: 'f'.repeat(64),
      },
    ]);
  });

  it('flags publish mode as invalid when relay selection is empty', () => {
    const result = validateQuickSignInput(
      {
        accountAlias: 'alpha',
        kind: 1,
        content: 'hello nostr',
        tags: [],
      },
      {
        relayUrls: [],
      },
    );

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Select at least one relay to publish.');
  });

  it('flags publish mode as invalid when relay url is malformed', () => {
    const result = validateQuickSignInput(
      {
        accountAlias: 'alpha',
        kind: 1,
        content: 'hello nostr',
        tags: [],
      },
      {
        relayUrls: ['https://relay.example'],
      },
    );

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      'Relay URLs must be valid wss:// URLs (ws:// only for localhost).',
    );
  });

  it('flags a plaintext ws:// relay to a public host, and accepts one on localhost (T19)', () => {
    const input = { accountAlias: 'alpha', kind: 1 as const, content: 'hello nostr', tags: [] };
    expect(validateQuickSignInput(input, { relayUrls: ['ws://relay.example'] }).errors).toContain(
      'Relay URLs must be valid wss:// URLs (ws:// only for localhost).',
    );
    expect(validateQuickSignInput(input, { relayUrls: ['ws://localhost:7777'] }).valid).toBe(true);
  });

  it('lists selected account relay meta list relays and prefers write-capable markers', async () => {
    relayListAnswerMock.mockResolvedValueOnce({
      kind: 10002,
      tags: [
        ['r', 'wss://write.example', 'write'],
        ['r', 'wss://read.example', 'read'],
      ],
    });

    await expect(listQuickSignAccountRelayUrls('alpha')).resolves.toEqual({
      state: 'ready',
      relayUrls: ['wss://write.example'],
    });
  });

  it('deduplicates selected account relay meta list relays', async () => {
    relayListAnswerMock.mockResolvedValueOnce({
      kind: 10002,
      tags: [
        ['r', 'wss://relay.example/'],
        ['r', 'wss://relay.example'],
      ],
    });

    await expect(listQuickSignAccountRelayUrls('alpha')).resolves.toEqual({
      state: 'ready',
      relayUrls: ['wss://relay.example'],
    });
  });

  it('filters malformed relay urls from selected account relay meta list', async () => {
    relayListAnswerMock.mockResolvedValueOnce({
      kind: 10002,
      tags: [
        ['r', 'bad-url'],
        ['r', 'wss://valid.example'],
      ],
    });

    await expect(listQuickSignAccountRelayUrls('alpha')).resolves.toEqual({
      state: 'ready',
      relayUrls: ['wss://valid.example'],
    });
  });

  it('returns empty relay list when selected account has no relay meta list event', async () => {
    relayListAnswerMock.mockResolvedValueOnce(null);

    await expect(listQuickSignAccountRelayUrls('alpha')).resolves.toEqual({
      state: 'ready',
      relayUrls: [],
    });
  });

  it('says the relays were unreachable rather than that there is no relay list (#285)', async () => {
    relayListAnswerMock.mockRejectedValueOnce(new Error('relay connection failed'));

    await expect(listQuickSignAccountRelayUrls('alpha')).resolves.toEqual({ state: 'unreachable' });
  });

  it('returns empty relay list for unknown account alias', async () => {
    await expect(listQuickSignAccountRelayUrls('unknown')).resolves.toEqual({
      state: 'ready',
      relayUrls: [],
    });
    expect(relayListAnswerMock).not.toHaveBeenCalled();
  });

  it('says the relays were unreachable when there are no fallback relays to look up on (#285)', async () => {
    settingsStoreMock.fallbackRelays = [];

    await expect(listQuickSignAccountRelayUrls('alpha')).resolves.toEqual({ state: 'unreachable' });
    expect(relayListAnswerMock).not.toHaveBeenCalled();
  });

  it('has the background sign as the chosen account, even one that is not active, without the key', async () => {
    vi.mocked(get).mockResolvedValue({
      alpha: { id: 'a'.repeat(64), alias: 'alpha', createdAt: '2026-01-01' },
      beta: { id: 'b'.repeat(64), alias: 'beta', createdAt: '2026-01-01' },
    });

    const result = await quickSignEvent(
      {
        kind: 1,
        content: 'as beta',
        tags: [['t', 'x']],
        created_at: 1_700_000_000,
        pubkey: 'b'.repeat(64),
      },
      false,
      [],
      'beta',
    );

    expect(result.success).toBe(true);
    expect(signAsAccountMock).toHaveBeenCalledWith('b'.repeat(64), {
      kind: 1,
      content: 'as beta',
      tags: [['t', 'x']],
      created_at: 1_700_000_000,
    });
    expect(JSON.stringify(signAsAccountMock.mock.calls)).not.toMatch(/1{64}|2{64}/);
  });

  it('reports a background signing failure as a signing failure', async () => {
    signAsAccountMock.mockRejectedValueOnce(new Error('Account not found'));

    const result = await quickSignEvent(
      { kind: 1, content: 'x', tags: [], created_at: 1, pubkey: 'f'.repeat(64) },
      false,
    );

    expect(result).toMatchObject({ success: false, error: 'Account not found' });
  });
});
