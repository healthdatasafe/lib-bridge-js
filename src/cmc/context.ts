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
import type { CmcConnection, CmcHooks, CmcRelationship, CmcRelationshipRecord, CmcRelationshipsOptions, InboxMonitorOptions } from './types.ts';
import { logKey } from './logKey.ts';
import { errorDetail, safeMessage } from '../lib/errorDetail.ts';
import { refusalId } from '../lib/grantState.ts';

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
  inbox: {
    intervalMs: number;
    lagS: number;
    initialCursor: number | null;
    monitor: { enabled: boolean; fallbackMs: number; debounceMs: number; retryMs: number };
  };
  scopePollMs: number;
  reconcileMs: number;
  /** The first reconciliation, this long after `start()` (ms); null: none before `reconcileMs` (B-2026-12-09-4). */
  reconcileStartMs: number | null;
  /** A reconciliation poll checks the grant at most this often (ms), unless its record or access changed. */
  grantCheckMs: number;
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
  /** Per relationship, when its grant was last confirmed live and for which record (`grantKey`). Never logged. */
  grants: Map<string, { key: string; at: number }>;
  /** The "core unavailable" log line, said once per `CORE_DOWN_LOG_MS` (`noteCoreDown`). */
  coreDown: { loggedAt: number; more: number };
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
  inbox: { intervalS: 30, lagS: 120, initialCursor: null, monitor: { enabled: false, fallbackS: 600, debounceMs: 2000, retryS: 30 } },
  scope: { pollIntervalS: 60 },
  reconcile: { intervalS: 900, grantCheckS: 300, startS: 10 },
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
      initialCursor: pick<number | null>(options.inbox?.initialCursor, 'cmc:inbox:initialCursor', DEFAULTS.inbox.initialCursor),
      monitor: resolveInboxMonitor(options.inbox?.monitor, c('cmc:inbox:monitor'))
    },
    scopePollMs: 1000 * pick(options.scope?.pollIntervalS, 'cmc:scope:pollIntervalS', DEFAULTS.scope.pollIntervalS),
    reconcileMs: 1000 * pick(options.reconcile?.intervalS, 'cmc:reconcile:intervalS', DEFAULTS.reconcile.intervalS),
    grantCheckMs: 1000 * pick(options.reconcile?.grantCheckS, 'cmc:reconcile:grantCheckS', DEFAULTS.reconcile.grantCheckS),
    reconcileStartMs: startDelayMs(pick<unknown>(options.reconcile?.startS, 'cmc:reconcile:startS', DEFAULTS.reconcile.startS)),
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
    grants: new Map(),
    coreDown: { loggedAt: -Infinity, more: 0 },
    rel: () => { throw new Error('cmc: context not wired'); }
  };
}

/** `reconcile.startS` / `cmc:reconcile:startS` in ms: a number ≥ 0 (a numeric string too); negative or anything else: none. */
function startDelayMs (v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? 1000 * n : null;
}

/**
 * `inbox.monitor` / `cmc:inbox:monitor`: `true`, or an object (`enabled`, `fallbackS`, `debounceMs`, `retryS`). Each
 * field comes from the option, else the config, else the default; on only when `enabled` is `true`. A value that is not a
 * positive number takes the default.
 */
export function resolveInboxMonitor (option: unknown, config: unknown): Resolved['inbox']['monitor'] {
  const asObject = (v: unknown): InboxMonitorOptions =>
    typeof v === 'boolean' ? { enabled: v } : v != null && typeof v === 'object' ? v as InboxMonitorOptions : {};
  const o = asObject(option);
  const c = asObject(config);
  const field = <K extends keyof InboxMonitorOptions>(k: K): unknown => o[k] !== undefined ? o[k] : c[k];
  const D = DEFAULTS.inbox.monitor;
  const positive = (v: unknown, def: number): number => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : def;
  };
  return {
    enabled: field('enabled') === true,
    fallbackMs: 1000 * positive(field('fallbackS'), D.fallbackS),
    debounceMs: positive(field('debounceMs'), D.debounceMs),
    retryMs: 1000 * positive(field('retryS'), D.retryS)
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
  const cause = e instanceof Error ? e.cause as { code?: unknown, errors?: unknown } | null | undefined : undefined;
  // an AggregateError cause (undici, one error per address tried) carries the code on its first error
  const code = cause?.code ?? (Array.isArray(cause?.errors) ? (cause.errors[0] as { code?: unknown } | undefined)?.code : undefined);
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

/** A connection-level failure's code (Node's socket and DNS errors, undici's), with what it is said as. */
const CONNECTION_FAILURES = new Map<unknown, string>([
  ['ECONNREFUSED', 'connection refused'],
  ['ECONNRESET', 'connection reset'],
  ['ETIMEDOUT', 'connection timed out'],
  ['UND_ERR_CONNECT_TIMEOUT', 'connection timed out'],
  ['UND_ERR_SOCKET', 'connection broken'],
  ['EAI_AGAIN', 'DNS lookup failed'],
  ['ENOTFOUND', 'host not found'],
  ['EHOSTUNREACH', 'host unreachable'],
  ['ENETUNREACH', 'network unreachable']
]);

/**
 * Why an error is no API answer, when it is none (B-2026-12-07-3): the core restarting, its proxy answering an HTML error
 * page (lib-js parses every reply as JSON: a `SyntaxError`, its status lost), a 502, 503 or 504, the core's own
 * `api-unavailable`, or no connection at all: a refused, reset, timed-out or unresolved one (`CONNECTION_FAILURES`), as
 * undici's `TypeError: fetch failed` carries it in its `cause` (or an `AggregateError`'s `errors`) and superagent on the
 * error itself. Null: any other error. Never the body. Same rule as hds-reader-engine's `coreUnavailable`.
 */
export function coreUnavailable (err: unknown): string | null {
  const queue: Array<{ e: any, depth: number }> = [{ e: err, depth: 0 }];
  for (let seen = 0; queue.length > 0 && seen < 16; seen++) {
    const { e, depth } = queue.shift()!;
    if (e == null || typeof e !== 'object') continue;
    const status = [e.status, e.statusCode, e.response?.status].find((v) => typeof v === 'number');
    if (status === 502 || status === 503 || status === 504) return `HTTP ${status}`;
    if ((refusalId(e) ?? e.errorObject?.id) === 'api-unavailable') return 'api-unavailable';
    if (e.name === 'SyntaxError' && typeof e.message === 'string' && e.message.includes('JSON')) return 'not JSON';
    const failure = CONNECTION_FAILURES.get(e.code);
    if (failure != null) return failure;
    if (depth >= 3) continue;
    queue.push({ e: e.cause, depth: depth + 1 });
    if (Array.isArray(e.errors)) for (const sub of e.errors.slice(0, 4)) queue.push({ e: sub, depth: depth + 1 });
  }
  return null;
}

/** One "core unavailable" line at most this often, with the count of the ones it stands for. */
export const CORE_DOWN_LOG_MS = 60_000;

/**
 * True when `err` says the core is unavailable (`coreUnavailable`): then one short warning, without the body, at most
 * once per `CORE_DOWN_LOG_MS` for the whole module, and the caller logs nothing else. The work is retried by its loop's
 * next run (its usual interval, or the inbox retry list), as before. False: any other error, the caller logs it.
 */
export function noteCoreDown (ctx: Ctx, err: unknown, what: string): boolean {
  const why = coreUnavailable(err);
  if (why == null) return false;
  const d = ctx.coreDown;
  const now = ctx.now();
  if (now - d.loggedAt >= CORE_DOWN_LOG_MS) {
    const more = d.more > 0 ? `; ${d.more} more put off since the last line` : '';
    ctx.logger.warn(`cmc: the core is unavailable (${why}), ${what} put off to its next run${more}`);
    d.loggedAt = now;
    d.more = 0;
  } else {
    d.more++;
  }
  return true;
}

/** What a grant confirmation holds for: the record's generation and access, and the stored endpoint. */
function grantKey (entry: Entry): string {
  return `${entry.record.generation}|${entry.record.relationshipId}|${entry.record.dataGrantAccessId}|${entry.apiEndpoint}`;
}

/** Remember the grant state `confirm` just read: live (with when), else forgotten (the next poll checks again). */
export function noteGrant (ctx: Ctx, entry: Entry, state: 'live' | 'gone' | 'unknown'): void {
  if (state === 'live') ctx.grants.set(entry.userKey, { key: grantKey(entry), at: ctx.now() });
  else ctx.grants.delete(entry.userKey);
}

/**
 * Does a reconciliation poll check this grant (B-2026-12-07-4)? Yes when it was never confirmed live by this worker, when
 * the record or access changed since (another generation, access id or endpoint), or when the last confirmation is
 * `grantCheckMs` old. A revoke notice, `ensureLive`, `reportAccessError` and `firstConnectAllowed` always check.
 */
export function grantCheckDue (ctx: Ctx, entry: Entry): boolean {
  const g = ctx.grants.get(entry.userKey);
  return g == null || g.key !== grantKey(entry) || ctx.now() - g.at >= ctx.o.grantCheckMs;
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
  if (res?.[0]?.error != null) throw Object.assign(new Error(`cmc: listing relationships failed: ${res[0].error.id}`), { id: res[0].error.id });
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
