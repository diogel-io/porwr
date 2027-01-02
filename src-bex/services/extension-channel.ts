import { decideRouting, type RawMessage } from './message-routing';
import { classifySender } from './sender-policy';

/** Carries out a routed action. `undefined` means no such action is served. */
export type ExtensionDispatch = (
  type: string,
  payload: unknown,
  origin: string,
) => Promise<unknown>;

/**
 * Serve one raw runtime message, the channel Porwr's own pages use.
 *
 * The browser fills in `sender`, so it, not anything in the payload, decides whether the message
 * came from an extension page. Content scripts, which run in a website's renderer, and anything
 * else are refused before dispatch (#240).
 *
 * Nothing is dispatched until `ready` settles, as on the page channel (`page-channel.ts`): an
 * action must not act on auto-lock state or the vault session before start-up has read them back.
 * A refusal needs neither, so it is answered at once.
 *
 * Returns `true` so the browser keeps the reply channel open for the asynchronous answer.
 */
export function serveExtensionMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
  dispatch: ExtensionDispatch,
  extensionId: string,
  extensionOrigin: string,
  ready: Promise<unknown> = Promise.resolve(),
): true {
  const decision = decideRouting(
    message as RawMessage,
    classifySender(sender, extensionId, extensionOrigin),
  );

  if (!decision.dispatch) {
    sendResponse({ success: false, error: decision.error });
    return true;
  }

  void ready
    // Start-up reports its own failures. A failed start leaves the vault locked, and the action
    // is then answered from that state rather than left without an answer.
    .catch(() => undefined)
    .then(() => dispatch(decision.type, decision.payload, decision.origin))
    .then((response) => {
      /*
       * `undefined` means the dispatcher serves no such action, and staying silent is right:
       * the behaviour this listener has had since it replaced a chain of `message.type ===`
       * branches that simply fell through.
       *
       * `null` is an answer. The queue is empty, the tab has no known origin, the request carries
       * no content. Withholding those left the caller holding a promise that never settled: the
       * panel kept showing a request the user had already approved, because the read that would
       * have cleared it never came back (#195).
       */
      if (response !== undefined) {
        sendResponse(response);
      }
    })
    .catch((error: unknown) => {
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return true;
}

/** Serve every raw runtime message for the life of the background. */
export function observeExtensionMessages(
  dispatch: ExtensionDispatch,
  extensionId: string,
  extensionOrigin: string,
  ready?: Promise<unknown>,
): void {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) =>
    serveExtensionMessage(
      message,
      sender,
      sendResponse,
      dispatch,
      extensionId,
      extensionOrigin,
      ready,
    ),
  );
}
