/**
 * Shared state of one CMC module instance: resolved options, the bridge connection, record
 * storage on the credential event, relationship leases and telemetry.
 */
import boiler from 'dev-boiler';
import { appDescription, cmc, cmcDocuments, pryv } from 'hds-lib';
import type { StatusClass } from 'hds-observability-js';
import {
  bridgeConnection as libBridgeConnection, getUserParentStreamId, getActiveUserStreamId, isValidCmcUserKey
} from '../lib/bridgeAccount.ts';
import { getCredentialEvent, addCredentialToBridgeAccount } from '../methods/user.ts';
import { cacheLock, cacheRenew, cacheUnlock, cacheDel } from '../lib/cache.ts';
import { bridgeTelemetry, type CmcMethodId, type CmcErrorCode } from '../lib/observability.ts';
import { isSchedulerWorker } from '../lib/schedulerRole.ts';
import type { CmcConnection, CmcHooks, CmcRelationship, CmcRelationshipRecord, CmcRelationshipsOptions } from './types.ts';
import { logKey } from './logKey.ts';
import { errorDetail, safeMessage } from '../lib/errorDetail.ts';

const { getConfig, getLogger } = boiler;

export const CREDENTIAL_TYPE = 'credentials/pryv-api-endpoint';

export interface Resolved {
  appCode: string;
  scopeStreamId: string;
  invite: {
    expiresInSeconds: number;
    features: { chat?: boolean; systemMessaging?: boolean };
    displayName: string;
    /** The bridge account's profile share, sent as `requesterMeta.hdsProfile`; null when unset or malformed */
    profileEndpoint: string | null;
  };
  inbox: { intervalMs: number; lagS: number; initialCursor: number | null };
  scopePollMs: number;
  reconcileMs: number;
  leaseTtlMs: number;
  webhooks: { enabled: boolean; publicBaseUrl: string | null };
  hostPattern: RegExp | null;
  patientAppBaseUrl: string | null;
  serviceInfoURL: string;
}

export interface Ctx {
  o: Resolved;
  hooks: CmcHooks;
  bridge: () => CmcConnection;
  connectionFor: (apiEndpoint: string) => CmcConnection;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  isScheduler: () => boolean;
  logger: ReturnType<typeof getLogger>;
  /** Last values seen by this worker, for `health()`. */
  seen: { activeRelationships: number | null; cursor: number | null };
  /** The plugin-facing view of a stored relationship (set by `createCmcRelationships`). */
  rel: (entry: Entry) => CmcRelationship;
}

/** A refusal of the module, branchable on `id` (e.g. `scope-request-open`). */
export class CmcRelationshipError extends Error {
  id: string;
  constructor (id: string, message: string) {
    super(`${message} (${id})`);
    this.name = 'CmcRelationshipError';
    this.id = id;
  }
}

/** A stored relationship: the credential's endpoint (never logged) and its record. */
export interface Entry {
  userKey: string;
  apiEndpoint: string;
  record: CmcRelationshipRecord;
}

const DEFAULTS = {
  appCode: 'hds-bridge-reader',
  invite: { expiresInSeconds: 604800, features: { chat: false, systemMessaging: true } },
  inbox: { intervalS: 30, lagS: 120, initialCursor: null },
  scope: { pollIntervalS: 60 },
  reconcile: { intervalS: 900 },
  leaseTtlMs: 60000,
  webhooks: { enabled: false, publicBaseUrl: null }
};

/** Options override config `cmc:`, which overrides the defaults of DESIGN.md §7. */
export async function createContext (options: CmcRelationshipsOptions): Promise<Ctx> {
  if (typeof options?.hooks?.onRevoked !== 'function') throw new Error('createCmcRelationships: hooks.onRevoked is required');
  const config = await getConfig();
  const c = (key: string): any => config.get(key);
  const pick = <T>(opt: T | undefined, key: string, def: T): T => opt !== undefined ? opt : (c(key) ?? def);
  const appCode = pick(options.appCode, 'cmc:appCode', DEFAULTS.appCode);
  const pattern = pick<string | null>(options.apiEndpointHostPattern, 'service:apiEndpointHostPattern', null);
  const logger = getLogger('cmc');
  const o: Resolved = {
    appCode,
    scopeStreamId: cmc.appScope(appCode),
    invite: {
      expiresInSeconds: pick(options.invite?.expiresInSeconds, 'cmc:invite:expiresInSeconds', DEFAULTS.invite.expiresInSeconds),
      features: pick(options.invite?.features, 'cmc:invite:features', DEFAULTS.invite.features),
      // how the bridge is named to the person on its invite; never the person's own username
      displayName: pick<string | null>(options.invite?.displayName, 'cmc:invite:displayName', null) || appCode,
      profileEndpoint: resolveProfileEndpoint(pick<string | null>(options.invite?.profileEndpoint, 'cmc:invite:profileEndpoint', null), logger)
    },
    inbox: {
      intervalMs: 1000 * pick(options.inbox?.intervalS, 'cmc:inbox:intervalS', DEFAULTS.inbox.intervalS),
      lagS: pick(options.inbox?.lagS, 'cmc:inbox:lagS', DEFAULTS.inbox.lagS),
      initialCursor: pick<number | null>(options.inbox?.initialCursor, 'cmc:inbox:initialCursor', DEFAULTS.inbox.initialCursor)
    },
    scopePollMs: 1000 * pick(options.scope?.pollIntervalS, 'cmc:scope:pollIntervalS', DEFAULTS.scope.pollIntervalS),
    reconcileMs: 1000 * pick(options.reconcile?.intervalS, 'cmc:reconcile:intervalS', DEFAULTS.reconcile.intervalS),
    leaseTtlMs: pick(options.leaseTtlMs, 'cmc:leaseTtlMs', DEFAULTS.leaseTtlMs),
    webhooks: {
      enabled: pick(options.webhooks?.enabled, 'cmc:webhooks:enabled', DEFAULTS.webhooks.enabled) === true,
      publicBaseUrl: pick<string | null>(options.webhooks?.publicBaseUrl, 'cmc:webhooks:publicBaseUrl', DEFAULTS.webhooks.publicBaseUrl)
    },
    // Anchored at the end, so `\.datasafe\.dev` cannot match `datasafe.dev.evil.com` (mira's rule).
    hostPattern: pattern == null || pattern === '' ? null : new RegExp(pattern.endsWith('$') ? pattern : `${pattern}$`),
    patientAppBaseUrl: pick<string | null>(options.patientAppBaseUrl, 'service:patientAppBaseUrl', null),
    serviceInfoURL: String(c('service:serviceInfoURL') ?? '')
  };
  if (o.webhooks.enabled && (o.webhooks.publicBaseUrl == null || o.webhooks.publicBaseUrl === '')) {
    throw new Error('cmc:webhooks:enabled needs cmc:webhooks:publicBaseUrl');
  }
  return {
    o,
    hooks: options.hooks,
    bridge: () => (options.bridgeConnection ?? libBridgeConnection)() as CmcConnection,
    connectionFor: options.connectionFor ?? ((apiEndpoint: string) => new pryv.Connection(apiEndpoint) as unknown as CmcConnection),
    now: options.now ?? (() => Date.now()),
    sleep: options.sleep ?? ((ms: number) => new Promise(resolve => { setTimeout(resolve, ms).unref(); })),
    isScheduler: options.isScheduler ?? (() => isSchedulerWorker()),
    logger,
    seen: { activeRelationships: null, cursor: null },
    rel: () => { throw new Error('cmc: context not wired'); }
  };
}

/**
 * `cmc:invite:profileEndpoint` (plan 147): the bridge account's profile share (hds-lib
 * `appDescription.ensureProfileShare`, minted by the operator: a bridge token cannot create an access). A malformed
 * value is ignored with one warning, never a crash: invites then go out without the requester profile. The value
 * embeds a token, so it is never logged.
 */
export function resolveProfileEndpoint (raw: unknown, logger: { warn: (msg: string) => void }): string | null {
  if (raw == null || raw === '') return null;
  const endpoint = appDescription.profileEndpointOf({ hdsProfile: { apiEndpoint: raw } });
  if (endpoint == null) {
    logger.warn('cmc: cmc:invite:profileEndpoint is not a valid profile-share endpoint (https, token, no query or fragment); ignored, invites go out without the requester profile');
  }
  return endpoint;
}

export function nowS (ctx: Ctx): number {
  return ctx.now() / 1000;
}

/**
 * An access id's base: open-pryv.io 2.0.0-rc.100 names an access updated by `accesses.update` or
 * `consent/scope-update-cmc` `<base>:<serial>`, so one access reaches us in several forms.
 */
export function accessBase (accessId: string): string {
  return cmcDocuments.relationshipIdOf(accessId);
}

/** Do two access ids name the same access (its base), whatever serial each carries? */
export function sameAccess (a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && a !== '' && b !== '' && accessBase(a) === accessBase(b);
}

/** Fail closed: no pattern, no accepted host. Canonical endpoints only. */
export function hostAllowed (ctx: Ctx, apiEndpoint: string): boolean {
  if (ctx.o.hostPattern == null) return false;
  try {
    if (apiEndpoint.length > 1024 || apiEndpoint.split('://').length !== 2) return false;
    // The host checked must be the host called: pryv.Connection splits the endpoint with its own
    // parser, so an endpoint the two parsers read differently is refused.
    const { endpoint } = pryv.utils.extractTokenAndAPIEndpoint(apiEndpoint);
    const given = new URL(apiEndpoint);
    const used = new URL(endpoint);
    if (used.href !== endpoint || used.search !== '' || used.hash !== '') return false;
    if (given.protocol !== used.protocol || given.host !== used.host || given.password !== '') return false;
    // http only on the local machine (tests); a deployed pattern never matches it.
    if (used.protocol !== 'https:' && !(used.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(used.hostname))) return false;
    // An account root only (`/` or `/<username>/`): below it an account serves content of its own.
    if (!/^\/([a-z0-9-]+\/)?$/i.test(used.pathname)) return false;
    return ctx.o.hostPattern.test(used.hostname);
  } catch {
    return false;
  }
}

export function record (method: CmcMethodId, statusClass: StatusClass, startedAt: number, ctx: Ctx): void {
  bridgeTelemetry.recordCall(method, statusClass, ctx.now() - startedAt);
}

export function recordError (code: CmcErrorCode): void {
  bridgeTelemetry.recordError(code);
}

/**
 * An error's message made safe (no URL, token, quoted value; `safeMessage`), with its cause's code when it has one:
 * "fetch failed (EAI_AGAIN)". For a health field; a log line takes `logDetail` (class, code, frames).
 */
export function errorMessage (e: unknown): string {
  const message = safeMessage(e);
  const code = e instanceof Error ? (e.cause as { code?: unknown } | null | undefined)?.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(code) ? `${message} (${code})` : message;
}

/**
 * An error for a CMC log line (`errorDetail`): class, code, message made safe, first frames. Any error's message is
 * kept (its values removed): the module's errors are its own checks. A hook's error is the bridge's (a partner API's
 * answer, a document): its line takes `errorDetail` itself, whose message is the runtime's or the platform's only.
 */
export { errorDetail };

export function logDetail (e: unknown): string {
  return errorDetail(e, { anyMessage: true });
}

function asRecord (clientData: Record<string, unknown> | undefined): CmcRelationshipRecord | null {
  const r = clientData?.hdsCmc as CmcRelationshipRecord | undefined;
  return r != null && r.v === 1 && typeof r.generation === 'string' ? r : null;
}

/** The stored relationship of `userKey`, or null (none, or a credential without a CMC record). */
export async function getEntry (userKey: string): Promise<Entry | null> {
  if (!isValidCmcUserKey(userKey)) return null;
  const cred = await getCredentialEvent(userKey);
  const rec = asRecord(cred?.clientData);
  if (cred == null || rec == null) return null;
  return { userKey, apiEndpoint: cred.apiEndpoint, record: rec };
}

/** Store the credential (re-tagged active) with its record. */
export async function saveEntry (entry: Entry): Promise<void> {
  await addCredentialToBridgeAccount(entry.userKey, entry.apiEndpoint, { clientData: { hdsCmc: entry.record } });
}

/** Every stored relationship, from the credential events under `{main}-users`. */
export async function listEntries (ctx: Ctx): Promise<Entry[]> {
  const parent = getUserParentStreamId();
  const active = getActiveUserStreamId();
  const res = await ctx.bridge().api([{
    method: 'events.get', params: { streams: [parent], types: [CREDENTIAL_TYPE], limit: 10000 }
  }]);
  if (res?.[0]?.error != null) throw new Error(`cmc: listing relationships failed: ${res[0].error.id}`);
  const out = new Map<string, Entry>();
  for (const e of res?.[0]?.events ?? []) {
    const rec = asRecord(e.clientData);
    const stream = (e.streamIds as string[] ?? []).find(s => s.startsWith(parent + '-') && s !== active);
    if (rec == null || stream == null) continue;
    const userKey = stream.slice(parent.length + 1);
    // newest first: keep the first one per user, as `getCredentialEvent` does
    if (!out.has(userKey)) out.set(userKey, { userKey, apiEndpoint: e.content, record: rec });
  }
  ctx.seen.activeRelationships = out.size;
  return [...out.values()];
}

export const leaseKey = (userKey: string): string => `cmc:rel:${userKey}`;
export const againKey = (userKey: string): string => `cmc:again:${userKey}`;
export const hookKey = (hookId: string): string => `cmc:hook:${hookId}`;

export async function forgetHook (hookId: string): Promise<void> {
  await cacheDel(hookKey(hookId));
}

/**
 * Run `fn` holding the relationship lease, renewed while it runs. Waits up to `waitMs` for a busy
 * lease; returns `{ busy: true }` when it could not be taken. An expired holder can never release
 * its successor's lease (owner token).
 */
export async function withLease<T> (
  ctx: Ctx, userKey: string, fn: () => Promise<T>, waitMs = 0
): Promise<{ busy: true } | { busy: false, value: T }> {
  const key = leaseKey(userKey);
  const ttl = ctx.o.leaseTtlMs;
  const until = ctx.now() + waitMs;
  let token = await cacheLock(key, ttl);
  while (token == null && ctx.now() < until) {
    await ctx.sleep(100);
    token = await cacheLock(key, ttl);
  }
  if (token == null) return { busy: true };
  const held = token;
  const renew = setInterval(() => {
    cacheRenew(key, held, ttl).then(ok => {
      if (!ok) ctx.logger.warn(`cmc: lease of ${logKey(userKey)} lost while held`);
    }).catch(() => {});
  }, Math.max(1000, Math.floor(ttl / 3)));
  renew.unref();
  try {
    return { busy: false, value: await fn() };
  } finally {
    clearInterval(renew);
    await cacheUnlock(key, held).catch(() => false);
  }
}
