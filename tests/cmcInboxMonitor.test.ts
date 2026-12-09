import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { pryv } from 'hds-lib';
import { createPryvInboxMonitor } from '../src/cmc/inboxMonitor.ts';
import type { InboxMonitor, InboxMonitorHandlers, InboxMonitorScope } from '../src/cmc/types.ts';

/**
 * The default inbox monitor (`pryvInboxMonitor`: the real `pryv.Monitor`) against a fake core that notifies as
 * open-pryv.io does:
 * - an event written through the API (`events.create`): the coarse `eventsChanged` to every connection holding no scope,
 *   and `notificationsChanged` to a scoped one only when the event matches its scope (events.ts `notify`, Manager.ts
 *   `emitCoarse`);
 * - an event the core writes itself (`mall.events.create`, as the CMC inbox copy of an accept): no notification;
 * - `notifyEventChanged` (the CMC dispatch's status stamps): the coarse signal only.
 * An accept reaches the bridge as an API write on the capability's responses stream, then the core's own inbox copy,
 * then the `completed` stamp (open-pryv.io `dispatch` / `handleIncomingAccept`).
 */

const P = pryv as any;
const INBOX = ':_cmc:inbox';
const RESPONSES = ':_cmc:_internal:responses:cap1';
const ACCEPT = 'consent/accept-cmc';
const REVOKE = 'consent/revoke-cmc';
const SCOPE: InboxMonitorScope = { streams: [INBOX], types: [ACCEPT, REVOKE], modifiedSince: 1000 };
const BRIDGE = { apiEndpoint: 'https://tok@bridge.datasafe.test/' } as any;

interface Ev { id: string, streamIds: string[], type: string, time: number, modified: number }
const matches = (e: Ev, q: { streams?: string[], types?: string[] }): boolean =>
  (q.streams == null || e.streamIds.some(s => q.streams!.includes(s))) && (q.types == null || q.types.includes(e.type));

/** `connection.socket` of `@pryv/socket.io`, as far as the monitors use it. */
class FakeSocket extends EventEmitter {
  _io: object | null = {};
  scopes: Record<string, { kind: string, query: any }> = {};
  private readonly core: FakeCore;
  constructor (core: FakeCore) {
    super();
    this.core = core;
  }

  async open (): Promise<FakeSocket> {
    if (this.core.refuseSocket) throw new Error('connect_error');
    this.core.sockets.add(this);
    return this;
  }

  close (): void {
    if (this._io == null) throw new Error('Initialize socket.io with connection.socket.open() before');
    this._io = null;
    this.core.sockets.delete(this);
  }

  subscribe (payload: any): Promise<unknown> {
    Object.assign(this.scopes, payload.scopes);
    return Promise.resolve({ ok: true, keys: Object.keys(this.scopes) });
  }

  getSubscriptions (): Promise<unknown> {
    if (this._io == null) throw new Error('Initialize socket.io with connection.socket.open() before');
    this.core.probes++;
    return this.core.answers ? Promise.resolve({ scopes: this.scopes }) : new Promise(() => {});
  }
}

class FakeCore {
  events: Ev[] = [];
  sockets = new Set<FakeSocket>();
  answers = true;
  refuseSocket = false;
  failReads = false;
  /** The core's clock less the bridge's (`deltaTime`), and an answer without `meta`. */
  deltaS = 0;
  noMeta = false;
  reads = 0;
  probes = 0;
  private clock = 1000;
  private write (streamIds: string[], type: string): Ev {
    this.clock += 1;
    const e = { id: 'e' + (this.events.length + 1), streamIds, type, time: this.clock, modified: this.clock };
    this.events.push(e);
    return e;
  }

  apiCreate (streamIds: string[], type: string): Ev {
    const e = this.write(streamIds, type);
    this.coarse();
    for (const s of this.sockets) {
      const keys = Object.entries(s.scopes).filter(([, sc]) => sc.kind === 'events' && matches(e, sc.query)).map(([k]) => k);
      if (keys.length > 0) s.emit('notificationsChanged', { keys });
    }
    return e;
  }

  internalCreate (streamIds: string[], type: string): Ev { return this.write(streamIds, type); }

  coarse (): void {
    for (const s of this.sockets) if (Object.keys(s.scopes).length === 0) s.emit('eventsChanged');
  }

  /** The events of an accept, as the bridge's core writes and notifies them; returns the inbox copy. */
  accept (): Ev {
    this.apiCreate([RESPONSES], ACCEPT); // the person's core posts it with the capability token
    this.coarse(); // dispatch: `delivered`
    const copy = this.internalCreate([INBOX], ACCEPT); // handleIncomingAccept: the inbox copy
    this.coarse(); // dispatch: `completed`
    return copy;
  }

  connection (): any {
    const core = this;
    const socket = new FakeSocket(core);
    const Connection: new (apiEndpoint: string) => any = P.Connection;
    class FakeConnection extends Connection {
      get socket () { return socket; }
      async get (path: string) {
        if (core.failReads) throw new Error('read failed');
        if (path === 'access-info') {
          if (core.noMeta) throw new Error('Cannot find .meta in response.');
          // as `_handleMeta` does with the answer's `meta.serverTime`
          (this as any)._deltaTime = { value: core.deltaS, weight: 1 };
        }
        return { streams: [] };
      }

      async getEventsStreamed (q: any, forEach: (e: Ev) => void) {
        core.reads++;
        if (core.failReads) throw new Error('read failed');
        for (const e of core.events) if (e.modified > q.modifiedSince && matches(e, q)) forEach({ ...e });
        return {};
      }
    }
    return new FakeConnection(BRIDGE.apiEndpoint);
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until (cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await sleep(5);
  assert.ok(cond(), what);
}

function recorder () {
  const r = { changes: [] as Ev[], disconnected: [] as string[], reconnected: 0, failed: [] as unknown[], errors: [] as unknown[] };
  const on: InboxMonitorHandlers = {
    change: e => { r.changes.push(e as Ev); },
    disconnected: reason => { r.disconnected.push(reason); },
    reconnected: () => { r.reconnected++; },
    failed: err => { r.failed.push(err); },
    error: err => { r.errors.push(err); }
  };
  return { r, on };
}

describe('[CMP] the pryv inbox monitor, against the core\'s notifications', function () {
  let core: FakeCore;
  let monitors: InboxMonitor[];
  const monitorOf = (on: InboxMonitorHandlers, answerTimeoutMs = 300, scope: Partial<InboxMonitorScope> = {}): InboxMonitor => {
    const m = createPryvInboxMonitor({ connection: () => core.connection(), answerTimeoutMs })(BRIDGE, { ...SCOPE, ...scope }, on);
    monitors.push(m);
    return m;
  };
  beforeEach(() => { core = new FakeCore(); monitors = []; });
  afterEach(() => { for (const m of monitors) m.close(); });

  it('[CMPA] an accept wakes it: the inbox copy the core writes itself, reported once', async () => {
    const { r, on } = recorder();
    await monitorOf(on).open();
    assert.equal(core.sockets.size, 1);
    assert.ok(core.probes >= 1, 'the core answered before open() resolved');
    const copy = core.accept();
    await until(() => r.changes.length > 0, 'woken by the accept');
    await sleep(30);
    assert.deepEqual(r.changes.map(e => e.id), [copy.id]);
    assert.deepEqual([r.failed, r.errors], [[], []]);
  });

  it('[CMPB] (the cause) @pryv/monitor\'s scoped subscription is not told of the inbox copy, only of the next API write', async () => {
    const monitor = new P.Monitor(core.connection(), { ...SCOPE });
    const seen: Ev[] = [];
    monitor.on('event', (e: Ev) => { seen.push(e); });
    monitor.on('error', () => {});
    monitor.addUpdateMethod(new P.Monitor.UpdateMethod.Socket());
    await monitor.start();
    try {
      const copy = core.accept();
      await sleep(50);
      assert.equal(seen.length, 0, 'subscribed, and never woken by the accept');
      const revoke = core.apiCreate([INBOX], REVOKE);
      await until(() => seen.length === 2, 'woken by the next inbox API write');
      assert.deepEqual(seen.map(e => e.id), [copy.id, revoke.id]);
    } finally { monitor.stop(); }
  });

  it('[CMPC] a revoke (an API write on the inbox) wakes it; other writes are read and not reported', async () => {
    const { r, on } = recorder();
    await monitorOf(on).open();
    const reads = core.reads;
    core.apiCreate(['bridge-cmc'], 'cmc/cursor');
    core.apiCreate([INBOX], 'consent/back-channel-cmc');
    await until(() => core.reads > reads, 'read on the coarse signal');
    const revoke = core.apiCreate([INBOX], REVOKE);
    await until(() => r.changes.length > 0, 'woken by the revoke');
    await sleep(30);
    assert.deepEqual(r.changes.map(e => e.id), [revoke.id]);
  });

  it('[CMPD] open() resolves only once live: the core answers on the socket and the inbox is read; nothing left open otherwise', async () => {
    core.answers = false;
    await assert.rejects(monitorOf(recorder().on, 100).open(), /^Error: socket\.io: no answer from the core within 100 ms$/);
    assert.equal(core.sockets.size, 0, 'socket closed');
    assert.ok(core.probes >= 2, 'the call sent again');

    core.answers = true;
    core.failReads = true;
    await assert.rejects(monitorOf(recorder().on).open(), /read failed/);
    assert.equal(core.sockets.size, 0, 'no socket opened');

    core.failReads = false;
    core.refuseSocket = true;
    await assert.rejects(monitorOf(recorder().on).open(), /connect_error/);
    core.refuseSocket = false;

    // a change between the first read and the core's answer is read before open() resolves
    core.answers = false;
    const { r, on } = recorder();
    const opening = monitorOf(on, 1000).open();
    await until(() => core.probes > 0, 'asked');
    const copy = core.accept();
    core.answers = true;
    await opening;
    assert.deepEqual(r.changes.map(e => e.id), [copy.id]);
  });

  it('[CMPE] disconnect / reconnect / transport given up / server close; reconnected once the core answers, then read', async () => {
    const { r, on } = recorder();
    await monitorOf(on).open();
    const socket = [...core.sockets][0]!;
    socket.emit('disconnect', 'transport close');
    assert.deepEqual(r.disconnected, ['transport close']);
    const copy = core.internalCreate([INBOX], ACCEPT); // while away: notified to nobody
    socket.emit('reconnect', { resubscribed: false });
    await until(() => r.changes.length > 0, 'read after the reconnection');
    assert.equal(r.reconnected, 1);
    assert.deepEqual(r.changes.map(e => e.id), [copy.id]);

    core.answers = false;
    socket.emit('reconnect', { resubscribed: false });
    await until(() => r.failed.length > 0, 'no answer after a reconnection: failed');
    assert.match(String(r.failed[0]), /no answer from the core/);
    assert.equal(r.reconnected, 1);

    socket.emit('disconnect', 'io server disconnect');
    assert.match(String(r.failed[1]), /closed by the server/);
    socket.emit('error', new Error('bad packet'));
    assert.equal(r.errors.length, 1);
    socket._io = null; // `@pryv/socket.io` after reconnect_failed
    socket.emit('error', new Error('socket.io: reconnect_failed'));
    assert.equal(r.failed.length, 3);
  });

  it('[CMPG] a bridge clock 30 s ahead of the core\'s: the first read starts at the core\'s time (else 60 s earlier)', async () => {
    // the core is at 1000, the bridge says 1030
    core.deltaS = -30;
    const a = recorder();
    await monitorOf(a.on, 300, { modifiedSince: 1030 }).open();
    const copy = core.accept(); // modified 1002, on the core's clock
    await until(() => a.r.changes.length > 0, 'the accept reported');
    assert.deepEqual(a.r.changes.map(e => e.id), [copy.id]);

    // no `meta` in the answer: the bridge's clock less 60 s
    core.noMeta = true;
    const b = recorder();
    await monitorOf(b.on, 300, { modifiedSince: 1035 }).open();
    assert.deepEqual(b.r.changes.map(e => e.id), [copy.id], 'read from 975: the copy (1002) is in');
    const later = core.accept();
    await until(() => b.r.changes.length > 1, 'the next accept reported');
    assert.deepEqual(b.r.changes.map(e => e.id), [copy.id, later.id]);

    // the core cannot be read: open() fails, nothing left open
    core.noMeta = false;
    core.failReads = true;
    await assert.rejects(monitorOf(recorder().on).open(), /read failed/);
    assert.equal(core.sockets.size, 2);
  });

  it('[CMPF] close(): the socket closed, nothing reported after; during open(): nothing left open', async () => {
    const { r, on } = recorder();
    const m = monitorOf(on);
    await m.open();
    m.close();
    m.close();
    assert.equal(core.sockets.size, 0);
    core.accept();
    await sleep(30);
    assert.deepEqual(r.changes, []);

    core.answers = false;
    const m2 = monitorOf(on, 5000);
    const opening = m2.open();
    await until(() => core.probes > 0 && core.sockets.size === 1, 'waiting for the answer');
    m2.close();
    await assert.rejects(opening, /closed/);
    assert.equal(core.sockets.size, 0);
  });
});
