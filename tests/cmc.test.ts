import assert from 'node:assert/strict';
import boiler from 'dev-boiler';
import express from 'express';
import request from 'supertest';
import initBoiler from '../src/initBoiler.ts';
import { _initForTests } from '../src/lib/bridgeAccount.ts';
import { getCredentialEvent } from '../src/methods/user.ts';
import { cacheDel, cacheLock, cacheUnlock } from '../src/lib/cache.ts';
import { setTelemetryHolderForTests, CMC_METHOD_IDS, CMC_ERROR_CODES } from '../src/lib/observability.ts';
import { createCmcRelationships, _testInternals } from '../src/cmc/index.ts';
import { unionPermissions, levelContains, dataPermissions, keepShareStreams } from '../src/cmc/scope.ts';
import { withLease } from '../src/cmc/context.ts';
import { teardownLocked } from '../src/cmc/revoke.ts';
import { pryvInboxMonitor } from '../src/cmc/inboxMonitor.ts';
import { inboxTick } from '../src/cmc/inbox.ts';
import type { CmcHooks, CmcRelationships, CmcRelationshipsOptions, InboxMonitorFactory, InboxMonitorHandlers, InboxMonitorScope } from '../src/cmc/types.ts';
import { FakeBridge, FakeGrant, htmlAnswerError } from './helpers/cmcFake.ts';

/**
 * CMC relationship module (plan 129 WP3 stage B), DESIGN.md §11 "Unit": fake bridge account and
 * fake data grants, the loops run one tick at a time, the clock injected.
 */

const { getConfig } = boiler;
const SCOPE = ':_cmc:apps:hds-bridge-reader';
const ACCEPT = 'consent/accept-cmc';
const REVOKE = 'consent/revoke-cmc';
const HOST = 'datasafe.test';
const KEY = (u: string) => `${u}--datasafe-test`;
const ep = (u: string, t: string) => `https://${t}@${u}.datasafe.test/`;

/** `errors` is reset by tests that count; `all*` keep everything for the closed-set check. */
const telemetry = { errors: [] as string[], allMethods: [] as string[], allErrors: [] as string[] };

describe('[CMC] CMC relationship module', function () {
  let bridge: FakeBridge;
  let grants: Map<string, FakeGrant>;
  let restore: () => void;
  let clock: number;
  let calls: { accepted: any[], revoked: any[], change: any[], answer: any[] };
  let hooks: CmcHooks;
  let cmcRel: CmcRelationships;
  let t: ReturnType<typeof _testInternals>;
  let bcSeq: number;

  before(() => {
    initBoiler(`bridge-cmc:${process.pid}`);
    setTelemetryHolderForTests({
      obs: {
        recordCall: (m: string) => { telemetry.allMethods.push(m); },
        recordError: (c: string) => { telemetry.errors.push(c); telemetry.allErrors.push(c); }
      } as any
    });
  });
  after(() => {
    setTelemetryHolderForTests(null);
    // closed telemetry sets: every id the module recorded across this suite is declared
    assert.ok(telemetry.allMethods.length > 0);
    for (const m of telemetry.allMethods) assert.ok((CMC_METHOD_IDS as readonly string[]).includes(m), m);
    for (const c of telemetry.allErrors) assert.ok((CMC_ERROR_CODES as readonly string[]).includes(c), c);
    for (const c of ['cmc_accept_host', 'cmc_accept_unknown_invite', 'cmc_accept_wrong_person', 'cmc_inbox_retry', 'cmc_revoke_confirmed',
      'cmc_scope_request_open', 'cmc_webhook_reactivated', 'cmc_webhook_recreated', 'cmc_dispatch_coalesced', 'cmc_webhook_moved']) {
      assert.ok(telemetry.allErrors.includes(c), `${c} exercised`);
    }
  });

  function make (opts: Partial<CmcRelationshipsOptions> = {}): void {
    cmcRel = createCmcRelationships({
      hooks,
      apiEndpointHostPattern: '\\.datasafe\\.test',
      patientAppBaseUrl: 'https://demo-app.datasafe.test', // the test config's serviceInfoURL is demo's
      bridgeConnection: () => bridge,
      connectionFor: (e: string) => grants.get(e) ?? Object.assign(new FakeGrant({ id: 'x', user: { username: 'x' }, permissions: [] }), { state: 'gone' }),
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      isScheduler: () => true,
      ...opts
    });
    t = _testInternals(cmcRel);
  }

  beforeEach(async () => {
    bridge = new FakeBridge();
    restore = _initForTests(bridge, 'main');
    grants = new Map();
    clock = 10_000_000; // 10000 s
    bcSeq = 0;
    calls = { accepted: [], revoked: [], change: [], answer: [] };
    hooks = {
      requestedPermissions: () => [{ streamId: 'hds-reader-inbox', level: 'read' }],
      onAccepted: async (rel, c) => { calls.accepted.push({ userKey: rel.userKey, generation: rel.record.generation, ...c }); },
      onRevoked: async (rel, reason) => { calls.revoked.push({ userKey: rel.userKey, generation: rel.record.generation, reason }); },
      onChange: async (rel, c) => { calls.change.push({ userKey: rel.userKey, ...c }); },
      onScopeAnswer: async (rel, a) => { calls.answer.push({ userKey: rel.userKey, ...a }); }
    };
    for (const k of ['cmc:hook-rebuilt']) await cacheDel(k);
    make();
  });
  afterEach(async () => {
    await cmcRel.stop();
    restore();
  });

  /** A person's data grant on the platform. */
  function person (username: string, token = 't1', permissions: any[] = [{ streamId: 'hds-reader-inbox', level: 'read' }]): { endpoint: string, grant: FakeGrant } {
    const endpoint = ep(username, token);
    const grant = new FakeGrant({ id: `grant-${username}-${token}`, user: { username }, permissions: [...permissions, { streamId: `${SCOPE}:collectors:x`, level: 'contribute' }] });
    grants.set(endpoint, grant);
    return { endpoint, grant };
  }

  /** An invite, stamped accepted by the core with back-channel `bc`. */
  async function invite (expectedUsername: string | undefined, bc: string): Promise<string> {
    const r = await cmcRel.createInvite({ expectedUsername });
    const trigger = bridge.events.find(e => e.id === r.inviteEventId)!;
    trigger.content.backChannelAccessId = bc;
    return r.inviteEventId;
  }

  function arrive (p: { endpoint: string, bc: string, inviteEventId: string, username: string, time: number, host?: string, id?: string }) {
    return bridge.add({
      id: p.id,
      time: p.time,
      streamIds: [':_cmc:inbox'],
      type: ACCEPT,
      content: {
        grantedAccess: { apiEndpoint: p.endpoint },
        backChannelAccessId: p.bc,
        inviteEventId: p.inviteEventId,
        acceptEventId: 'acc-' + p.time,
        from: { username: p.username, host: p.host ?? HOST }
      }
    });
  }

  /** Invite + accept arrival for `username`; returns the pieces. */
  async function connect (username: string, time = 5000, token = 't1', bc?: string) {
    const backChannel = bc ?? 'bc-' + (++bcSeq);
    const p = person(username, token);
    const inviteEventId = await invite(username, backChannel);
    const arrival = arrive({ endpoint: p.endpoint, bc: backChannel, inviteEventId, username, time });
    return { ...p, bc: backChannel, inviteEventId, arrival };
  }

  const revokesSent = () => bridge.ofType(REVOKE).filter(e => e.streamIds.includes(SCOPE));
  const alertsSent = () => bridge.ofType('notification/alert-cmc');

  // ---- invite ---- //

  it('[CMIA] createInvite: expected username in the marker only, the bridge\'s name as displayName, explicit features, single-use, patient URL', async () => {
    const r = await cmcRel.createInvite({ expectedUsername: 'alice' });
    const trigger = bridge.events.find(e => e.id === r.inviteEventId)!;
    assert.deepEqual(trigger.streamIds, [SCOPE]);
    assert.equal(trigger.content.requesterMeta.displayName, 'hds-bridge-reader', 'never the invited person\'s username');
    assert.deepEqual(trigger.content.request.title, { en: 'hds-bridge-reader' }, 'the invite title names the bridge too');
    assert.equal(trigger.content.requesterMeta.hdsExpectedUsername, 'alice');
    assert.deepEqual(trigger.content.request.features, { chat: false, systemMessaging: true });
    assert.deepEqual(trigger.content.request.permissions, [{ streamId: 'hds-reader-inbox', level: 'read' }]);
    assert.equal(trigger.content.request.expiresAt, 10000 + 604800);
    assert.equal(trigger.content.capability, undefined, 'single-use');
    assert.ok(r.patientUrl.startsWith('https://demo-app.datasafe.test/?action=invite&capabilityUrl=https%3A%2F%2Fcap-'));
    const open = await cmcRel.createInvite({});
    assert.equal(bridge.events.find(e => e.id === open.inviteEventId)!.content.requesterMeta.hdsExpectedUsername, '');
  });

  it('[CMIN] createInvite: the invite\'s display name and title come from cmc:invite:displayName; the binding stays in the marker', async () => {
    make({ invite: { displayName: 'HDS Reader' } });
    const r = await cmcRel.createInvite({ expectedUsername: 'alice' });
    const trigger = bridge.events.find(e => e.id === r.inviteEventId)!;
    assert.equal(trigger.content.requesterMeta.displayName, 'HDS Reader');
    assert.deepEqual(trigger.content.request.title, { en: 'HDS Reader' });
    assert.equal(trigger.content.requesterMeta.hdsExpectedUsername, 'alice');
    const open = await cmcRel.createInvite({});
    assert.equal(bridge.events.find(e => e.id === open.inviteEventId)!.content.requesterMeta.displayName, 'HDS Reader');
  });

  describe('[CMIP] cmc:invite:profileEndpoint (plan 147)', function () {
    const PROFILE = 'https://tok-profile@bridge.datasafe.test/';
    const formSpec = { version: 1, title: { en: 'Load' }, permissions: [{ streamId: 'health', level: 'read' }], sections: [] } as any;
    let proto: any;
    let originalWarn: any;
    const warns: string[] = [];
    before(() => {
      proto = Object.getPrototypeOf(boiler.getLogger('cmip-probe'));
      originalWarn = proto.warn;
      proto.warn = function (this: any, message: unknown, meta: unknown) {
        if (this._name().endsWith(':cmc')) warns.push(String(message));
        return originalWarn.call(this, message, meta);
      };
    });
    after(() => { if (proto) proto.warn = originalWarn; });
    beforeEach(() => { warns.length = 0; });
    const metaOf = (id: string) => bridge.events.find(e => e.id === id)!.content.requesterMeta;

    it('[CMIP1] set: every invite carries requesterMeta.hdsProfile, with and without a formSpec; the marker stays', async () => {
      make({ invite: { profileEndpoint: PROFILE } });
      const plain = await cmcRel.createInvite({ expectedUsername: 'alice' });
      assert.deepEqual(metaOf(plain.inviteEventId).hdsProfile, { apiEndpoint: PROFILE });
      assert.equal(metaOf(plain.inviteEventId).hdsExpectedUsername, 'alice');
      const withSpec = await cmcRel.createInvite({ formSpec, requestedPermissions: [{ streamId: 'health', level: 'read' }] });
      assert.deepEqual(metaOf(withSpec.inviteEventId).hdsProfile, { apiEndpoint: PROFILE });
      assert.deepEqual(warns, []);
    });

    it('[CMIP2] unset: no hdsProfile, no warning', async () => {
      const r = await cmcRel.createInvite({});
      assert.equal(metaOf(r.inviteEventId).hdsProfile, undefined);
      assert.deepEqual(warns, []);
    });

    for (const bad of ['not a url', 'http://tok@bridge.datasafe.test/', 'https://bridge.datasafe.test/', 'https://tok@bridge.datasafe.test/?auth=x']) {
      it(`[CMIP3] malformed (${bad}): ignored with one warning that never shows the value, the invite still goes out`, async () => {
        make({ invite: { profileEndpoint: bad } });
        const r = await cmcRel.createInvite({});
        await cmcRel.createInvite({});
        assert.equal(metaOf(r.inviteEventId).hdsProfile, undefined);
        assert.equal(warns.length, 1, 'one warning, at context creation');
        assert.ok(warns[0]!.includes('cmc:invite:profileEndpoint'));
        assert.ok(!warns[0]!.includes(bad), 'the value is never logged');
      });
    }
  });

  it('[CMIB] createInvite refuses webhooks/accessCreation forbidden while webhooks are on; creates a missing bare scope', async () => {
    make({ webhooks: { enabled: true, publicBaseUrl: 'https://bridge.datasafe.test' } });
    for (const feature of ['webhooks', 'accessCreation']) {
      await assert.rejects(() => cmcRel.createInvite({ requestedPermissions: [{ streamId: 'a', level: 'read' }, { feature, setting: 'forbidden' }] }),
        (e: any) => e.id === 'webhooks-forbidden');
    }
    make();
    await cmcRel.createInvite({ requestedPermissions: [{ streamId: 'a', level: 'read' }, { feature: 'webhooks', setting: 'forbidden' }] });
    bridge.streams.delete(SCOPE);
    make();
    await cmcRel.createInvite({});
    assert.ok(bridge.streams.has(SCOPE), 'bare scope created when missing');
  });

  it('[CMIT] createInvite: accessType is passed to the invite request, absent when not given', async () => {
    const app = await cmcRel.createInvite({ accessType: 'app' });
    assert.equal(bridge.events.find(e => e.id === app.inviteEventId)!.content.request.accessType, 'app');
    const shared = await cmcRel.createInvite({ accessType: 'shared' });
    assert.equal(bridge.events.find(e => e.id === shared.inviteEventId)!.content.request.accessType, 'shared');
    const plain = await cmcRel.createInvite({});
    assert.equal(bridge.events.find(e => e.id === plain.inviteEventId)!.content.request.accessType, undefined);
    assert.equal(plain.uploader, undefined);
  });

  it('[CMIU] createInvite uploader: the requested permissions, then the shared child at read, then the received one at contribute; new ids each call', async () => {
    const r = await cmcRel.createInvite({ uploader: true, accessType: 'app' });
    const request = bridge.events.find(e => e.id === r.inviteEventId)!.content.request;
    assert.ok(r.uploader != null);
    const { shared, received } = r.uploader;
    assert.match(shared, /^share-[a-z0-9]{12}$/);
    assert.match(received, /^share-[a-z0-9]{12}$/);
    assert.notEqual(shared, received);
    assert.deepEqual(request.permissions, [
      { streamId: 'hds-reader-inbox', level: 'read' },
      { streamId: shared, level: 'read' },
      { streamId: received, level: 'contribute' }
    ]);
    assert.equal(request.accessType, 'app');
    const again = await cmcRel.createInvite({ uploader: true, requestedPermissions: [{ streamId: 'a', level: 'read' }] });
    assert.ok(again.uploader != null);
    const ids = new Set([shared, received, again.uploader.shared, again.uploader.received]);
    assert.equal(ids.size, 4, 'fresh ids per call');
    assert.deepEqual(bridge.events.find(e => e.id === again.inviteEventId)!.content.request.permissions.map((p: any) => p.streamId),
      ['a', again.uploader.shared, again.uploader.received]);
    // a group passes accessType itself: uploader alone leaves it to the core's default
    const alone = await cmcRel.createInvite({ uploader: true });
    assert.equal(bridge.events.find(e => e.id === alone.inviteEventId)!.content.request.accessType, undefined);
    const off = await cmcRel.createInvite({ uploader: false });
    assert.equal(off.uploader, undefined);
    assert.deepEqual(bridge.events.find(e => e.id === off.inviteEventId)!.content.request.permissions, [{ streamId: 'hds-reader-inbox', level: 'read' }]);
  });

  it('[CMIV] createInvite with a formSpec: accessType app and uploader reach the request, the form spec is snapshotted', async () => {
    const formSpec = {
      version: 1,
      title: { en: 'Load' },
      description: { en: 'desc' },
      consent: { en: 'I consent' },
      permissions: [{ streamId: 'health', level: 'read' }],
      sections: [{ key: 'sleep-section', type: 'recurring', name: { en: 'Sleep' }, itemKeys: ['sleep-duration'] }]
    } as any;
    const r = await cmcRel.createInvite({ formSpec, requestedPermissions: [{ streamId: 'health', level: 'read' }], accessType: 'app', uploader: true });
    const trigger = bridge.events.find(e => e.id === r.inviteEventId)!;
    assert.equal(trigger.type, 'consent/request-cmc');
    assert.ok(r.uploader != null);
    assert.equal(trigger.content.request.accessType, 'app');
    assert.deepEqual(trigger.content.request.permissions, [
      { streamId: 'health', level: 'read' },
      { streamId: r.uploader.shared, level: 'read' },
      { streamId: r.uploader.received, level: 'contribute' }
    ]);
    assert.equal(trigger.content.hdsFormSpec.title.en, 'Load');
    assert.ok(r.patientUrl.includes('capabilityUrl='));
  });

  it('[CMIS] createInvite uploader refuses requested permissions that already name a share child or document-shares', async () => {
    for (const streamId of ['share-abcdefghijkl', ':local:share-abcdefghijkl', 'document-shares']) {
      await assert.rejects(() => cmcRel.createInvite({ uploader: true, requestedPermissions: [{ streamId: 'a', level: 'read' }, { streamId, level: 'read' }] }),
        (e: any) => e.id === 'uploader-share-named', streamId);
    }
    assert.equal(bridge.ofType('consent/request-cmc').length, 0, 'nothing written');
    // without uploader the caller's own set is sent as it is
    await cmcRel.createInvite({ requestedPermissions: [{ streamId: 'share-abcdefghijkl', level: 'read' }] });
    assert.equal(bridge.ofType('consent/request-cmc').length, 1);
  });

  // ---- accept: verification and refusal ---- //

  it('[CMAA] a verified accept stores credential + record, status, onAccepted; identity from access-info', async () => {
    const c = await connect('alice');
    await t.inboxTick();
    const cred = await getCredentialEvent(KEY('alice'));
    assert.equal(cred!.apiEndpoint, c.endpoint);
    const rec = cred!.clientData.hdsCmc as any;
    assert.equal(rec.relationshipId, c.bc);
    assert.equal(rec.generation, c.arrival.id);
    assert.equal(rec.username, 'alice');
    assert.equal(rec.dataGrantAccessId, 'grant-alice-t1');
    assert.equal(rec.collectorStreamId, `${SCOPE}:collectors:${KEY('alice')}`);
    assert.deepEqual(rec.grantedPermissions, [{ streamId: 'hds-reader-inbox', level: 'read' }], ':_cmc:* left out');
    assert.equal(rec.acceptHookDone, true);
    assert.ok(!JSON.stringify(cred!.clientData).includes('t1@'), 'no endpoint in the record');
    assert.deepEqual(calls.accepted, [{ userKey: KEY('alice'), generation: c.arrival.id, replaced: false }]);
    const rel = await cmcRel.byRelationshipId(c.bc);
    assert.equal(rel!.userKey, KEY('alice'));
    assert.ok(Object.isFrozen(rel!.record));
  });

  it('[CMAB] refusals: foreign host, spoofed from, peer-supplied inviteEventId, wrong person', async () => {
    // foreign host
    const inv1 = await invite('mallory', 'bc-1');
    const evil = 'https://t@mallory.evil.test/';
    grants.set(evil, new FakeGrant({ id: 'g-evil', user: { username: 'mallory' }, permissions: [] }));
    arrive({ endpoint: evil, bc: 'bc-1', inviteEventId: inv1, username: 'mallory', time: 5000 });
    // spoofed from: the grant is bob's, the arrival claims alice
    const bob = person('bob');
    const inv2 = await invite(undefined, 'bc-2');
    arrive({ endpoint: bob.endpoint, bc: 'bc-2', inviteEventId: inv2, username: 'alice', time: 5001 });
    // peer-supplied inviteEventId: names an invite stamped with another back-channel
    const carol = person('carol');
    const inv3 = await invite(undefined, 'bc-other');
    arrive({ endpoint: carol.endpoint, bc: 'bc-3', inviteEventId: inv3, username: 'carol', time: 5002 });
    // an invite id that is not ours at all
    const dan = person('dan');
    arrive({ endpoint: dan.endpoint, bc: 'bc-4', inviteEventId: 'nope', username: 'dan', time: 5003 });
    // wrong person: the invite expected erin, frank accepted (signed in to another account)
    const frank = person('frank');
    const inv5 = await invite('erin', 'bc-5');
    arrive({ endpoint: frank.endpoint, bc: 'bc-5', inviteEventId: inv5, username: 'frank', time: 5004 });

    telemetry.errors.length = 0;
    await t.inboxTick();
    assert.equal(bridge.ofType('credentials/pryv-api-endpoint').length, 0, 'nothing stored');
    assert.deepEqual(telemetry.errors.sort(), [
      'cmc_accept_host', 'cmc_accept_unknown_invite', 'cmc_accept_unknown_invite', 'cmc_accept_wrong_person', 'cmc_accept_wrong_person'
    ]);
    // every refused relationship revoked by accessId, each after its value-free alert
    assert.deepEqual(revokesSent().map(e => e.content.accessId).sort(), ['bc-1', 'bc-2', 'bc-3', 'bc-4', 'bc-5']);
    assert.equal(alertsSent().length, 5);
    const ids = bridge.events.map(e => e.id);
    assert.ok(ids.indexOf(alertsSent()[0]!.id) < ids.indexOf(revokesSent()[0]!.id), 'alert first');
    assert.ok(alertsSent().some(a => a.streamIds[0] === `${SCOPE}:collectors:${KEY('frank')}`), 'addressed to the relationship the core built');
    assert.equal(calls.accepted.length, 0);
  });

  it('[CMAC] a refused accept whose relationship a live record holds is not revoked', async () => {
    const c = await connect('alice', 5000);
    await t.inboxTick();
    // the same relationship comes back through another invite under someone else's name
    const inv = await invite('zoe', c.bc);
    const p2 = person('alice', 't2');
    arrive({ endpoint: p2.endpoint, bc: c.bc, inviteEventId: inv, username: 'alice', time: 5100 });
    await t.inboxTick();
    assert.equal(revokesSent().length, 0);
    assert.equal(alertsSent().length, 0);
    assert.equal((await getCredentialEvent(KEY('alice')))!.apiEndpoint, c.endpoint, 'live record untouched');
  });

  it('[CMAD] legacy invite (no marker): displayName binds the expected username', async () => {
    const p = person('alice');
    const legacy = bridge.add({ time: 1, streamIds: [SCOPE], type: 'consent/request-cmc', content: { requesterMeta: { displayName: 'alice' }, backChannelAccessId: 'bc-l' } });
    arrive({ endpoint: p.endpoint, bc: 'bc-l', inviteEventId: legacy.id, username: 'alice', time: 5000 });
    const p2 = person('bob');
    const legacy2 = bridge.add({ time: 2, streamIds: [SCOPE], type: 'consent/request-cmc', content: { requesterMeta: { displayName: 'alice' }, backChannelAccessId: 'bc-m' } });
    arrive({ endpoint: p2.endpoint, bc: 'bc-m', inviteEventId: legacy2.id, username: 'bob', time: 5001 });
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null);
    assert.equal(await getCredentialEvent(KEY('bob')), null);
  });

  // ---- replay order ---- //

  it('[CMRA] replay: accept, revoke notice, newer accept, older accept', async () => {
    const a1 = await connect('alice', 5000, 't1', 'bc-a');
    await t.inboxTick();
    // the person revokes: notice, grant gone
    a1.grant.state = 'gone';
    bridge.add({ time: 5100, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-a', inviteEventId: a1.inviteEventId, scopeStreamId: SCOPE } });
    clock += 1000_000;
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null, 'torn down');
    assert.equal(calls.revoked.length, 1);
    // reconnect: newer accept on the same (healed) back-channel
    const p2 = person('alice', 't2');
    const inv2 = await invite('alice', 'bc-a');
    const a2 = arrive({ endpoint: p2.endpoint, bc: 'bc-a', inviteEventId: inv2, username: 'alice', time: 5200 });
    await t.inboxTick();
    const rec = (await getCredentialEvent(KEY('alice')))!;
    assert.equal(rec.apiEndpoint, p2.endpoint);
    assert.equal((rec.clientData.hdsCmc as any).generation, a2.id);
    // the older accept replayed (say its grant were still live): never replaces the newer one
    a1.grant.state = 'live';
    const ctx = await t.ctx();
    const { processAccept } = await import('../src/cmc/accept.ts');
    assert.equal(await processAccept(ctx, a1.arrival), 'skip', 'older never replaces newer');
    assert.equal((await getCredentialEvent(KEY('alice')))!.apiEndpoint, p2.endpoint);
    assert.equal(await processAccept(ctx, a2), 'done', 'same generation: idempotent');
    assert.deepEqual(calls.accepted.map(c => c.replaced), [false, false], 'a reconnect after teardown is fresh');
  });

  it('[CMRB] same-person re-accept swaps the credential, sends no revoke, no onRevoked', async () => {
    const a1 = await connect('alice', 5000, 't1', 'bc-a');
    await t.inboxTick();
    const p2 = person('alice', 't2');
    const inv2 = await invite('alice', 'bc-a');
    const a2 = arrive({ endpoint: p2.endpoint, bc: 'bc-a', inviteEventId: inv2, username: 'alice', time: 5300 });
    await t.inboxTick();
    const cred = (await getCredentialEvent(KEY('alice')))!;
    assert.equal(cred.apiEndpoint, p2.endpoint);
    assert.equal((cred.clientData.hdsCmc as any).generation, a2.id);
    assert.equal(revokesSent().length, 0);
    assert.equal(calls.revoked.length, 0);
    assert.deepEqual(calls.accepted.map(c => c.replaced), [false, true]);
    assert.equal(a1.grant.state, 'live', 'the superseded grant is left to the core');
    assert.equal(bridge.ofType('credentials/pryv-api-endpoint').length, 1);
  });

  // ---- access ids with a serial (open-pryv.io 2.0.0-rc.100: `<base>:<serial>` after an update) ---- //

  describe('[CMAS] back-channel ids compared by base', function () {
    it('[CMAS1] an invite stamped with the base is matched by an arrival carrying a serial; byRelationshipId takes either form', async () => {
      const p = person('alice');
      const inv = await invite('alice', 'bc-s');
      arrive({ endpoint: p.endpoint, bc: 'bc-s:2', inviteEventId: inv, username: 'alice', time: 5000 });
      await t.inboxTick();
      assert.ok(await getCredentialEvent(KEY('alice')) != null, 'not refused as unknown_invite');
      assert.equal(revokesSent().length, 0);
      for (const id of ['bc-s', 'bc-s:2', 'bc-s:7']) assert.equal((await cmcRel.byRelationshipId(id))?.userKey, KEY('alice'), id);
      assert.equal(await cmcRel.byRelationshipId('bc-other:2'), null);
    });

    it('[CMAS2] a refused accept carrying a serial of a live record\'s back-channel revokes nothing', async () => {
      const c = await connect('alice', 5000, 't1', 'bc-s');
      await t.inboxTick();
      const inv = await invite('zoe', 'bc-s:2');
      const p2 = person('alice', 't2');
      arrive({ endpoint: p2.endpoint, bc: 'bc-s:2', inviteEventId: inv, username: 'alice', time: 5100 });
      // and the other way round: a record stored with a serial, a refusal naming the base
      const d = await connect('bob', 5200, 't1', 'bc-t:3');
      await t.inboxTick();
      const inv2 = await invite('zoe', 'bc-t');
      const p3 = person('bob', 't2');
      arrive({ endpoint: p3.endpoint, bc: 'bc-t', inviteEventId: inv2, username: 'bob', time: 5300 });
      await t.inboxTick();
      assert.equal(revokesSent().length, 0, 'the live relationships are not revoked');
      assert.equal(alertsSent().length, 0);
      assert.equal((await getCredentialEvent(KEY('alice')))!.apiEndpoint, c.endpoint);
      assert.equal((await getCredentialEvent(KEY('bob')))!.apiEndpoint, d.endpoint);
    });

    it('[CMAS3] a re-accept with a serial is the same relationship: swapped, never torn down, even with the old grant gone', async () => {
      const a1 = await connect('alice', 5000, 't1', 'bc-s');
      await t.inboxTick();
      a1.grant.state = 'gone';
      const p2 = person('alice', 't2');
      const inv2 = await invite('alice', 'bc-s:2');
      const a2 = arrive({ endpoint: p2.endpoint, bc: 'bc-s:2', inviteEventId: inv2, username: 'alice', time: 5300 });
      await t.inboxTick();
      const cred = (await getCredentialEvent(KEY('alice')))!;
      assert.equal(cred.apiEndpoint, p2.endpoint);
      assert.equal((cred.clientData.hdsCmc as any).generation, a2.id);
      assert.equal(calls.revoked.length, 0, 'no onRevoked');
      assert.deepEqual(calls.accepted.map(c => c.replaced), [false, true]);
      assert.equal(revokesSent().length, 0);
    });

    it('[CMAS4] a revoke notice matches the record whatever serial either side carries', async () => {
      const a = await connect('alice', 5000, 't1', 'bc-s');
      const b = await connect('bob', 5001, 't1', 'bc-t:2');
      await t.inboxTick();
      a.grant.state = 'gone';
      b.grant.state = 'gone';
      bridge.add({ time: 5100, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-s:3', scopeStreamId: SCOPE } });
      bridge.add({ time: 5101, streamIds: [':_cmc:inbox'], type: REVOKE, content: { revokedAccessIds: ['bc-t'], scopeStreamId: SCOPE } });
      clock += 200_000;
      await t.inboxTick();
      assert.equal(await getCredentialEvent(KEY('alice')), null);
      assert.equal(await getCredentialEvent(KEY('bob')), null);
      assert.deepEqual(calls.revoked.map(r => r.userKey).sort(), [KEY('alice'), KEY('bob')]);
      // another relationship's id with a serial never matches
      const c = await connect('carol', 5200, 't1', 'bc-u');
      await t.inboxTick();
      c.grant.state = 'gone';
      bridge.add({ time: 5300, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-uu:2', scopeStreamId: SCOPE } });
      clock += 200_000;
      await t.inboxTick();
      assert.ok(await getCredentialEvent(KEY('carol')) != null, 'not this relationship');
    });
  });

  // ---- inbox cursor ---- //

  it('[CMIC] cursor lag, ascending pages, overlap dedup, persisted state', async () => {
    const a = await connect('alice', 9850);
    await connect('bob', 9890); // inside the 120 s lag (toTime = 9880)
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null);
    assert.equal(await getCredentialEvent(KEY('bob')), null, 'not read yet: inside the lag');
    const state = bridge.ofType('sync-status/bridge').find(e => e.streamIds.includes('main-cmc'))!;
    assert.deepEqual({ cursor: state.content.cursor, overlapIds: state.content.overlapIds }, { cursor: 9850, overlapIds: [a.arrival.id] });
    clock += 60_000;
    calls.accepted.length = 0;
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('bob')) != null);
    assert.deepEqual(calls.accepted.map(c => c.userKey), [KEY('bob')], 'alice (at the cursor) not processed again');
    assert.equal(cmcRel.health().inboxLagS, 10060 - 9890);
  });

  it('[CMIK] B-2026-12-10-3: the lagged read runs on the core\'s clock; a bridge clock 300 s ahead never moves the cursor past an arrival the core commits later', async () => {
    bridge.deltaTime = -300; // core now = 9700 while the bridge says 10000
    await t.inboxTick();
    assert.equal(cursorState()?.cursor, 9700 - 120, 'idle cursor at the core\'s now - lagS, not the bridge\'s (9880)');
    await connect('alice', 9650); // committed by the core at its time 9650, after that tick
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null, 'inside the lag on the core\'s clock');
    clock += 120_000;
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null, 'read once lagS old on the core\'s clock');
    assert.equal(cmcRel.health().inboxLagS, Math.round(9820 - 9650), 'health measures the lag on the core\'s clock');
  });

  it('[CMID] more than one page is read in time order', async () => {
    const ctx = await t.ctx();
    const { PAGE_LIMIT } = await import('../src/cmc/inbox.ts');
    for (let i = 0; i < PAGE_LIMIT + 5; i++) {
      bridge.add({ time: 1000 + i, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'none-' + i } });
    }
    const reads: number[] = [];
    const realApi = bridge.api.bind(bridge);
    bridge.api = async (cs: any[]) => {
      if (cs[0].method === 'events.get' && cs[0].params.streams[0] === ':_cmc:inbox') reads.push(cs[0].params.fromTime);
      return realApi(cs);
    };
    await t.inboxTick();
    assert.deepEqual(reads, [0, 1000 + PAGE_LIMIT - 1], 'the second page starts at the first one\'s last time');
    assert.equal(ctx.seen.cursor, 1000 + PAGE_LIMIT + 4);
  });

  /** Counts the writes of the inbox cursor event (`main-cmc`) from now on. */
  function countCursorWrites (): { n: number } {
    const w = { n: 0 };
    const realApi = bridge.api.bind(bridge);
    bridge.api = async (cs: any[]) => {
      for (const c of cs) {
        if (c.method === 'events.create' && c.params.streamIds?.includes('main-cmc')) w.n++;
        if (c.method === 'events.update' && c.params.update?.content?.cursor != null) w.n++;
      }
      return realApi(cs);
    };
    return w;
  }
  const cursorState = () => bridge.ofType('sync-status/bridge').find(e => e.streamIds.includes('main-cmc'))?.content;
  /** Accept arrivals decided so far (each handling records one, a repeat of a stored one included). */
  const acceptRecords = () => telemetry.allMethods.filter(m => m === 'cmc:accept').length;

  it('[CMIH] an idle inbox persists its cursor on the first tick, then advances it at most once per EMPTY_ADVANCE_S', async () => {
    const { EMPTY_ADVANCE_S } = await import('../src/cmc/inbox.ts');
    const w = countCursorWrites();
    await t.inboxTick();
    assert.equal(cursorState()?.cursor, 10000 - 120, 'first idle tick: cursor written at toTime');
    assert.equal(w.n, 1);
    clock += 60_000;
    await t.inboxTick();
    assert.equal(w.n, 1, 'no rewrite inside the throttle');
    assert.equal(cmcRel.health().inboxLagS, 120, 'health reads the window as read up to toTime');
    clock += EMPTY_ADVANCE_S * 1000;
    await t.inboxTick();
    assert.equal(w.n, 2);
    assert.equal(cursorState()?.cursor, 10060 + EMPTY_ADVANCE_S - 120);
  });

  it('[CMII] after an arrival, quiet ticks leave the cursor event alone; it then moves past the arrival without reprocessing it', async () => {
    const { EMPTY_ADVANCE_S } = await import('../src/cmc/inbox.ts');
    await connect('alice', 9850);
    await t.inboxTick();
    assert.equal(calls.accepted.length, 1);
    const w = countCursorWrites();
    clock += 60_000;
    await t.inboxTick();
    assert.equal(w.n, 0, 'the arrival at the cursor is read back, the state is unchanged');
    clock += EMPTY_ADVANCE_S * 1000;
    await t.inboxTick();
    assert.equal(w.n, 1);
    assert.deepEqual(cursorState(), { ...cursorState(), cursor: 10060 + EMPTY_ADVANCE_S - 120, overlapIds: [] });
    assert.equal(calls.accepted.length, 1, 'not processed again');
  });

  it('[CMIE] unknown grant state goes to the retry list; the cursor still advances; retried later', async () => {
    const a = await connect('alice', 5000);
    await connect('bob', 5001);
    a.grant.state = 'unknown';
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null);
    assert.ok(await getCredentialEvent(KEY('bob')) != null, 'one unreachable core does not stall the others');
    let state = bridge.ofType('sync-status/bridge').find(e => e.streamIds.includes('main-cmc'))!.content;
    assert.equal(state.cursor, 5001);
    assert.deepEqual(state.retry.map((r: any) => [r.id, r.attempts]), [[a.arrival.id, 1]]);
    assert.ok(telemetry.errors.includes('cmc_inbox_retry'));
    a.grant.state = 'live';
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null, 'not before its backoff');
    clock += 31_000;
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null);
    state = bridge.ofType('sync-status/bridge').find(e => e.streamIds.includes('main-cmc'))!.content;
    assert.deepEqual(state.retry, []);
  });

  it('[CMIE2] an arrival trashed while it waits on the retry list is dropped from it, not processed', async () => {
    const a = await connect('alice', 5000);
    a.grant.state = 'unknown';
    await t.inboxTick();
    assert.deepEqual(cursorState()?.retry.map((r: any) => [r.id, r.attempts]), [[a.arrival.id, 1]]);
    bridge.events.find(e => e.id === a.arrival.id)!.trashed = true;
    a.grant.state = 'live';
    const ctx = await t.ctx();
    const lines: string[] = [];
    ctx.logger.warn = (m: string) => { lines.push(m); };
    const grantCalls = a.grant.calls.length;
    clock += 31_000;
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null, 'not processed');
    assert.equal(a.grant.calls.length, grantCalls, 'her grant not even read');
    assert.deepEqual(cursorState()?.retry, []);
    assert.ok(lines.some(l => l.includes(`arrival ${a.arrival.id} dropped after 1 attempts: trashed`)), lines.join('\n'));
  });

  it('[CMIF] first run starts at inbox.initialCursor', async () => {
    make({ inbox: { initialCursor: 6000 } });
    await connect('alice', 5000);
    await connect('bob', 7000);
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null);
    assert.ok(await getCredentialEvent(KEY('bob')) != null);
  });

  // ---- the fast read: inbox events the monitor saw, by id, with no lag ---- //

  describe('[CMIJ] the fast read', function () {
    const fastTick = async (...ids: string[]) => { await inboxTick(await t.ctx(), 'cmc:inbox-push', ids); };
    const storedLines = () => calls.accepted.length;

    it('[CMIJ1] an accept is handled at once; the lagged read skips it, then moves past it and forgets it', async () => {
      await t.inboxTick(); // cursor at 9880
      const a = await connect('alice', 10000);
      await fastTick(a.arrival.id);
      assert.ok(await getCredentialEvent(KEY('alice')) != null, 'stored with no lag');
      assert.equal(storedLines(), 1);
      assert.deepEqual(cursorState()?.ahead, [{ id: a.arrival.id, time: 10000 }]);
      assert.equal(cursorState()?.cursor, 9880, 'the cursor is the lagged read\'s alone');
      // the same id again (the monitor saw a change of it): not even read
      const getOnes = bridge.calls.filter(c => c.method === 'events.getOne' && c.params.id === a.arrival.id).length;
      const [grantCalls, accepts] = [a.grant.calls.length, acceptRecords()];
      await fastTick(a.arrival.id);
      assert.equal(bridge.calls.filter(c => c.method === 'events.getOne' && c.params.id === a.arrival.id).length, getOnes);
      clock += 130_000;
      await t.inboxTick();
      assert.deepEqual([a.grant.calls.length, acceptRecords(), storedLines()], [grantCalls, accepts, 1], 'the lagged read does not handle it again');
      assert.deepEqual([cursorState()?.cursor, cursorState()?.overlapIds], [10000, [a.arrival.id]]);
      // once the cursor is past it, it leaves the state
      await connect('bob', 10001);
      clock += 10_000;
      await t.inboxTick();
      assert.equal(storedLines(), 2);
      assert.deepEqual(cursorState()?.ahead, []);
    });

    it('[CMIJ2] an accept the fast read would refuse or skip is left to the lagged read: no alert, no revoke before it, one each after', async () => {
      await t.inboxTick();
      const p = person('alice');
      const inviteEventId = await invite('alice', 'bc-x');
      const e = arrive({ endpoint: p.endpoint, bc: 'bc-x', inviteEventId, username: 'mallory', time: 10000 });
      const gone = await connect('bob', 10000);
      gone.grant.state = 'gone';
      const accepts = acceptRecords();
      await fastTick(e.id, gone.arrival.id);
      assert.deepEqual([alertsSent().length, revokesSent().length, acceptRecords()], [0, 0, accepts], 'nothing done, nothing recorded');
      assert.deepEqual(cursorState()?.ahead, []);
      clock += 130_000;
      await t.inboxTick();
      assert.deepEqual([alertsSent().length, revokesSent().length], [1, 1], 'refused by the lagged read');
      assert.equal(acceptRecords(), accepts + 2, 'both decided once, by the lagged read');
      clock += 10_000;
      await t.inboxTick();
      assert.deepEqual([alertsSent().length, revokesSent().length, acceptRecords()], [1, 1, accepts + 2]);
      assert.equal(await getCredentialEvent(KEY('bob')), null);
    });

    it('[CMIJ7] a fast read that fails leaves its ids to the lagged read', async () => {
      await t.inboxTick();
      const a = await connect('alice', 10000);
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => {
        if (cs[0]?.method === 'events.getOne' && cs[0].params.id === a.arrival.id) throw htmlAnswerError();
        return realApi(cs);
      };
      await fastTick(a.arrival.id);
      assert.equal(storedLines(), 0);
      assert.deepEqual([cursorState()?.ahead, cursorState()?.retry], [[], []]);
      clock += 130_000;
      await t.inboxTick();
      assert.equal(storedLines(), 1);
    });

    it('[CMIJ8] with AHEAD_MAX arrivals ahead of the cursor, the fast read waits for the lagged read', async () => {
      const { AHEAD_MAX, inboxStore, INBOX_STATE_KEY } = await import('../src/cmc/inbox.ts');
      await t.inboxTick();
      const ctx = await t.ctx();
      const ahead = Array.from({ length: AHEAD_MAX }, (_, i) => ({ id: 'x' + i, time: 9990 }));
      await inboxStore(ctx).patch(INBOX_STATE_KEY, { ahead });
      const a = await connect('alice', 10000);
      await fastTick(a.arrival.id);
      assert.equal(storedLines(), 0);
      assert.equal(bridge.calls.filter(c => c.method === 'events.getOne' && c.params.id === a.arrival.id).length, 0, 'not read');
      clock += 130_000;
      await t.inboxTick();
      assert.equal(storedLines(), 1);
      assert.deepEqual(cursorState()?.ahead, [], 'all behind the cursor now');
    });

    it('[CMIJ3] left alone: an unknown id, an event off the inbox or of another type, one behind the cursor, one at the cursor already read', async () => {
      const old = await connect('alice', 9000);
      await t.inboxTick(); // alice read; cursor 9000 then 9880
      const atCursor = await connect('bob', 9880); // read by the lagged read below, at the cursor
      clock += 1000;
      await t.inboxTick();
      assert.deepEqual(cursorState()?.overlapIds, [atCursor.arrival.id]);
      const other = bridge.add({ time: 10000, streamIds: ['main-cmc'], type: ACCEPT, content: {} });
      const chat = bridge.add({ time: 10000, streamIds: [':_cmc:inbox'], type: 'message/cmc', content: {} });
      const late = await connect('carol', 9500); // committed late, behind the cursor: the lagged read is past it, as before
      calls.accepted.length = 0;
      await fastTick('nope', other.id, chat.id, late.arrival.id, old.arrival.id, atCursor.arrival.id);
      assert.deepEqual(calls.accepted, []);
      assert.deepEqual(cursorState()?.ahead, []);
      assert.equal(await getCredentialEvent(KEY('carol')), null);
    });

    it('[CMIJ9] a trashed accept, which the core still answers by id (`trashed: true`), is left alone', async () => {
      await t.inboxTick();
      const a = await connect('alice', 10000);
      bridge.events.find(e => e.id === a.arrival.id)!.trashed = true;
      const [r] = await bridge.api([{ method: 'events.getOne', params: { id: a.arrival.id } }]);
      assert.equal(r.event?.trashed, true, 'the fake answers as the core');
      await fastTick(a.arrival.id);
      assert.equal(storedLines(), 0);
      assert.deepEqual([cursorState()?.ahead, cursorState()?.retry ?? []], [[], []]);
      assert.equal(await getCredentialEvent(KEY('alice')), null);
      clock += 130_000;
      await t.inboxTick();
      assert.equal(storedLines(), 0, 'nor by the lagged read');
    });

    it('[CMIJ4] a fast read that cannot decide goes to the retry list; retried before the lagged read reaches it, handled once', async () => {
      await t.inboxTick();
      const a = await connect('alice', 10000);
      a.grant.state = 'unknown';
      await fastTick(a.arrival.id);
      assert.deepEqual(cursorState()?.retry.map((r: any) => [r.id, r.attempts]), [[a.arrival.id, 1]]);
      assert.ok(telemetry.errors.includes('cmc_inbox_retry'));
      a.grant.state = 'live';
      clock += 31_000;
      await t.inboxTick();
      assert.equal(storedLines(), 1, 'the retry stored it');
      assert.deepEqual(cursorState()?.ahead, [{ id: a.arrival.id, time: 10000 }], 'not reached by the lagged read yet');
      const [grantCalls, accepts] = [a.grant.calls.length, acceptRecords()];
      clock += 100_000;
      await t.inboxTick();
      assert.equal(cursorState()?.cursor, 10000, 'the lagged read reached it');
      assert.deepEqual([a.grant.calls.length, acceptRecords(), storedLines()], [grantCalls, accepts, 1], 'the lagged read does not handle it again');
      assert.deepEqual(cursorState()?.retry, []);
    });

    it('[CMIJ5] a revoke notice whose grant still answers is checked again by the lagged read', async () => {
      await t.inboxTick();
      const a = await connect('alice', 10000, 't1', 'bc-a');
      await fastTick(a.arrival.id);
      const r = bridge.add({ time: 10000, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-a' } });
      await fastTick(r.id);
      assert.equal(calls.revoked.length, 0, 'live: nothing ended');
      assert.deepEqual(cursorState()?.ahead.map((x: any) => x.id), [a.arrival.id], 'not handled for good');
      a.grant.state = 'gone'; // the person's core deletes the grant after delivering the notice
      clock += 130_000;
      await t.inboxTick();
      assert.deepEqual(calls.revoked.map(x => [x.userKey, x.reason]), [[KEY('alice'), 'grant-gone']]);
      // a revoke the fast read ends is not handled again
      const b = await connect('bob', 10200, 't1', 'bc-b');
      await fastTick(b.arrival.id);
      b.grant.state = 'gone';
      const rb = bridge.add({ time: 10200, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-b' } });
      await fastTick(rb.id);
      assert.equal(calls.revoked.length, 2);
      const reads = b.grant.calls.length;
      const lists = bridge.calls.filter(c => c.method === 'events.get' && c.params.streams[0] === 'main-users').length;
      clock += 200_000;
      await t.inboxTick();
      assert.equal(cursorState()?.cursor, 10200, 'the lagged read went past both');
      assert.equal(calls.revoked.length, 2);
      assert.equal(b.grant.calls.length, reads, 'no grant check again');
      assert.equal(bridge.calls.filter(c => c.method === 'events.get' && c.params.streams[0] === 'main-users').length, lists, 'the notice not handled again');
    });

    it('[CMIJ6] an event committed late, older than the last fast read and never seen by the monitor, is picked by the lagged read', async () => {
      await t.inboxTick();
      const a = await connect('alice', 10000);
      await fastTick(a.arrival.id);
      const late = await connect('bob', 9990); // time before the fast read, committed after it
      clock += 130_000;
      await t.inboxTick();
      assert.deepEqual(calls.accepted.map(c => c.userKey), [KEY('alice'), KEY('bob')]);
      assert.ok(await getCredentialEvent(KEY('bob')) != null);
      assert.equal(late.arrival.time, 9990);
    });
  });

  // ---- revocation ---- //

  it('[CMVA] revoke notices are hints: superseded ignored, scope-only notice confirmed per grant', async () => {
    const a = await connect('alice', 5000, 't1', 'bc-a');
    await connect('bob', 5001, 't1', 'bc-b');
    await t.inboxTick();
    // superseded: ignored even with the grant gone
    a.grant.state = 'gone';
    bridge.add({ time: 5100, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-a', superseded: 'relationship-re-established' } });
    clock += 200_000;
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null, 'superseded notice ends nothing');
    // an old peer's notice names the scope only: every relationship is a candidate, only the gone one ends
    bridge.add({ time: 5200, streamIds: [':_cmc:inbox'], type: REVOKE, content: { scopeStreamId: SCOPE } });
    clock += 200_000;
    await t.inboxTick();
    assert.equal(await getCredentialEvent(KEY('alice')), null);
    assert.ok(await getCredentialEvent(KEY('bob')) != null, 'live grant kept');
    assert.deepEqual(calls.revoked.map(r => [r.userKey, r.reason]), [[KEY('alice'), 'grant-gone']]);
    assert.ok(telemetry.errors.includes('cmc_revoke_confirmed'));
  });

  it('[CMVB] a notice for a live grant changes nothing; unknown goes to retry', async () => {
    const a = await connect('alice', 5000, 't1', 'bc-a');
    await t.inboxTick();
    bridge.add({ time: 5100, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-a' } });
    clock += 200_000;
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null, 'live: ignored');
    bridge.add({ time: 5200, streamIds: [':_cmc:inbox'], type: REVOKE, content: { backChannelAccessId: 'bc-a' } });
    a.grant.state = 'unknown';
    clock += 200_000;
    await t.inboxTick();
    assert.ok(await getCredentialEvent(KEY('alice')) != null);
    const state = bridge.ofType('sync-status/bridge').find(e => e.streamIds.includes('main-cmc'))!.content;
    assert.equal(state.retry.length, 1);
    assert.equal(calls.revoked.length, 0);
  });

  it('[CMVC] onRevoked throwing keeps the record live; reconciliation retries', async () => {
    const a = await connect('alice', 5000);
    await t.inboxTick();
    let fail = true;
    hooks.onRevoked = async (rel, reason) => {
      if (fail) throw new Error('queue down');
      calls.revoked.push({ userKey: rel.userKey, reason });
    };
    a.grant.state = 'gone';
    assert.equal(await cmcRel.ensureLive(KEY('alice')), false);
    assert.ok(await getCredentialEvent(KEY('alice')) != null, 'record kept');
    fail = false;
    await t.reconcileOne(KEY('alice'));
    assert.equal(await getCredentialEvent(KEY('alice')), null);
    assert.equal(calls.revoked.length, 1);
  });

  it('[CMVI] B-2026-12-04-1: one reconcile pass, a deleted account and one answering HTML never fail a live one; lines carry the cause', async () => {
    make({ reconcile: { intervalS: 0.03 } });
    const a = await connect('alice', 5000); // her core answers an HTML page
    const b = await connect('bob', 5001); // live
    const c = await connect('carol', 5002); // her account deleted: 404 unknown-resource
    await t.inboxTick();
    const ctx = await t.ctx();
    const lines: string[] = [];
    ctx.logger.warn = (m: string) => { lines.push(m); };
    a.grant.state = 'html';
    c.grant.state = 'deleted';
    // alice's own plugin step fails too, on the HTML answer it got
    hooks.onChange = async (rel, ch) => {
      if (rel.userKey === KEY('alice')) await a.grant.api([{ method: 'events.get', params: {} }]);
      calls.change.push({ userKey: rel.userKey, ...ch });
    };
    calls.change.length = 0;
    await t.reconcileTick();
    for (let i = 0; i < 100 && (calls.change.length < 1 || calls.revoked.length < 1 || lines.length < 1); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(calls.change.map(x => x.userKey), [KEY('bob')], 'the live relationship is polled in the same pass');
    assert.deepEqual(calls.revoked.map(x => [x.userKey, x.reason]), [[KEY('carol'), 'grant-gone']], 'the deleted account is handled as gone');
    assert.equal(await getCredentialEvent(KEY('carol')), null);
    assert.ok(await getCredentialEvent(KEY('alice')) != null, 'an HTML answer is no proof: alice is kept');
    assert.equal(b.grant.state, 'live');
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0]!, /^cmc dispatch [0-9a-f]{12}: onChange failed: SyntaxError: Unexpected token '<', "<!DOCTYPE "\.\.\. is not valid JSON \[at .*cmcFake\.ts:\d+\)/);
    assert.ok(!lines[0]!.includes('alice'));
  });

  it('[CMVD] lease owner token, generation-checked teardown', async () => {
    const a = await connect('alice', 5000, 't1', 'bc-a');
    await t.inboxTick();
    const ctx = await t.ctx();
    // a holder whose lease expired can never release its successor's
    const k = 'cmc:rel:' + KEY('alice');
    const tok = await cacheLock(k, 1000);
    assert.equal(await cacheLock(k, 1000), null);
    assert.equal(await cacheUnlock(k, 'not-the-owner'), false);
    assert.equal((await withLease(ctx, KEY('alice'), async () => 1)).busy, true);
    assert.equal(await cacheUnlock(k, tok!), true);
    // teardown confirmed for generation G does nothing once a newer accept is stored
    const g1 = a.arrival.id;
    const p2 = person('alice', 't2');
    const inv2 = await invite('alice', 'bc-a');
    arrive({ endpoint: p2.endpoint, bc: 'bc-a', inviteEventId: inv2, username: 'alice', time: 5300 });
    await t.inboxTick();
    const r = await withLease(ctx, KEY('alice'), () => teardownLocked(ctx, KEY('alice'), g1, 'grant-gone'));
    assert.deepEqual(r, { busy: false, value: 'stale' });
    assert.ok(await getCredentialEvent(KEY('alice')) != null);
    assert.equal(calls.revoked.length, 0);
  });

  it('[CMVE] revoke(): disconnected status, CMC revoke by accessId, teardown; firstConnectAllowed', async () => {
    hooks.statusStreamId = 'sync-status-reader';
    make();
    const a = await connect('alice', 5000, 't1', 'bc-a');
    await t.inboxTick();
    assert.equal(await cmcRel.firstConnectAllowed(KEY('alice')), false, 'live grant');
    a.grant.state = 'unknown';
    assert.equal(await cmcRel.firstConnectAllowed(KEY('alice')), false, 'unknown fails closed');
    a.grant.state = 'live';
    await cmcRel.revoke(KEY('alice'));
    assert.deepEqual(revokesSent().map(e => e.content), [{ accessId: 'bc-a' }]);
    assert.equal(await getCredentialEvent(KEY('alice')), null);
    assert.deepEqual(calls.revoked.map(r => r.reason), ['revoked-by-bridge']);
    const status = a.grant.events.find(e => e.type === 'sync-status/connector-v1')!;
    assert.equal(status.content.status, 'disconnected');
    assert.equal(await cmcRel.firstConnectAllowed(KEY('alice')), true, 'nothing stored');
    // a gone grant is torn down by the first-connect guard
    const b = await connect('bob', 5100);
    await t.inboxTick();
    b.grant.state = 'gone';
    assert.equal(await cmcRel.firstConnectAllowed(KEY('bob')), true);
    assert.equal(await getCredentialEvent(KEY('bob')), null);
    assert.equal(await cmcRel.reportAccessError(KEY('bob'), new Error('x')), 'unknown', 'no record any more');
  });

  // ---- scope ---- //

  it('[CMPA] widen set algebra and level conflicts', () => {
    // access-info also lists the platform streams the core adds to every access (seen live on demo)
    const cur = [{ streamId: ':_system:account', level: 'none' }, { streamId: 'inbox', level: 'read' }, { streamId: ':_audit:access-a1', level: 'read' },
      { streamId: 'values', level: 'create-only' }, { streamId: ':_cmc:inbox', level: 'create-only' }];
    assert.deepEqual(unionPermissions(cur, [{ streamId: 'dialogue', level: 'contribute' }, { streamId: 'inbox', level: 'read' }]), [
      { streamId: 'inbox', level: 'read' }, { streamId: 'values', level: 'create-only' }, { streamId: 'dialogue', level: 'contribute' }
    ]);
    assert.deepEqual(unionPermissions(cur, [{ streamId: 'inbox', level: 'contribute' }])[0], { streamId: 'inbox', level: 'contribute' });
    assert.deepEqual(unionPermissions(cur, [{ streamId: 'values', level: 'manage' }])[1], { streamId: 'values', level: 'manage' });
    assert.deepEqual(dataPermissions([...cur, { feature: 'selfRevoke', setting: 'forbidden' }]), [
      { streamId: 'inbox', level: 'read' }, { streamId: 'values', level: 'create-only' }, { feature: 'selfRevoke', setting: 'forbidden' }
    ]);
    assert.throws(() => unionPermissions(cur, [{ streamId: 'values', level: 'read' }]), (e: any) => e.id === 'scope-level-conflict');
    assert.throws(() => unionPermissions(cur, [{ streamId: 'inbox', level: 'create-only' }]), (e: any) => e.id === 'scope-level-conflict');
    assert.throws(() => unionPermissions([{ streamId: 's', level: 'manage' }], [{ streamId: 's', level: 'read' }]), (e: any) => e.id === 'scope-level-conflict');
    assert.equal(levelContains('contribute', 'create-only'), true);
    assert.equal(levelContains('read', 'create-only'), false);
    assert.equal(levelContains('manage', 'manage'), false);
  });

  it('[CMPB] widen sends the full set from access-info; one open request; answer poll', async () => {
    const a = await connect('alice');
    await t.inboxTick();
    const rel = (await cmcRel.get(KEY('alice')))!;
    a.grant.info.permissions.push({ streamId: 'added-by-person', level: 'read' });
    const pending = await rel.scope.widen([{ streamId: 'hds-reader-dialogue', level: 'contribute' }], { expiresInSeconds: 100 });
    const sent = bridge.ofType('consent/scope-request-cmc')[0]!;
    assert.deepEqual(sent.streamIds, [rel.record.collectorStreamId]);
    assert.deepEqual(sent.content.newPermissions, [
      { streamId: 'hds-reader-inbox', level: 'read' }, { streamId: 'added-by-person', level: 'read' }, { streamId: 'hds-reader-dialogue', level: 'contribute' }
    ]);
    assert.equal(pending.remoteScopeRequestEventId, 'remote-' + sent.id);
    assert.equal(pending.expires, 10100);
    await assert.rejects(() => rel.scope.replace([{ streamId: 'x', level: 'read' }]), (e: any) => e.id === 'scope-request-open');
    assert.ok(telemetry.errors.includes('cmc_scope_request_open'));
    assert.equal(bridge.ofType('consent/scope-request-cmc').length, 1);
    assert.deepEqual((await cmcRel.get(KEY('alice')))!.scope.pending(), pending);
    // no answer yet
    await t.scopeTick();
    assert.equal(calls.answer.length, 0);
    // the person accepts: the answer arrives on the collectors stream, the grant changes
    bridge.add({ time: 6000, streamIds: [rel.record.collectorStreamId], type: 'consent/scope-update-cmc', content: { from: { username: 'alice' }, scopeRequestEventId: 'remote-' + sent.id, accept: true } });
    a.grant.info.permissions = [...sent.content.newPermissions];
    await t.scopeTick();
    assert.equal(calls.answer.length, 1);
    assert.equal(calls.answer[0].answer, 'accepted');
    const after = (await cmcRel.get(KEY('alice')))!;
    assert.equal(after.record.pendingScopeRequest, null);
    assert.equal(after.record.grantedPermissions.length, 3);
    // supersede and expiry
    await after.scope.replace([{ streamId: 'hds-reader-inbox', level: 'read' }], { expiresInSeconds: 10 });
    await assert.rejects(() => after.scope.replace([{ streamId: 'x', level: 'read' }]), (e: any) => e.id === 'scope-request-open');
    await (await cmcRel.get(KEY('alice')))!.scope.replace([{ streamId: 'x', level: 'read' }], { supersede: true });
    clock += 31 * 24 * 3600 * 1000;
    await t.scopeTick();
    assert.equal(calls.answer.at(-1).answer, 'expired');
  });

  it('[CMPC] a delivery failure records nothing; widen refuses a level conflict before sending', async () => {
    await connect('alice');
    await t.inboxTick();
    const rel = (await cmcRel.get(KEY('alice')))!;
    await assert.rejects(() => rel.scope.widen([{ streamId: 'hds-reader-inbox', level: 'create-only' }]), (e: any) => e.id === 'scope-level-conflict');
    assert.equal(bridge.ofType('consent/scope-request-cmc').length, 0);
    bridge.scopeRequest = 'failed';
    await assert.rejects(() => rel.scope.widen([{ streamId: 'more', level: 'read' }]));
    assert.equal((await cmcRel.get(KEY('alice')))!.record.pendingScopeRequest, null);
  });

  it('[CMPS] replace and requestDataSet keep the share children granted now, unless the new set names them; a gone grant sends nothing', async () => {
    const shared = 'share-aaaaaaaaaaaa';
    const received = 'share-bbbbbbbbbbbb';
    assert.deepEqual(keepShareStreams(
      [{ streamId: 'inbox', level: 'read' }, { streamId: shared, level: 'read' }, { streamId: ':local:' + received, level: 'contribute' }, { streamId: ':_audit:access-a1', level: 'read' }],
      [{ streamId: 'x', level: 'read' }, { streamId: shared, level: 'read' }]
    ), [{ streamId: 'x', level: 'read' }, { streamId: shared, level: 'read' }, { streamId: received, level: 'contribute' }], 'canonical ids, as personPermissions reads them');

    const a = await connect('alice');
    await t.inboxTick();
    a.grant.info.permissions.push({ streamId: shared, level: 'read' }, { streamId: received, level: 'contribute' });
    const sent = () => bridge.ofType('consent/scope-request-cmc').at(-1)!.content.newPermissions;

    await (await cmcRel.get(KEY('alice')))!.scope.replace([{ streamId: 'x', level: 'read' }]);
    assert.deepEqual(sent(), [{ streamId: 'x', level: 'read' }, { streamId: shared, level: 'read' }, { streamId: received, level: 'contribute' }]);
    assert.deepEqual((await cmcRel.get(KEY('alice')))!.record.pendingScopeRequest!.permissions, sent());

    // a set naming a child keeps the caller's level for it
    await (await cmcRel.get(KEY('alice')))!.scope.replace([{ streamId: 'x', level: 'read' }, { streamId: received, level: 'create-only' }], { supersede: true });
    assert.deepEqual(sent(), [{ streamId: 'x', level: 'read' }, { streamId: received, level: 'create-only' }, { streamId: shared, level: 'read' }]);

    const formSpec = { version: 1, title: { en: 'Set' }, description: { en: 'd' }, permissions: [{ streamId: 'health', level: 'read' }], sections: [] } as any;
    await (await cmcRel.get(KEY('alice')))!.scope.requestDataSet(formSpec, { supersede: true });
    assert.deepEqual(sent(), [{ streamId: 'health', level: 'read' }, { streamId: shared, level: 'read' }, { streamId: received, level: 'contribute' }]);
    assert.equal((await cmcRel.get(KEY('alice')))!.record.pendingScopeRequest!.kind, 'dataset');

    const before = bridge.ofType('consent/scope-request-cmc').length;
    a.grant.state = 'gone';
    await assert.rejects(() => cmcRel.get(KEY('alice')).then(r => r!.scope.replace([{ streamId: 'x', level: 'read' }], { supersede: true })),
      (e: any) => e.id === 'grant-gone');
    assert.equal(bridge.ofType('consent/scope-request-cmc').length, before, 'nothing sent');
  });

  // ---- loops ---- //

  it('[CMLA] start needs cmc:enabled; on the scheduler it runs the inbox at once; stop clears the loops', async () => {
    await assert.rejects(() => cmcRel.start(), /cmc:enabled/);
    (await getConfig()).set('cmc:enabled', true);
    try {
      await connect('alice');
      make({ isScheduler: () => true });
      await cmcRel.start();
      for (let i = 0; i < 50 && calls.accepted.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(calls.accepted.length, 1);
      await cmcRel.stop();
      const n = bridge.calls.length;
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(bridge.calls.length, n, 'nothing runs after stop');
    } finally {
      (await getConfig()).set('cmc:enabled', false);
    }
  });

  // ---- poll load (B-2026-12-07-4), core unavailable (B-2026-12-07-3), slow inbox polls (B-2026-12-08-2) ---- //

  describe('[CMQ] poll load and an unavailable core', function () {
    /** Counts, per poll: the tick's list, single record reads, her access-info. */
    function counter (grant: FakeGrant, key: string) {
      const n = { list: 0, record: 0 };
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => {
        if (cs.length === 1 && cs[0].method === 'events.get') {
          if (cs[0].params.streams[0] === 'main-users') n.list++;
          if (cs[0].params.streams[0] === 'main-users-' + key) n.record++;
        }
        return realApi(cs);
      };
      const accessInfo = () => grant.calls.filter(c => c.method === 'getAccessInfo').length;
      let base = { list: 0, record: 0, accessInfo: accessInfo() };
      return {
        /** Since the last take. */
        take () {
          const now = { list: n.list, record: n.record, accessInfo: accessInfo() };
          const d = { list: now.list - base.list, record: now.record - base.record, accessInfo: now.accessInfo - base.accessInfo };
          base = now;
          return d;
        }
      };
    }

    /** One reconciliation tick, run to its end (one relationship: dispatched at offset 0). */
    async function poll (): Promise<void> {
      const n = calls.change.length + calls.revoked.length;
      await t.reconcileTick();
      for (let i = 0; i < 100 && calls.change.length + calls.revoked.length === n; i++) await new Promise(resolve => setTimeout(resolve, 5));
      await new Promise(resolve => setTimeout(resolve, 5));
    }

    it('[CMQA] a poll reads the record once; the grant is checked when unchanged at most every grantCheckS, at once when the record changed', async () => {
      make({ reconcile: { intervalS: 15, grantCheckS: 300 } });
      const a = await connect('alice', 5000, 't1', 'bc-a');
      await t.inboxTick();
      const c = counter(a.grant, KEY('alice'));
      await poll();
      assert.deepEqual(c.take(), { list: 1, record: 1, accessInfo: 1 }, 'first poll: never confirmed, checked');
      for (let i = 0; i < 3; i++) {
        clock += 15_000;
        await poll();
        assert.deepEqual(c.take(), { list: 1, record: 1, accessInfo: 0 }, `poll ${i + 2}: confirmed ${15 * (i + 1)} s ago, not checked`);
      }
      // a revocation with no notice and no access error: seen once the confirmation is grantCheckS old
      a.grant.state = 'gone';
      clock += 15_000;
      await poll();
      assert.equal(calls.revoked.length, 0, 'within grantCheckS');
      clock += 300_000;
      await poll();
      assert.deepEqual(calls.revoked.map(x => x.reason), ['grant-gone'], 'checked again after grantCheckS, torn down');
      assert.equal(c.take().accessInfo, 1);
      assert.equal(calls.change.filter(x => x.reason === 'poll').length, 5, 'every live poll dispatched');
    });

    it('[CMQB] a new record (re-accept) is checked on the next poll; ensureLive always checks; grantCheckS 0 checks every poll', async () => {
      make({ reconcile: { intervalS: 15, grantCheckS: 300 } });
      await connect('alice', 5000, 't1', 'bc-a');
      await t.inboxTick();
      await poll();
      // same person, new grant: another generation and endpoint
      const p2 = person('alice', 't2');
      const inv2 = await invite('alice', 'bc-a');
      arrive({ endpoint: p2.endpoint, bc: 'bc-a', inviteEventId: inv2, username: 'alice', time: 5300 });
      await t.inboxTick();
      const c = counter(p2.grant, KEY('alice'));
      clock += 15_000;
      await poll();
      assert.equal(c.take().accessInfo, 1, 'the new grant is checked at once');
      clock += 15_000;
      await poll();
      assert.equal(c.take().accessInfo, 0);
      assert.equal(await cmcRel.ensureLive(KEY('alice')), true);
      assert.equal(c.take().accessInfo, 1, 'ensureLive is an explicit check');
      await cmcRel.stop();
      make({ reconcile: { intervalS: 15, grantCheckS: 0 } });
      clock += 15_000;
      await poll();
      clock += 15_000;
      await poll();
      assert.equal(c.take().accessInfo, 2, 'grantCheckS 0: every poll');
    });

    it('[CMQC] coreUnavailable: an HTML page, a 502/503/504, api-unavailable; nothing else', async () => {
      const { coreUnavailable } = await import('../src/cmc/context.ts');
      assert.equal(coreUnavailable(htmlAnswerError()), 'not JSON');
      for (const status of [502, 503, 504]) assert.equal(coreUnavailable(Object.assign(new Error('x'), { status })), `HTTP ${status}`);
      assert.equal(coreUnavailable(Object.assign(new Error('x'), { response: { status: 503 } })), 'HTTP 503');
      assert.equal(coreUnavailable(Object.assign(new Error('API call result is not an Array'), { innerObject: { error: { id: 'api-unavailable' } } })), 'api-unavailable');
      assert.equal(coreUnavailable(Object.assign(new Error('Service Error: x'), { statusCode: 501, errorObject: { id: 'api-unavailable' } })), 'api-unavailable');
      assert.equal(coreUnavailable(new Error('wrapped', { cause: htmlAnswerError() })), 'not JSON');
      for (const e of [new Error('fetch failed'), Object.assign(new Error('x'), { status: 500 }), Object.assign(new Error('x'), { id: 'invalid-access-token' }), null, 'text']) {
        assert.equal(coreUnavailable(e), null);
      }
    });

    it('[CMQD] the bridge\'s core answering an HTML 502 page: one short warning for the whole reconciliation, no SyntaxError, no body', async () => {
      make({ reconcile: { intervalS: 0.03 } });
      for (const [u, i] of [['alice', 0], ['bob', 1], ['carol', 2]] as const) await connect(u, 5000 + i);
      await t.inboxTick();
      const ctx = await t.ctx();
      const lines: string[] = [];
      ctx.logger.warn = (m: string) => { lines.push(m); };
      const realApi = bridge.api.bind(bridge);
      let down = true;
      // the list answers (taken before the restart), every record read gets the proxy's page
      bridge.api = async (cs: any[]) => {
        if (down && cs.some(c => c.method === 'events.get' && String(c.params.streams[0]).startsWith('main-users-'))) throw htmlAnswerError();
        return realApi(cs);
      };
      calls.change.length = 0;
      await t.reconcileTick();
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.deepEqual(lines, ['cmc: the core is unavailable (not JSON), reconciliation put off to its next run']);
      assert.equal(calls.change.length, 0);
      // a minute later, the next line counts the ones it stood for; once back, polls run as before
      clock += 60_000;
      await t.reconcileTick();
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(lines.length, 2);
      assert.equal(lines[1], 'cmc: the core is unavailable (not JSON), reconciliation put off to its next run; 2 more put off since the last line');
      assert.ok(!lines.some(l => /SyntaxError|DOCTYPE/.test(l)));
      down = false;
      await t.reconcileTick();
      for (let i = 0; i < 50 && calls.change.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(calls.change.length, 3);
      assert.equal(lines.length, 2);
      // an inbox arrival that meets the page goes to the retry list, under the same throttled line
      await connect('dave', 5100);
      down = true;
      telemetry.errors.length = 0;
      await t.inboxTick();
      down = false;
      assert.ok(!lines.some(l => /SyntaxError|DOCTYPE|arrival/.test(l)), lines.join('\n'));
      assert.deepEqual(telemetry.errors, ['cmc_inbox_retry'], 'the arrival waits on the retry list');
      assert.equal(await getCredentialEvent(KEY('dave')), null);
    });

    it('[CMQE] the inbox loop on a core restart: one short line, no SyntaxError', async () => {
      (await getConfig()).set('cmc:enabled', true);
      try {
        make({ isScheduler: () => true });
        const ctx = await t.ctx();
        const lines: string[] = [];
        ctx.logger.warn = (m: string) => { lines.push(m); };
        ctx.logger.error = () => {};
        bridge.api = async () => { throw htmlAnswerError(); };
        await cmcRel.start();
        await cmcRel.stop();
        assert.deepEqual(lines, ['cmc: the core is unavailable (not JSON), the inbox poll put off to its next run']);
      } finally {
        (await getConfig()).set('cmc:enabled', false);
      }
    });

    /** undici's error for a connection that failed: `TypeError: fetch failed`, the socket error in its cause. */
    function fetchFailed (cause: unknown): TypeError {
      return new TypeError('fetch failed', { cause });
    }
    const sysError = (code: string): Error => Object.assign(new Error(`connect ${code} 10.0.0.1:443`), { code, errno: -1, syscall: 'connect' });

    it('[CMQG] coreUnavailable: a refused, reset, timed-out or unresolved connection, undici\'s or superagent\'s; not its other errors', async () => {
      const { coreUnavailable } = await import('../src/cmc/context.ts');
      const said: Record<string, string> = {
        ECONNREFUSED: 'connection refused',
        ECONNRESET: 'connection reset',
        ETIMEDOUT: 'connection timed out',
        UND_ERR_CONNECT_TIMEOUT: 'connection timed out',
        UND_ERR_SOCKET: 'connection broken',
        EAI_AGAIN: 'DNS lookup failed',
        ENOTFOUND: 'host not found',
        EHOSTUNREACH: 'host unreachable',
        ENETUNREACH: 'network unreachable'
      };
      for (const [code, why] of Object.entries(said)) {
        assert.equal(coreUnavailable(fetchFailed(sysError(code))), why, `undici ${code}`);
        assert.equal(coreUnavailable(sysError(code)), why, `superagent ${code}`);
      }
      // happy eyeballs: one AggregateError over every address tried
      const all = new AggregateError([sysError('ECONNREFUSED'), sysError('ECONNREFUSED')], 'connect failed');
      assert.equal(coreUnavailable(fetchFailed(all)), 'connection refused');
      assert.equal(coreUnavailable(fetchFailed(new AggregateError([new Error('x'), sysError('EHOSTUNREACH')]))), 'host unreachable');
      // nested: lib-js wrapping undici's error
      assert.equal(coreUnavailable(new Error('api call failed', { cause: fetchFailed(sysError('ECONNRESET')) })), 'connection reset');
      // undici's own error class carries its code on the cause
      assert.equal(coreUnavailable(fetchFailed(Object.assign(new Error('other side closed'), { name: 'SocketError', code: 'UND_ERR_SOCKET' }))), 'connection broken');
      for (const e of [
        fetchFailed(undefined),
        fetchFailed(new Error('unknown scheme')),
        fetchFailed(Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' })),
        Object.assign(new Error('x'), { code: 'ERR_INVALID_URL' }),
        Object.assign(new Error('x'), { code: 'toString' }),
        new AggregateError([new Error('a'), new Error('b')])
      ]) assert.equal(coreUnavailable(e), null);
    });

    it('[CMQH] the inbox loop on a refused connection: one short line, no fetch failed', async () => {
      (await getConfig()).set('cmc:enabled', true);
      try {
        make({ isScheduler: () => true });
        const ctx = await t.ctx();
        const lines: string[] = [];
        ctx.logger.warn = (m: string) => { lines.push(m); };
        ctx.logger.error = () => {};
        bridge.api = async () => { throw fetchFailed(sysError('ECONNREFUSED')); };
        await cmcRel.start();
        await cmcRel.stop();
        assert.deepEqual(lines, ['cmc: the core is unavailable (connection refused), the inbox poll put off to its next run']);
      } finally {
        (await getConfig()).set('cmc:enabled', false);
      }
    });

    it('[CMQF] a poll over SLOW_POLL_MS is logged at info with the time of each step; a fast one says nothing', async () => {
      const { SLOW_POLL_MS } = await import('../src/cmc/inbox.ts');
      const ctx = await t.ctx();
      const lines: string[] = [];
      ctx.logger.info = (m: string) => { lines.push(m); };
      await t.inboxTick();
      assert.deepEqual(lines, [], 'fast');
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => { clock += SLOW_POLL_MS / 2; return realApi(cs); };
      clock += 3_600_000;
      await t.inboxTick();
      assert.equal(lines.length, 1);
      assert.equal(lines[0], 'cmc inbox: slow poll 2000 ms (state 500, read 500, persist 1000; 0 new)');
    });
  });

  // ---- inbox monitor (cmc:inbox:monitor, B-2026-12-09-1) ---- //

  describe('[CMM] inbox monitor', function () {
    interface Made { scope: InboxMonitorScope, on: InboxMonitorHandlers, closed: boolean }
    let made: Made[];
    let openFails: unknown[];
    let lines: string[];
    const factory: InboxMonitorFactory = (_bridge, scope, on) => {
      const m: Made = { scope, on, closed: false };
      made.push(m);
      return {
        open: async () => {
          const e = openFails.shift();
          if (e !== undefined) throw e;
        },
        close: () => { m.closed = true; }
      };
    };
    const sleepMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    async function wait (cond: () => boolean, what: string): Promise<void> {
      for (let i = 0; i < 200 && !cond(); i++) await sleepMs(5);
      assert.ok(cond(), what);
    }
    /** The inbox pages read so far (one per run on a short inbox). */
    const inboxReads = () => bridge.calls.filter(c => c.method === 'events.get' && c.params.streams[0] === ':_cmc:inbox').length;
    const connected = () => cmcRel.health().inboxMonitor === 'connected';

    beforeEach(async () => {
      made = [];
      openFails = [];
      lines = [];
      (await getConfig()).set('cmc:enabled', true);
    });
    afterEach(async () => { (await getConfig()).set('cmc:enabled', false); });

    async function startWith (monitor: unknown, inbox: { lagS?: number } = {}): Promise<void> {
      make({ inbox: { intervalS: 30, lagS: 120, monitor: monitor as any, ...inbox }, inboxMonitorFactory: factory });
      const ctx = await t.ctx();
      // the monitor's lines and the module's core-down line (not the scope probe's)
      const keep = (m: string) => { if (/^cmc( inbox)?:/.test(m)) lines.push(m); };
      ctx.logger.info = keep;
      ctx.logger.warn = keep;
      await cmcRel.start();
      await wait(() => inboxReads() > 0, 'the start-up run');
      await sleepMs(20);
    }

    it('[CMMA] off by default: no monitor, the poll every intervalS, health says off', async () => {
      await startWith(undefined);
      assert.equal(made.length, 0);
      assert.equal(t.inboxEveryMs(), 30_000);
      assert.equal(cmcRel.health().inboxMonitor, 'off');
      assert.deepEqual(lines, []);
    });

    it('[CMMB] on: one monitor on the inbox; a change runs the inbox once, a burst is one run; the poll every fallbackS', async () => {
      await startWith({ enabled: true, debounceMs: 20 });
      assert.equal(made.length, 1);
      assert.deepEqual(made[0]!.scope, { streams: [':_cmc:inbox'], types: [ACCEPT, REVOKE], modifiedSince: 10000 });
      await wait(connected, 'connected');
      assert.equal(t.inboxEveryMs(), 600_000);
      assert.deepEqual(lines, ['cmc inbox: monitor connected, fallback poll every 600 s']);
      // an accept dated lagS ago: readable at once
      const a = await connect('alice', 10000 - 120);
      const before = inboxReads();
      made[0]!.on.change(a.arrival);
      await wait(() => calls.accepted.length === 1, 'accepted by the push run');
      await sleepMs(40);
      assert.equal(inboxReads() - before, 1, 'one run');
      assert.ok(telemetry.allMethods.includes('cmc:inbox-push'));
      const n = inboxReads();
      for (let i = 0; i < 5; i++) made[0]!.on.change({ id: 'x' + i, time: 10000 - 200 });
      await wait(() => inboxReads() > n, 'the burst run');
      await sleepMs(60);
      assert.equal(inboxReads() - n, 1, 'a burst is one run');
    });

    it('[CMMC] a change without an id (nothing to read by id) is run once it is lagS old, not before', async () => {
      await startWith({ enabled: true, debounceMs: 10 }, { lagS: 0.1 });
      await wait(connected, 'connected');
      const a = await connect('bob', 10000);
      const before = inboxReads();
      made[0]!.on.change({ time: a.arrival.time });
      await sleepMs(40);
      assert.equal(inboxReads(), before, 'not readable yet: no run');
      clock += 200;
      await wait(() => calls.accepted.length === 1, 'run once readable');
      assert.equal(inboxReads() - before, 1);
    });

    it('[CMMI] an accept the monitor sees is stored within seconds, not lagS; the run once it is lagS old does not handle it again', async () => {
      await startWith({ enabled: true, debounceMs: 10 }, { lagS: 0.3 });
      await wait(connected, 'connected');
      const a = await connect('alice', 10000);
      const accepts = acceptRecords();
      made[0]!.on.change(a.arrival);
      // `wait` gives up after about 1 s
      await wait(() => calls.accepted.length === 1, 'stored by the fast read');
      assert.ok(await getCredentialEvent(KEY('alice')) != null);
      assert.ok(cursorState()?.cursor < 10000, 'before the lagged read reached it');
      clock += 1000;
      // a run that reads it lagged (not left to the timer, set on the clock at the change)
      made[0]!.on.change({ time: 9000 });
      await wait(() => cursorState()?.cursor === 10000, 'the lagged read reached it');
      await sleepMs(30);
      assert.deepEqual([calls.accepted.length, acceptRecords()], [1, accepts + 1], 'handled once');
      assert.ok(telemetry.allMethods.includes('cmc:inbox-push'));
    });

    it('[CMMK] a fast read and a lagged read of one arrival never run at once: handled once, whichever comes first', async () => {
      await startWith({ enabled: true, debounceMs: 5 });
      await wait(connected, 'connected');
      let gate: 'events.get' | 'events.getOne' | null = 'events.get';
      let release!: () => void;
      let blocked = 0;
      let active = 0;
      let maxActive = 0;
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => {
        const inbox = cs[0]?.method === 'events.getOne' || (cs[0]?.method === 'events.get' && cs[0].params.streams[0] === ':_cmc:inbox');
        if (!inbox) return realApi(cs);
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (cs[0].method === gate) {
            gate = null;
            blocked++;
            await new Promise<void>(resolve => { release = resolve; });
          }
          return await realApi(cs);
        } finally { active--; }
      };
      // 1. the lagged read first: a change it can read now (no id), held in its read; the monitor then sees the accept
      const a = await connect('alice', 10000 - 120);
      const accepts = acceptRecords();
      made[0]!.on.change({ time: 9000 });
      await wait(() => blocked === 1, 'the lagged read held');
      made[0]!.on.change(a.arrival);
      await sleepMs(30);
      release();
      await wait(() => calls.accepted.length === 1, 'stored');
      await sleepMs(50);
      assert.equal(calls.accepted.length, 1, 'the run after it does not handle it again');
      // 2. the fast read first, held in its read; a lagged run asked for meanwhile
      gate = 'events.getOne';
      const b = await connect('bob', 10000 - 120);
      made[0]!.on.change(b.arrival);
      await wait(() => blocked === 2, 'the fast read held');
      made[0]!.on.change({ time: 9000 });
      await sleepMs(30);
      release();
      await wait(() => calls.accepted.length === 2, 'stored');
      await sleepMs(50);
      assert.deepEqual(calls.accepted.map(c => c.userKey), [KEY('alice'), KEY('bob')]);
      assert.equal(acceptRecords(), accepts + 2, 'each decided once');
      assert.equal(maxActive, 1, 'never two inbox reads at once');
    });

    it('[CMMD] a change during a run: never two runs at once, one more run right after', async () => {
      await startWith({ enabled: true, debounceMs: 5 });
      await wait(connected, 'connected');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let runs = 0;
      let active = 0;
      let maxActive = 0;
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => {
        if (cs[0]?.method !== 'events.get' || cs[0].params.streams[0] !== ':_cmc:inbox') return realApi(cs);
        runs++;
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (runs === 1) await gate;
          return await realApi(cs);
        } finally { active--; }
      };
      made[0]!.on.change({ time: 9000 });
      await wait(() => runs === 1, 'first run reading');
      made[0]!.on.change({ time: 9000 });
      await sleepMs(30);
      assert.equal(runs, 1, 'the second waits for the first');
      release();
      await wait(() => runs === 2, 'one more run');
      await sleepMs(30);
      assert.equal(runs, 2);
      assert.equal(maxActive, 1);
    });

    it('[CMME] disconnected: the poll every intervalS until it reconnects; one line each way', async () => {
      await startWith(true);
      await wait(connected, 'connected');
      lines.length = 0;
      made[0]!.on.disconnected('transport close');
      assert.equal(t.inboxEveryMs(), 30_000);
      assert.equal(cmcRel.health().inboxMonitor, 'disconnected');
      made[0]!.on.disconnected('transport close');
      made[0]!.on.reconnected();
      assert.equal(t.inboxEveryMs(), 600_000);
      assert.equal(cmcRel.health().inboxMonitor, 'connected');
      assert.deepEqual(lines, [
        'cmc inbox: monitor disconnected (transport close), polling every 30 s until it reconnects',
        'cmc inbox: monitor reconnected, fallback poll every 600 s'
      ]);
    });

    it('[CMMF] could not open, or lost: opened again after retryS, doubling, reset once open; no token, no SyntaxError', async () => {
      openFails.push(htmlAnswerError(), new Error('connect to https://secret-token-123@bridge.datasafe.test/ failed'));
      await startWith({ enabled: true, retryS: 0.02 });
      await wait(connected, 'open at the third try');
      assert.equal(made.length, 3);
      assert.deepEqual(made.map(m => m.closed), [true, true, false]);
      assert.equal(lines[0], 'cmc inbox: monitor could not open (the core is unavailable (not JSON)), polling every 30 s, next try in 20 ms');
      assert.match(lines[1]!, /^cmc inbox: monitor could not open \(Error: connect to <url> failed.*\), polling every 30 s, next try in 40 ms$/);
      assert.equal(lines[2], 'cmc inbox: monitor connected, fallback poll every 600 s');
      // the transport gives up: closed, the poll every intervalS, opened again after retryS (reset)
      made[2]!.on.failed(new Error('socket.io: reconnect_failed (gave up after configured attempts)'));
      assert.equal(made[2]!.closed, true);
      assert.equal(t.inboxEveryMs(), 30_000);
      assert.equal(t.inboxWatch()!.retryInMs, 20);
      const n = inboxReads();
      made[2]!.on.change({ time: 9000 });
      await wait(connected, 'open again');
      assert.equal(made.length, 4);
      assert.equal(t.inboxEveryMs(), 600_000);
      await sleepMs(30);
      assert.equal(inboxReads(), n, 'a closed monitor\'s change runs nothing');
      assert.ok(!lines.some(l => /secret-token|SyntaxError|DOCTYPE/.test(l)), lines.join('\n'));
      // an error that keeps it open: core down is the module's one throttled line
      made[3]!.on.error(htmlAnswerError());
      assert.ok(connected());
      assert.equal(lines.at(-1), 'cmc: the core is unavailable (not JSON), the inbox monitor\'s read put off to its next run');
      assert.equal(lines.filter(l => /SyntaxError|DOCTYPE/.test(l)).length, 0);
    });

    it('[CMMG] stop closes the monitor; nothing runs after', async () => {
      await startWith({ enabled: true, debounceMs: 20 });
      await wait(connected, 'connected');
      made[0]!.on.change({ time: 9000 });
      await cmcRel.stop();
      assert.equal(made[0]!.closed, true);
      assert.equal(cmcRel.health().inboxMonitor, 'off');
      const n = bridge.calls.length;
      await sleepMs(60);
      assert.equal(bridge.calls.length, n);
    });

    it('[CMMH] cmc:inbox:monitor: true or an object, the option field by field over the config; the default monitor needs an apiEndpoint', async () => {
      const { resolveInboxMonitor } = await import('../src/cmc/context.ts');
      const def = { enabled: false, fallbackMs: 600_000, debounceMs: 2000, retryMs: 30_000 };
      assert.deepEqual(resolveInboxMonitor(undefined, undefined), def);
      assert.deepEqual(resolveInboxMonitor(undefined, true), { ...def, enabled: true });
      assert.deepEqual(resolveInboxMonitor(undefined, { enabled: true, fallbackS: 240 }), { ...def, enabled: true, fallbackMs: 240_000 });
      assert.deepEqual(resolveInboxMonitor(false, { enabled: true }), def, 'the option wins');
      assert.deepEqual(resolveInboxMonitor({ fallbackS: 120 }, { enabled: true, fallbackS: 240 }), { ...def, enabled: true, fallbackMs: 120_000 });
      assert.equal(resolveInboxMonitor(undefined, { enabled: 'true' }).enabled, false, 'true only');
      assert.equal(resolveInboxMonitor(undefined, { enabled: true, fallbackS: -1 }).fallbackMs, 600_000);
      assert.equal(resolveInboxMonitor(undefined, { enabled: true, fallbackS: '300' }).fallbackMs, 300_000);
      (await getConfig()).set('cmc:inbox:monitor', { enabled: true, fallbackS: 240 });
      try {
        make();
        assert.deepEqual((await t.ctx()).o.inbox.monitor, { ...def, enabled: true, fallbackMs: 240_000 });
      } finally {
        (await getConfig()).set('cmc:inbox:monitor', undefined);
      }
      const on = { change () {}, disconnected () {}, reconnected () {}, failed () {}, error () {} };
      await assert.rejects(pryvInboxMonitor(bridge, { streams: [':_cmc:inbox'], types: [ACCEPT], modifiedSince: 0 }, on).open(), /no apiEndpoint/);
    });
  });

  // ---- webhook, reconciliation, dispatch ---- //

  describe('[CMW] webhooks', function () {
    let app: express.Application;
    beforeEach(async () => {
      (await getConfig()).set('cmc:enabled', true);
      hooks.webhookScopes = () => ({ inbox: { kind: 'events', query: { streams: ['hds-reader-inbox'] } } });
      make({ webhooks: { enabled: true, publicBaseUrl: 'https://bridge.datasafe.test/' }, isScheduler: () => false });
      app = express();
      await cmcRel.start(app);
    });
    afterEach(async () => { (await getConfig()).set('cmc:enabled', false); });

    it('[CMWA] created with the grant at accept; delivery dispatches onChange with the scope keys; unknown hookId 404', async () => {
      const a = await connect('alice');
      await t.inboxTick();
      const rec = (await cmcRel.get(KEY('alice')))!.record;
      const wh = a.grant.webhooks.get(rec.webhook!.id)!;
      assert.equal(wh.url, `https://bridge.datasafe.test/cmc/hook/${rec.webhook!.hookId}`);
      assert.deepEqual(wh.scopes, { inbox: { kind: 'events', query: { streams: ['hds-reader-inbox'] } } });
      await request(app).post(`/cmc/hook/${rec.webhook!.hookId}`).send({ messages: ['inbox'], meta: {} }).expect(200);
      await new Promise(resolve => setImmediate(resolve));
      for (let i = 0; i < 20 && calls.change.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.deepEqual(calls.change.map(c => [c.userKey, c.reason, c.scopeKeys, c.modifiedSince]), [[KEY('alice'), 'webhook', ['inbox'], null]]);
      await request(app).post('/cmc/hook/' + 'f'.repeat(32)).send({}).expect(404);
      await request(app).post('/cmc/hook/not-an-id').send({}).expect(404);
      assert.equal(cmcRel.health().scope.healthy, true, 'scope probe ran at start');
    });

    it('[CMWB] negative cache: an unknown hookId rebuilds the map at most once per minute', async () => {
      await connect('alice');
      await t.inboxTick();
      const rec = (await cmcRel.get(KEY('alice')))!.record;
      await cacheDel('cmc:hook:' + rec.webhook!.hookId);
      let lists = 0;
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => {
        if (cs[0].method === 'events.get' && cs[0].params.streams[0] === 'main-users') lists++;
        return realApi(cs);
      };
      await request(app).post(`/cmc/hook/${rec.webhook!.hookId}`).send({ messages: [] }).expect(200);
      assert.equal(lists, 1, 'rebuilt from the records');
      await request(app).post('/cmc/hook/' + 'a'.repeat(32)).send({}).expect(404);
      await request(app).post('/cmc/hook/' + 'a'.repeat(32)).send({}).expect(404);
      await request(app).post('/cmc/hook/' + 'b'.repeat(32)).send({}).expect(404);
      assert.equal(lists, 1, 'no rebuild within the minute');
    });

    it('[CMWC] reconciliation reactivates an inactive webhook and recreates a missing one, then polls', async () => {
      const a = await connect('alice');
      await t.inboxTick();
      const first = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      a.grant.webhooks.get(first.id)!.state = 'inactive';
      telemetry.errors.length = 0;
      await t.reconcileOne(KEY('alice'));
      assert.equal(a.grant.webhooks.get(first.id)!.state, 'active');
      assert.deepEqual(telemetry.errors, ['cmc_webhook_reactivated']);
      a.grant.webhooks.clear();
      await t.reconcileOne(KEY('alice'));
      const second = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      assert.notEqual(second.hookId, first.hookId);
      assert.ok(a.grant.webhooks.has(second.id));
      assert.ok(telemetry.errors.includes('cmc_webhook_recreated'));
      assert.deepEqual(calls.change.map(c => [c.reason, c.modifiedSince]), [['poll', null], ['poll', 10000 - 60]]);
      assert.equal((await cmcRel.get(KEY('alice')))!.record.lastDispatchAt, 10000, 'kept on the relationship record');
      assert.equal(bridge.ofType('sync-status/bridge').filter(e => !e.streamIds.includes('main-cmc')).length, 0,
        'the plugin\'s state event is never written by the module');
    });

    it('[CMWD] dispatch coalesces on a busy lease; the holder runs once more', async () => {
      await connect('alice');
      await t.inboxTick();
      const ctx = await t.ctx();
      const { dispatch } = await import('../src/cmc/webhook.ts');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let n = 0;
      hooks.onChange = async (rel, c) => {
        calls.change.push({ userKey: rel.userKey, ...c });
        if (n++ === 0) await gate;
      };
      const first = dispatch(ctx, KEY('alice'), 'webhook', ['inbox']);
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(await dispatch(ctx, KEY('alice'), 'webhook', ['inbox']), 'coalesced');
      release();
      assert.equal(await first, 'done');
      assert.deepEqual(calls.change.map(c => c.reason), ['webhook', 'again']);
      hooks.onChange = async () => { throw new Error('queue down'); };
      const before = (await cmcRel.get(KEY('alice')))!.record.lastDispatchAt;
      clock += 5000;
      await dispatch(ctx, KEY('alice'), 'poll');
      assert.equal((await cmcRel.get(KEY('alice')))!.record.lastDispatchAt, before, 'written only after a successful dispatch');
      assert.ok(telemetry.errors.includes('cmc_dispatch_coalesced'));
    });

    it('[CMWF] lastDispatchAt is saved at most every DISPATCH_SAVE_EVERY_S; modifiedSince follows the saved value', async () => {
      await connect('alice');
      await t.inboxTick();
      const ctx = await t.ctx();
      const { dispatch, DISPATCH_SAVE_EVERY_S } = await import('../src/cmc/webhook.ts');
      await dispatch(ctx, KEY('alice'), 'poll');
      assert.equal((await cmcRel.get(KEY('alice')))!.record.lastDispatchAt, 10000, 'the first dispatch saves');
      clock += 300_000;
      await dispatch(ctx, KEY('alice'), 'poll');
      assert.equal((await cmcRel.get(KEY('alice')))!.record.lastDispatchAt, 10000, 'not rewritten 300 s later');
      clock += DISPATCH_SAVE_EVERY_S * 1000;
      await dispatch(ctx, KEY('alice'), 'poll');
      assert.equal((await cmcRel.get(KEY('alice')))!.record.lastDispatchAt, 10000 + 300 + DISPATCH_SAVE_EVERY_S, 'saved again after the interval');
      assert.deepEqual(calls.change.map(c => c.modifiedSince), [null, 10000 - 60, 10000 - 60]);
    });

    it('[CMWE] onAccepted failure is retried by reconciliation, not by re-processing the accept', async () => {
      let fail = true;
      hooks.onAccepted = async (rel, c) => {
        if (fail) throw new Error('later');
        calls.accepted.push({ userKey: rel.userKey, ...c });
      };
      await connect('alice');
      await t.inboxTick();
      assert.equal((await cmcRel.get(KEY('alice')))!.record.acceptHookDone, false);
      fail = false;
      await t.reconcileOne(KEY('alice'));
      assert.deepEqual(calls.accepted.map(c => c.replaced), [false]);
      assert.equal((await cmcRel.get(KEY('alice')))!.record.acceptHookDone, true);
    });

    it('[CMWG] B-2026-12-09-5: a changed publicBaseUrl moves the webhook: a new one at the new URL, the old one deleted after the save', async () => {
      const a = await connect('alice');
      await t.inboxTick();
      const first = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      await cmcRel.stop();
      make({ webhooks: { enabled: true, publicBaseUrl: 'https://moved.datasafe.test' }, isScheduler: () => false });
      telemetry.errors.length = 0;
      let failCreate = true;
      const realApi = a.grant.api.bind(a.grant);
      a.grant.api = async (cs: any[]) => failCreate && cs[0].method === 'webhooks.create' ? [{ error: { id: 'unexpected-error' } }] : realApi(cs);
      await t.reconcileOne(KEY('alice'));
      assert.deepEqual((await cmcRel.get(KEY('alice')))!.record.webhook, first, 'creation failed: the old webhook stays');
      assert.ok(a.grant.webhooks.has(first.id));
      failCreate = false;
      await t.reconcileOne(KEY('alice'));
      const second = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      assert.notEqual(second.id, first.id);
      assert.equal(a.grant.webhooks.get(second.id)!.url, `https://moved.datasafe.test/cmc/hook/${second.hookId}`);
      assert.equal(a.grant.webhooks.has(first.id), false, 'the old webhook is deleted');
      assert.deepEqual([...a.grant.webhooks.keys()], [second.id]);
      assert.deepEqual(telemetry.errors, ['cmc_webhook_moved']);
      await t.reconcileOne(KEY('alice'));
      assert.equal((await cmcRel.get(KEY('alice')))!.record.webhook!.id, second.id, 'at the right URL: left alone');
    });

    it('[CMWH] B-2026-12-09-6: a record save that fails after webhooks.create deletes the new webhook, at accept and at reconciliation', async () => {
      const a = await connect('alice');
      let failSave = true;
      const realApi = bridge.api.bind(bridge);
      bridge.api = async (cs: any[]) => failSave && cs[0].method === 'events.update' && cs[0].params.update?.clientData?.hdsCmc?.webhook != null
        ? [{ error: { id: 'unexpected-error' } }]
        : realApi(cs);
      await t.inboxTick();
      assert.equal(a.grant.webhooks.size, 0, 'no webhook left that no record holds');
      assert.equal((await cmcRel.get(KEY('alice')))!.record.webhook, null);
      assert.equal(calls.accepted.length, 1, 'onAccepted still runs at accept');
      await assert.rejects(() => t.reconcileOne(KEY('alice')));
      assert.equal(a.grant.webhooks.size, 0, 'reconciliation: the same');
      assert.equal((await cmcRel.get(KEY('alice')))!.record.webhook, null);
      failSave = false;
      await t.reconcileOne(KEY('alice'));
      const rec = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      assert.deepEqual([...a.grant.webhooks.keys()], [rec.id], 'created once the save works, one webhook only');
    });

    it('[CMWI] B-2026-12-09-4: on the scheduler, a reconciliation runs reconcile.startS after start (webhook made, first poll); negative: none', async () => {
      const a = await connect('alice');
      await t.inboxTick();
      a.grant.webhooks.clear();
      await cmcRel.stop();
      calls.change.length = 0;
      assert.equal((await t.ctx()).o.reconcileStartMs, 10_000, 'default 10 s');
      make({ webhooks: { enabled: true, publicBaseUrl: 'https://bridge.datasafe.test' }, isScheduler: () => true, reconcile: { startS: -1 } });
      assert.equal((await t.ctx()).o.reconcileStartMs, null);
      await cmcRel.start(express());
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(a.grant.webhooks.size, 0, 'startS < 0: nothing before intervalS');
      assert.equal(calls.change.length, 0);
      await cmcRel.stop();
      make({ webhooks: { enabled: true, publicBaseUrl: 'https://bridge.datasafe.test' }, isScheduler: () => true, reconcile: { startS: 0 } });
      await cmcRel.start(express());
      for (let i = 0; i < 100 && calls.change.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(a.grant.webhooks.size, 1, 'the missing webhook is made at start');
      assert.deepEqual(calls.change.map(c => [c.userKey, c.reason]), [[KEY('alice'), 'poll']]);
    });

    it('[CMWJ] before a creation, the grant\'s webhooks no record holds are deleted (lost reply, failed delete; the core caps them at 10)', async () => {
      const a = await connect('alice');
      await t.inboxTick();
      const first = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      a.grant.webhooks.set('stray', { id: 'stray', url: `https://bridge.datasafe.test/cmc/hook/${'c'.repeat(32)}`, scopes: {}, state: 'active' });
      await t.reconcileOne(KEY('alice'));
      assert.ok(a.grant.webhooks.has('stray'), 'no creation, no sweep: a poll costs no list');
      a.grant.webhooks.delete(first.id);
      await t.reconcileOne(KEY('alice'));
      const second = (await cmcRel.get(KEY('alice')))!.record.webhook!;
      assert.deepEqual([...a.grant.webhooks.keys()], [second.id], 'the stray is gone, the new one only');
    });

    describe('[CMWK] B-2026-12-10-1: stop and start on the webhook route', function () {
      const hookRoutes = (on: express.Application): number =>
        ((on as any)._router.stack as any[]).filter(l => l.route?.path === '/cmc/hook/:hookId').length;
      const settle = async (): Promise<void> => {
        for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 2));
      };

      it('[CMWK1] a stopped module answers 503 and dispatches nothing; a start on the same app mounts no second route; one dispatch per delivery', async () => {
        await connect('alice');
        await t.inboxTick();
        const { hookId } = (await cmcRel.get(KEY('alice')))!.record.webhook!;
        const deliver = (on: express.Application, status: number) => request(on).post(`/cmc/hook/${hookId}`).send({ messages: ['inbox'] }).expect(status);
        await cmcRel.stop();
        await deliver(app, 503);
        await settle();
        assert.equal(calls.change.length, 0, 'stopped: no dispatch');
        for (let round = 1; round <= 2; round++) {
          await cmcRel.start(app);
          assert.equal(hookRoutes(app), 1, `start ${round + 1}: still one route`);
          await deliver(app, 200);
          await settle();
          assert.deepEqual(calls.change.map(c => c.reason), Array(round).fill('webhook'), `restart ${round}: dispatched once`);
          await cmcRel.stop();
          await deliver(app, 503);
          await settle();
          assert.equal(calls.change.length, round, `stopped again ${round}: no dispatch`);
        }
        const other = express();
        await cmcRel.start(other);
        await deliver(app, 503); // started on another app: the first one's route stays shut
        await deliver(other, 200);
        await settle();
        assert.equal(calls.change.length, 3);
      });

      it('[CMWK3] a start without the app refuses and leaves the module stopped, a start with it then runs', async () => {
        await connect('alice');
        await t.inboxTick();
        const { hookId } = (await cmcRel.get(KEY('alice')))!.record.webhook!;
        await cmcRel.stop();
        await assert.rejects(cmcRel.start(), /start\(app\) needs the express app/);
        await cmcRel.start(app);
        await request(app).post(`/cmc/hook/${hookId}`).send({ messages: ['inbox'] }).expect(200);
        await settle();
        assert.deepEqual(calls.change.map(c => c.reason), ['webhook']);
      });

      it('[CMWK2] stop waits for a webhook dispatch running', async () => {
        await connect('alice');
        await t.inboxTick();
        const { hookId } = (await cmcRel.get(KEY('alice')))!.record.webhook!;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        hooks.onChange = async (rel, c) => { calls.change.push({ userKey: rel.userKey, ...c }); await gate; };
        await request(app).post(`/cmc/hook/${hookId}`).send({ messages: ['inbox'] }).expect(200);
        for (let i = 0; i < 50 && calls.change.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 2));
        assert.equal(calls.change.length, 1, 'the dispatch runs');
        let stopped = false;
        const stopping = cmcRel.stop().then(() => { stopped = true; });
        await settle();
        assert.equal(stopped, false, 'the dispatch still runs');
        release();
        await stopping;
        assert.equal(stopped, true);
      });
    });
  });
});
