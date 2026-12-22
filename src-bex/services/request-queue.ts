/**
 * Background-owned approval request queue (ADR D1, D5, D6, D7, D8).
 *
 * The background is the single source of truth for request state. Extension UI observes this
 * queue and submits decisions against a request id; it never holds the authoritative record and
 * never resolves a provider promise.
 *
 * Expiry is evaluated rather than timed. A `setTimeout` does not survive service-worker
 * suspension, and `chrome.alarms` would add a permission the approved non-functional
 * requirements forbid, so every read and every decision re-evaluates expiry first.
 */

import { REQUEST_NOTICE_KEY, REQUEST_QUEUE_KEY, storageService } from '@/services/storage-service';
import { clampRequestExpiryMinutes } from '@/services/request-expiry';
import { REQUEST_EXPIRY_MINUTES } from '@/services/storage-service';
import { LogLevel, logService } from '@/services/log-service';
import {
  classifyRequest,
  getAllowedDurations,
  isDecryptOnceOnly,
} from '@/services/approval-preview';
import { MAX_PENDING_PER_ORIGIN, MAX_PENDING_TOTAL, RequestQueueFullError } from './request-limits';
import {
  TERMINAL_REQUEST_STATES,
  type ApprovalRequestContent,
  type ApprovalDecision,
  type ApprovalRequestRecord,
  type ApprovalRequestState,
  type DecisionResult,
} from '../types/background';

export interface EnqueueRequestInput {
  origin: string;
  requestType: string;
  eventKind: number;
  accountAlias: string | null;
  accountPubkey: string | null;
  /** Absent for a request that acts for no account, such as one refused before it could bind. */
  activeAccountAlias?: string | null;
  activeAccountPubkey?: string | null;
}

interface PendingCallback {
  settle: (decision: ApprovalDecision) => void;
  fail: (error: Error) => void;
}

/**
 * Live provider callbacks, keyed by request id.
 *
 * Deliberately memory-only. A callback cannot survive a service-worker restart, and a request
 * whose callback is gone must never be signable (D7).
 */
const liveCallbacks = new Map<string, PendingCallback>();

/**
 * Reviewable content, keyed by request id.
 *
 * Deliberately memory-only and dropped as soon as a request reaches a terminal state. Event
 * content, plaintext, ciphertext, and invoices must never reach durable storage (D6, SR-14), so
 * the panel reads them from the live worker or not at all.
 */
const requestContent = new Map<string, ApprovalRequestContent>();

/**
 * Requests a decision is being applied to right now. Claimed before the first `await`, which
 * JavaScript runs without interruption, so a second decision arriving while the first is still
 * writing is refused instead of also passing the terminal-state check (#139).
 */
const deciding = new Set<string>();

/**
 * The origin of every live request, keyed by request id: the count the queue caps are taken from
 * (D18, #372).
 *
 * Held in memory, not read from session storage, and claimed before `enqueueRequest`'s first
 * `await`, so a burst of parallel requests cannot all pass a count taken before any of them was
 * written. Released with the request's callback and content in `forgetRequest`.
 */
const liveRequests = new Map<string, string>();

const forgetRequest = (id: string): void => {
  liveCallbacks.delete(id);
  requestContent.delete(id);
  liveRequests.delete(id);
};

/** Which cap a new request from this origin would exceed, or null when it fits. */
const fullScope = (origin: string): 'origin' | 'global' | null => {
  let fromOrigin = 0;
  for (const liveOrigin of liveRequests.values()) if (liveOrigin === origin) fromOrigin += 1;
  if (fromOrigin >= MAX_PENDING_PER_ORIGIN) return 'origin';
  return liveRequests.size >= MAX_PENDING_TOTAL ? 'global' : null;
};

/** Claim a slot when one is free. Synchronous, so nothing can claim in between check and set. */
const tryClaimSlot = (id: string, origin: string): 'origin' | 'global' | null => {
  const scope = fullScope(origin);
  if (!scope) liveRequests.set(id, origin);
  return scope;
};

/**
 * Queue reads and writes, one at a time.
 *
 * Every operation here reads the session queue and may write it back: an enqueue, a decision, an
 * interrupt, presenting a request, and any read at all, since reading applies expiry. Two at once
 * could each write over the other's change, so each exported operation runs through this chain
 * and sees the queue as the one before it left it. The functions it runs must not call it again.
 */
let queueTail: Promise<unknown> = Promise.resolve();

const serialise = <T>(task: () => Promise<T>): Promise<T> => {
  const run = queueTail.then(task, task);
  queueTail = run.catch(() => undefined);
  return run;
};

/** Reviewable detail for a request, or null once it has been resolved or the worker restarted. */
export const getRequestContent = (id: string): ApprovalRequestContent | null =>
  requestContent.get(id) ?? null;

const isTerminal = (state: ApprovalRequestState): boolean =>
  TERMINAL_REQUEST_STATES.includes(state);

const readRecords = async (): Promise<ApprovalRequestRecord[]> => {
  const stored = await storageService.get<ApprovalRequestRecord[]>(REQUEST_QUEUE_KEY, 'session');
  return Array.isArray(stored) ? stored : [];
};

type QueueChangeListener = () => void;

const queueChangeListeners = new Set<QueueChangeListener>();

/**
 * Notified after every write to the queue.
 *
 * Expiry is evaluated lazily on read rather than timed, so a request can leave the queue without
 * any caller having asked for it. Anything mirroring the queue outward — the toolbar badge (D4) —
 * has to learn about that from the write itself, not from a poll.
 */
export const onQueueChange = (listener: QueueChangeListener): (() => void) => {
  queueChangeListeners.add(listener);
  return () => queueChangeListeners.delete(listener);
};

const writeRecords = async (records: ApprovalRequestRecord[]): Promise<void> => {
  await storageService.set(REQUEST_QUEUE_KEY, records, 'session');
  for (const listener of queueChangeListeners) listener();
};

/**
 * Only the fields listed in D6 are permitted in durable storage. Anything a caller adds beyond
 * them is dropped here rather than trusted, so a future field addition cannot quietly persist
 * request content.
 */
const toDurableRecord = (record: ApprovalRequestRecord): ApprovalRequestRecord => ({
  id: record.id,
  origin: record.origin,
  requestType: record.requestType,
  eventKind: record.eventKind,
  accountAlias: record.accountAlias,
  accountPubkey: record.accountPubkey,
  // Records written before these fields existed read back without them.
  activeAccountAlias: record.activeAccountAlias ?? null,
  activeAccountPubkey: record.activeAccountPubkey ?? null,
  createdAt: record.createdAt,
  expiresAt: record.expiresAt,
  state: record.state,
});

const applyExpiry = (
  records: ApprovalRequestRecord[],
  now: number,
): { records: ApprovalRequestRecord[]; expired: ApprovalRequestRecord[] } => {
  const expired: ApprovalRequestRecord[] = [];
  const next = records.map((record) => {
    if (isTerminal(record.state) || record.expiresAt > now) return record;
    const updated: ApprovalRequestRecord = { ...record, state: 'expired' };
    expired.push(updated);
    return updated;
  });

  return { records: next, expired };
};

/** Read the queue with expiry applied, persisting any transition it caused. */
const loadQueue = async (now: number = Date.now()): Promise<ApprovalRequestRecord[]> => {
  const stored = await readRecords();
  const { records, expired } = applyExpiry(stored, now);

  if (expired.length > 0) {
    await raiseNoticeFor(stored, expired);
    await writeRecords(records.map(toDurableRecord));
    for (const record of expired) {
      const callback = liveCallbacks.get(record.id);
      forgetRequest(record.id);
      callback?.settle({ approved: false, duration: 'once', ending: 'expired' });
    }
  }

  return records;
};

/**
 * The request the panel shows as a notice (S13, S14).
 *
 * When the request the user is looking at expires or is interrupted, it must not simply vanish:
 * the panel names what happened until the user dismisses it. Only a `presented` request raises a
 * notice — one that was still waiting in the queue was being read by nobody. The notice is held
 * here rather than in the panel so that every window shows the same one and a dismissal in one
 * clears it everywhere (S9), and in session storage so that a worker restart, which is itself what
 * interrupts a request, does not lose it.
 *
 * Raised before the queue write that notifies the panel, so the panel's re-read already sees it.
 */
const readNoticeId = async (): Promise<string | null> =>
  (await storageService.get<string>(REQUEST_NOTICE_KEY, 'session')) ?? null;

const raiseNoticeFor = async (
  before: ApprovalRequestRecord[],
  changed: ApprovalRequestRecord[],
): Promise<void> => {
  const presented = changed.find(
    (record) => before.find((prior) => prior.id === record.id)?.state === 'presented',
  );
  if (presented) await storageService.set(REQUEST_NOTICE_KEY, presented.id, 'session');
};

const clearNotice = async (): Promise<void> => {
  await storageService.remove(REQUEST_NOTICE_KEY, 'session');
};

const findNotice = async (
  records: ApprovalRequestRecord[],
): Promise<ApprovalRequestRecord | null> => {
  const id = await readNoticeId();
  if (!id) return null;
  const record = records.find((candidate) => candidate.id === id);
  return record && isTerminal(record.state) ? record : null;
};

const resolveExpiryMinutes = async (): Promise<number> => {
  const stored = await storageService.get<number>(REQUEST_EXPIRY_MINUTES);
  // The stored value is a preference, not an authority (D8).
  return clampRequestExpiryMinutes(stored);
};

const newRequestId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/** Requests are presented oldest first, with the id as a deterministic tie-break. */
const byQueueOrder = (a: ApprovalRequestRecord, b: ApprovalRequestRecord): number =>
  a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt - b.createdAt;

const pendingOf = (records: ApprovalRequestRecord[]): ApprovalRequestRecord[] =>
  records.filter((record) => !isTerminal(record.state)).sort(byQueueOrder);

export const listPendingRequests = async (
  now: number = Date.now(),
): Promise<ApprovalRequestRecord[]> => pendingOf(await serialise(() => loadQueue(now)));

export const getPendingCount = async (now: number = Date.now()): Promise<number> =>
  (await listPendingRequests(now)).length;

/**
 * What the panel shows: a held notice first, then the presented request, then the oldest waiting.
 *
 * The notice is not pending, so it never reaches the count or the toolbar badge, which drop the
 * moment the request expires. Nothing behind it is presented until it has been dismissed.
 */
export const getCurrentRequest = async (
  now: number = Date.now(),
): Promise<ApprovalRequestRecord | null> => {
  const records = await serialise(() => loadQueue(now));
  const notice = await findNotice(records);
  if (notice) return notice;
  const pending = pendingOf(records);
  return pending.find((record) => record.state === 'presented') ?? pending[0] ?? null;
};

/**
 * Dismiss the notice for one request, and let the panel move on to the next state.
 *
 * Refuses any other id, so a stale panel cannot clear a notice it was never shown.
 */
export const dismissNotice = (id: string, now: number = Date.now()): Promise<boolean> =>
  serialise(async () => {
    if ((await readNoticeId()) !== id) return false;

    await clearNotice();
    const records = await loadQueue(now);
    // Written even when nothing is dropped: the write is what tells every panel to re-read.
    await writeRecords(
      records
        .filter((record) => record.id !== id || !isTerminal(record.state))
        .map(toDurableRecord),
    );
    return true;
  });

/**
 * Clear any notice once no panel is left to show it (S11).
 *
 * A notice is information, not a decision, and one left waiting would greet the user on reopen
 * long after it mattered. Called only when the last panel goes, so closing one window's panel does
 * not clear the notice another window is still showing.
 */
export const clearNoticeWhenNoPanel = async (now: number = Date.now()): Promise<void> => {
  const id = await readNoticeId();
  if (!id) return;
  await dismissNotice(id, now);
};

/**
 * Make one request the one the panel shows.
 *
 * Presenting a request returns any other presented request to the queue, so at most one is
 * presented at a time. `getCurrentRequest` answers with the first presented request in queue
 * order, so a second one left presented would win over the user's choice from the pending list
 * (porwr#334). Only a presented request raises a notice when it expires, and a request the user
 * has moved away from is no longer being read.
 */
export const markPresented = (
  id: string,
  now: number = Date.now(),
): Promise<ApprovalRequestRecord | null> => serialise(() => presentRequest(id, now));

const presentRequest = async (id: string, now: number): Promise<ApprovalRequestRecord | null> => {
  const records = await loadQueue(now);
  const target = records.find((record) => record.id === id);
  if (!target || isTerminal(target.state)) return null;

  const next = records.map((record): ApprovalRequestRecord => {
    if (record.id === id) return { ...record, state: 'presented' };
    return record.state === 'presented' ? { ...record, state: 'queued' } : record;
  });
  await writeRecords(next.map(toDurableRecord));
  return next.find((record) => record.id === id) ?? null;
};

/**
 * Return a presented request to the queue without deciding it.
 *
 * Used when the panel disconnects: closing the panel is never a decision (#113).
 */
export const requeuePresented = (now: number = Date.now()): Promise<void> =>
  serialise(async () => {
    const records = await loadQueue(now);
    const next = records.map((record): ApprovalRequestRecord =>
      record.state === 'presented' ? { ...record, state: 'queued' } : record,
    );
    await writeRecords(next.map(toDurableRecord));
  });

/**
 * Enqueue a request and wait for its terminal outcome.
 *
 * The returned promise settles exactly once: on a user decision, on expiry, or on interruption.
 * Rejects with `RequestQueueFullError`, and queues nothing, when the origin or the queue is already
 * at its cap (D18).
 */
export const enqueueRequest = async (
  input: EnqueueRequestInput,
  content: ApprovalRequestContent = { allowRemember: true },
  now: number = Date.now(),
): Promise<{ record: ApprovalRequestRecord; decision: Promise<ApprovalDecision> }> => {
  const id = newRequestId();
  // Before the first await: see `liveRequests`.
  if (tryClaimSlot(id, input.origin)) {
    // Expiry is applied on read, not timed, so requests that have already expired may still hold
    // slots. Apply it once, which releases them, and try again.
    await serialise(() => loadQueue(now));
    const scope = tryClaimSlot(id, input.origin);
    if (scope) {
      logService.log(LogLevel.WARN, '[Queue] Refused a request because the queue is full', {
        origin: input.origin,
        scope,
      });
      throw new RequestQueueFullError(scope);
    }
  }
  try {
    return await serialise(() => writeNewRequest(id, input, content, now));
  } catch (error) {
    // A request that never reached the queue must not hold its slot.
    forgetRequest(id);
    throw error;
  }
};

const writeNewRequest = async (
  id: string,
  input: EnqueueRequestInput,
  content: ApprovalRequestContent,
  now: number,
): Promise<{ record: ApprovalRequestRecord; decision: Promise<ApprovalDecision> }> => {
  const expiryMinutes = await resolveExpiryMinutes();
  const record: ApprovalRequestRecord = {
    id,
    origin: input.origin,
    requestType: input.requestType,
    eventKind: input.eventKind,
    accountAlias: input.accountAlias,
    accountPubkey: input.accountPubkey,
    activeAccountAlias: input.activeAccountAlias ?? null,
    activeAccountPubkey: input.activeAccountPubkey ?? null,
    createdAt: now,
    // Stamped at creation: a later settings change must not move an existing request (D8).
    expiresAt: now + expiryMinutes * 60 * 1000,
    state: 'queued',
  };

  const records = await loadQueue(now);
  await writeRecords([...records, record].map(toDurableRecord));

  requestContent.set(record.id, content);

  const decision = new Promise<ApprovalDecision>((resolve, reject) => {
    liveCallbacks.set(record.id, {
      settle: resolve,
      fail: reject,
    });
  });

  return { record, decision };
};

/** The identity a request acts for, as recorded on it for the panel and the grant. */
export interface RequestAccount {
  accountAlias: string;
  accountPubkey: string;
  activeAccountAlias: string | null;
  activeAccountPubkey: string | null;
}

/**
 * Name the account on waiting requests that were queued without one.
 *
 * A request that arrives while the vault is locked cannot resolve the account it acts for, so it
 * queues with none, and the panel showed "No active account" even after unlocking (porwr#320).
 * Called once the vault unlocks. `resolve` is the caller's: the queue knows nothing of accounts.
 * Only requests still waiting are touched, and only those with no account: one that already names
 * an account keeps it, because that is what the site is connected as (#116).
 */
export const assignAccountsToWaitingRequests = async (
  resolve: (origin: string) => Promise<RequestAccount | null>,
  now: number = Date.now(),
): Promise<ApprovalRequestRecord[]> => {
  const needsAccount = (record: ApprovalRequestRecord): boolean =>
    !isTerminal(record.state) && record.accountPubkey === null;

  const waiting = await serialise(() => loadQueue(now));
  const origins = new Set(waiting.filter(needsAccount).map((r) => r.origin));
  if (origins.size === 0) return [];

  const accounts = new Map<string, RequestAccount | null>();
  for (const origin of origins) accounts.set(origin, await resolve(origin));

  // Read again before writing: resolving awaits storage, and a request enqueued or decided in the
  // meantime must not be overwritten with the earlier snapshot. Naming runs on every panel read of
  // the queue, not only at unlock (diogel-io/workspace#227).
  return serialise(async () => {
    const updated: ApprovalRequestRecord[] = [];
    const next = (await loadQueue(now)).map((record) => {
      const account = needsAccount(record) ? accounts.get(record.origin) : null;
      if (!account) return record;
      const named: ApprovalRequestRecord = { ...record, ...account };
      updated.push(named);
      return named;
    });

    if (updated.length > 0) await writeRecords(next.map(toDurableRecord));
    return updated;
  });
};

/** One request as it stands now, decided or not, or null once it has been pruned. */
export const getRequestRecord = async (
  id: string,
  now: number = Date.now(),
): Promise<ApprovalRequestRecord | null> =>
  (await serialise(() => loadQueue(now))).find((record) => record.id === id) ?? null;

/**
 * Apply a user decision to one request.
 *
 * Refuses unknown, already-terminal, and expired ids rather than applying them, so a stale panel
 * cannot act on a request that has already moved on (D5).
 */
export const submitDecision = async (
  id: string,
  decision: ApprovalDecision,
  now: number = Date.now(),
): Promise<DecisionResult> => {
  if (deciding.has(id)) {
    logService.log(LogLevel.WARN, '[Queue] Refused concurrent decision', { id });
    return { applied: false, reason: 'already-resolved' };
  }
  deciding.add(id);
  try {
    return await serialise(() => applyDecision(id, decision, now));
  } finally {
    deciding.delete(id);
  }
};

/**
 * Apply one decision, refusing an unknown, expired or already-decided request, an approval for a
 * request that names no account (diogel-io/workspace#227), and a duration its risk class does not
 * allow. Called only from `submitDecision`, which keeps decisions on one request from overlapping.
 */
const applyDecision = async (
  id: string,
  decision: ApprovalDecision,
  now: number,
): Promise<DecisionResult> => {
  const records = await loadQueue(now);
  const target = records.find((record) => record.id === id);

  if (!target) {
    logService.log(LogLevel.WARN, '[Queue] Refused decision for unknown request', { id });
    return { applied: false, reason: 'unknown-request' };
  }

  if (target.state === 'expired') {
    logService.log(LogLevel.WARN, '[Queue] Refused decision for expired request', { id });
    return { applied: false, reason: 'expired' };
  }

  if (isTerminal(target.state)) {
    logService.log(LogLevel.WARN, '[Queue] Refused duplicate decision', {
      id,
      state: target.state,
    });
    return { applied: false, reason: 'already-resolved' };
  }

  // An approval is carried out by the page's waiting call. A request with none, whatever its
  // record says, has nothing to carry it out, so it is ended here and never reported as approved.
  if (decision.approved && !liveCallbacks.has(id)) {
    logService.log(LogLevel.WARN, '[Queue] Refused an approval for a request nobody waits on', {
      id,
    });
    const ended: ApprovalRequestRecord = { ...target, state: 'interrupted' };
    await raiseNoticeFor(records, [ended]);
    await writeRecords(
      records.map((record) => (record.id === id ? ended : record)).map(toDurableRecord),
    );
    forgetRequest(id);
    return { applied: false, reason: 'already-resolved' };
  }

  // An approval is for the account named on the request, and is carried out as that account, so a
  // request that names none cannot be approved. The panel does not offer Approve for one; this is
  // the background's own check (diogel-io/workspace#227).
  if (decision.approved && !target.accountPubkey) {
    logService.log(LogLevel.WARN, '[Queue] Refused an approval for a request with no account', {
      id,
    });
    return { applied: false, reason: 'no-account' };
  }

  // The panel offers only the durations the risk class allows; the background enforces it, since
  // the panel is untrusted for lifecycle purposes (D1, D11, D12, #139).
  if (decision.approved) {
    const content = requestContent.get(id);
    // A decrypt of the account's own data is once only, whatever the panel offered, and so is a
    // decrypt whose account is not known yet. The account is the one on the record now, so a
    // request named only on unlock is covered (workspace#226).
    const allowRemember =
      content?.allowRemember !== false &&
      !isDecryptOnceOnly(target.requestType, content?.counterpartyPubkey, target.accountPubkey);
    const allowed = getAllowedDurations(
      classifyRequest(target.requestType, target.eventKind),
      allowRemember,
    );
    if (!allowed.includes(decision.duration)) {
      logService.log(LogLevel.WARN, '[Queue] Refused a duration the request does not allow', {
        id,
        duration: decision.duration,
      });
      return { applied: false, reason: 'duration-not-allowed' };
    }
  }

  const nextState: ApprovalRequestState = decision.approved ? 'approved' : 'rejected';
  const updated: ApprovalRequestRecord = { ...target, state: nextState };
  await writeRecords(
    records.map((record) => (record.id === id ? updated : record)).map(toDurableRecord),
  );

  const callback = liveCallbacks.get(id);
  forgetRequest(id);
  callback?.settle(decision);

  return { applied: true, record: updated };
};

/**
 * Reconcile persisted state after a service-worker restart.
 *
 * Every non-terminal persisted request has lost its live callback, so it becomes `interrupted`
 * and can never be approved (D7).
 */
export const reconcileInterruptedRequests = (
  now: number = Date.now(),
): Promise<ApprovalRequestRecord[]> => serialise(() => reconcile(now));

const reconcile = async (now: number): Promise<ApprovalRequestRecord[]> => {
  const records = await loadQueue(now);
  const interrupted: ApprovalRequestRecord[] = [];

  const next = records.map((record) => {
    if (isTerminal(record.state) || liveCallbacks.has(record.id)) return record;
    const updated: ApprovalRequestRecord = { ...record, state: 'interrupted' };
    forgetRequest(record.id);
    interrupted.push(updated);
    return updated;
  });

  if (interrupted.length > 0) {
    await raiseNoticeFor(records, interrupted);
    await writeRecords(next.map(toDurableRecord));
    logService.log(LogLevel.WARN, '[Queue] Marked requests interrupted after restart', {
      count: interrupted.length,
    });
  }

  return interrupted;
};

/**
 * Drop terminal records so the session store does not grow without bound.
 *
 * Keeps the one held as a notice: this runs at startup straight after reconciliation, which is
 * what raises the interrupted notice in the first place (S14).
 */
export const pruneResolvedRequests = (now: number = Date.now()): Promise<void> =>
  serialise(async () => {
    const records = await loadQueue(now);
    const noticeId = await readNoticeId();
    const next = records.filter((record) => !isTerminal(record.state) || record.id === noticeId);
    if (next.length !== records.length) {
      await writeRecords(next.map(toDurableRecord));
    }
  });

/**
 * Interrupt every live request for an origin whose page has gone.
 *
 * Called when the last tab holding an origin disappears, which the browser reports through the
 * content script's port. The provider promise those requests would resolve no longer has a page
 * listening to it, so they must become non-signable rather than sit in the queue looking
 * actionable (D7).
 *
 * Scoped to the origin, not to a tab: a request record carries the requesting origin and no tab
 * id, so two tabs on the same origin are indistinguishable here. Interrupting only once *no* tab
 * holds the origin is the conservative reading — it never interrupts a request another live tab
 * might still be waiting on.
 */
export const interruptRequestsForOrigin = async (
  origin: string,
  now: number = Date.now(),
): Promise<ApprovalRequestRecord[]> =>
  interruptMatching((record) => record.origin === origin, { origin }, now);

/**
 * Interrupt one request, because the page port it arrived on has gone (#139).
 *
 * Liveness by origin alone kept a request approvable while any other tab held the same origin;
 * the page channel calls this when the requesting tab's own port disconnects.
 */
export const interruptRequest = async (
  id: string,
  now: number = Date.now(),
): Promise<ApprovalRequestRecord[]> => interruptMatching((record) => record.id === id, { id }, now);

/** Interrupt every live request that acts for an account, because the account was removed. */
export const interruptRequestsForAccount = async (
  accountPubkey: string,
  now: number = Date.now(),
): Promise<ApprovalRequestRecord[]> =>
  interruptMatching((record) => record.accountPubkey === accountPubkey, { accountPubkey }, now);

const interruptMatching = (
  matches: (record: ApprovalRequestRecord) => boolean,
  logContext: Record<string, string>,
  now: number,
): Promise<ApprovalRequestRecord[]> => serialise(() => interruptNow(matches, logContext, now));

const interruptNow = async (
  matches: (record: ApprovalRequestRecord) => boolean,
  logContext: Record<string, string>,
  now: number,
): Promise<ApprovalRequestRecord[]> => {
  const records = await loadQueue(now);
  const interrupted: ApprovalRequestRecord[] = [];

  const next = records.map((record) => {
    if (!matches(record) || isTerminal(record.state)) return record;
    const updated: ApprovalRequestRecord = { ...record, state: 'interrupted' };
    interrupted.push(updated);
    return updated;
  });

  if (interrupted.length === 0) return [];

  await raiseNoticeFor(records, interrupted);
  await writeRecords(next.map(toDurableRecord));
  for (const record of interrupted) {
    const callback = liveCallbacks.get(record.id);
    forgetRequest(record.id);
    // Fail closed: the page is gone, so the request is refused rather than left hanging.
    callback?.settle({ approved: false, duration: 'once', ending: 'interrupted' });
  }

  logService.log(LogLevel.WARN, '[Queue] Marked requests interrupted after the page went away', {
    ...logContext,
    count: interrupted.length,
  });

  return interrupted;
};

/** Test seam: clear in-memory callbacks. Not used by production code. */
export const __resetLiveCallbacksForTests = (): void => {
  liveCallbacks.clear();
  requestContent.clear();
  liveRequests.clear();
  queueChangeListeners.clear();
  queueTail = Promise.resolve();
};
