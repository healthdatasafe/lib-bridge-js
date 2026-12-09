/**
 * The inbox monitor (`cmc:inbox:monitor`, default off): instead of reading the inbox every `intervalS`, the scheduler
 * worker subscribes to changes on the bridge account's inbox (`pryv.Monitor` over socket.io) and runs the same inbox
 * loop (`inboxTick`) when one comes. The loop reads `lagS` behind now (inbox.ts), so a change is run once it is `lagS`
 * old, after `debounceMs`: a burst is one run. The poll stays as a safety net, every `fallbackS` while subscribed and
 * every `intervalS` while not. A monitor that cannot open, or that its transport gave up, is opened again after
 * `retryS`, doubling up to `RETRY_MAX_MS`.
 */
import { pryv } from 'hds-lib';
import { coreUnavailable, logDetail, noteCoreDown, nowS, type Ctx } from './context.ts';
import { INBOX_STREAM, INBOX_TYPES } from './inbox.ts';
import type { InboxMonitor, InboxMonitorFactory, InboxMonitorHandlers } from './types.ts';

export const RETRY_MAX_MS = 600_000;

/** socket.io's disconnect reasons are fixed codes (`transport close`, `ping timeout`, …); anything else is not logged as is. */
function reasonOf (r: unknown): string {
  return typeof r === 'string' && /^[a-z ]{1,40}$/.test(r) ? r : 'unknown';
}

/**
 * The default monitor: `pryv.Monitor` (hds-lib's `pryv`, patched with `@pryv/monitor` and `@pryv/socket.io`) with its
 * socket.io update method, on a connection of its own to the bridge account, so closing it closes no other socket.
 */
export const pryvInboxMonitor: InboxMonitorFactory = (bridge, scope, on) => {
  const P = pryv as any;
  const apiEndpoint = (bridge as { apiEndpoint?: unknown }).apiEndpoint;
  let monitor: any = null;
  let socket: any = null;
  let opened = false;
  let closed = false;
  const onDisconnect = (reason: unknown): void => {
    if (closed) return;
    const r = reasonOf(reason);
    // closed by the server: socket.io-client does not reconnect on its own
    if (r === 'io server disconnect') on.failed(new Error('socket.io: closed by the server'));
    else on.disconnected(r);
  };
  const onReconnect = (): void => { if (!closed) on.reconnected(); };
  const stopMonitor = (): void => {
    try { monitor?.stop(); } catch { /* still starting: open() stops it once start() returns */ }
  };
  return {
    async open () {
      if (typeof apiEndpoint !== 'string') throw new Error('cmc inbox monitor: the bridge connection has no apiEndpoint');
      const connection = new P.Connection(apiEndpoint);
      monitor = new P.Monitor(connection, { ...scope });
      let lastError: unknown = null;
      monitor.on('event', (e: { id?: string, time?: number }) => { if (!closed) on.change(e); });
      monitor.on('error', (e: unknown) => {
        if (closed) return;
        // before open() resolves, its rejection says what failed
        if (!opened) { lastError = e; return; }
        // the transport gave up: the socket update method dropped its socket and nothing will reopen it
        if (socket != null && socket._io == null) on.failed(e);
        else on.error(e);
      });
      // Added before start(), so start() waits for the subscription. With an `error` listener, a failed opening does not
      // fail start(): it is emitted, and the update method has no socket.
      const updater = new P.Monitor.UpdateMethod.Socket();
      monitor.addUpdateMethod(updater);
      await monitor.start();
      if (closed) { stopMonitor(); return; }
      if (updater.socket == null) {
        stopMonitor();
        throw lastError ?? new Error('socket.io: not subscribed');
      }
      socket = connection.socket;
      socket.on('disconnect', onDisconnect);
      socket.on('reconnect', onReconnect);
      opened = true;
    },
    close () {
      if (closed) return;
      closed = true;
      if (socket != null) {
        socket.removeListener('disconnect', onDisconnect);
        socket.removeListener('reconnect', onReconnect);
      }
      stopMonitor();
    }
  };
};

export type InboxWatchState = 'connected' | 'disconnected';

export interface InboxWatch {
  readonly state: InboxWatchState;
  stop (): void;
  /** Tests: the wait before the next opening, null when none is planned. */
  readonly retryInMs: number | null;
}

/**
 * Open the monitor and keep it open. `push` runs the inbox (the caller's loop guard: never two runs at once);
 * `changed` is told each time the monitor is subscribed or not any more (the poll's interval follows it).
 */
export function startInboxWatch (
  ctx: Ctx, factory: InboxMonitorFactory, hooks: { push: () => void, changed: (state: InboxWatchState) => void }
): InboxWatch {
  const o = ctx.o.inbox.monitor;
  const intervalS = ctx.o.inbox.intervalMs / 1000;
  const lagMs = ctx.o.inbox.lagS * 1000;
  let state: InboxWatchState = 'disconnected';
  let stopped = false;
  let current: InboxMonitor | null = null;
  let generation = 0;
  let retryMs = o.retryMs;
  let retryTimer: NodeJS.Timeout | null = null;
  let retryInMs: number | null = null;

  // ---- push runs ---- //
  /** Per change not run yet: when (ctx clock, ms) a run first reads it (`time` + `lagS`). */
  let due: number[] = [];
  let pushTimer: NodeJS.Timeout | null = null;
  let pushAt = Infinity;
  const schedule = (): void => {
    if (stopped || due.length === 0) return;
    const at = Math.min(...due) + o.debounceMs;
    if (pushTimer != null) {
      if (pushAt <= at) return;
      clearTimeout(pushTimer);
    }
    pushAt = at;
    pushTimer = setTimeout(fire, Math.max(0, at - ctx.now()));
    pushTimer.unref();
  };
  const fire = (): void => {
    pushTimer = null;
    pushAt = Infinity;
    if (stopped) return;
    // this run reads up to now - lagS: every change due by now
    const now = ctx.now();
    due = due.filter(d => d > now);
    hooks.push();
    schedule();
  };
  const change = (event: { time?: number }): void => {
    const now = ctx.now();
    const readable = typeof event?.time === 'number' && Number.isFinite(event.time) ? event.time * 1000 + lagMs : now;
    // an event dated ahead of this clock waits lagS at most: the next poll reads it anyway
    due.push(Math.min(Math.max(readable, now), now + lagMs));
    schedule();
  };

  // ---- the monitor's life ---- //
  const setState = (next: InboxWatchState, line: string | null): void => {
    if (state === next) return;
    state = next;
    if (line != null) {
      if (next === 'connected') ctx.logger.info(line);
      else ctx.logger.warn(line);
    }
    hooks.changed(next);
  };
  const fallbackLine = (what: string): string => `cmc inbox: monitor ${what}, fallback poll every ${o.fallbackMs / 1000} s`;
  const retryLater = (err: unknown, what: string): void => {
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    const down = coreUnavailable(err);
    const why = down != null ? `the core is unavailable (${down})` : logDetail(err);
    const line = `cmc inbox: monitor ${what} (${why}), polling every ${intervalS} s, next try in ${delay >= 1000 ? `${Math.round(delay / 1000)} s` : `${delay} ms`}`;
    if (state === 'connected') setState('disconnected', line);
    else ctx.logger.warn(line);
    retryInMs = delay;
    retryTimer = setTimeout(() => { retryTimer = null; retryInMs = null; open(); }, delay);
    retryTimer.unref();
  };
  const open = (): void => {
    if (stopped) return;
    const mine = ++generation;
    const live = (): boolean => !stopped && generation === mine;
    const lost = (err: unknown, what: string): void => {
      if (!live()) return;
      generation++; // this monitor's handlers say nothing more
      current?.close();
      current = null;
      retryLater(err, what);
    };
    const on: InboxMonitorHandlers = {
      change: (e) => { if (live()) change(e); },
      disconnected: (reason) => {
        if (live()) setState('disconnected', `cmc inbox: monitor disconnected (${reasonOf(reason)}), polling every ${intervalS} s until it reconnects`);
      },
      reconnected: () => { if (live()) setState('connected', fallbackLine('reconnected')); },
      failed: (err) => { lost(err, 'lost'); },
      error: (err) => {
        if (live() && !noteCoreDown(ctx, err, 'the inbox monitor\'s read')) ctx.logger.warn(`cmc inbox: monitor: ${logDetail(err)}`);
      }
    };
    let m: InboxMonitor;
    try {
      m = factory(ctx.bridge(), { streams: [INBOX_STREAM], types: [...INBOX_TYPES], modifiedSince: nowS(ctx) }, on);
    } catch (err) {
      lost(err, 'could not open');
      return;
    }
    current = m;
    m.open().then(() => {
      if (!live()) { m.close(); return; }
      retryMs = o.retryMs;
      setState('connected', fallbackLine('connected'));
    }, (err: unknown) => { lost(err, 'could not open'); });
  };

  open();
  return {
    get state () { return state; },
    get retryInMs () { return retryInMs; },
    stop () {
      if (stopped) return;
      stopped = true;
      if (retryTimer != null) clearTimeout(retryTimer);
      if (pushTimer != null) clearTimeout(pushTimer);
      current?.close();
      current = null;
    }
  };
}
