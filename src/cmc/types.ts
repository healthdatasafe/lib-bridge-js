/**
 * Public types of the CMC relationship module (plan 129, DESIGN.md §4 and §6).
 */
import type { Application } from 'express';
import type {
  pryv, ScopePermission, FormSpec, ConversationAlert, ConversationItem, ConversationStreams, DocumentConversation,
  ProposedValuesWritten, TaskStatus
} from 'hds-lib';
import type { ConnectorOutcome } from '../lib/connectorStatus.ts';

export type { ScopePermission };

/** The relationship record, stored as `clientData.hdsCmc` on the credential event. Never an apiEndpoint or token. */
export interface CmcRelationshipRecord {
  v: 1;
  /** The bridge-side back-channel access id: stable for the life of the relationship. */
  relationshipId: string;
  /** The accept arrival (inbox event) this record was built from. */
  generation: string;
  /** The arrival's time, Pryv seconds. */
  acceptedAt: number;
  inviteEventId: string | null;
  acceptEventId: string | null;
  dataGrantAccessId: string;
  username: string;
  host: string;
  scopeStreamId: string;
  collectorStreamId: string;
  grantedPermissions: ScopePermission[];
  pendingScopeRequest: null | PendingScopeRequest;
  webhook: null | { id: string; hookId: string };
  acceptHookDone: boolean;
  /** Pryv seconds: start of the last successful `onChange` dispatch; absent/null before the first. */
  lastDispatchAt?: number | null;
}

export interface PendingScopeRequest {
  scopeRequestEventId: string;
  remoteScopeRequestEventId: string | null;
  kind: 'plain' | 'dataset';
  permissions: ScopePermission[];
  /** Pryv seconds. */
  sentAt: number;
  /** Pryv seconds. */
  expires: number;
}

export interface ScopeOptions {
  message?: Record<string, string>;
  expiresInSeconds?: number;
  /** Send even while an earlier request is pending (the platform supersedes a delivered one). */
  supersede?: boolean;
}

export interface CmcRelationship {
  readonly userKey: string;
  readonly record: Readonly<CmcRelationshipRecord>;
  /** A connection over the data grant; the endpoint is not exposed otherwise. */
  connection (): pryv.Connection;
  scope: {
    /** Full set = granted ∪ add (read from access-info just before sending). */
    widen (add: ScopePermission[], opts?: ScopeOptions): Promise<PendingScopeRequest>;
    /** An explicit full set (may narrow); the `share-…` children granted now are kept unless it names them. */
    replace (full: ScopePermission[], opts?: ScopeOptions): Promise<PendingScopeRequest>;
    /** A data-set update (`cmcScope.proposeDataSetUpdate`); the `share-…` children granted now are kept. */
    requestDataSet (formSpec: FormSpec, opts?: ScopeOptions): Promise<PendingScopeRequest>;
    /** The open request, or null (none, or expired). */
    pending (): PendingScopeRequest | null;
  };
  /** Connector status on `hooks.statusStreamId` (no leaf: no-op). Never throws, bounded to 5 s. */
  status (outcome: ConnectorOutcome): Promise<void>;
  /** A value-free system alert to the person. */
  sendSystemAlert (a: SystemAlert): Promise<void>;
  /** The standard conversation with the person (questions, proposed values, her answers; data-model 4.22.0). */
  conversation: CmcConversation;
}

/**
 * The contact's side of the standard conversation (data-model `documentation/CONVERSATION.md`), bound to one
 * relationship. Items are written on her account through the data grant, alerts on the bridge account's collectors
 * stream. Every item and alert is checked before it is written (hds-lib `cmcConversation`).
 */
/** A `service-state` (data model 4.75.0): codes, a version and a time, never a count. */
export interface ServiceStateSaid {
  state: 'available' | 'limited' | 'paused';
  version: number;
  reason?: string;
  what?: Array<'chart' | 'picture'>;
  scope?: 'person' | 'relationship' | 'system';
  until?: number;
}

export interface CmcConversation {
  /** Her two children granted to this relationship (`contribute` on received, `read` on sent); null until granted. */
  streams (): Promise<ConversationStreams | null>;
  /**
   * The state of the work on one document (R4: the latest by time; `attempt` from 1, a label). `holdCode` (data model 4.60.0,
   * hds-lib `cmcConversation.HOLD_CODES`): why an `on-hold` waits; refused by hds-lib on any other status.
   */
  postStatus (about: string, status: TaskStatus, opts: { attempt: number; counts?: { proposed?: number; questions?: number; keptAside?: number; dropped?: number }; errorCode?: string; holdCode?: string }): Promise<{ alertEventId: string }>;
  /** A notice by code (`no-result-found`, `typed-text-not-read`, or `x-<vendor>-…`). */
  postNotice (code: string, about?: string): Promise<{ alertEventId: string }>;
  /**
   * What she can ask this contact in the relationship now, said up front, about no document (data model 4.75.0, CONVERSATION.md
   * § What the contact can be asked now). The fields that go with each state, and `busy` refused, are checked by hds-lib; a
   * `version` higher than every earlier one, who is told and how often (2 per 24 h) are the caller's. Only once the apps read it.
   */
  postServiceState (state: ServiceStateSaid): Promise<{ alertEventId: string }>;
  /**
   * Write proposed values of one document on her received child (`kind` and `about` filled in), idempotent per
   * `candidateId` (R5), then one `proposed-values` alert when anything was created or updated.
   */
  proposeValues (about: string, values: Array<Record<string, unknown>>): Promise<ProposedValuesWritten & { alertEventId: string | null }>;
  /** Write one question on her received child (`kind` filled in; `about` required), then its `question` alert. */
  ask (question: Record<string, unknown> & { about: string; code: string }): Promise<{ eventId: string; alertEventId: string }>;
  /** One document's conversation as it stands: proposed values and their state, questions, her answers. */
  read (about: string): Promise<DocumentConversation>;
  /** The `answer` alerts she sent (delivered on the bridge's collectors stream), oldest first. */
  answerAlerts (opts?: { fromTime?: number; limit?: number }): Promise<ConversationAlert[]>;
  /** The answer an alert points at, read only on her sent child and matching the alert (R11); null otherwise. */
  answerOf (alert: ConversationAlert): Promise<ConversationItem | null>;
  /** Delete items on her received child (trashed, then deleted). */
  deleteItems (eventIds: string[]): Promise<void>;
  /**
   * R10 on her account: `done` deletes what is settled (written, skipped, duplicate, requested, replaced, answered
   * questions, identity questions); `not-mine` and `unshared` delete every item of the document. Returns the ids.
   */
  cleanupDocument (about: string, why: 'done' | 'not-mine' | 'unshared'): Promise<string[]>;
  /** R10 on the bridge account: delete its copies of conversation alerts once the work they are about is done. */
  deleteOwnAlerts (alertEventIds: string[]): Promise<void>;
}

export interface SystemAlert {
  level?: 'info' | 'warning' | 'critical';
  title: Record<string, string>;
  body: Record<string, string>;
}

export type EndReason = 'grant-gone' | 'revoked-by-bridge';

export interface ChangeContext {
  reason: 'webhook' | 'poll' | 'again';
  /** The webhook's matched scope keys (webhook deliveries only). */
  scopeKeys?: string[];
  /** Pryv seconds: the previous dispatch minus 60 s; null on the first one. */
  modifiedSince: number | null;
}

export interface ScopeAnswer {
  answer: 'accepted' | 'refused' | 'expired';
  scopeRequestEventId: string;
  /** What the grant holds now (refreshed from access-info). */
  permissions: ScopePermission[];
}

export type WebhookScopes = Record<string, { kind: 'events'; query: { streams: string[] } }>;

export interface CmcHooks {
  /** Storage key from the VERIFIED identity. Default `cmc.counterpartySlug({ username, host })`. */
  userKeyFor? (id: { username: string; host: string }): string;
  /** Default permissions of an invite. */
  requestedPermissions? (): ScopePermission[];
  /** Scopes of the relationship's webhook (`cmc:webhooks:enabled`); none: no webhook, poll only. */
  webhookScopes? (rel: CmcRelationship): WebhookScopes;
  /** Connector status leaf (e.g. `sync-status-mira`); unset: `rel.status` is a no-op. */
  statusStreamId?: string;
  /** After an accept is stored. On throw, reconciliation calls it again (`replaced: false`). */
  onAccepted? (rel: CmcRelationship, ctx: { replaced: boolean }): Promise<void>;
  /** Short and idempotent: enqueue and return. */
  onChange? (rel: CmcRelationship, c: ChangeContext): Promise<void>;
  onScopeAnswer? (rel: CmcRelationship, a: ScopeAnswer): Promise<void>;
  /** Required. Called before teardown; on throw the record stays live and reconciliation retries. Never called on a replace. */
  onRevoked (rel: CmcRelationship, reason: EndReason): Promise<void>;
}

export interface CmcScopeHealth {
  healthy: boolean;
  lastCheckedAt: number | null;
  lastError: string | null;
}

export interface CreateInviteParams {
  /** The person expected to accept; carried as `requesterMeta.hdsExpectedUsername` and checked at accept (never shown). */
  expectedUsername?: string;
  requestedPermissions?: ScopePermission[];
  consent?: Record<string, string>;
  formSpec?: FormSpec;
  expiresInSeconds?: number;
  features?: { chat?: boolean; systemMessaging?: boolean };
  /**
   * Type of the access minted on accept (`@pryv/cmc`). Default `'shared'`; `'app'` lets the bridge create sub-accesses
   * from it, as a CMC group's member accesses need.
   */
  accessType?: 'shared' | 'app';
  /**
   * Also offer two new document share children (hds-lib `cmcDocuments.newUploaderOffer`): `shared` at `read`, then
   * `received` at `contribute`, added after the requested permissions, which must name no `share-…` id and not
   * `document-shares` (`uploader-share-named`). The bridge can then send documents and correct or remove them until
   * she files or locks them. A group needs both ids in its original offer (a member access is bounded by it); new ids
   * on every call. Her app creates and marks the two streams after accepting. It does not set `accessType`: a group
   * also passes `accessType: 'app'`; a bridge that uploads itself may stay `'shared'`.
   */
  uploader?: boolean;
}

export interface CreateInviteResult {
  inviteEventId: string;
  capabilityUrl: string;
  patientUrl: string;
  expiresAt: number | null;
  /**
   * With `uploader: true`: the two share child ids the invite offers. The bridge writes documents on `received` and
   * reads them through `shared` once frozen. Later, from a relationship: `cmcDocuments.shareStreamsOf(rel.record.grantedPermissions)`.
   */
  uploader?: { received: string; shared: string };
}

export interface CmcRelationships {
  /** Mounts `/cmc/hook/:hookId` (webhooks on; once per app, a restart on the same app reuses it) and starts the loops (scheduler worker). */
  start (app?: Application): Promise<void>;
  /** Ends the loops and the webhook dispatches running; the route stays mounted and answers 503 until the next `start`. */
  stop (): Promise<void>;
  /**
   * `inboxMonitor`: `off` (option off, or not the scheduler worker), else whether the monitor is subscribed. While it is,
   * the inbox is read on each change and every `fallbackS`, so `inboxLagS` can reach `lagS` + `fallbackS` on a quiet inbox.
   */
  health (): { scope: CmcScopeHealth; activeRelationships: number | null; inboxLagS: number | null; inboxMonitor: 'off' | 'connected' | 'disconnected' };
  createInvite (p: CreateInviteParams): Promise<CreateInviteResult>;
  get (userKey: string): Promise<CmcRelationship | null>;
  /** By the back-channel access id, in any of its forms (`<base>` or `<base>:<serial>`). */
  byRelationshipId (id: string): Promise<CmcRelationship | null>;
  /** False when the grant is gone (and tears down); true when live or not known. */
  ensureLive (userKey: string): Promise<boolean>;
  /** True when no grant is stored or the stored one is gone (torn down); false when live or unknown. */
  firstConnectAllowed (userKey: string): Promise<boolean>;
  reportAccessError (userKey: string, err: unknown): Promise<'live' | 'torn-down' | 'unknown'>;
  revoke (userKey: string): Promise<void>;
}

/** Minimal connection shape the module uses (a `pryv.Connection` fits). */
export interface CmcConnection {
  api (calls: any[]): Promise<any[]>;
  apiOne (method: string, params: any, resultKey?: string): Promise<any>;
}

export interface CmcRelationshipsOptions {
  hooks: CmcHooks;
  /** `cmc:appCode`. */
  appCode?: string;
  /** The bridge account's connection. Default: the lib's bridge account. */
  bridgeConnection?: () => unknown;
  /**
   * `cmc:invite:*`. `displayName`: how the bridge is named to the person on its invites (default: the app code).
   * `profileEndpoint`: the bridge account's profile share, sent on every invite as `requesterMeta.hdsProfile` so the
   * person sees its profile name and picture (plan 147; default none; malformed is ignored with a warning).
   */
  invite?: { expiresInSeconds?: number; features?: { chat?: boolean; systemMessaging?: boolean }; displayName?: string; profileEndpoint?: string | null };
  /** `cmc:inbox:*`. `monitor`: `true`, or `{ enabled: true, ... }` (`InboxMonitorOptions`); default off. */
  inbox?: { intervalS?: number; lagS?: number; initialCursor?: number | null; monitor?: boolean | InboxMonitorOptions };
  scope?: { pollIntervalS?: number };
  /**
   * `cmc:reconcile:*`. `grantCheckS` (default 300): a poll checks the grant on access-info at most this often, unless the
   * record or its access changed; 0 checks on every poll. A revocation without an inbox notice or an access error is
   * then seen within `grantCheckS` + `intervalS`. `startS` (default 10): the first reconciliation runs this long after
   * `start()` on the scheduler, spread over at most `RECONCILE_START_SPREAD_MS`; negative: none before `intervalS`.
   */
  reconcile?: { intervalS?: number; grantCheckS?: number; startS?: number };
  leaseTtlMs?: number;
  webhooks?: { enabled?: boolean; publicBaseUrl?: string | null };
  /** `service:apiEndpointHostPattern` (anchored at the end). Null rejects every accept. */
  apiEndpointHostPattern?: string | null;
  /** `service:patientAppBaseUrl`. */
  patientAppBaseUrl?: string | null;
  // ---- injection, mostly for tests ---- //
  /** A connection over a data grant. Default `new pryv.Connection(apiEndpoint)`. */
  connectionFor?: (apiEndpoint: string) => CmcConnection;
  /** Clock, ms. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Default `isSchedulerWorker()`. */
  isScheduler?: () => boolean;
  /** The inbox monitor of `inbox.monitor`. Default: `pryv.Monitor` with its socket.io update method. */
  inboxMonitorFactory?: InboxMonitorFactory;
}

/**
 * `cmc:inbox:monitor` (default off): the bridge account's inbox watched over socket.io. A change runs the inbox after
 * `debounceMs`, which handles the changed event at once (read by id), and again once it is `lagS` old (the poll's own
 * read, which skips what was handled); the poll stays as a safety net, every `fallbackS` while subscribed and every
 * `intervalS` while not.
 */
export interface InboxMonitorOptions {
  enabled?: boolean;
  /** Poll interval while the monitor is subscribed (default 600). */
  fallbackS?: number;
  /** A burst of changes is one run: the run waits this long (ms) after the first change it can see (default 2000). */
  debounceMs?: number;
  /** First wait (s) before opening again a monitor that could not open or was lost; doubles up to 600 (default 30). */
  retryS?: number;
}

/** What the module asks an inbox monitor to watch: events.get parameters. */
export interface InboxMonitorScope { streams: string[]; types: string[]; modifiedSince: number }

/** What an inbox monitor tells the module. No handler is called after `close()`. */
export interface InboxMonitorHandlers {
  /** An inbox event created or changed (`time`: Pryv seconds); with its `id`, the next run reads it at once. */
  change (event: { id?: string; time?: number }): void;
  /** The socket dropped; its transport reconnects on its own. `reason`: socket.io's code (e.g. `transport close`). */
  disconnected (reason: string): void;
  /** Back after `disconnected`: the core answers again, so its notifications reach the monitor. */
  reconnected (): void;
  /**
   * The transport gave up, the server closed it, or the core did not answer after a reconnection: the module closes
   * this monitor and opens another later.
   */
  failed (err: unknown): void;
  /** Any other error (a catch-up read that failed); the monitor stays open. */
  error (err: unknown): void;
}

export interface InboxMonitor {
  /**
   * Resolves once live: the inbox read, the socket open and answered by the core (so a change made from then on wakes
   * it). Rejects when it could not be; nothing is left open then.
   */
  open (): Promise<void>;
  /** Idempotent. */
  close (): void;
}

export type InboxMonitorFactory = (bridge: CmcConnection, scope: InboxMonitorScope, on: InboxMonitorHandlers) => InboxMonitor;
