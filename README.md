# lib-bridge-js

Library for building HDS partner bridges — machine-to-machine services that handle user onboarding and data synchronization between partner platforms and [Health Data Safe](https://github.com/healthdatasafe).

Each bridge is a standalone app that depends on this library. See [bridge-chartneo](https://github.com/healthdatasafe/bridge-chartneo) for a real-world example.

## What it provides

- Express server with clustering, CORS (origin allow-list in `server:corsOrigins`), JSON parsing, error handling
- Partner authentication middleware (`partnerAuthToken` header check)
- Partner user onboarding flow (initiate → HDS auth → finalize → webhook), mounted only when `partnerAuthToken` is configured
- Bridge account management (user credentials, sync status, error logging)
- `PluginBridge` base class for partner-specific logic
- Test utilities for consumer repos

## Public API

```typescript
import {
  PluginBridge,        // Base class — extend this for your bridge
  startCluster,        // Entry point with clustering
  createBridgeApp,     // Express app factory
  initBoiler,          // Config initialization (accepts consumer configDir)
  errors,              // Error helpers (assertFromPartner, badRequest, etc.)
  Router,              // express-promise-router
  initHDSModel,        // HDS data model init (re-exported from hds-lib)
  getHDSModel,         // HDS data model access (re-exported from hds-lib)
  ensureAppStreamsTree,// Provision a {appId}-app/ subtree on a user account (Plan 25 / Plan 45 §9)
  testServer           // Test helpers (init, apiTest, createOnboardedUser, etc.)
} from 'lib-bridge-js';
```

### App-stream subtree (`ensureAppStreamsTree`)

Bridges should publish their app-specific content (notes, messaging, …) under a stable `{appId}-app/` subtree per the Plan-25 convention. Use the helper rather than rolling your own `streams.create` boilerplate:

```typescript
import { ensureAppStreamsTree } from 'lib-bridge-js';

const { appStreamId, subStreamIds } = await ensureAppStreamsTree(hdsConnection, {
  appId: 'my-bridge',
  baseName: 'My Bridge App',
  parentId: 'my-bridge',                            // optional: child of an existing base
  subStreams: [
    { suffix: 'notes', name: 'Notes' },             // → my-bridge-app-notes
    { suffix: 'chat',  name: 'Chat',                // → my-bridge-app-chat
      clientData: { hdsCustomField: { /* … */ } }   // optional clientData per substream
    }
  ]
});
// Use appStreamId on the bridge access via appTemplates.ensureBridgeAccess({ clientData: { appStreamId } })
```

Idempotent (tolerates `item-already-exists`).

## Creating a bridge

### 1. Define your bridge class

```typescript
// src/index.ts
import { PluginBridge } from 'lib-bridge-js';
import type { Application } from 'express';

export default class MyBridge extends PluginBridge {
  override get key () { return 'my-bridge'; }

  override get potentialCreatedItemKeys () {
    return ['body-weight']; // HDS item keys this bridge creates
  }

  override async init (app: Application, bridgeConnectionGetter: () => unknown) {
    await super.init(app, bridgeConnectionGetter);
    // Load routes, initialize singletons
    app.use('/data/', myDataRoute);
  }

  override async newUserAssociated (partnerUserId: string, apiEndPoint: string) {
    // Called when a user completes onboarding
    return { status: 'ok' };
  }
}
```

### 2. Create the entry point

```typescript
// src/start.ts
import { startCluster } from 'lib-bridge-js';
import MyBridge from './index.ts';
startCluster(new MyBridge(), import.meta.dirname + '/../config');
```

### 3. package.json

```json
{
  "dependencies": {
    "lib-bridge-js": "git+https://github.com/healthdatasafe/lib-bridge-js.git"
  },
  "scripts": {
    "start": "node --experimental-strip-types src/start.ts",
    "setup:dev": "npm install && cd node_modules/lib-bridge-js && npm install"
  }
}
```

The bridge's only dependency is `lib-bridge-js` — all other packages (express, hds-lib, boiler, etc.) come transitively. `setup:dev` installs lib-bridge-js's devDependencies (mocha, supertest, etc.) for testing.

### 4. Configuration

Provide a `config/` directory with:
- `default-config.yml` — framework defaults + bridge-specific defaults (service config, permissions, etc.). It
  replaces lib-bridge-js's own `config/default-config.yml` (the two are not merged); keys the bridge leaves out take
  their code defaults.
- `test-config.yml` — test overrides (unsafe token, localhost, disabled logs)
- `localConfig.yml` — minimal, just deployment secrets (`bridgeApiEndPoint`)

In production (Dokku), secrets come from environment variables — no mounted config files needed.

## Bridge API

### Availability

These partner routes (`/user/*`, `/account/errors`) exist only on a bridge whose config sets `partnerAuthToken`, i.e.
a bridge with a partner backend (chartneo). Without it they are not mounted and answer 404; bridges whose users connect
through CMC or OAuth (mira, tempdrop) do not need them.

### Authorization

All API calls require the `Authorization` header with the value set in `partnerAuthToken`.

### `POST /user/onboard`

Initiate user onboarding.

**@body**
- `partnerUserId`: {string}
- `redirectURLs`: {Object} — `success`, `cancel` URLs
- `clientData`: {Object} — key-value pairs sent back via webhook

**@returns** — either `authRequest` (new user) or `userExists` (already onboarded)

### Onboarding flow

```mermaid
sequenceDiagram
  actor U as User
  participant P as Partner
  participant B as HDS Bridge

  P->>+B: POST /user/onboard<BR>(partnerUserId, redirectURLs)
  B-->>-P: (redirectUserURL, onboardingSecret)
  P->>U: Open redirectUserURL
  activate U
  Note over U: Register or Login on HDS <br/> Grant Authorization
  U->>+B: Finalize onboarding
  B->>P: Call WebHook<BR>(partnerUserId, onboardingSecret, status, ...)
  B-->>-U: Redirect to redirectURLs.success provided at "onboard"
  deactivate U
```

Detailed flow: [doc/onboarding-flow-detail.md](./doc/onboarding-flow-detail.md)

### `GET /user/{partnerUserId}/status`

Returns user status, credentials, and sync status. 404 if not found.

### `POST /user/{partnerUserId}/status`

Change the `active` status of a user. Body: `{ "active": true|false }`.

### `GET /account/errors/`

Retrieve error log from the bridge account. Query params: `limit`, `fromTime`, `toTime`.

### Webhook

The partner webhook is called on onboarding success, cancel, or error. Configured via `partnerURLs.webhookOnboard` (url, method, headers).

Parameters sent: `type` (SUCCESS/CANCEL/ERROR), `partnerUserId`, `onboardingSecret`, `clientData` values, `pluginResultJSON` (on success).

## CMC relationships

For a bridge that collects data through CMC relationships (the person accepts an invite in the HDS app) instead of
the partner onboarding flow. Partner bridges are untouched.

**Enable** with config `cmc:enabled: true` (creates the `{main}-cmc` stream that holds the inbox cursor; `start()`
refuses without it). `service:apiEndpointHostPattern` must name the platform's domain (null refuses every accept) and
`service:patientAppBaseUrl` the HDS app. Other keys: see [CMC configuration](#cmc-configuration).

**Start it from `PluginBridge.init`**, before the lib collects route patterns for telemetry (plugin init already runs
first):

```typescript
import { createCmcRelationships, type CmcRelationships } from 'lib-bridge-js';

override async init (app: Application, bridgeConnectionGetter: () => unknown) {
  await super.init(app, bridgeConnectionGetter);
  this.cmc = createCmcRelationships({
    appCode: 'hds-bridge-reader',                 // → :_cmc:apps:hds-bridge-reader
    hooks: {
      requestedPermissions: () => [{ streamId: 'hds-reader-inbox', level: 'read' }],
      onAccepted: async (rel, { replaced }) => { /* first sync, or new grant for the same person */ },
      onChange: async (rel, { reason, modifiedSince }) => { queue.add(rel.userKey, modifiedSince); },
      onScopeAnswer: async (rel, { answer, permissions }) => { /* ... */ },
      onRevoked: async (rel, reason) => { /* drop the person's queue and state */ } // required
    }
  });
  await this.cmc.start(app);
}
```

Then `cmc.createInvite({ expectedUsername })` (the person it is bound to, checked at accept and never shown: the invite names the bridge by `cmc:invite:displayName`, default the app code) → `{ inviteEventId, capabilityUrl, patientUrl }`; `cmc.get(userKey)` →
the relationship (`record`, `connection()` over the data grant, `scope.widen / replace / requestDataSet`, `status`,
`sendSystemAlert`); `ensureLive`, `firstConnectAllowed`, `reportAccessError` (after a `forbidden` /
`invalid-access-token` from a write), `revoke`. Storage is keyed per person (`userKey`, default the slug of the
verified username and host): the credential event of `{main}-users-{userKey}` with the record as
`clientData.hdsCmc`.

`createInvite` also takes `requestedPermissions` (default `hooks.requestedPermissions()`), `consent`, `formSpec`,
`expiresInSeconds`, `features`, and:

- `accessType: 'shared' | 'app'`: the type of the access minted on accept (default `'shared'`). `'app'` lets the
  bridge create sub-accesses from it, as a CMC group's member accesses need.
- `uploader: true`: the invite also offers two new document share children (hds-lib `cmcDocuments.newUploaderOffer`),
  `shared` at `read` then `received` at `contribute`, after the requested permissions, and the result carries
  `uploader: { received, shared }`. The bridge writes documents on `received` and can correct or remove them until the
  person files or locks them; after that it reads them through `shared`. A group must offer both ids in its original
  invite (a member access is bounded by it). The ids are new on every call; the person's app creates and marks the two
  streams after accepting. The requested permissions must then name no `share-…` id and not `document-shares`
  (`uploader-share-named`). `uploader` does not set `accessType`: a group also passes `accessType: 'app'`; a bridge
  that uploads itself may stay `'shared'`. Later, recover the ids from the relationship with
  `cmcDocuments.shareStreamsOf(rel.record.grantedPermissions)`.

`scope.replace` and `scope.requestDataSet` keep the `share-…` children granted now (read from access-info just before
sending) unless the new set names them: a scope update replaces the whole grant, and an uploader would lose them.

- **`onChange` must be short and idempotent**: enqueue and return. It runs under the relationship's lease, may be
  coalesced and called again (`reason: 'again'`), and long work belongs to the plugin's own queue.
- `onAccepted` that throws is retried by reconciliation; `onRevoked` that throws keeps the record live and is
  retried. A re-accept by the same person swaps the grant (`replaced: true`) and never calls `onRevoked`.
- The inbox, scope-answer and reconciliation loops run on the scheduler worker only.
- **Webhooks** (`cmc:webhooks:enabled` + a public `publicBaseUrl`, and a `webhookScopes` hook) mount
  `POST /cmc/hook/:hookId`. The core refuses private hosts, so **local development runs poll-only** (webhooks off):
  reconciliation polls every `cmc:reconcile:intervalS`. Reconciliation keeps each webhook at the configured
  `publicBaseUrl`: after a change of URL it creates a new one and deletes the old one (the core cannot change a URL).
  The module owns every webhook of the data grant: before creating one it deletes the grant's others, so a bridge must
  not create its own webhooks with the grant.
- **Never an apiEndpoint in logs or telemetry**: the module logs user keys and relationship ids only, records
  telemetry through the closed sets `CMC_METHOD_IDS` / `CMC_ERROR_CODES`, and `connection()` is the only way to the
  grant. Keep it so in hooks.

### CMC configuration

The defaults are set in code, not in the lib's `config/default-config.yml`: a bridge's own `default-config.yml`
replaces the lib's file (they are not merged), so a `cmc:` block there would never reach a bridge. Each value comes
from the option passed to `createCmcRelationships`, else the bridge's config key, else the default below. All are
resolved in `createContext()` (`src/cmc/context.ts`, the `DEFAULTS` constant) except `cmc:enabled`.

| Config key | Option | Default | Meaning |
|---|---|---|---|
| `cmc:enabled` | — | `false` (read as `=== true` in `src/cmc/index.ts` and `src/lib/bridgeAccount.ts`) | creates the `{main}-cmc` stream (inbox cursor); `start()` refuses without it |
| `cmc:appCode` | `appCode` | `hds-bridge-reader` | app scope `:_cmc:apps:<appCode>` |
| `cmc:invite:expiresInSeconds` | `invite.expiresInSeconds` | `604800` (7 days) | invite lifetime |
| `cmc:invite:features` | `invite.features` | `{ chat: false, systemMessaging: true }` | features offered on the invite |
| `cmc:invite:displayName` | `invite.displayName` | the app code (null or empty falls back to it) | how the bridge is named to the person on its invites; never the person's username |
| `cmc:invite:profileEndpoint` | `invite.profileEndpoint` | `null` (invites carry no profile) | the bridge account's profile share, sent on every invite as `requesterMeta.hdsProfile`: the person's app shows the bridge account's profile name and picture. **Holds a token: Dokku env or `localConfig.yml`, never git.** Malformed: one warning at start, then ignored. See below |
| `cmc:inbox:intervalS` | `inbox.intervalS` | `30` | inbox poll interval |
| `cmc:inbox:lagS` | `inbox.lagS` | `120` | how far behind now the inbox reads |
| `cmc:inbox:initialCursor` | `inbox.initialCursor` | `null` | Pryv seconds where a first run starts reading the inbox (set by a migration) |
| `cmc:inbox:monitor` | `inbox.monitor` | off | `true` or `{ enabled: true, … }`: subscribe to the inbox over socket.io instead of polling it every `intervalS` (see below) |
| `cmc:inbox:monitor:fallbackS` | `inbox.monitor.fallbackS` | `600` | poll interval while the monitor is subscribed (back to `intervalS` while it is not) |
| `cmc:inbox:monitor:debounceMs` | `inbox.monitor.debounceMs` | `2000` | a run waits this long after a change (or after the first change its lagged read can see): a burst is one run |
| `cmc:inbox:monitor:retryS` | `inbox.monitor.retryS` | `30` | first wait before opening again a monitor that could not open or was lost; doubles up to 600 |
| `cmc:scope:pollIntervalS` | `scope.pollIntervalS` | `60` | scope-answer poll interval |
| `cmc:reconcile:intervalS` | `reconcile.intervalS` | `900` | reconciliation interval |
| `cmc:reconcile:startS` | `reconcile.startS` | `10` | the first reconciliation runs this long after `start()` (scheduler worker), spread over 60 s (250 ms per relationship when longer, at most `intervalS`), so a missing or inactive webhook and the first poll do not wait a whole `intervalS`. Negative: none before `intervalS` |
| `cmc:reconcile:grantCheckS` | `reconcile.grantCheckS` | `300` | a poll checks the grant on access-info at most this often, unless the record or its access changed (`0`: every poll). A revocation with no inbox notice and no access error is seen within `grantCheckS` + `intervalS` |
| `cmc:leaseTtlMs` | `leaseTtlMs` | `60000` | relationship lease TTL |
| `cmc:webhooks:enabled` | `webhooks.enabled` | `false` | webhooks on (needs a public `publicBaseUrl`) |
| `cmc:webhooks:publicBaseUrl` | `webhooks.publicBaseUrl` | `null` | public base URL of the bridge for webhooks |
| `service:apiEndpointHostPattern` | `apiEndpointHostPattern` | `null` (refuses every accept) | allowed host of an accepted apiEndpoint, anchored at the end |
| `service:patientAppBaseUrl` | `patientAppBaseUrl` | `null` | HDS app base for `patientUrl` |

#### The inbox monitor (`cmc:inbox:monitor`)

Off by default: the inbox is read every `intervalS`. On, the scheduler worker opens one `pryv.Monitor` on the bridge
account's `:_cmc:inbox`, woken by the core's `eventsChanged` over socket.io (on a connection of its own), and an inbox
event runs the same inbox loop (`cmc:inbox-push` in telemetry, `cmc:inbox-poll` for the timer's runs). Not a scoped
subscription: the core writes an accept's inbox copy itself and notifies no scope of it, so each events change of the
bridge account is one inbox read (`modifiedSince`). `connected` once the core has answered on the socket. A change is
run after `debounceMs`, and that run handles the changed accept or revoke at once, read by id (an accept is stored
within seconds). The loop's own read stays `lagS` behind now, so a change is also run once it is `lagS` old: that read
is the safety net (an event committed late, a change the monitor never saw) and skips what was already handled (the
inbox state's `ahead` list, by event id). Only a decision on settled data is taken by the fast read: an accept it
would skip or refuse (no alert, no revoke), and a revoke notice whose grant still answers (the person's core deletes the
grant after delivering the notice), are left to that read. Never two runs at once (a change during a run makes one
more run after it), so one arrival is never handled twice at once. The poll stays
as a safety net: every `fallbackS` while subscribed, every `intervalS` while not. One line on each connect, disconnect
and failed opening (never the endpoint); a monitor that could not open, or that its transport gave up, is opened again
after `retryS`, doubling up to 600 s. `stop()` closes it. `health().inboxMonitor` says `off`, `connected` or
`disconnected`; while connected on a quiet inbox, `inboxLagS` reaches `lagS` + `fallbackS` between polls.

#### The bridge's profile name and picture on its invites (`cmc:invite:profileEndpoint`)

Opt-in, and on for every bridge HDS ships (data-model `APP-DESCRIPTION.md` § "The requester's profile"). The person's
app reads the bridge account's `profile-display-name` and `profile-avatar` through one `shared` read-only access on the
bridge account, and shows them beside `username@host`. The bridge's own token cannot create that access (it holds
`manage` on its CMC leaf only), so the operator mints it once:

1. Set the bridge account's display name and picture (a raster PNG, JPEG or WebP of at most 512 KB) in the account app.
2. With a **personal** token of the bridge account, run hds-lib's `appDescription.ensureProfileShare(connection)`. It
   creates the `shared` access `hds-requester-profile` (`read` on the two profile streams only) or returns the
   existing one, and returns its `apiEndpoint`, token included. Run it again any time to read the endpoint back.
3. Store it as `cmc:invite:profileEndpoint` in the bridge's runtime config: a Dokku env var (dev-boiler maps env
   with the `__` separator: `cmc__invite__profileEndpoint`), or the gitignored `localConfig.yml` in local
   development. **Never in git**: the endpoint embeds the token.

It must be the bridge account's own share: the person's app checks that the endpoint's account is the account the
platform names as the requester and that the access is exactly that read-only share, and shows nothing otherwise.
Revoking the access (`hds-requester-profile`) stops it for every invite; invites already accepted keep no copy of
the picture. A malformed value (not `https`, no token, a query or fragment) logs one warning when the module starts
and is ignored; invites then go out without the profile.

### The standard conversation (`rel.conversation`)

A bridge that reads documents and proposes values (the HDS Reader, a third party's counterparty) talks to the person
through the standard conversation of the relationship, data-model 4.22.0 `documentation/CONVERSATION.md` (the wire
contract). `rel.conversation` is bound to one relationship: items go on her account through the data grant (her app
creates the two `conversation-items` children and grants `contribute` on `received`, `read` on `sent`), alerts on the
bridge account's collectors stream of that person. Every item and alert is checked first (hds-lib `cmcConversation`).

```typescript
const conv = rel.conversation;
await conv.postStatus(docId, 'reading', { attempt: 1 });
await conv.proposeValues(docId, [{ candidateId, printed, anchor, proposal, status: 'clear', extraction }]); // + 1 alert
await conv.ask({ about: docId, code: 'is-this-yours', context: { identity } });                         // + its alert
await conv.postStatus(docId, 'awaiting-answers', { attempt: 1, counts: { proposed, questions, keptAside, dropped } });

for (const alert of await conv.answerAlerts({ fromTime })) {   // her answers, delivered on the collectors stream
  const answer = await conv.answerOf(alert);                    // null unless on her sent child (R11)
  const state = await conv.read(alert.hds.about);               // confirmed / corrected / skipped / replaced ...
}
await conv.postStatus(docId, 'done', { attempt: 1 });
await conv.cleanupDocument(docId, 'done');                      // R10 on her account; 'not-mine' / 'unshared' too
await conv.deleteOwnAlerts(alertIds);                           // R10 on the bridge account
```

- **The bridge never writes a value**: her app writes what she confirmed (`answer.written` says which event).
- `proposeValues` is idempotent per `candidateId` (R5): an unanswered candidate is rewritten in place, an answered or
  written one is left alone; derive `candidateId` deterministically from the document, the record and the proposal.
- No value, name or date ever goes in an alert or a chat message (R6): the alerts carry kinds, ids, codes and counts.
- `conv.streams()` is null until she granted the children; the other calls then refuse with `no-conversation`.
- `bindConversation({ person, bridge, record })` gives the same object outside the CMC module.

## Storage

The bridge uses a dedicated HDS account for storage. Under the root stream (`service.bridgeAccountMainStreamId`, default "bridge"):
- `bridge-users` → `bridge-user-{partnerUserId}` — per-user credentials and auth requests
- `bridge-users-active` — tags active user credentials
- `bridge-errors` — onboarding error log
- `bridge-cmc` — CMC inbox cursor (only with `cmc:enabled`)

## Prerequisites

- Node.js >= 22.6.0
- npm >= 9.6.5

## Setup

```bash
npm run setup            # Install dependencies + HDS setup
npm run setup-dev-env    # Dev environment (test HDS account)
```

Edit `localConfig.yml` — see `config/sample-localConfig.yml` for reference.

## Development

```bash
npm test                 # Run tests (uses ./localConfig.yml when present)
npm test -- --grep=PLTX  # Run specific tests
config=/path/to/other.yml npm test   # Run tests against another config file
npm run test:coverage    # Coverage report
npm run lint             # Lint
```

The config file reaches the tests through the `config` environment key (`tests/setupConfig.ts`), not a
`--config` argument, which mocha would take for its own rc file. Without a provisioned
`bridgeApiEndPoint` (no `localConfig.yml`, or one still set to `OVERRIDE_ME`), the suites that need the
live bridge account skip and the rest run.

The CMC live suite (`tests/cmcLive.test.ts`) creates its own throwaway bridge and person accounts on the configured
platform, and runs only on a test platform (demo or a local core) when `CMC_LIVE=1` or a bridge account is configured:

```bash
CMC_LIVE=1 npm test -- --grep LCM
```

The test suite includes `SampleBridge` in `tests/sample-bridge/` — a minimal bridge that demonstrates how to use the library. It follows the same pattern as real bridges like bridge-chartneo.

## HTTPS for local development

`backloop.dev` is opt-in. Set `BACKLOOP=true` (as `npm run start:backloop` does) and the server
listens over HTTPS on `https://mira.backloop.dev:<port>`, a hostname that resolves to `127.0.0.1`.
Leave it unset and the server listens on plain HTTP on `127.0.0.1`, so nothing is required to run
this library.

Certificates come from the [`backloop.dev`](https://github.com/perki/backloop.dev-node) package,
installed directly from GitHub rather than npm. With no configuration it downloads a shared,
self-signed certificate; install it once per machine by following <https://backloop.dev/public/>.
Firefox will not accept it, because it ignores the system trust store. To use your own certificate
instead, point `BACKLOOP_DEV_CERT` and `BACKLOOP_DEV_KEY` at the PEM files.

If you are updating an existing checkout, delete the stale copy first. npm does not replace a
package that moved from the registry to a git URL: it leaves the old directory in place while
`npm ls` reports the new version.

```sh
rm -rf node_modules/backloop.dev && npm install
```

## License

[BSD-3-Clause](LICENSE)
