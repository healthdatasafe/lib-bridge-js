/**
 * Manage the bridge connection and interaction
 */
import boiler from 'dev-boiler';
import { pryv } from 'hds-lib';
import { internalError, serviceError } from '../errors/index.ts';
import { SyncStateStore, SYNC_STATUS_TYPE } from './syncState.ts';
import { logKey } from '../cmc/logKey.ts';

const { getConfig, getLogger } = boiler;
let _logger: ReturnType<typeof getLogger> | null = null;
function logger () { return _logger || (_logger = getLogger('bridgeAccount')); }

const { Connection } = pryv;

/** the connection to pryv bridge account */
let _bridgeConnection: InstanceType<typeof Connection> | null = null;

/** Will prefix all users' streamsId  */
const PARENT_USER_STREAM_SUFFIX = '-users';

const settings: {
  mainStreamId: string | null;
  userParentStreamId: string | null;
  activeUsersStreamId: string | null;
  errorStreamId: string | null;
} = {
  mainStreamId: null,
  userParentStreamId: null,
  activeUsersStreamId: null,
  errorStreamId: null
};

/**
 * get the active bridge connection
 */
function bridgeConnection (): InstanceType<typeof Connection> {
  if (!_bridgeConnection) throw new Error('Init bridgeAccount first');
  return _bridgeConnection;
}

/**
 * Init the bridgeAccount
 */
async function init (): Promise<void> {
  if (_bridgeConnection) return;
  const config = await getConfig();
  const bridgeApiEndPoint = config.get<string>('bridgeApiEndPoint');
  _bridgeConnection = new Connection(bridgeApiEndPoint);
  applyMainStreamId(config.get<string>('service:bridgeAccountMainStreamId'));
  // check that access has "manage" on the bridge's main stream — Pryv may
  // inject other permissions (e.g. ":_system:account") at arbitrary indices,
  // so search the list rather than relying on permissions[0].
  // Since pryv 3.18.0 accessInfo() rejects a refused token (pryv/lib-js#80).
  let info: Awaited<ReturnType<typeof _bridgeConnection.accessInfo>>;
  try {
    info = await _bridgeConnection.accessInfo();
  } catch (e) {
    // Host only: the apiEndpoint embeds the bridge's token.
    internalError('Bridge connection failed — invalid apiEndpoint', {
      host: new URL(bridgeApiEndPoint).host,
      id: (e as { innerObject?: { id?: string } }).innerObject?.id
    });
  }
  const hasManage = info?.permissions?.some(
    (p: { streamId?: string, level?: string }) =>
      p.streamId === settings.mainStreamId && p.level === 'manage'
  );
  if (!hasManage) {
    internalError(`Bridge does not have "manage" permissions on stream ${settings.mainStreamId}`, info);
  }
  await ensureBaseStreams();
}

function applyMainStreamId (mainStreamId: string): void {
  settings.mainStreamId = mainStreamId;
  settings.userParentStreamId = mainStreamId + PARENT_USER_STREAM_SUFFIX;
  settings.activeUsersStreamId = settings.userParentStreamId + '-active';
  settings.errorStreamId = mainStreamId + '-errors';
}

/**
 * Tests only: use `connection` as the bridge account (no access check, no base streams).
 * Returns a function restoring the previous state, so live suites in the same run still init.
 */
function _initForTests (connection: unknown, mainStreamId: string): () => void {
  const prevConnection = _bridgeConnection;
  const prevSettings = { ...settings };
  _bridgeConnection = connection as InstanceType<typeof Connection>;
  applyMainStreamId(mainStreamId);
  return () => {
    _bridgeConnection = prevConnection;
    Object.assign(settings, prevSettings);
  };
}

/**
 * Util to get the streamId of active users
 */
function getActiveUserStreamId (): string {
  return settings.activeUsersStreamId!;
}

/**
 * Util to get the user parent streamId
 */
function getUserParentStreamId (): string {
  return settings.userParentStreamId!;
}

/**
 * Util to get the streamId of a partnerUserId
 */
function streamIdForUserId (partnerUserId: string): string {
  // if partnerUserId is not streamId compliant .. make it lowercase and alpha only.
  return settings.userParentStreamId + '-' + partnerUserId;
}

/** `{main}-cmc`: the CMC module's own stream (inbox cursor), created when `cmc:enabled`. */
function getCmcStreamId (): string {
  if (settings.mainStreamId == null) throw new Error('Init bridgeAccount first');
  return settings.mainStreamId + '-cmc';
}

/** Pryv's stream-id rule at creation (open-pryv.io `schema/streamId.ts`: `^[a-z0-9-]{1,100}$`). */
const PRYV_STREAM_ID_MAX_LENGTH = 100;

/**
 * Is `key` usable as a CMC `userKey`, i.e. does `{main}-users-{key}` make a stream id the core
 * keeps as given? `[a-z0-9-]`, starting with a letter or digit, short enough for the prefix, and
 * not `active` (which would be the active-users stream). The CMC path only: partner bridges'
 * `partnerUserId`s are not checked. `mainStreamId` defaults to the configured one.
 */
function isValidCmcUserKey (key: unknown, mainStreamId: string | null = settings.mainStreamId): boolean {
  if (mainStreamId == null) throw new Error('isValidCmcUserKey: init bridgeAccount first or pass mainStreamId');
  if (typeof key !== 'string' || key === 'active') return false;
  const maxLength = PRYV_STREAM_ID_MAX_LENGTH - (mainStreamId + PARENT_USER_STREAM_SUFFIX + '-').length;
  return key.length <= maxLength && /^[a-z0-9][a-z0-9-]*$/.test(key);
}

/**
 * Ensure base structure is created
 *
 * Every cluster worker runs init() and therefore races to create the same three
 * streams. A loser of that race does not reliably get `item-already-exists`: on
 * a fresh account the server may surface the storage-level unique-constraint
 * violation as `unexpected-error` instead, which used to kill the worker with
 * "Failed creating base streams" (observed on prod 2026-08-28, bridgemiraprod2).
 *
 * So don't classify by error id — verify the end state. If every base stream
 * exists once the batch returns, the streams are there and how they got there
 * doesn't matter. Only a genuinely missing stream is an error.
 *
 * `{main}-cmc` is added when config `cmc:enabled` is true.
 */
async function ensureBaseStreams (): Promise<void> {
  const required = [
    { id: settings.userParentStreamId!, name: 'Bridge Users' },
    { id: settings.activeUsersStreamId!, name: 'Active Bridge Users' },
    { id: settings.errorStreamId!, name: 'Bridge Errors' }
  ];
  if ((await getConfig()).get<boolean>('cmc:enabled') === true) {
    required.push({ id: getCmcStreamId(), name: 'Bridge CMC' });
  }
  const apiCalls = required.map(s => ({
    method: 'streams.create',
    params: { parentId: settings.mainStreamId, id: s.id, name: s.name }
  }));
  const res: any = await _bridgeConnection!.api(apiCalls as any);
  const unexpectedErrors = res.filter((r: any) => r.error && r.error.id !== 'item-already-exists');
  if (unexpectedErrors.length === 0) return;

  const missing = await missingBaseStreams(required.map(s => s.id));
  if (missing.length > 0) {
    serviceError('Failed creating base streams', { missing, errors: unexpectedErrors });
  }
  logger().warn(
    'ensureBaseStreams: streams.create reported errors but all base streams exist ' +
    '(concurrent worker start-up); continuing.',
    unexpectedErrors
  );
}

/**
 * Of the given streamIds, return those that do not exist on the bridge account.
 */
async function missingBaseStreams (streamIds: string[]): Promise<string[]> {
  const res: any = await _bridgeConnection!.api([{ method: 'streams.get', params: {} }] as any);
  if (res[0]?.error) return streamIds;
  const found = new Set<string>();
  const walk = (streams: Array<{ id: string, children?: unknown[] }> = []): void => {
    for (const s of streams) {
      found.add(s.id);
      walk(s.children as Array<{ id: string, children?: unknown[] }>);
    }
  };
  walk(res[0]?.streams);
  return streamIds.filter(id => !found.has(id));
}

/**
 * Log error to the bridge account
 */
async function logErrorOnBridgeAccount (message: string, errorObject: unknown = {}): Promise<unknown> {
  const params = {
    type: 'error/message-object',
    streamIds: [settings.errorStreamId],
    content: {
      message,
      errorObject
    }
  };
  return await createSingleEvent(params, 'logging error');
}

const syncStore = new SyncStateStore({
  connection: () => bridgeConnection() as any,
  mainStreamId: () => settings.mainStreamId!
});

/**
 * Record a synchronization: merges `content` into the user's single `sync-status/bridge`
 * event, updated in place (it appended a new event per call until plan 101 T7).
 * Returns `{ type, content }` with the merged content, or an error object.
 */
async function logSyncStatus (partnerUserId: string, time: number | null = null, content: unknown = null): Promise<unknown> {
  const partial = (content != null && typeof content === 'object') ? content as Record<string, unknown> : { value: content };
  try {
    // Each call used to create an event stamped now; keep `status().lastSync` advancing.
    const merged = await syncStore.patch(partnerUserId, partial, {}, time ?? Date.now() / 1000);
    if (merged == null) {
      logger().error('Failed creating log status on bridge account for', logKey(partnerUserId));
      return { error: { id: 'sync-status-write-failed' } };
    }
    return { type: SYNC_STATUS_TYPE, content: merged };
  } catch (e) {
    logger().error('Failed creating log status on bridge account error:', e);
    return e;
  }
}

/** The user's sync-status event (content and time), or null. */
async function getSyncStatus (partnerUserId: string): Promise<{ content: Record<string, unknown>, time?: number } | null> {
  return await syncStore.getEvent(partnerUserId);
}

/**
 * Retreive errors on the bridge account
 */
async function getErrorsOnBridgeAccount (parameters: Record<string, unknown> = {}): Promise<unknown> {
  const params = Object.assign({
    streams: [settings.errorStreamId],
    types: ['error/message-object']
  }, parameters);
  const res: any = await _bridgeConnection!.api([{
    method: 'events.get',
    params
  }] as any);
  if (res.error || !res[0]?.events) {
    return res;
  }
  return res[0].events;
}

/**
 * Helper - create a single event, returns it's content of an error
 */
async function createSingleEvent (params: Record<string, unknown>, messageOnError = 'creating event'): Promise<unknown> {
  const apiCalls = [{
    method: 'events.create',
    params
  }];
  try {
    const res: any = await _bridgeConnection!.api(apiCalls as any);
    if (res[0].error || !res[0].event) {
      logger().error(`Failed ${messageOnError} on bridge account result:`, res);
      return res;
    }
    return res[0]?.event;
  } catch (e) {
    logger().error(`Failed  ${messageOnError} on bridge account error:`, e);
    return e;
  }
}

export {
  init,
  bridgeConnection,
  streamIdForUserId,
  getUserParentStreamId,
  getActiveUserStreamId,
  getCmcStreamId,
  isValidCmcUserKey,
  PRYV_STREAM_ID_MAX_LENGTH,
  ensureBaseStreams,
  _initForTests,
  logErrorOnBridgeAccount,
  getErrorsOnBridgeAccount,
  logSyncStatus,
  getSyncStatus
};
