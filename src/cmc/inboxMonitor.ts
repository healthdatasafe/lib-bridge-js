/**
 * The inbox monitor (`cmc:inbox:monitor`, default off): instead of reading the inbox every `intervalS`, the scheduler
 * worker watches the bridge account's inbox (`pryv.Monitor`, woken over socket.io) and runs the same inbox loop
 * (`inboxTick`) when an inbox event comes. A change with an id is run after `debounceMs` (a burst is one run), and that
 * run handles it at once, read by id (the fast read, inbox.ts). The loop's own read stays `lagS` behind now (inbox.ts), so
 * a change is also run once it is `lagS` old: that read catches what the fast read missed (an event committed late, a
 * change the monitor never saw) and skips what it handled. The poll stays as a safety net, every `fallbackS` while subscribed and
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

export interface PryvInboxMonitorOptions {
  /** How long `open()` (and a reconnection) waits for the core to answer on the socket (default 15 000 ms). */
  answerTimeoutMs?: number;
  /** Tests: the connection the monitor opens on the bridge's apiEndpoint (default `new pryv.Connection(apiEndpoint)`). */
  connection?: (apiEndpoint: string) => any;
}

const ANSWER_TIMEOUT_MS = 15_000;
/** Without the core's time, the first read starts this much earlier than the bridge's clock says. */
export const CLOCK_MARGIN_S = 60;

/**
 * `modifiedSince` (the bridge's clock) on the core's clock: events' `modified` is the core's time, so a bridge clock ahead
 * of the core's would leave out the inbox events of the first seconds after the opening. `pryv.Connection` keeps the
 * offset from each answer's `meta.serverTime` (`deltaTime`); one `access-info` read gives it. Without it (no `meta`), the
 * bridge's clock less `CLOCK_MARGIN_S`: an event read twice only makes one more inbox run, which reads from its cursor.
 */
async function coreModifiedSince (connection: any, bridgeS: number): Promise<number> {
  try {
    await connection.get('access-info');
    const delta = connection.deltaTime;
    if (typeof delta === 'number' && Number.isFinite(delta)) return bridgeS + delta;
  } catch (err) {
    // the core cannot be read: open() fails with why (only an answer without `meta` falls back)
    if (!/meta/i.test((err as Error)?.message ?? '')) throw err;
  }
  return bridgeS - CLOCK_MARGIN_S;
}

/**
 * The default monitor: `pryv.Monitor` (hds-lib's `pryv`, patched with `@pryv/monitor` and `@pryv/socket.io`) reading the
 * inbox, woken by the core's coarse `eventsChanged` on a socket.io connection of its own to the bridge account (closing it
 * closes no other socket).
 *
 * Not a scoped subscription (`@pryv/monitor`'s Socket update method, `subscribe` + `notificationsChanged`), on purpose:
 * the core sends a scoped notification only for an event written through its API (events.ts `notify`), and an accept
 * never reaches the inbox that way. The person's core posts it on the capability's responses
 * stream (`:_cmc:_internal:responses:<capId>`, outside the scope); the bridge's core then writes the inbox copy itself
 * (open-pryv.io `handleIncomingAccept`, `mall.events.create`), with no notification, and the stamps that follow
 * (`notifyEventChanged`) send the coarse signal only, which a connection holding a scope never receives (Manager.ts
 * `emitCoarse`). A scoped monitor stayed `connected` and was never woken by an accept. The coarse signal comes for every
 * events change of the account, the dispatch's `completed` stamp after the inbox copy included; each one reads the inbox
 * from where the last read left off (`modifiedSince`), so only inbox events are reported.
 */
export function createPryvInboxMonitor (opts: PryvInboxMonitorOptions = {}): InboxMonitorFactory {
  const answerTimeoutMs = opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  const P = pryv as any;
  const newConnection = opts.connection ?? ((apiEndpoint: string) => new P.Connection(apiEndpoint));
  return (bridge, scope, on) => {
    const apiEndpoint = (bridge as { apiEndpoint?: unknown }).apiEndpoint;
    let monitor: any = null;
    let socket: any = null;
    let opened = false;
    let closed = false;
    /** Ends the answer waits still on (close()). */
    const aborts = new Set<(err: Error) => void>();

    /**
     * Resolves once the core answers a call on this socket: it then holds the connection, and its account's
     * notifications reach it (the core sets a connection up after socket.io's `connect`, and drops a call that comes
     * before; the call is sent again until one is answered). `getSubscriptions` is answered by every core: by the
     * scoped-subscription protocol, or as an unknown method by an older one.
     */
    const answered = (): Promise<void> => {
      let resend: NodeJS.Timeout | undefined;
      let timer: NodeJS.Timeout | undefined;
      let abort: ((err: Error) => void) | undefined;
      return new Promise<void>((resolve, reject) => {
        abort = reject;
        aborts.add(abort);
        const ask = (): void => {
          try { socket.getSubscriptions().then(() => resolve(), () => resolve()); } catch (err) { reject(err); }
        };
        ask();
        resend = setInterval(ask, Math.max(1, Math.min(1000, Math.floor(answerTimeoutMs / 3))));
        resend.unref();
        timer = setTimeout(() => reject(new Error(`socket.io: no answer from the core within ${answerTimeoutMs} ms`)), answerTimeoutMs);
        timer.unref();
      }).finally(() => {
        clearInterval(resend);
        clearTimeout(timer);
        if (abort != null) aborts.delete(abort);
      });
    };
    /** Read what changed in the inbox since the last read (its failure goes to the monitor's `error`). */
    const read = (): void => {
      if (!closed) monitor.updateEvents().catch(() => { /* stopped meanwhile */ });
    };
    const onEventsChanged = (): void => { read(); };
    const onDisconnect = (reason: unknown): void => {
      if (closed) return;
      const r = reasonOf(reason);
      // closed by the server: socket.io-client does not reconnect on its own
      if (r === 'io server disconnect') on.failed(new Error('socket.io: closed by the server'));
      else on.disconnected(r);
    };
    // socket.io-client reconnected: connected once the core answers; nothing was notified meanwhile, so read the inbox
    const onReconnect = (): void => {
      if (closed) return;
      answered().then(() => {
        if (closed) return;
        on.reconnected();
        read();
      }, (err: unknown) => { if (!closed) on.failed(err); });
    };
    const onSocketError = (err: unknown): void => {
      if (closed) return;
      // the transport gave up (`@pryv/socket.io` dropped its socket.io-client socket): nothing will reopen it
      if (socket._io == null) on.failed(err);
      else on.error(err);
    };
    const SOCKET_LISTENERS: Array<[string, (...a: any[]) => void]> = [
      ['eventsChanged', onEventsChanged], ['disconnect', onDisconnect], ['reconnect', onReconnect], ['error', onSocketError]
    ];
    const closeSocket = (): void => {
      if (socket == null) return;
      for (const [name, fn] of SOCKET_LISTENERS) socket.removeListener(name, fn);
      try { socket.close(); } catch { /* already closed */ }
      socket = null;
    };
    const stopMonitor = (): void => {
      try { monitor?.stop(); } catch { /* still starting: open() stops it once start() returns */ }
    };

    return {
      async open () {
        if (typeof apiEndpoint !== 'string') throw new Error('cmc inbox monitor: the bridge connection has no apiEndpoint');
        const connection = newConnection(apiEndpoint);
        const modifiedSince = await coreModifiedSince(connection, scope.modifiedSince);
        if (closed) return;
        monitor = new P.Monitor(connection, { ...scope, modifiedSince });
        let lastError: unknown = null;
        monitor.on('event', (e: { id?: string, time?: number }) => { if (!closed) on.change(e); });
        monitor.on('error', (e: unknown) => {
          if (closed) return;
          // before open() resolves, its rejection says what failed
          if (!opened) { lastError ??= e; return; }
          on.error(e);
        });
        try {
          // the first read (streams, then the inbox since `modifiedSince`); no update method: the socket is ours
          await monitor.start();
          if (closed) return;
          if (lastError != null) throw lastError;
          const s = await connection.socket.open();
          if (closed) { try { s.close(); } catch { /* already closed */ } return; }
          socket = s;
          for (const [name, fn] of SOCKET_LISTENERS) socket.on(name, fn);
          await answered();
          if (closed) return;
          // a change between the first read and now was notified to nobody: read it
          await monitor.updateEvents();
          if (closed) return;
          if (lastError != null) throw lastError;
          opened = true;
        } catch (err) {
          closeSocket();
          stopMonitor();
          throw err;
        } finally {
          if (closed) { closeSocket(); stopMonitor(); }
        }
      },
      close () {
        if (closed) return;
        closed = true;
        for (const abort of [...aborts]) abort(new Error('cmc inbox monitor: closed'));
        closeSocket();
        stopMonitor();
      }
    };
  };
}

export const pryvInboxMonitor: InboxMonitorFactory = createPryvInboxMonitor();

export type InboxWatchState = 'connected' | 'disconnected';

export interface InboxWatch {
  readonly state: InboxWatchState;
  stop (): void;
  /** Tests: the wait before the next opening, null when none is planned. */
  readonly retryInMs: number | null;
}

/**
 * Open the monitor and keep it open. `push` runs the inbox (the caller's loop guard: never two runs at once), with the
 * ids of the inbox events seen since the last push, for its fast read (the caller keeps the ones a run in progress has
 * not taken); `changed` is told each time the monitor is subscribed or not any more (the poll's interval follows it).
 */
export function startInboxWatch (
  ctx: Ctx, factory: InboxMonitorFactory, hooks: { push: (fastIds: string[]) => void, changed: (state: InboxWatchState) => void }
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
  /** Per change not run yet: when (ctx clock, ms) a run first reads it: at once by id, `time` + `lagS` by the lagged read. */
  let due: number[] = [];
  /** The ids seen since the last push, for its fast read. */
  const fastIds = new Set<string>();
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
    const ids = [...fastIds];
    fastIds.clear();
    hooks.push(ids);
    schedule();
  };
  const change = (event: { id?: string, time?: number }): void => {
    const now = ctx.now();
    if (typeof event?.id === 'string' && event.id !== '') {
      fastIds.add(event.id);
      due.push(now);
    }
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
