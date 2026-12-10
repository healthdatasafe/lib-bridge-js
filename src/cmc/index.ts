/**
 * CMC relationship module for collector-side bridges (plan 129, DESIGN.md).
 *
 *   const cmcRel = createCmcRelationships({ hooks, ... });   // options override config `cmc:`
 *   await cmcRel.start(app);   // in PluginBridge.init, before observability collects the routes
 *
 * Periodic work (inbox, scope answers, reconciliation) runs on the scheduler worker only;
 * everything touching one relationship runs under its owned, generation-checked lease. With
 * `cmc:inbox:monitor`, the inbox also runs on a change (inboxMonitor.ts), handling the changed events at once (read by
 * id) and again once `lagS` old as the safety net, polled every `fallbackS` meanwhile.
 */
import type { Application } from 'express';
import boiler from 'dev-boiler';
import { CmcRelationshipError, createContext, coreNowS, getEntry, listEntries, record, logDetail, noteCoreDown, sameAccess, type Ctx, type Entry } from './context.ts';
import { inboxTick, type InboxRunMethod } from './inbox.ts';
import { pryvInboxMonitor, startInboxWatch, type InboxWatch } from './inboxMonitor.ts';
import { scopeTick, widen, replace, requestDataSet, openRequest } from './scope.ts';
import { ensureLive, firstConnectAllowed, reportAccessError, revoke } from './revoke.ts';
import { mountWebhookRoute, reconcileOne } from './webhook.ts';
import { publishStatus, sendAlert, settleStatusWrites } from './status.ts';
import { createInvite, checkScope, newScopeState } from './invite.ts';
import { bindConversation } from './conversation.ts';
import type { CmcRelationship, CmcRelationships, CmcRelationshipsOptions, CmcRelationshipRecord } from './types.ts';
import { logKey } from './logKey.ts';

const { getConfig } = boiler;

const SCOPE_PROBE_MS = 60_000;
/**
 * The reconciliation at start is spread over this, or `RECONCILE_START_STEP_MS` per relationship when longer, never over
 * more than the period: at most 4 polls a second (each with a grant check and `onChange`, the grant checks being
 * forgotten by a restart).
 */
export const RECONCILE_START_SPREAD_MS = 60_000;
export const RECONCILE_START_STEP_MS = 250;

function deepFreeze<T> (o: T): T {
  if (o != null && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

function makeRelationship (ctx: Ctx, entry: Entry): CmcRelationship {
  const { userKey, apiEndpoint } = entry;
  const snapshot = deepFreeze(structuredClone(entry.record)) as Readonly<CmcRelationshipRecord>;
  return {
    userKey,
    record: snapshot,
    connection: () => ctx.connectionFor(apiEndpoint) as any,
    scope: {
      widen: (add, opts) => widen(ctx, userKey, add, opts),
      replace: (full, opts) => replace(ctx, userKey, full, opts),
      requestDataSet: (formSpec, opts) => requestDataSet(ctx, userKey, formSpec, opts),
      pending: () => openRequest(ctx, entry)
    },
    status: (outcome) => publishStatus(ctx, entry, outcome),
    sendSystemAlert: (a) => sendAlert(ctx, { username: snapshot.username, host: snapshot.host, scopeStreamId: snapshot.scopeStreamId }, a),
    conversation: bindConversation({ person: () => ctx.connectionFor(apiEndpoint), bridge: () => ctx.bridge(), record: snapshot })
  };
}

interface Loop {
  name: string;
  everyMs: () => number;
  run: (method: InboxRunMethod) => Promise<void>;
  timer?: NodeJS.Timeout;
  /** The interval the timer was set with. */
  armedMs?: number;
  running?: Promise<void>;
  /** A push run asked for while one ran: run once more after it. */
  again?: boolean;
}

const internals = new WeakMap<CmcRelationships, {
  ctx: () => Promise<Ctx>,
  inboxTick: () => Promise<void>,
  scopeTick: () => Promise<void>,
  reconcileTick: () => Promise<void>,
  inboxEveryMs: () => number | null,
  inboxWatch: () => InboxWatch | null
}>();

export function createCmcRelationships (options: CmcRelationshipsOptions): CmcRelationships {
  let ctxPromise: Promise<Ctx> | null = null;
  let lastCtx: Ctx | null = null;
  const scopeState = newScopeState();
  const getCtx = (): Promise<Ctx> => {
    if (ctxPromise == null) {
      ctxPromise = createContext(options).then(ctx => {
        ctx.rel = (entry: Entry) => makeRelationship(ctx, entry);
        lastCtx = ctx;
        return ctx;
      });
      ctxPromise.catch(() => { ctxPromise = null; });
    }
    return ctxPromise;
  };

  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, fn: () => void): void => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    t.unref();
    timers.add(t);
  };

  /**
   * Each relationship at its own offset, spread over the period (`atStart`: see `RECONCILE_START_SPREAD_MS`). The listed
   * entry is handed on: `reconcileOne` reads no record before its dispatch (B-2026-12-07-4).
   */
  const reconcileTick = async (atStart = false): Promise<void> => {
    const ctx = await getCtx();
    const entries = await listEntries(ctx);
    const spreadMs = atStart
      ? Math.min(ctx.o.reconcileMs, Math.max(RECONCILE_START_SPREAD_MS, entries.length * RECONCILE_START_STEP_MS))
      : ctx.o.reconcileMs;
    const step = entries.length > 0 ? spreadMs / entries.length : 0;
    entries.forEach((e, i) => later(Math.floor(i * step), () => {
      reconcileOne(ctx, e.userKey, e).catch(err => {
        if (!noteCoreDown(ctx, err, 'reconciliation')) ctx.logger.warn(`cmc reconcile ${logKey(e.userKey)}: ${logDetail(err)}`);
      });
    }));
  };

  const loops: Loop[] = [];
  let started = false;
  let inboxLoop: Loop | null = null;
  let watch: InboxWatch | null = null;
  /** B-2026-12-10-1: the apps the webhook route is mounted on (once each), the one it answers for, its dispatches running. */
  const routeMounted = new WeakSet<Application>();
  let routeApp: Application | null = null;
  const hookDispatches = new Set<Promise<unknown>>();

  /** `push`: a run the inbox monitor asked for; one asked for while a run is on runs right after it. */
  const runLoop = (ctx: Ctx, loop: Loop, push = false): void => {
    if (loop.running != null) { // never overlap
      if (push) loop.again = true;
      return;
    }
    const method: InboxRunMethod = push ? 'cmc:inbox-push' : 'cmc:inbox-poll';
    const t0 = ctx.now();
    loop.running = loop.run(method)
      .catch(e => {
        if (!noteCoreDown(ctx, e, `the ${loop.name} ${push ? 'push run' : 'poll'}`)) ctx.logger.warn(`cmc ${loop.name}: ${logDetail(e)}`);
        if (loop.name === 'inbox') record(method, '5xx', t0, ctx);
      })
      .finally(() => {
        loop.running = undefined;
        if (loop.again === true) {
          loop.again = false;
          if (started) runLoop(ctx, loop, true);
        }
      });
  };

  /** (Re)set a loop's timer at its current interval. */
  const arm = (ctx: Ctx, loop: Loop): void => {
    if (loop.timer != null) clearInterval(loop.timer);
    loop.armedMs = loop.everyMs();
    loop.timer = setInterval(() => runLoop(ctx, loop), loop.armedMs);
    loop.timer.unref();
  };

  const instance: CmcRelationships = {
    async start (app?: Application) {
      if (started) return;
      const config = await getConfig();
      if (config.get('cmc:enabled') !== true) throw new Error('cmc:enabled must be true: the {main}-cmc stream holds the inbox cursor');
      const ctx = await getCtx();
      if (ctx.o.webhooks.enabled && app == null) throw new Error('cmc: webhooks are enabled, start(app) needs the express app');
      started = true;
      if (ctx.o.webhooks.enabled && app != null) {
        routeApp = app;
        if (!routeMounted.has(app)) {
          routeMounted.add(app);
          mountWebhookRoute(ctx, app, {
            live: () => started && routeApp === app,
            track: (p) => { hookDispatches.add(p); p.finally(() => hookDispatches.delete(p)).catch(() => {}); }
          });
        }
      }
      // every worker answers health: probe until the scope resolves once
      const probe = (): void => {
        checkScope(ctx, scopeState).then(ok => { if (!ok && started) later(SCOPE_PROBE_MS, probe); }).catch(() => {});
      };
      probe();
      if (!ctx.isScheduler()) return;
      // with the inbox monitor subscribed, the inbox poll is only its safety net
      /** The inbox events the monitor saw that no run has taken yet: the next run (whichever) reads them by id. */
      const fastIds = new Set<string>();
      const inbox: Loop = {
        name: 'inbox',
        everyMs: () => watch?.state === 'connected' ? ctx.o.inbox.monitor.fallbackMs : ctx.o.inbox.intervalMs,
        run: (method) => {
          const ids = [...fastIds];
          fastIds.clear();
          return inboxTick(ctx, method, ids);
        }
      };
      inboxLoop = inbox;
      let startPass = false;
      const reconcile: Loop = {
        name: 'reconcile',
        everyMs: () => ctx.o.reconcileMs,
        run: () => {
          const atStart = startPass;
          startPass = false;
          return reconcileTick(atStart);
        }
      };
      loops.push(
        inbox,
        { name: 'scope', everyMs: () => ctx.o.scopePollMs, run: () => scopeTick(ctx) },
        reconcile
      );
      for (const loop of loops) arm(ctx, loop);
      runLoop(ctx, inbox); // catch up on the inbox right away
      // B-2026-12-09-4: one reconciliation soon after start, so a relationship's missing or inactive webhook and its
      // first poll do not wait a whole period (15 to 30 min with webhooks on)
      if (ctx.o.reconcileStartMs != null) {
        later(ctx.o.reconcileStartMs, () => {
          if (!started) return;
          startPass = true;
          runLoop(ctx, reconcile);
        });
      }
      if (ctx.o.inbox.monitor.enabled) {
        watch = startInboxWatch(ctx, options.inboxMonitorFactory ?? pryvInboxMonitor, {
          push: (ids) => {
            if (!started) return;
            for (const id of ids) fastIds.add(id);
            runLoop(ctx, inbox, true);
          },
          changed: () => { if (started) arm(ctx, inbox); }
        });
      }
    },

    async stop () {
      started = false;
      routeApp = null; // the route stays mounted (Express cannot unmount one) and answers 503 until a start
      watch?.stop();
      watch = null;
      for (const loop of loops) if (loop.timer != null) clearInterval(loop.timer);
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await Promise.allSettled([...loops.map(l => l.running).filter(p => p != null), ...hookDispatches]);
      loops.length = 0;
      inboxLoop = null;
      await settleStatusWrites();
    },

    health () {
      const seen = lastCtx?.seen;
      return {
        scope: { ...scopeState.health },
        activeRelationships: seen?.activeRelationships ?? null,
        inboxLagS: seen?.cursor != null ? Math.max(0, Math.round(coreNowS(lastCtx!) - seen.cursor)) : null,
        inboxMonitor: watch == null ? 'off' : watch.state
      };
    },

    async createInvite (p) {
      return await createInvite(await getCtx(), scopeState, p ?? {});
    },

    async get (userKey) {
      const ctx = await getCtx();
      const entry = await getEntry(userKey);
      return entry == null ? null : ctx.rel(entry);
    },

    async byRelationshipId (id) {
      const ctx = await getCtx();
      const entry = (await listEntries(ctx)).find(e => sameAccess(e.record.relationshipId, id));
      return entry == null ? null : ctx.rel(entry);
    },

    async ensureLive (userKey) { return await ensureLive(await getCtx(), userKey); },
    async firstConnectAllowed (userKey) { return await firstConnectAllowed(await getCtx(), userKey); },
    async reportAccessError (userKey, err) { return await reportAccessError(await getCtx(), userKey, err); },
    async revoke (userKey) { await revoke(await getCtx(), userKey); }
  };

  internals.set(instance, {
    ctx: getCtx,
    inboxTick: async () => inboxTick(await getCtx()),
    scopeTick: async () => scopeTick(await getCtx()),
    reconcileTick,
    inboxEveryMs: () => inboxLoop?.armedMs ?? null,
    inboxWatch: () => watch
  });
  return instance;
}

/** Tests only: the instance's context and one run of each loop. */
export function _testInternals (instance: CmcRelationships) {
  const i = internals.get(instance);
  if (i == null) throw new Error('not a CMC relationships instance');
  return { ...i, reconcileOne: async (userKey: string) => reconcileOne(await i.ctx(), userKey) };
}

export { CmcRelationshipError };
export type * from './types.ts';
