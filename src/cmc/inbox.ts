/**
 * The inbox loop (DESIGN.md §5.2 steps 1-4), scheduler worker only, so the cursor event has a
 * single writer.
 *
 * Read by a persisted cursor lagging `now` by `lagS` (an event whose time was set before a slow
 * commit is still read), ascending, page by page. `fromTime` is inclusive: the ids at the
 * cursor's time (`overlapIds`) are not processed twice. An arrival that cannot be decided now
 * (grant state unknown, core unreachable, relationship busy) goes to a persisted retry list
 * with backoff, and the cursor still advances: one unreachable core never stalls the others.
 * This replaces mira's in-memory 24 h lookback (B-2026-11-18-11).
 *
 * With the inbox monitor (inboxMonitor.ts), a run is also handed the ids of the inbox events the monitor just saw, and
 * handles them first, read by id with no lag (the fast read); an accept it would skip or refuse, and a revoke notice
 * whose grant still answers, are left to the lagged read. The lagged read stays the safety net: it still reads
 * every event, and skips the ones already handled ahead of the cursor (`ahead`). Runs never overlap (the module's
 * loop guard), so one event is never handled by two runs at once, and the state has one writer.
 */
import { SyncStateStore } from '../lib/syncState.ts';
import { getCmcStreamId } from '../lib/bridgeAccount.ts';
import { nowS, coreNowS, recordError, record, logDetail, noteCoreDown, type Ctx } from './context.ts';
import { processAccept, type ArrivalOutcome } from './accept.ts';
import { processRevokeNotice } from './revoke.ts';

export const INBOX_STATE_KEY = 'inbox';
export const PAGE_LIMIT = 200;
const RETRY_BASE_S = 30;
const RETRY_MAX_DELAY_S = 3600;
/** About two days at the capped delay: an arrival still undecided then is dropped (logged). */
const RETRY_MAX_ATTEMPTS = 50;
/**
 * An empty window still moves the cursor to `toTime`, persisted at most this often (a tick runs
 * every 30 s). Without it a quiet inbox never writes a cursor, and a restart falls back to
 * `initialCursor` again: an accept made during a long outage before the first arrival was lost.
 */
export const EMPTY_ADVANCE_S = 3600;

export interface RetryItem { id: string; attempts: number; notBefore: number }
/** An arrival handled (done, skipped or refused) before the lagged read reached it: by the fast read, or a retry. */
export interface AheadItem { id: string; time: number }
export interface InboxState { cursor: number; overlapIds: string[]; retry: RetryItem[]; ahead: AheadItem[] }
/** `ahead` holds at most this many: when full, the fast read waits for the lagged read to move past them. */
export const AHEAD_MAX = 1000;
/** A fast read takes at most this many ids, read this many per call (the rest: the lagged read). */
export const FAST_MAX = 500;
const FAST_BATCH = 100;

const ACCEPT = 'consent/accept-cmc';
const REVOKE = 'consent/revoke-cmc';
/** What the inbox loop reads (and the inbox monitor watches). */
export const INBOX_STREAM = ':_cmc:inbox';
export const INBOX_TYPES = [ACCEPT, REVOKE];
/** A run from the poll's timer, or one a monitor's change asked for. */
export type InboxRunMethod = 'cmc:inbox-poll' | 'cmc:inbox-push';

export function inboxStore (ctx: Ctx): SyncStateStore<InboxState> {
  return new SyncStateStore<InboxState>({
    connection: () => ctx.bridge(),
    mainStreamId: () => '',
    streamId: () => getCmcStreamId()
  });
}

/**
 * `live`: a revoke notice whose relationship's grant still answers (nothing torn down); final for the lagged read.
 * `tentative`: the fast read's (see `processAccept`).
 */
async function processArrival (ctx: Ctx, event: any, tentative = false): Promise<ArrivalOutcome | 'live'> {
  try {
    if (event.type === ACCEPT) return await processAccept(ctx, event, tentative);
    if (event.type === REVOKE) return await processRevokeNotice(ctx, event);
    return 'skip';
  } catch (e) {
    if (!noteCoreDown(ctx, e, 'an inbox arrival')) ctx.logger.warn(`cmc inbox: arrival ${event.id} failed, will retry: ${logDetail(e)}`);
    return 'retry';
  }
}

function scheduleRetry (ctx: Ctx, state: InboxState, id: string, attempts: number): void {
  if (attempts >= RETRY_MAX_ATTEMPTS) {
    ctx.logger.warn(`cmc inbox: arrival ${id} dropped after ${attempts} attempts`);
    return;
  }
  const delay = Math.min(RETRY_BASE_S * 2 ** attempts, RETRY_MAX_DELAY_S);
  state.retry.push({ id, attempts: attempts + 1, notBefore: nowS(ctx) + delay });
  recordError('cmc_inbox_retry');
}

/** A poll this long (ms) is logged at info with the time of each of its steps (B-2026-12-08-2); a faster one says nothing. */
export const SLOW_POLL_MS = 1000;

/** Not an event the inbox loop handles: gone, trashed, or not an accept or revoke on the inbox. */
function notAnArrival (event: any): boolean {
  return event == null || event.trashed === true || typeof event.time !== 'number' ||
    !INBOX_TYPES.includes(event.type) || !(event.streamIds ?? []).includes(INBOX_STREAM);
}

/**
 * One run. `fastIds`: inbox events the monitor just saw, handled first with no lag (see the header); an id already
 * handled, queued for retry, or behind the cursor (the lagged read is past it: handled then, as before) is left alone.
 */
export async function inboxTick (ctx: Ctx, method: InboxRunMethod = 'cmc:inbox-poll', fastIds: readonly string[] = []): Promise<void> {
  const started = ctx.now();
  // per-step wall time (ms) and count, for the slow-poll line only
  const steps: Record<string, { ms: number, n: number }> = {};
  const timed = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = ctx.now();
    try {
      return await fn();
    } finally {
      const s = steps[step] ?? (steps[step] = { ms: 0, n: 0 });
      s.ms += ctx.now() - t0;
      s.n++;
    }
  };
  const store = inboxStore(ctx);
  const stored = await timed('state', () => store.get(INBOX_STATE_KEY));
  const state: InboxState = { cursor: ctx.o.inbox.initialCursor ?? 0, overlapIds: [], retry: [], ahead: [], ...(stored ?? {}) };
  if (!Array.isArray(state.ahead)) state.ahead = [];
  const persist = async (): Promise<void> => {
    // the lagged read never reads again behind the cursor: what is there is not needed any more
    state.ahead = state.ahead.filter(a => a.time >= state.cursor).slice(-AHEAD_MAX);
    if (await timed('persist', () => store.patch(INBOX_STATE_KEY, state)) == null) throw new Error('cmc inbox: cursor write failed');
    ctx.seen.cursor = state.cursor;
  };
  /** An arrival handled for good before the lagged read reaches it: that read skips it. */
  const handledAhead = (event: any): void => {
    if (event.time >= state.cursor && !state.ahead.some(a => a.id === event.id)) state.ahead.push({ id: event.id, time: event.time });
  };
  const bridge = ctx.bridge();
  // handled by the fast read; by the lagged read (`fresh`, which alone decides whether its window was empty)
  let fastN = 0;
  let fresh = 0;

  // 0. what the monitor just saw, by id, with no lag (none while `ahead` is full: an entry dropped would be handled twice)
  const pending = (id: string): boolean => typeof id === 'string' && id !== '' &&
    !state.overlapIds.includes(id) && !state.ahead.some(a => a.id === id) && !state.retry.some(r => r.id === id);
  const fast = state.ahead.length >= AHEAD_MAX ? [] : [...new Set(fastIds)].filter(pending).slice(0, FAST_MAX);
  if (fast.length > 0) {
    const arrivals: any[] = [];
    try {
      for (let i = 0; i < fast.length; i += FAST_BATCH) {
        const ids = fast.slice(i, i + FAST_BATCH);
        const got = await timed('fast-read', () => bridge.api(ids.map(id => ({ method: 'events.getOne', params: { id } }))));
        for (const r of got ?? []) if (!notAnArrival(r?.event) && r.event.time >= state.cursor) arrivals.push(r.event);
      }
    } catch (e) {
      // the lagged read gets them
      if (!noteCoreDown(ctx, e, 'the inbox fast read')) ctx.logger.warn(`cmc inbox: fast read failed, left to the lagged read: ${logDetail(e)}`);
    }
    // in time order, as the lagged read
    arrivals.sort((a, b) => a.time - b.time);
    let changed = false;
    for (const event of arrivals) {
      if (state.ahead.length >= AHEAD_MAX) break;
      fastN++;
      const outcome = await timed('arrival', () => processArrival(ctx, event, true));
      if (outcome === 'retry') {
        scheduleRetry(ctx, state, event.id, 0);
        changed = true;
      } else if (outcome !== 'live' && outcome !== 'defer') {
        // only a decision on settled data is final: a revoke notice that met a live grant (the person's core deletes it
        // after delivering the notice) and an accept that would be skipped or refused are the lagged read's to decide
        handledAhead(event);
        changed = true;
      }
    }
    if (changed) await persist();
  }

  // 1. the retry list, before new events
  const due = state.retry.filter(r => r.notBefore <= nowS(ctx));
  if (due.length > 0) {
    state.retry = state.retry.filter(r => r.notBefore > nowS(ctx));
    for (const r of due) {
      const got = await timed('retry-read', () => bridge.api([{ method: 'events.getOne', params: { id: r.id } }]));
      if (got?.[0]?.error?.id === 'unknown-resource') continue;
      const event = got?.[0]?.event;
      // the core answers a trashed event by id (`trashed: true`): as the fast read, it is not an arrival any more
      if (event != null && notAnArrival(event)) {
        ctx.logger.warn(`cmc inbox: arrival ${r.id} dropped after ${r.attempts} attempts: ${event.trashed === true ? 'trashed' : 'not an arrival'}`);
        continue;
      }
      const outcome = event == null ? 'retry' : await timed('arrival', () => processArrival(ctx, event));
      if (outcome === 'retry') scheduleRetry(ctx, state, r.id, r.attempts);
      // queued by the fast read, the lagged read may not be past it yet
      else if (event != null && outcome !== 'live') handledAhead(event);
    }
    await persist();
  }

  // 2. new arrivals, oldest first, page by page. On the core's clock: a bridge clock ahead of it by more than lagS would
  // move the cursor past events the core has not committed yet (B-2026-12-10-3)
  const toTime = coreNowS(ctx) - ctx.o.inbox.lagS;
  let drained = false;
  for (;;) {
    if (state.cursor > toTime) { drained = true; break; }
    const res = await timed('read', () => bridge.api([{
      method: 'events.get',
      params: { streams: [INBOX_STREAM], types: INBOX_TYPES, fromTime: state.cursor, toTime, sortAscending: true, limit: PAGE_LIMIT }
    }]));
    if (res?.[0]?.error != null) throw Object.assign(new Error(`cmc inbox: read failed: ${res[0].error.id}`), { id: res[0].error.id });
    const events: any[] = res?.[0]?.events ?? [];
    if (events.length === 0) { drained = true; break; }
    const seen = new Set([...state.overlapIds, ...state.ahead.map(a => a.id)]);
    const queued = new Set(state.retry.map(r => r.id));
    let pageFresh = 0;
    for (const event of events) {
      if (seen.has(event.id) || queued.has(event.id)) continue;
      pageFresh++;
      if (await timed('arrival', () => processArrival(ctx, event)) === 'retry') scheduleRetry(ctx, state, event.id, 0);
    }
    fresh += pageFresh;
    const last = events[events.length - 1].time as number;
    const atLast = events.filter(e => e.time === last).map(e => e.id as string);
    const overlapIds = last === state.cursor ? [...new Set([...state.overlapIds, ...atLast])] : atLast;
    const moved = last !== state.cursor;
    // the arrivals at the cursor come back on every tick: rewrite the state only when it changed
    const changed = moved || pageFresh > 0 || overlapIds.length !== state.overlapIds.length;
    state.overlapIds = overlapIds;
    state.cursor = last;
    if (changed) await persist();
    if (events.length < PAGE_LIMIT) { drained = true; break; }
    if (!moved) {
      // a full page at one single time: the cursor cannot page past it
      ctx.logger.warn(`cmc inbox: more than ${PAGE_LIMIT} arrivals at time ${last}; the rest waits for the next tick`);
      break;
    }
  }
  // 3. nothing new up to toTime: move past the empty window (throttled, see EMPTY_ADVANCE_S)
  const idle = fresh === 0 && drained;
  if (idle && toTime > state.cursor && (stored == null || toTime - state.cursor >= EMPTY_ADVANCE_S)) {
    state.cursor = toTime;
    state.overlapIds = [];
    await persist();
  }
  ctx.seen.cursor = idle ? Math.max(state.cursor, toTime) : state.cursor;
  record(method, '2xx', started, ctx);
  const total = ctx.now() - started;
  if (total >= SLOW_POLL_MS) {
    // the steps' sum short of the total is time spent between them (this worker's event loop)
    const parts = Object.entries(steps).map(([k, s]) => `${k} ${Math.round(s.ms)}${s.n > 1 ? `/${s.n}` : ''}`).join(', ');
    ctx.logger.info(`cmc inbox: slow ${method === 'cmc:inbox-push' ? 'push run' : 'poll'} ${Math.round(total)} ms (${parts}; ${fresh + fastN} new)`);
  }
}
