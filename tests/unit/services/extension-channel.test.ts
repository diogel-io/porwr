import { describe, it, expect, vi } from 'vitest';

import { serveExtensionMessage } from '@/../src-bex/services/extension-channel';

const ID = 'porwr-extension-id';
const ORIGIN = `chrome-extension://${ID}`;
const PAGE = { id: ID, url: `${ORIGIN}/www/index.html#/` } as chrome.runtime.MessageSender;
const CONTENT_SCRIPT = {
  id: ID,
  url: 'https://example.com/page',
  tab: { id: 3 },
} as chrome.runtime.MessageSender;

/** Lets every promise callback queued so far run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

/** The raw runtime channel, which Porwr's own pages use. */
describe('serving a raw runtime message', () => {
  it('dispatches nothing until start-up is done, then answers', async () => {
    let finishStartUp: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      finishStartUp = resolve;
    });
    const dispatch = vi.fn(() => Promise.resolve(true));
    const sendResponse = vi.fn();

    const kept = serveExtensionMessage(
      { type: 'activity.mark' },
      PAGE,
      sendResponse,
      dispatch,
      ID,
      ORIGIN,
      ready,
    );
    await settle();

    expect(kept).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();

    finishStartUp();
    await settle();

    expect(dispatch).toHaveBeenCalledExactlyOnceWith('activity.mark', {}, '');
    expect(sendResponse).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('still answers when start-up failed', async () => {
    const dispatch = vi.fn(() => Promise.resolve({ success: true, data: false }));
    const sendResponse = vi.fn();

    serveExtensionMessage(
      { type: 'vault.isUnlocked' },
      PAGE,
      sendResponse,
      dispatch,
      ID,
      ORIGIN,
      Promise.reject(new Error('start-up failed')),
    );
    await settle();

    expect(dispatch).toHaveBeenCalledOnce();
    expect(sendResponse).toHaveBeenCalledExactlyOnceWith({ success: true, data: false });
  });

  it('refuses a content script at once, without waiting for start-up or dispatching', async () => {
    const dispatch = vi.fn(() => Promise.resolve(true));
    const sendResponse = vi.fn();

    serveExtensionMessage(
      { type: 'activity.mark' },
      CONTENT_SCRIPT,
      sendResponse,
      dispatch,
      ID,
      ORIGIN,
      new Promise(() => undefined),
    );
    await settle();

    expect(dispatch).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledOnce();
    expect(sendResponse.mock.calls[0]?.[0]).toMatchObject({ success: false });
  });

  it('answers null, stays silent on undefined, and reports a thrown error', async () => {
    const answers: unknown[] = [];
    const serve = async (dispatch: () => Promise<unknown>): Promise<void> => {
      serveExtensionMessage(
        { type: 'vault.isUnlocked' },
        PAGE,
        (response) => answers.push(response),
        dispatch,
        ID,
        ORIGIN,
      );
      await settle();
    };

    await serve(() => Promise.resolve(null));
    await serve(() => Promise.resolve(undefined));
    await serve(() => Promise.reject(new Error('boom')));

    expect(answers).toEqual([null, { success: false, error: 'boom' }]);
  });
});
